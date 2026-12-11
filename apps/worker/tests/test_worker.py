import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from campus_moderator import config
from campus_moderator.config import ConfigError, read_settings
from campus_moderator.inference.classifier import RejectedInput, map_scores
from campus_moderator.inference.fake import FakeClassifier
from campus_moderator.inference.policy import LABELS, Policy, Thresholds
from campus_moderator.messaging.contracts import EVENTS, Contracts, EventType
from campus_moderator.messaging.processor import Processor

ROOT = Path(__file__).resolve().parents[3] / "contracts"
AMQP_ENV = {"AMQP_URL": "amqp://guest:guest@localhost/"}


def example(name: str, variant: str = "valid") -> bytes:
    return (ROOT / "examples" / f"{name}.{variant}.json").read_bytes()


class Delivery:
    def __init__(self, body: bytes, retries: object = 0) -> None:
        self.body = body
        self.headers = {"campus-retries": retries}
        self.ack = AsyncMock()
        self.reject = AsyncMock()


@pytest.fixture
def contracts() -> Contracts:
    return Contracts(ROOT)


@pytest.fixture
def processor(contracts: Contracts) -> Processor:
    return Processor(FakeClassifier(), Policy("test-v1"), contracts, retry_limit=2)


def request(text: str, retries: int = 0) -> Delivery:
    event = json.loads(example("ModerationRequested"))
    event["payload"]["text"] = text
    return Delivery(json.dumps(event).encode(), retries)


@pytest.mark.parametrize("event", EVENTS)
def test_shared_examples(contracts: Contracts, event: EventType) -> None:
    assert contracts.valid(event, json.loads(example(event)))
    assert not contracts.valid(event, json.loads(example(event, "invalid")))


@pytest.mark.parametrize("body", [b"\xff", b"{" * 100, b"\x00" * 32769, b'{"value":NaN}'])
def test_invalid_wire_format(contracts: Contracts, body: bytes) -> None:
    assert contracts.decode_request(body) is None


def test_unicode_length_and_shared_whitespace(contracts: Contracts) -> None:
    assert contracts.decode_request(request("😀" * 2000).body) is not None
    assert contracts.decode_request(request("😀" * 2001).body) is None
    assert contracts.decode_request(request("\u0085\u00a0").body) is None
    assert contracts.decode_request(request("x\x00y").body) is None
    assert contracts.decode_request(request("hi\ud800").body) is None


def test_policy_thresholds_are_inclusive_and_block_takes_priority() -> None:
    policy = Policy("test-v1", overrides={"threat": Thresholds(0.20, 0.60)})
    scores = dict.fromkeys(LABELS, 0.01)
    assert policy.decide(scores) == "ALLOW"
    scores["toxic"] = 0.35
    assert policy.decide(scores) == "REVIEW"
    scores["threat"] = 0.60
    assert policy.decide(scores) == "BLOCK"
    scores["threat"] = float("nan")
    with pytest.raises(ValueError, match="Invalid classification"):
        policy.decide(scores)
    with pytest.raises(ValueError, match="Thresholds"):
        Thresholds(0.5, 0.5)


def test_model_output_mapping_uses_model_order_and_validates_each_score() -> None:
    model_labels = dict(enumerate(reversed(LABELS)))
    assert map_scores(model_labels, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6])["identity_hate"] == 0.1
    with pytest.raises(RejectedInput, match="INFERENCE_REJECTED"):
        map_scores(model_labels, [0.1, 0.2])
    with pytest.raises(RejectedInput, match="INFERENCE_REJECTED"):
        map_scores(dict(enumerate(["unknown", *LABELS[1:]])), [0.1] * 6)
    with pytest.raises(RejectedInput, match="INFERENCE_REJECTED"):
        map_scores(model_labels, [float("inf")] * 6)


def test_contract_directory_supports_a_shallow_installation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(config, "__file__", "/app/site-packages/campus_moderator/config.py")
    monkeypatch.setenv("CONTRACTS_DIR", "/app/contracts")
    assert config.contract_directory() == Path("/app/contracts")


def test_config_defaults_and_guards_test_classifier() -> None:
    assert not read_settings(AMQP_ENV).fake_model
    assert read_settings({**AMQP_ENV, "APP_ENV": "test", "WORKER_CLASSIFIER": "fake"}).fake_model
    with pytest.raises(ConfigError, match="WORKER_CLASSIFIER"):
        read_settings({**AMQP_ENV, "WORKER_CLASSIFIER": "fake"})
    with pytest.raises(ConfigError, match="AMQP_URL"):
        read_settings({**AMQP_ENV, "APP_ENV": "production"})
    with pytest.raises(ConfigError, match="MODEL_REVISION"):
        read_settings({**AMQP_ENV, "MODEL_REVISION": "main"})
    with pytest.raises(ConfigError, match="CONSUMER_PREFETCH"):
        read_settings({**AMQP_ENV, "CONSUMER_PREFETCH": "0"})
    with pytest.raises(ConfigError, match="LABEL_THRESHOLDS"):
        read_settings({**AMQP_ENV, "LABEL_THRESHOLDS": '{"threat":{"review": true, "block":0.8}}'})
    settings = read_settings(
        {**AMQP_ENV, "LABEL_THRESHOLDS": '{"threat":{"review":0.1,"block":0.7}}'}
    )
    assert settings.policy.overrides["threat"] == Thresholds(0.1, 0.7)


@pytest.mark.asyncio
async def test_success_waits_for_confirm_before_ack(processor: Processor) -> None:
    received = request("__TEST_BLOCK__ draft")
    publishing = asyncio.Event()
    release = asyncio.Event()
    output = {}

    async def publish(destination: str, body: bytes, retries: int) -> None:
        assert destination == "result"
        assert retries == 0
        output.update(json.loads(body))
        publishing.set()
        await release.wait()

    task = asyncio.create_task(processor.process(received, publish))
    await asyncio.wait_for(publishing.wait(), 2)
    received.ack.assert_not_awaited()
    release.set()
    await task
    received.ack.assert_awaited_once()
    expected = json.loads(received.body)
    assert output["jobId"] == expected["jobId"]
    assert output["correlationId"] == expected["correlationId"]
    assert output["payload"]["decision"] == "BLOCK"
    assert output["payload"]["model"]["name"] == "test/fake-classifier"


@pytest.mark.parametrize(
    "failure, retries, code",
    [
        ("__TEST_PERMANENT__", 0, "TEXT_TOO_LONG"),
        ("__TEST_RETRY__", 2, "INFERENCE_RETRIES_EXHAUSTED"),
    ],
)
@pytest.mark.asyncio
async def test_terminal_failure_produces_sanitized_result(
    processor: Processor, failure: str, retries: int, code: str
) -> None:
    received = request(failure, retries)
    publish = AsyncMock()
    await processor.process(received, publish)
    route, outcome, retry_count = publish.await_args.args
    assert route == "result" and retry_count == 0
    assert json.loads(outcome)["payload"] == {"attempt": retries + 1, "code": code}
    received.ack.assert_awaited_once()
    received.reject.assert_not_awaited()


@pytest.mark.asyncio
async def test_transient_inference_failure_retries_without_terminal_result(
    processor: Processor,
) -> None:
    received = request("__TEST_RETRY__", 1)
    publish = AsyncMock()
    await processor.process(received, publish)
    publish.assert_awaited_once_with("request_retry", received.body, 2)
    received.ack.assert_awaited_once()


@pytest.mark.parametrize("text", ["normal text", "__TEST_RETRY__", "__TEST_PERMANENT__"])
@pytest.mark.asyncio
async def test_publish_failure_leaves_original_delivery_unacknowledged(
    processor: Processor, text: str
) -> None:
    received = request(text)
    with pytest.raises(OSError):
        await processor.process(received, AsyncMock(side_effect=OSError("disconnected")))
    received.ack.assert_not_awaited()
    received.reject.assert_not_awaited()


@pytest.mark.asyncio
async def test_invalid_requests_are_rejected_without_requeue(processor: Processor) -> None:
    for received in (Delivery(b"{}", 0), Delivery(example("ModerationRequested"), True)):
        publish = AsyncMock()
        await processor.process(received, publish)
        publish.assert_not_awaited()
        received.reject.assert_awaited_once_with(requeue=False)
        received.ack.assert_not_awaited()
