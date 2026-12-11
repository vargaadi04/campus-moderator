import argparse
import json
from collections.abc import Mapping
from pathlib import Path
from typing import TypedDict

from campus_moderator.config import read_settings
from campus_moderator.inference.huggingface import HuggingFaceClassifier
from campus_moderator.inference.policy import LABELS, Policy


class Example(TypedDict):
    id: str
    split: str
    text: str
    labels: list[str]


class Confusion(TypedDict):
    tp: int
    fp: int
    fn: int
    tn: int


def metrics(counts: Confusion) -> dict[str, int | float]:
    tp, fp, fn = counts["tp"], counts["fp"], counts["fn"]
    return {
        **counts,
        "precision": tp / (tp + fp) if tp + fp else 0.0,
        "recall": tp / (tp + fn) if tp + fn else 0.0,
        "f1": (2 * tp) / (2 * tp + fp + fn) if 2 * tp + fp + fn else 0.0,
        "support": tp + fn,
    }


def evaluate(
    samples: list[tuple[Example, Mapping[str, float]]],
    thresholds: Mapping[str, float],
) -> dict[str, object]:
    per_label = {}
    errors = {}
    total: Confusion = {"tp": 0, "fp": 0, "fn": 0, "tn": 0}
    for label in LABELS:
        counts: Confusion = {"tp": 0, "fp": 0, "fn": 0, "tn": 0}
        false_positives = []
        false_negatives = []
        for example, scores in samples:
            actual = label in example["labels"]
            predicted = scores[label] >= thresholds[label]
            if actual and predicted:
                counts["tp"] += 1
            elif predicted:
                counts["fp"] += 1
                false_positives.append(example["id"])
            elif actual:
                counts["fn"] += 1
                false_negatives.append(example["id"])
            else:
                counts["tn"] += 1
        total["tp"] += counts["tp"]
        total["fp"] += counts["fp"]
        total["fn"] += counts["fn"]
        total["tn"] += counts["tn"]
        per_label[label] = metrics(counts)
        errors[label] = {
            "falsePositives": false_positives,
            "falseNegatives": false_negatives,
        }
    return {
        "sampleSize": len(samples),
        "micro": metrics(total),
        "macroF1": sum(item["f1"] for item in per_label.values()) / len(LABELS),
        "perLabel": per_label,
        "errorsByExampleId": errors,
    }


def review_thresholds(policy: Policy) -> dict[str, float]:
    return {
        label: policy.overrides.get(label, policy.default).review for label in LABELS
    }


def load_examples(path: Path) -> list[Example]:
    examples: list[Example] = [
        json.loads(line)
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    if (
        len({example["id"] for example in examples}) != len(examples)
        or {example["split"] for example in examples} != {"calibration", "test"}
        or any(set(example["labels"]) - set(LABELS) for example in examples)
    ):
        raise ValueError("Dataset must have unique IDs, both splits and known labels")
    return examples


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Evaluate label scores against curated examples"
    )
    parser.add_argument(
        "--dataset",
        type=Path,
        default=Path("evaluation/datasets/campus-english-v1.jsonl"),
    )
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    settings = read_settings()
    model = HuggingFaceClassifier(settings)
    samples = [
        (example, model.classify(example["text"]).values)
        for example in load_examples(args.dataset)
    ]
    calibration = [
        (example, scores)
        for example, scores in samples
        if example["split"] == "calibration"
    ]
    test = [
        (example, scores) for example, scores in samples if example["split"] == "test"
    ]
    thresholds = review_thresholds(settings.policy)
    report = {
        "model": model.name,
        "revision": model.revision,
        "policyVersion": settings.policy.version,
        "dataset": args.dataset.name,
        "testReviewThresholds": thresholds,
        "heldOutTest": evaluate(test, thresholds),
        "calibrationSweep": {
            str(threshold): evaluate(calibration, dict.fromkeys(LABELS, threshold))
            for threshold in (0.20, 0.35, 0.50, 0.65, 0.80)
        },
        "testPolicyDecisions": {
            decision: sum(
                settings.policy.decide(scores) == decision for _, scores in test
            )
            for decision in ("ALLOW", "REVIEW", "BLOCK")
        },
    }
    output = json.dumps(report, indent=2, allow_nan=False) + "\n"
    if args.output:
        args.output.write_text(output, encoding="utf-8")
    else:
        print(output, end="")


if __name__ == "__main__":
    main()
