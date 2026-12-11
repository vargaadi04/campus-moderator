import os
from time import perf_counter
from typing import TYPE_CHECKING

from .classifier import RejectedInput, Scores, map_scores
from .policy import LABELS

if TYPE_CHECKING:
    from ..config import Settings


class HuggingFaceClassifier:
    def __init__(self, settings: "Settings") -> None:
        os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
        os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
        os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
        import torch
        from transformers import (
            AutoConfig,
            AutoTokenizer,
            BertConfig,
            BertForSequenceClassification,
        )

        torch.set_num_threads(settings.torch_threads)
        self.name = settings.model_name
        self.revision = settings.model_revision
        options = {
            "revision": self.revision,
            "cache_dir": settings.model_cache_dir,
            "trust_remote_code": False,
            "local_files_only": settings.offline,
        }
        self._torch = torch
        config = AutoConfig.from_pretrained(self.name, **options)
        if not isinstance(config, BertConfig):
            raise ValueError("Unsupported model architecture")
        self._labels: dict[int, str] = config.id2label
        if (
            config.problem_type != "multi_label_classification"
            or len(self._labels) != len(LABELS)
            or set(self._labels.values()) != set(LABELS)
        ):
            raise ValueError("Unsupported model classification configuration")
        self._tokenizer = AutoTokenizer.from_pretrained(self.name, **options)
        self._model = (
            BertForSequenceClassification.from_pretrained(
                self.name,
                config=config,
                use_safetensors=True,
                attn_implementation="sdpa",
                **options,
            )
            .to("cpu")
            .eval()
        )
        self._limit = min(self._tokenizer.model_max_length, config.max_position_embeddings)
        if not isinstance(self._limit, int) or self._limit < 3:
            raise ValueError("Unsupported tokenizer context size")

    def classify(self, text: str) -> Scores:
        start = perf_counter()
        encoded = self._tokenizer(text, truncation=False, return_tensors="pt", verbose=False)
        token_count = int(encoded["input_ids"].shape[-1])
        if token_count > self._limit:
            raise RejectedInput("TEXT_TOO_LONG")
        with self._torch.inference_mode():
            logits = self._model(**encoded).logits[0]
            values = logits.sigmoid().tolist()
        scores = map_scores(self._labels, values)
        return Scores(scores, token_count, round((perf_counter() - start) * 1000))
