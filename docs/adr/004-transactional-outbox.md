# ADR 004 · Transactional outbox

**Context.** HTTP 202 must represent a durable submission even when PostgreSQL and RabbitMQ cannot commit atomically.

**Alternatives.** Publishing immediately before or after a separate database commit leaves an inconsistency window. Change data capture can relay committed events but requires infrastructure and an additional operating model.

**Decision.** Insert the job and outbox row in one transaction. Poll due rows using PostgreSQL `SKIP LOCKED`, hold the row lock during a bounded publisher confirm, and commit the delivery outcome.

**Tradeoffs and consequences.** The design uses an extra write and polling delay. Network waiting temporarily occupies a database connection. A crash between confirmation and updating the row can duplicate delivery and requires idempotent result persistence.
