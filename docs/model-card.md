# Model card

| Property           | Details                                                                                |
| ------------------ | -------------------------------------------------------------------------------------- |
| Model              | `unitary/toxic-bert`, `BertForSequenceClassification`, 12 transformer layers           |
| Revision           | `4d6c22e74ba2fdd26bc4f7238f50766b045a0d94`                                             |
| License            | Apache 2.0 for the model. The application and its authored examples use MIT.           |
| Supported language | English. Evaluation was limited to English.                                            |
| Labels             | `toxic`, `severe_toxic`, `obscene`, `threat`, `insult`, `identity_hate`                |
| Runtime            | Python 3.13, Hugging Face Transformers and PyTorch on CPU                              |
| Context            | Up to 512 tokenizer tokens including special tokens. Overlength text fails explicitly. |

Weights load from safetensors at the pinned revision without executing remote code. A worker loads them once, tokenizes the submitted text as written, and evaluates the model using PyTorch inference mode. It maps logits to labels using the model configuration and applies sigmoid independently to each logit. The scores are not calibrated probabilities of correctness. [Publisher model card](https://huggingface.co/unitary/toxic-bert) · [Pinned model configuration](https://huggingface.co/unitary/toxic-bert/blob/4d6c22e74ba2fdd26bc4f7238f50766b045a0d94/config.json)

Default policy version `baseline-v1` recommends `BLOCK` if any score is at least 0.80, `REVIEW` when any score is at least 0.35 and none reaches its block threshold, and `ALLOW` otherwise. The policy supports a pair of global thresholds and per-label overrides. These are demonstration thresholds. Re-evaluate the tradeoffs before adopting them for an application.

The original model is trained on online comments and focuses on English toxicity. A college or classroom can use it for triage. Sarcasm, quotation, counterspeech, reclaimed language, casual profanity, short ambiguous messages and references to protected identities can all shift errors. The model sees only the supplied text and cannot infer conversation history, intent, or danger. Identity-related precision and recall from three positive examples cannot establish fairness or reliable identity-hate detection. The held-out split missed an implied threat and several contextual insults. The system should not autonomously impose disciplinary measures based solely on a model decision. [Evaluation results and methodology](../evaluation/reports/README.md)

The Docker Linux ARM64 benchmark measured 71.0 ms p50 and 114.0 ms p95 over 120 warm inferences after a 3.843 s cached model load. Load time and latency vary with sequence length and contention. Each process carries its own model memory even when workers share a disk cache. [Benchmark details](../benchmarks/README.md)
