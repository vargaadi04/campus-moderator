# ADR 003 · Asynchronous messaging

**Context.** Inference should scale independently and tolerate short service interruptions.

**Alternatives.** Synchronous HTTP is simple but ties requests to model availability. A PostgreSQL work queue avoids a broker but gives workers database access and shifts delivery, acknowledgements and retries into application code.

**Decision.** Use RabbitMQ durable direct exchanges and quorum queues. Use mandatory routing, confirms, manual acknowledgements, retry TTLs and separate parking queues.

**Tradeoffs and consequences.** The system has another dependency, queue migration concerns and replay procedures. A one-node development broker exercises the topology without providing host-level availability.
