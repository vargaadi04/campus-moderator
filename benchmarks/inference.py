import argparse
import json
import math
import os
import platform
import statistics
from pathlib import Path
from time import perf_counter

from campus_moderator.config import read_settings
from campus_moderator.inference.huggingface import HuggingFaceClassifier


def percentile(values: list[float], quantile: float) -> float:
    return sorted(values)[math.ceil(len(values) * quantile) - 1]


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Measure local CPU inference and initial model load"
    )
    parser.add_argument("--samples", type=int, default=100)
    parser.add_argument("--warmup", type=int, default=10)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.samples < 1 or args.warmup < 1:
        parser.error("samples and warmup must be positive")

    texts = (
        "The campus library opens at nine.",
        "I disagree with this decision. The sample size is small and the rubric is ambiguous.",
        "The seminar is open to all students. " * 10,
        "Please send the updated notes and confirm the revised deadline. " * 14,
    )
    settings = read_settings()
    start = perf_counter()
    model = HuggingFaceClassifier(settings)
    load_seconds = perf_counter() - start
    for index in range(args.warmup):
        model.classify(texts[index % len(texts)])

    latencies = []
    token_counts = set()
    started = perf_counter()
    for index in range(args.samples):
        before = perf_counter()
        result = model.classify(texts[index % len(texts)])
        latencies.append((perf_counter() - before) * 1000)
        token_counts.add(result.token_count)
    elapsed = perf_counter() - started
    report = {
        "environment": {
            "os": platform.system(),
            "architecture": platform.machine(),
            "python": platform.python_version(),
            "logicalCpus": os.cpu_count(),
            "torchThreads": settings.torch_threads,
        },
        "model": model.name,
        "revision": model.revision,
        "localFilesOnly": settings.offline,
        "samples": args.samples,
        "warmup": args.warmup,
        "tokenCounts": sorted(token_counts),
        "modelLoadSeconds": round(load_seconds, 3),
        "meanMs": round(statistics.mean(latencies), 3),
        "p50Ms": round(percentile(latencies, 0.50), 3),
        "p95Ms": round(percentile(latencies, 0.95), 3),
        "p99Ms": round(percentile(latencies, 0.99), 3) if args.samples >= 100 else None,
        "textsPerSecond": round(args.samples / elapsed, 3),
    }
    output = json.dumps(report, indent=2) + "\n"
    if args.output:
        args.output.write_text(output, encoding="utf-8")
    else:
        print(output, end="")


if __name__ == "__main__":
    main()
