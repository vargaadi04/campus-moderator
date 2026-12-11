# ADR 005 · Terminal result idempotency

**Context.** Confirm, commit and acknowledgement boundaries can all cause redelivery or concurrent delivery of conflicting events.

**Alternatives.** An event inbox keyed by event ID handles exact duplicates but still needs a rule when separate worker attempts publish distinct terminal events. Distributed exactly-once processing is outside the broker and database transaction model.

**Decision.** Lock each job under a PostgreSQL transaction, validate correlation, and allow exactly one terminal transition from pending. Make the result's job ID its primary key.

**Tradeoffs and consequences.** A retry can repeat inference. The first terminal result is authoritative, even if a different outcome arrives later. Processing one job's result takes a short row lock.
