# ADR 006 · CPU toxicity classifier

**Context.** The project needs per-label scoring on commodity hardware and a reproducible offline workflow.

**Alternatives.** A paid inference API adds cost and sends submitted text off host. A keyword filter is cheap but misses context. Multilingual or larger models need independent label and performance verification.

**Decision.** Use `unitary/toxic-bert` at a pinned revision, with the six English toxicity labels, CPU PyTorch, safetensors, and independent sigmoid scores.

**Tradeoffs and consequences.** Weights take about 418 MiB on disk and each process holds its own model. English online-comment training leaves out-of-domain behavior and bias uncharacterized. Inputs exceeding 512 tokens fail visibly. [Model publisher](https://huggingface.co/unitary/toxic-bert)
