# Implementation report

Campus Moderator is an asynchronous moderation MVP. A Fastify API accepts owned moderation jobs, PostgreSQL records the durable intent, RabbitMQ distributes work, and a Python CPU worker scores text with a pinned toxicity model. The project includes two CI definitions, deployment assets, reusable tests, and an evaluation corpus.

## Functionality and layout

| Area                       | Delivered                                                                                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`                 | Registration, normalized email and password hashing, JWT login, protected submission and history, Swagger, probes, migrations, outbox publishing and result persistence |
| `apps/worker`              | One CPU model per process, schema validation, policy and scoring, retry and failure publication, liveness and readiness                                                 |
| `contracts`                | Three versioned JSON Schemas with valid and invalid fixtures, plus shared topology                                                                                      |
| `evaluation`, `benchmarks` | Curated split, metrics and failure analysis, real-model smoke, and reproducible inference and live throughput measurements                                              |
| `docs`, `scripts`          | Architecture diagrams, nine ADRs, local development and recovery instructions, security notes, CI checks and lifecycle tests                                            |
| Repository root            | Docker Compose and test override, lockfiles, GitHub and GitLab configuration, MIT license and persistent engineering instructions                                       |

## Engineering decisions

- The API composes HTTP handlers, services and PostgreSQL repositories explicitly. Only the API has database access.
- Users, jobs, outcomes and outbox events use constraints and indexes. An ownership filter protects every read and a timestamp and UUID cursor gives deterministic history.
- The API commits each job and its request event together. A publisher locks and confirms one due event at a time using `FOR UPDATE SKIP LOCKED`. Retrying after a confirm/commit interruption can generate duplicate deliveries.
- RabbitMQ uses durable quorum queues, required routing and confirms, delayed retries, and dead-letter queues. The worker confirms its output before acknowledging the input. The API acknowledges a result after the job transaction commits.
- PostgreSQL serializes outcomes for one job under a row lock. The first terminal outcome commits and the result primary key prevents duplicate result rows.
- The classifier uses Apache-2.0 weights from `unitary/toxic-bert` at revision `4d6c22e74ba2fdd26bc4f7238f50766b045a0d94`. BERT provides six English multi-label scores with independent sigmoid activation. Pinned safetensors weights and CPU inference remove the need for a paid API or GPU. The worker explicitly rejects inputs beyond 512 tokens. [Model publisher](https://huggingface.co/unitary/toxic-bert)

## Verification

Docker Desktop 4.102.0 ran Linux arm64 with Docker Engine 29.10.1 and Compose 5.8.1. The Apple Silicon host had 16 GiB physical memory. The Docker VM exposed 10 logical CPUs and 7.75 GiB RAM. QA used uniquely named projects and local loopback ports.

| Check                                                                          | Result                                                                                                                                                       |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm ci`, TypeScript build and type check, ESLint, Prettier                    | Passed                                                                                                                                                       |
| `uv sync --locked` with and without model extra, Ruff and mypy                 | Passed                                                                                                                                                       |
| Fresh migration and repeat migration                                           | Applied `001_initial.sql` once. The repeated migration reported the database was up to date.                                                                 |
| API unit tests, including contract fixtures                                    | 22 passed                                                                                                                                                    |
| PostgreSQL and RabbitMQ integration                                            | 10 passed, including a real connection loss after a publish confirm and real redelivery when acknowledgement was interrupted after commit                    |
| Fake-model Docker end-to-end                                                   | 4 passed                                                                                                                                                     |
| Real-model Docker end-to-end                                                   | 4 passed, including the 512-token success and 513-token persisted failure                                                                                    |
| Python tests, including the pinned real-model regression                       | 21 passed                                                                                                                                                    |
| Fault and persistence probes                                                   | Passed on an isolated Docker stack. Covered SIGKILL during an unacknowledged request, broker outage, database outage, privacy checks and full-stack restart. |
| Compose build and startup, migration, health, networking and cached model load | Passed on Linux arm64                                                                                                                                        |
| npm and Python runtime dependency audits                                       | Zero known vulnerabilities reported                                                                                                                          |
| Local CI checks and GitHub workflow lint                                       | Passed                                                                                                                                                       |
| Hosted pipeline execution and Linux amd64 runtime                              | Pending external verification                                                                                                                                |

The real and fake end-to-end suites run four cases each. Three cases run in both modes and each mode selects its own fourth case. Combined TypeScript unit and Docker integration coverage was **93.72% lines**, **92.66% statements**, and **88.23% branches** across the configured business, transaction, outbox, and result-handler modules. Python unit and real-model coverage alone was **61% statements** across the package. Combining these tests with Docker worker coverage from both end-to-end modes reached **94% statements** (439/466).

A source-only copy of the final repository started in a new Compose project with fresh database, broker and model volumes. The model volume was seeded with the already verified pinned weights to avoid repeating the full download. A fresh-cache fetch of the pinned model configuration also succeeded from the final worker image. The Docker PostgreSQL and RabbitMQ versions were 18.7 and 4.2.9. The container runtimes were Node.js 24.24.0 and Python 3.13.18.

## Model evaluation and performance

| Measurement                           | Result and scope                                                                                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Held-out label evaluation             | Micro precision 0.838, recall 0.816, F1 0.827, macro F1 0.839 on 32 synthetic English examples. The Docker rerun matched the recorded label and error data.                |
| Final cached model load and inference | 3.843 s to load. 70.97 ms p50, 113.99 ms p95, 130.75 ms p99, and 13.44 texts/s for 120 observations after 10 warmups.                                                      |
| Docker HTTP to persisted result       | 5.44 jobs/s at one outstanding request. At eight outstanding requests, one worker reached 11.48 jobs/s and two workers reached 11.68 jobs/s. Each trial measured 120 jobs. |
| Two-worker resource sample            | 1044.08 MiB peak sampled stack memory. The two workers processed 64 jobs each including warmup.                                                                            |

The corpus demonstrates reproducibility and error analysis. Its size, single annotator and limited language scope preclude production performance and fairness claims. The benchmark results describe one workstation and workload. [Evaluation and benchmark methods](../evaluation/reports/README.md) · [Benchmark data](../benchmarks/README.md)

## Security and remaining work

Passwords use randomized scrypt hashes. Login verifies HS256 signatures, issuer, audience and expiration. Services use explicit request, response and wire schemas. Logs and errors exclude submitted text, credentials, tokens and raw exception details. PostgreSQL and queued payloads retain user text and require explicit retention in shared deployments.

Local deployment uses one broker node and one PostgreSQL server. Operators need alerting for old pending jobs, dead-letter counts and outbox exhaustion. A production rollout also needs TLS, least-privilege credentials, shared rate limits, retention and deletion procedures, and a validated human review policy for high-impact decisions. [Security](security.md) · [Recovery](reliability.md) · [Roadmap](roadmap.md)

## Startup and exact checks

```sh
docker compose up --build
sh scripts/check.sh api
sh scripts/check.sh worker
sh scripts/compose-test.sh
```

For native execution, install the locked dependencies, copy `.env.example` to `.env`, and point the database and broker URLs at isolated services.

```sh
npm ci
uv sync --locked --project apps/worker --extra model
npm run build
node --env-file=.env apps/api/dist/infrastructure/database/migrate.js
node --env-file=.env apps/api/dist/server.js
uv run --locked --project apps/worker --extra model --env-file .env python -m campus_moderator.main
```

Start the last two commands in separate terminals. For the integration suite, export disposable `TEST_DATABASE_URL` and `TEST_AMQP_URL`. Stop any API and worker consumers sharing that virtual host while the suite runs. Run `npm exec --workspace @campus/api -- vitest run tests/unit tests/integration --coverage --maxWorkers=1` to reproduce combined API coverage. The end-to-end suite additionally needs `TEST_API_URL`. Set `TEST_MODEL=real` for the real worker and `RUN_REAL_MODEL=1` for the standalone pytest smoke. [Development setup and Docker runtime test commands](development.md)

## Recommended code-reading order

Read `apps/api/src/server.ts` and `app.ts` for composition and HTTP. Follow `modules/moderations/routes.ts` into `service.ts`, `repository.ts`, and the SQL migration. Read the outbox processor and UUID-bearing contract, then the Python broker, processor, classifier, and policy. Finish with `result-handler.ts` and the terminal transaction. The integration suite demonstrates the relevant crash and duplicate scenarios.
