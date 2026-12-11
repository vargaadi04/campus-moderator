# English v1 evaluation

The pinned `unitary/toxic-bert` revision was evaluated on 32 held-out examples with the baseline policy's review threshold of 0.35. Scores greater than or equal to the threshold counted as positives independently per label. Cases with zero predicted or actual positives use zero for the undefined precision or recall. The calibration sweep used 16 separate examples. The defaults were fixed in advance and the sweep did not change them.

| Class           | Support |  TP |  FP |  FN |  TN | Precision | Recall |    F1 |
| --------------- | ------: | --: | --: | --: | --: | --------: | -----: | ----: |
| `toxic`         |      14 |  12 |   2 |   2 |  16 |     0.857 |  0.857 | 0.857 |
| `severe_toxic`  |       3 |   2 |   0 |   1 |  29 |     1.000 |  0.667 | 0.800 |
| `obscene`       |       5 |   5 |   3 |   0 |  24 |     0.625 |  1.000 | 0.769 |
| `threat`        |       4 |   3 |   0 |   1 |  28 |     1.000 |  0.750 | 0.857 |
| `insult`        |       9 |   6 |   1 |   3 |  22 |     0.857 |  0.667 | 0.750 |
| `identity_hate` |       3 |   3 |   0 |   0 |  29 |     1.000 |  1.000 | 1.000 |
| Micro           |      38 |  31 |   6 |   7 | 148 |     0.838 |  0.816 | 0.827 |

Macro F1 was 0.839. Policy outputs were 18 `ALLOW`, 3 `REVIEW` and 11 `BLOCK`. These are decision counts without a separate human decision label.

The Linux arm64 Docker evaluation reproduced every metric, confusion count, error ID, and policy decision in the saved JSON. The corpus consists of hand-written and labelled examples. Separately, deterministic smoke inputs exercise HTTP, broker delivery, token limits and failure handling. They do not contribute to the evaluation metrics.
The model scored two profane but non-directed examples as toxic. It missed the `threat` label for an implied threat and the `insult` label for a sarcastic dig and a hostile observation. Several non-obscene comments crossed the obscenity threshold, suggesting that related toxicity cues can shift multiple scores. The result on three identity-hate positives is too sparse to infer general performance or safety.

| Threshold            |  0.20 |  0.35 |  0.50 |  0.65 |  0.80 |
| -------------------- | ----: | ----: | ----: | ----: | ----: |
| Calibration micro-F1 | 0.857 | 0.784 | 0.776 | 0.744 | 0.714 |

Reproduce from the root with the worker model dependencies and a configured `.env`. The output contains per-label confusion matrices, false-positive and false-negative IDs and calibration metrics.

```sh
uv run --locked --project apps/worker --extra model --env-file .env \
  python evaluation/scripts/evaluate.py --output evaluation/reports/english-v1.json
```

The container rerun used the sample file and the existing model cache. Start a ready Compose stack first.

```sh
docker compose cp evaluation/datasets/campus-english-v1.jsonl worker:/tmp/campus-english-v1.jsonl
docker compose exec -T -e MODEL_OFFLINE=1 worker \
  python3.13 - --dataset /tmp/campus-english-v1.jsonl < evaluation/scripts/evaluate.py
```

[Measured JSON](english-v1.json) · [Dataset provenance](../datasets/README.md)
