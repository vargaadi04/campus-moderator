# Campus Moderator

Campus Moderator classifies campus discussion text for toxicity, insults, threats, and identity attacks. The API accepts a job immediately, and a separate Python worker runs the pinned English-language model on CPU. Clients can retrieve decisions and per-label scores with a bearer token. A `REVIEW` or `BLOCK` decision is information for the calling application. The calling application handles post removal and human review.

The project pairs a TypeScript Fastify API and PostgreSQL with RabbitMQ and a Python Transformers/PyTorch worker. A PostgreSQL transaction saves each job and its outbox event together. The publisher waits for RabbitMQ confirms. Result persistence uses a row lock and a unique key so redelivery preserves the first committed outcome.

```mermaid
flowchart LR
    Client -->|REST and JWT| API[Fastify API]
    API <-->|Jobs, outbox, results| DB[(PostgreSQL)]
    API -->|Request| MQ[(RabbitMQ)]
    MQ -->|Request delivery| Worker[Python CPU worker]
    Worker -->|Outcome| MQ
    MQ -->|Outcome delivery| API
```

## Quick start

With Docker Engine and Docker Compose installed, run from the project root.

```sh
docker compose up --build
```

The migration service creates the schema automatically. The first run downloads base images, dependencies, and approximately 418 MiB of model weights. A named volume keeps the model cache between runs. The API is available at [http://localhost:3000](http://localhost:3000/health). Use `docker compose up --build -d --wait --wait-timeout 420` to wait for the worker and dependencies during startup.

- Swagger UI and OpenAPI JSON are available at [Swagger UI](http://localhost:3000/docs/) and [OpenAPI JSON](http://localhost:3000/docs/json).
- RabbitMQ management is available at [http://localhost:15672](http://localhost:15672/) with username `campus` and password `campus-local`. The Compose ports bind to loopback.
- Start a second worker with `docker compose up -d --scale worker=2`. Each process loads its own copy of the model. The disk cache is shared.

## Use the API

The following example uses `curl` and `jq`. On repeated runs, change the example email or reuse the account.

```sh
api=http://localhost:3000
credentials='{"email":"student@example.com","password":"example-password"}'

curl -fsS -X POST "$api/api/v1/auth/register" \
  -H 'Content-Type: application/json' -d "$credentials"

token=$(curl -fsS -X POST "$api/api/v1/auth/login" \
  -H 'Content-Type: application/json' -d "$credentials" | jq -r '.accessToken')

job=$(curl -fsS -X POST "$api/api/v1/moderations" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -d '{"text":"The library opens at nine."}' | jq -r '.id')

curl -fsS "$api/api/v1/moderations/$job" -H "Authorization: Bearer $token"
curl -fsS "$api/api/v1/moderations?limit=10&status=COMPLETED" \
  -H "Authorization: Bearer $token"
```

Submission returns HTTP 202 and a job ID. Poll the job until it becomes `COMPLETED` or `FAILED`. The API allows up to 2,000 Unicode code points. Text over the model's 512-token capacity fails with `TEXT_TOO_LONG` after tokenization. [API reference for cursors and error codes](docs/api.md)

## Tests and measurements

```sh
sh scripts/check.sh api
sh scripts/check.sh worker
sh scripts/compose-test.sh
```

The first two checks require Node 24, Python 3.13, and uv. The third starts isolated PostgreSQL and RabbitMQ services and exercises the API and worker with a deterministic test classifier. The real-model suite exercises the same workflow through Docker, including both sides of the 512-token boundary. [Native and Docker test commands](docs/development.md)

The model scored **0.827 micro-F1** and **0.839 macro-F1** on 32 held-out, hand-written English examples at the default review threshold. One implied threat and several insults missed their individual category thresholds. The corpus is too small to estimate deployment accuracy. [Evaluation methodology and errors](evaluation/reports/README.md)

The Linux ARM64 Docker run measured **71.0 ms p50** and **114.0 ms p95** for warm CPU inference over 120 texts. At eight outstanding requests, the live stack completed **11.48 jobs/s** with one worker and **11.68 jobs/s** with two, with higher p95 completion latency in the two-worker trial. [Benchmark data and commands](benchmarks/README.md)

## Reliability and security

Delivery is at least once. Confirmation followed by a database failure can lead to repeated inference. Row locking and the unique result key keep duplicate outcomes from changing a terminal job. Bounded retries and dead-letter queues preserve failed deliveries for diagnosis and controlled replay. A job can remain pending if publication exhausts or a result is parked. [Recovery procedures](docs/reliability.md)

Passwords use scrypt, access tokens use HS256 with required issuer, audience and expiration, and each read is scoped to its owner. Local defaults are for loopback development. Shared deployments require per-service credentials, TLS, restricted broker and database access, a retention policy for submitted text and backups, and monitoring of old pending jobs and dead letters. [Threat model and deployment considerations](docs/security.md)

The default model targets English and may overflag identity references or profanity and miss contextual abuse. Human review and domain-specific evaluation are necessary for consequential moderation decisions. [Model card](docs/model-card.md)

## Repository layout

| Directory                  | Contents                                                             |
| -------------------------- | -------------------------------------------------------------------- |
| `apps/api`                 | Fastify routes, SQL migrations, broker consumer and outbox publisher |
| `apps/worker`              | Python transport, classifier, moderation policy and tests            |
| `contracts`                | Shared schemas, fixtures and topology                                |
| `infrastructure`           | PostgreSQL and RabbitMQ image security updates                       |
| `evaluation`, `benchmarks` | Curated corpus, reproducible scripts and measured outputs            |
| `docs`, `scripts`          | Design decisions, developer guide, reports and shared CI commands    |

[Architecture](docs/architecture.md) · [Implementation report](docs/implementation-report.md) · [Engineering review](docs/review-report.md)
