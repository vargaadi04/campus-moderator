from collections.abc import Mapping
from dataclasses import dataclass, field
from math import isfinite
from typing import Literal

LABELS = ("toxic", "severe_toxic", "obscene", "threat", "insult", "identity_hate")
Decision = Literal["ALLOW", "REVIEW", "BLOCK"]


@dataclass(frozen=True)
class Thresholds:
    review: float = 0.35
    block: float = 0.80

    def __post_init__(self) -> None:
        if not 0 < self.review < self.block <= 1:
            raise ValueError("Thresholds must satisfy 0 < review < block <= 1")


@dataclass(frozen=True)
class Policy:
    version: str
    default: Thresholds = field(default_factory=Thresholds)
    overrides: Mapping[str, Thresholds] = field(default_factory=dict)

    def decide(self, scores: Mapping[str, float]) -> Decision:
        if set(scores) != set(LABELS) or any(
            not isfinite(score) or not 0 <= score <= 1 for score in scores.values()
        ):
            raise ValueError("Invalid classification scores")
        decision: Decision = "ALLOW"
        for label, score in scores.items():
            thresholds = self.overrides.get(label, self.default)
            if score >= thresholds.block:
                return "BLOCK"
            if score >= thresholds.review:
                decision = "REVIEW"
        return decision
