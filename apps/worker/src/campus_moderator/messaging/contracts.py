import json
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, Never, TypedDict, cast
from uuid import uuid4

from jsonschema import Draft7Validator

EventType = Literal["ModerationRequested", "ModerationCompleted", "ModerationFailed"]
EVENTS: tuple[EventType, ...] = ("ModerationRequested", "ModerationCompleted", "ModerationFailed")
MAX_MESSAGE_BYTES = 32_768


class RequestEvent(TypedDict):
    eventId: str
    correlationId: str
    jobId: str
    timestamp: str
    type: Literal["ModerationRequested"]
    version: Literal[1]
    payload: dict[Literal["text"], str]


def reject_constant(_: str) -> Never:
    raise ValueError("Non-finite JSON number")


class Contracts:
    def __init__(self, directory: Path) -> None:
        self._validators = {}
        for event_type in EVENTS:
            path = directory / "schemas" / f"{event_type}.v1.json"
            schema = json.loads(path.read_text(encoding="utf-8"))
            Draft7Validator.check_schema(schema)
            self._validators[event_type] = Draft7Validator(
                schema, format_checker=Draft7Validator.FORMAT_CHECKER
            )

    def valid(self, event_type: EventType, value: object) -> bool:
        return self._validators[event_type].is_valid(value)

    def decode_request(self, body: bytes) -> RequestEvent | None:
        if len(body) > MAX_MESSAGE_BYTES:
            return None
        try:
            value = json.loads(body.decode("utf-8"), parse_constant=reject_constant)
        except (ValueError, RecursionError):
            return None
        if self.valid("ModerationRequested", value):
            return cast(RequestEvent, value)
        return None

    def encode_outcome(
        self,
        request: RequestEvent,
        event_type: Literal["ModerationCompleted", "ModerationFailed"],
        payload: dict[str, object],
    ) -> bytes:
        event = {
            "eventId": str(uuid4()),
            "type": event_type,
            "version": 1,
            "correlationId": request["correlationId"],
            "jobId": request["jobId"],
            "timestamp": datetime.now(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "payload": payload,
        }
        if not self.valid(event_type, event):
            raise ValueError("Invalid outcome schema")
        return json.dumps(event, allow_nan=False, separators=(",", ":")).encode("utf-8")
