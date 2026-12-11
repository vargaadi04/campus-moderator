import asyncio
from collections.abc import Awaitable, Callable
from time import time_ns
from typing import Literal, Protocol

from ..inference.classifier import Classifier, RejectedInput, Scores
from ..inference.policy import LABELS, Policy
from ..logging import logger
from .contracts import Contracts, RequestEvent

Destination = Literal["result", "request_retry"]
Publish = Callable[[Destination, bytes, int], Awaitable[None]]
Infer = Callable[[str], Awaitable[Scores]]


class Delivery(Protocol):
    @property
    def body(self) -> bytes: ...

    @property
    def headers(self) -> object: ...

    async def ack(self) -> None: ...

    async def reject(self, requeue: bool = False) -> None: ...


class Processor:
    def __init__(
        self,
        classifier: Classifier,
        policy: Policy,
        contracts: Contracts,
        retry_limit: int,
        infer: Infer | None = None,
    ) -> None:
        self._classifier = classifier
        self._policy = policy
        self._contracts = contracts
        self._retry_limit = retry_limit
        self._infer = self._in_thread if infer is None else infer

    async def _in_thread(self, text: str) -> Scores:
        return await asyncio.to_thread(self._classifier.classify, text)

    async def process(self, delivery: Delivery, publish: Publish) -> None:
        received_at_ms = time_ns() // 1_000_000
        event = self._contracts.decode_request(delivery.body)
        headers = delivery.headers
        retries = headers.get("campus-retries", 0) if isinstance(headers, dict) else 0
        if event is None or type(retries) is not int or not 0 <= retries <= 3:
            await delivery.reject(requeue=False)
            logger.warning(
                "request_dead_lettered", extra={"fields": {"code": "INVALID_REQUEST_MESSAGE"}}
            )
            return
        fields = {
            "eventId": event["eventId"],
            "jobId": event["jobId"],
            "correlationId": event["correlationId"],
            "attempt": retries + 1,
        }
        try:
            result = await self._infer(event["payload"]["text"])
            decision = self._policy.decide(result.values)
        except RejectedInput as error:
            await self._fail(event, retries + 1, error.code, publish)
            await delivery.ack()
            logger.warning("inference_failed", extra={"fields": {**fields, "code": error.code}})
            return
        except Exception:
            if retries < self._retry_limit:
                await publish("request_retry", delivery.body, retries + 1)
                await delivery.ack()
                logger.warning(
                    "inference_retry_scheduled",
                    extra={
                        "fields": {
                            **fields,
                            "code": "INFERENCE_TEMPORARY_FAILURE",
                        }
                    },
                )
            else:
                code = "INFERENCE_RETRIES_EXHAUSTED"
                await self._fail(event, retries + 1, code, publish)
                await delivery.ack()
                logger.error("inference_failed", extra={"fields": {**fields, "code": code}})
            return

        body = self._contracts.encode_outcome(
            event,
            "ModerationCompleted",
            {
                "decision": decision,
                "categories": [{"label": label, "score": result.values[label]} for label in LABELS],
                "model": {"name": self._classifier.name, "revision": self._classifier.revision},
                "policyVersion": self._policy.version,
                "processingTimeMs": result.processing_time_ms,
                "attempt": retries + 1,
            },
        )
        await publish("result", body, 0)
        await delivery.ack()
        logger.info(
            "inference_completed",
            extra={
                "fields": {
                    **fields,
                    "decision": decision,
                    "processingTimeMs": result.processing_time_ms,
                    "receivedAtMs": received_at_ms,
                    "tokenCount": result.token_count,
                }
            },
        )

    async def _fail(self, event: RequestEvent, attempt: int, code: str, publish: Publish) -> None:
        body = self._contracts.encode_outcome(
            event, "ModerationFailed", {"code": code, "attempt": attempt}
        )
        await publish("result", body, 0)
