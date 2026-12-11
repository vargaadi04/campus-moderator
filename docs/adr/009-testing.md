# ADR 009 · Testing

**Context.** Mock-only tests miss broker confirms, queue behavior, and PostgreSQL locking. Downloading model weights for every commit makes ordinary feedback slow.

**Alternatives.** Use in-memory substitutes for every dependency or run only a full real-model suite.

**Decision.** Use service-level unit tests, shared schema fixtures, real PostgreSQL and RabbitMQ integration, and cross-process HTTP end-to-end tests with a guarded fake classifier. Run a separate real-model smoke and evaluation.

**Tradeoffs and consequences.** The deterministic test stack needs Docker or isolated native services. The optional model check detects dependencies, weights and tokenizer drift, with a larger download and realistic inference time.
