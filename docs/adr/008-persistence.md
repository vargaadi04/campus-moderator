# ADR 008 · Persistence

**Context.** Ownership, pagination, and state transitions benefit from relational integrity. Category vectors and outbox payloads travel as structured objects.

**Alternatives.** Store all jobs as JSON or normalize every category into a child row. A document store can model jobs naturally but would change ownership and transactional coordination.

**Decision.** Store relational users, jobs, outbox records and one result per successful job. Keep a small score vector and each versioned message in JSONB. Use millisecond timestamps plus UUIDs for cursor ordering.

**Tradeoffs and consequences.** Primary relationships and terminal shape are enforced in SQL. Schema validators enforce detailed score-vector semantics. Outbox and broker payloads duplicate text and require explicit retention plans.
