import json
import logging
from datetime import UTC, datetime

logger = logging.getLogger("campus.worker")


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return json.dumps(
            {
                "timestamp": datetime.fromtimestamp(record.created, UTC).isoformat(),
                "level": record.levelname.lower(),
                "service": "worker",
                "message": record.getMessage(),
                **getattr(record, "fields", {}),
            },
            allow_nan=False,
        )


def configure_logging(level: str) -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    logger.handlers[:] = [handler]
    logger.propagate = False
    logger.setLevel(
        {"trace": logging.DEBUG, "warn": logging.WARNING, "silent": 100}.get(
            level, logging.getLevelNamesMapping().get(level.upper(), logging.INFO)
        )
    )
    logging.getLogger("aio_pika").setLevel(logging.CRITICAL + 1)
    logging.getLogger("aiormq").setLevel(logging.CRITICAL + 1)
