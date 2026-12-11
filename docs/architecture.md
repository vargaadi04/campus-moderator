# Architecture

Fastify owns HTTP, user identity, job state, and PostgreSQL. The API composes the services and repositories in `server.ts`. The Python process loads a classifier on startup, subscribes to RabbitMQ and emits outcomes. Both processes load the same JSON Schema and topology files. Each can reconnect to RabbitMQ and reassert the topology on startup or recovery. Database access belongs to the API.

## System

```mermaid
flowchart LR
    C[Client] --> A[Fastify routes]
    subgraph API
      A --> S[Auth and moderation services]
      S --> R[SQL repositories]
      O[Outbox poller]
      P[Result consumer]
      P --> R
    end
    R --> D[(PostgreSQL)]
    O --> D
    O --> Q[(RabbitMQ)]
    Q --> W[Python consumer and classifier]
    W --> Q
    Q --> P
```

## Submission and processing

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant D as PostgreSQL
    participant R as RabbitMQ
    participant W as Worker
    C->>A: POST moderation with JWT
    A->>D: BEGIN, insert job and outbox, COMMIT
    A-->>C: 202 with ID and correlation header
    A->>D: Lock due outbox row
    A->>R: Publish persistent request with mandatory routing
    R-->>A: Confirm
    A->>D: Mark published and commit
    R->>W: Deliver request
    W->>W: Tokenize, run model and policy
    W->>R: Publish persistent outcome
    R-->>W: Confirm
    W->>R: Ack request
    R->>A: Deliver outcome
    A->>D: Lock job, apply terminal transition and commit
    A->>R: Ack outcome
    C->>A: GET job
    A-->>C: Owned job and terminal outcome
```

## Outbox

```mermaid
flowchart TD
    Start[Read due rows] --> Lock[Select one row FOR UPDATE SKIP LOCKED]
    Lock --> Valid{Schema and IDs valid?}
    Valid -->|No| Park[Store exhaustion and error code]
    Valid -->|Yes| Send[Publish and wait for confirmation]
    Send -->|Confirmed and routed| Mark[Set published_at and commit]
    Send -->|Interrupted or unroutable| Retry{Attempts remain?}
    Retry -->|Yes| Due[Commit future next_attempt_at]
    Retry -->|No| Park
    Mark -. Transaction aborts before commit .-> Start
```

A short broker confirm timeout caps the network wait while a row is locked. Other publishers skip the row. The next poll can resend an event after rollback. An attempt consumes the retry budget when its outcome is written and committed.

## Retries and dead letters

```mermaid
flowchart TD
    Main[Main quorum queue] --> Handler[Worker or result consumer]
    Handler -->|Recoverable with budget| Retry[Publish to a numbered TTL queue]
    Retry -->|TTL expiry and dead-letter routing| Main
    Handler -->|Malformed, unknown result, or DB exhaustion| DLQ[Parking queue]
    Handler -->|Inference exhaustion or permanent failure| Failed[Confirm failure outcome, then ack]
    Handler -->|Connection interrupted before ack| Main
    Main -->|Broker redelivery cap| DLQ
```

## Job state

```mermaid
stateDiagram-v2
    [*] --> PENDING: job and outbox committed
    PENDING --> COMPLETED: valid completed result commits
    PENDING --> FAILED: valid failed result commits
    COMPLETED --> [*]
    FAILED --> [*]
```

The first terminal outcome committed under the row lock wins. The API acknowledges later valid duplicates without changing the row. It parks malformed messages, unknown job IDs and mismatched correlations.

## Data

```mermaid
erDiagram
    USERS ||--o{ MODERATION_JOBS : submits
    MODERATION_JOBS ||--o| MODERATION_RESULTS : has
    MODERATION_JOBS ||--|| OUTBOX_EVENTS : creates
    USERS {
        uuid id PK
        text email UK
        text password_hash
    }
    MODERATION_JOBS {
        uuid id PK
        uuid user_id FK
        uuid correlation_id
        text submitted_text
        text status
        timestamptz completed_at
    }
    MODERATION_RESULTS {
        uuid job_id PK, FK
        text decision
        jsonb categories
        text model_revision
        text policy_version
    }
    OUTBOX_EVENTS {
        uuid id PK
        uuid job_id FK
        jsonb payload
        int attempts
        timestamptz next_attempt_at
        timestamptz published_at
    }
```

The service transaction ensures each job gets its initial outbox row. A unique constraint prevents a second request event for the same job. Two compound indexes support cursor history with and without a status filter. The sort key is a millisecond-precision creation timestamp followed by UUID, so comparisons survive the PostgreSQL-to-JavaScript round trip. A foreign key cascades removal of related rows when an operator deletes a user. Broker copies and backups have separate retention.

See [ADRs](adr/README.md) for alternatives and [reliability](reliability.md) for operational behavior.
