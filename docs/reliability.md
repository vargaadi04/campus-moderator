# Delivery and recovery

## Broker topology

All exchanges are durable and direct. Queue declarations are automatic in both services and use quorum queues. Messages use persistent delivery, mandatory routing, and publisher confirms. The local broker has one node. Disk loss or loss of quorum can prevent recovery.

| Exchange                     | Routing key                     | Destination                                   |
| ---------------------------- | ------------------------------- | --------------------------------------------- |
| `campus.moderation.v1`       | `request`, `result`             | `campus.moderation.<route>.v1`                |
| `campus.moderation.retry.v1` | `<route>.1` through `<route>.3` | `campus.moderation.<route>.retry.<number>.v1` |
| `campus.moderation.dead.v1`  | `request`, `result`             | `campus.moderation.<route>.dead.v1`           |

Retry queues delay messages by 1, 5 and 20 seconds. RabbitMQ's at-least-once dead-lettering forwards them to the main exchange and awaits a broker confirmation. The shared topology file records the delays. Changing queue arguments for an existing deployment requires a versioned queue migration. The `campus-retries` AMQP header counts confirmed retry hops. Consumer sessions use manual acknowledgement and configurable prefetch.

## Behavior during faults

| Fault                                                 | Outcome                                                                                                                                                                                                                                         |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL is down during submission                  | The transaction rolls back or the client receives an ambiguous failure if the commit succeeded but the response was lost. Submitting again creates a new job.                                                                                   |
| RabbitMQ is down during submission                    | PostgreSQL can still durably accept the job. The poller skips publishes while the connection is unavailable and resumes when the broker reconnects.                                                                                             |
| Outbox publish is rejected or unroutable              | The poller records an attempt and exponential delay, capped at 60 seconds. Exhausted events stay visible in PostgreSQL and the job stays pending until recovery.                                                                                |
| Publisher crashes after confirm and before committing | The row lock releases, the event remains due, and replay can publish an identical event.                                                                                                                                                        |
| Worker crashes before acknowledging                   | The broker can redeliver the request. Inference and even outcome publication may repeat. The worker starts one CPU model per new process.                                                                                                       |
| Temporary inference error                             | The worker confirms its retry publication before acknowledging the original. Default budget is three retries. Exhaustion emits `ModerationFailed`.                                                                                              |
| Invalid worker request                                | The worker rejects it into the request dead-letter queue. It avoids fabricating a job ID or outcome.                                                                                                                                            |
| Outcome conflicts with another outcome                | The first committed terminal transition wins. Valid later duplicates and conflicts are acknowledged without modifying results. Unknown IDs and correlation mismatches go to the result dead-letter queue.                                       |
| Result database commit fails                          | The API publishes and confirms a delayed retry before acknowledging. Once the retry budget is spent, it parks the event. An ambiguous commit can redeliver a valid duplicate.                                                                   |
| Broker disconnects before a required confirm          | The original remains unacknowledged. The session closes and backs off before reconnecting. The broker redelivery limit of 20 is a secondary bound for repeated process or transport failures. Exceeding it parks the delivery.                  |
| Shutdown                                              | The API stops admitting HTTP requests and claiming outbox work, then drains results. The worker stops accepting deliveries while letting an in-flight inference and publish finish. Interrupted work returns to the broker on connection close. |

For observed outcomes, a structured event includes `eventId`, `jobId`, `correlationId`, and available attempt, duration, and sanitized error code. Broker metrics and the outbox counts can be scraped by an operator. API readiness checks PostgreSQL tables and the active AMQP session. Worker readiness requires a loaded model and a live subscription. Liveness probes report that the process is responding.

The transaction helper handles PostgreSQL connection errors on checked-out clients, including the idle-in-transaction window while the outbox waits for its broker confirm. It discards the failed client so a later poll can replay an uncommitted outbox update. The API returns a sanitized 503 when it recognizes a database outage. Integration tests terminate a PostgreSQL backend after RabbitMQ confirms and separately close the result channel after the database commits. The latter case observes RabbitMQ redelivery and preserves the committed result.

## Recover a pending job

Inspect the outbox count, oldest pending event and up to 50 recent exhausted rows.

```sh
docker compose exec api node apps/api/dist/infrastructure/outbox/ops.js status
docker compose exec api node apps/api/dist/infrastructure/outbox/ops.js retry "$job_id"
```

Set `job_id` to the job UUID from the status output. Use `retry` after correcting the publication problem. It resets the retry budget only for exhausted publications with `PUBLISH_FAILED` and a still-pending job. For `INVALID_OUTBOX_EVENT`, investigate schema or data drift and correct the underlying data through a reviewed database procedure.

Use RabbitMQ management to monitor dead-letter counts and identify the reason and routing key. A parked request or result may contain submitted text. Restrict access to message bodies. For a known valid parked message, use a broker operator client to confirm a persistent republish of the original JSON to `campus.moderation.v1` with its corresponding `request` or `result` routing key. Reset `campus-retries` for the controlled retry and remove the parked copy after confirmation. Verify terminal state in PostgreSQL or through the job's owner. Preserve the original job and correlation IDs. Invalid and unknown messages need investigation and a retention decision. Do not blanket-replay the parking queues.

Alert on old pending jobs, exhausted publications and dead-letter growth. Durable queues, database backups, and an incident replay procedure are operational dependencies.
