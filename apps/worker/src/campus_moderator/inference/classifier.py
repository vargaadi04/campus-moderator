from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from math import isfinite
from typing import Literal, Protocol

from .policy import LABELS

PermanentCode = Literal["TEXT_TOO_LONG", "INFERENCE_REJECTED"]


class RejectedInput(Exception):
    def __init__(self, code: PermanentCode) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class Scores:
    values: Mapping[str, float]
    token_count: int
    processing_time_ms: int


class Classifier(Protocol):
    name: str
    revision: str

    def classify(self, text: str) -> Scores: ...


def map_scores(id_to_label: Mapping[int, str], values: Sequence[float]) -> dict[str, float]:
    if len(values) != len(LABELS) or set(id_to_label) != set(range(len(LABELS))):
        raise RejectedInput("INFERENCE_REJECTED")
    scores = {id_to_label[position]: score for position, score in enumerate(values)}
    if set(scores) != set(LABELS) or any(
        not isfinite(score) or not 0 <= score <= 1 for score in scores.values()
    ):
        raise RejectedInput("INFERENCE_REJECTED")
    return scores
