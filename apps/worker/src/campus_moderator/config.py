import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit

from .inference.policy import LABELS, Policy, Thresholds

MODEL_NAME = "unitary/toxic-bert"
MODEL_REVISION = "4d6c22e74ba2fdd26bc4f7238f50766b045a0d94"


class ConfigError(ValueError):
    """Report the setting name without serializing its value."""


def contract_directory() -> Path:
    directory = os.environ.get("CONTRACTS_DIR")
    if directory is not None:
        return Path(directory)
    return Path(__file__).resolve().parents[4] / "contracts"


@dataclass(frozen=True)
class Settings:
    amqp_url: str
    model_name: str
    model_revision: str
    model_cache_dir: str
    torch_threads: int
    health_host: str
    health_port: int
    log_level: str
    prefetch: int
    retry_limit: int
    connect_timeout: float
    confirm_timeout: float
    fake_model: bool
    offline: bool
    policy: Policy


def read_settings(environment: Mapping[str, str] | None = None) -> Settings:
    env = os.environ if environment is None else environment

    def choice(key: str, default: str, choices: set[str]) -> str:
        value = env.get(key, default)
        if value not in choices:
            raise ConfigError(key)
        return value

    def number(key: str, default: int, minimum: int, maximum: int) -> int:
        try:
            value = int(env.get(key, str(default)))
        except ValueError:
            raise ConfigError(key) from None
        if not minimum <= value <= maximum:
            raise ConfigError(key)
        return value

    def token(key: str, default: str, pattern: str) -> str:
        value = env.get(key, default)
        if re.fullmatch(pattern, value) is None:
            raise ConfigError(key)
        return value

    app_env = choice("APP_ENV", "development", {"development", "test", "production"})
    amqp_url = env.get("AMQP_URL", "")
    try:
        url = urlsplit(amqp_url)
        if (
            url.scheme not in {"amqp", "amqps"}
            or not url.hostname
            or url.port == 0
            or (
                app_env == "production"
                and unquote(url.password or "") in {"", "guest", "campus-local"}
            )
        ):
            raise ValueError
    except ValueError:
        raise ConfigError("AMQP_URL") from None

    fake = choice("WORKER_CLASSIFIER", "model", {"model", "fake"}) == "fake"
    if fake and app_env != "test":
        raise ConfigError("WORKER_CLASSIFIER")
    try:
        default = Thresholds(
            float(env.get("REVIEW_THRESHOLD", "0.35")), float(env.get("BLOCK_THRESHOLD", "0.80"))
        )
        overrides = json.loads(env.get("LABEL_THRESHOLDS", "{}"))
        if not isinstance(overrides, dict) or set(overrides) - set(LABELS):
            raise ValueError
        thresholds = {}
        for label, item in overrides.items():
            if not isinstance(item, dict) or set(item) != {"review", "block"}:
                raise ValueError
            review, block = item["review"], item["block"]
            if type(review) not in (int, float) or type(block) not in (int, float):
                raise ValueError
            thresholds[label] = Thresholds(review, block)
    except (ValueError, TypeError) as error:
        raise ConfigError("REVIEW_THRESHOLD/BLOCK_THRESHOLD/LABEL_THRESHOLDS") from error

    return Settings(
        amqp_url=amqp_url,
        model_name=token("MODEL_NAME", MODEL_NAME, r"(?=.{3,128}$)[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+"),
        model_revision=token("MODEL_REVISION", MODEL_REVISION, r"[a-f0-9]{40}"),
        model_cache_dir=env.get("MODEL_CACHE_DIR", ".local/huggingface/hub"),
        torch_threads=number("TORCH_THREADS", 2, 1, 64),
        health_host=env.get("WORKER_HEALTH_HOST", "127.0.0.1"),
        health_port=number("WORKER_HEALTH_PORT", 8081, 1, 65535),
        log_level=choice(
            "LOG_LEVEL", "info", {"trace", "debug", "info", "warn", "error", "fatal", "silent"}
        ),
        prefetch=number("CONSUMER_PREFETCH", 4, 1, 100),
        retry_limit=number("AMQP_RETRY_LIMIT", 3, 0, 3),
        connect_timeout=number("AMQP_CONNECT_MS", 3000, 500, 30000) / 1000,
        confirm_timeout=number("AMQP_CONFIRM_MS", 3000, 500, 15000) / 1000,
        fake_model=fake,
        offline=choice("MODEL_OFFLINE", "0", {"0", "1"}) == "1",
        policy=Policy(
            token("POLICY_VERSION", "baseline-v1", r"[a-zA-Z0-9._-]{1,64}"), default, thresholds
        ),
    )
