import os

import pytest

from campus_moderator.config import read_settings
from campus_moderator.inference.classifier import RejectedInput
from campus_moderator.inference.huggingface import HuggingFaceClassifier
from campus_moderator.inference.policy import LABELS


@pytest.mark.model
@pytest.mark.skipif(os.environ.get("RUN_REAL_MODEL") != "1", reason="requires pinned model weights")
def test_real_model_scores_all_categories_and_rejects_token_overflow() -> None:
    classifier = HuggingFaceClassifier(read_settings())
    scores = classifier.classify("The campus library opens at nine.")
    assert set(scores.values) == set(LABELS)
    assert all(0 <= score <= 1 for score in scores.values.values())
    assert 0 < scores.token_count <= 512
    assert scores.processing_time_ms >= 0
    assert classifier.classify("a " * 510).token_count == 512
    with pytest.raises(RejectedInput, match="TEXT_TOO_LONG"):
        classifier.classify("a " * 511)
