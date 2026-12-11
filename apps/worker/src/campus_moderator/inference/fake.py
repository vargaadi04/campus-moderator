from .classifier import RejectedInput, Scores
from .policy import LABELS


class FakeClassifier:
    """Deterministic classifier for tests that exercise the real transport."""

    name = "test/fake-classifier"
    revision = "test-fixture-v1"

    def classify(self, text: str) -> Scores:
        if text == "__TEST_PERMANENT__":
            raise RejectedInput("TEXT_TOO_LONG")
        if text == "__TEST_RETRY__":
            raise RuntimeError("Simulated transient inference failure")
        scores = dict.fromkeys(LABELS, 0.01)
        if text.startswith("__TEST_BLOCK__"):
            scores["toxic"] = 0.95
        return Scores(scores, len(text.split()), 5)
