# Architecture decisions

| ADR                                | Decision                                                 |
| ---------------------------------- | -------------------------------------------------------- |
| [001](001-monorepo.md)             | Keep both applications and contracts in one repository   |
| [002](002-api-architecture.md)     | Separate HTTP, domain services, and repositories         |
| [003](003-messaging.md)            | Use RabbitMQ with quorum queues                          |
| [004](004-transactional-outbox.md) | Publish from a transactional outbox                      |
| [005](005-idempotency.md)          | Apply the first committed terminal outcome               |
| [006](006-model.md)                | Use a pinned English BERT toxicity model                 |
| [007](007-policy.md)               | Separate classification scores from moderation policy    |
| [008](008-persistence.md)          | Use relational job state and a JSON score vector         |
| [009](009-testing.md)              | Exercise the distributed workflow with real dependencies |
