# Development

Use Node.js 24 and Python 3.13 with uv 0.11.26. Install locked dependencies at the root.

```sh
npm ci
uv sync --locked --project apps/worker --extra model
cp .env.example .env
```

For host-based testing, run separate PostgreSQL and RabbitMQ instances and adjust `DATABASE_URL` and `AMQP_URL` to match their loopback ports and credentials. Default Compose intentionally keeps their native database and AMQP ports on the internal network. When using Docker services with host applications, publish only loopback development ports through a local Compose override. For a full Compose run, the bundled migration service and internal URLs are already wired.

```sh
npm run build
node --env-file=.env apps/api/dist/infrastructure/database/migrate.js
node --env-file=.env apps/api/dist/server.js
uv run --locked --project apps/worker --extra model --env-file .env python -m campus_moderator.main
```

Run the API and worker in separate terminals. The API uses port 3000 and the worker probe uses 8081 by default. Start independent host worker processes with distinct `WORKER_HEALTH_PORT` values.

## Configuration

| Area        | Variables                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment  | `APP_ENV`, `LOG_LEVEL`, `API_HOST`, `API_PORT`, `WORKER_HEALTH_HOST`, `WORKER_HEALTH_PORT`                                                   |
| Access      | `JWT_SECRET`, `JWT_TTL_SECONDS`, `JWT_ISSUER`, `JWT_AUDIENCE`, `CORS_ORIGINS`, `AUTH_RATE_LIMIT_MAX`, `RATE_LIMIT_MAX`, `REQUEST_BODY_LIMIT` |
| Persistence | `DATABASE_URL`, `OUTBOX_INTERVAL_MS`, `OUTBOX_MAX_ATTEMPTS`, `OUTBOX_RETRY_BASE_MS`                                                          |
| Broker      | `AMQP_URL`, `CONSUMER_PREFETCH`, `AMQP_RETRY_LIMIT`, `AMQP_CONNECT_MS`, `AMQP_CONFIRM_MS`, `CONTRACTS_DIR`                                   |
| Inference   | `MODEL_NAME`, `MODEL_REVISION`, `MODEL_CACHE_DIR`, `MODEL_OFFLINE`, `TORCH_THREADS`, `WORKER_CLASSIFIER`                                     |
| Policy      | `POLICY_VERSION`, `REVIEW_THRESHOLD`, `BLOCK_THRESHOLD`, `LABEL_THRESHOLDS`                                                                  |

`LABEL_THRESHOLDS` is a JSON object such as `{"threat":{"review":0.20,"block":0.65}}`. All workers in one deployment should share policy settings. Update the policy version when thresholds change. `WORKER_CLASSIFIER=fake` requires `APP_ENV=test`.

## Tests

```sh
sh scripts/check.sh api
sh scripts/check.sh worker
sh scripts/compose-test.sh
```

Shared scripts serve both CI providers. Unit and contract checks use small fixtures. Container integration uses PostgreSQL and RabbitMQ, followed by HTTP end-to-end tests with a deterministic classifier. The script creates a unique Compose project and removes its disposable volumes by default. Run `KEEP_TEST_VOLUMES=1 sh scripts/compose-test.sh` to stop the stack and retain its data. GitLab's container job requires a runner with Docker-in-Docker support. The real-model evaluation job is manual in both CI systems.

Run the real-model HTTP suite in an isolated Compose project. The test container uses private service names and the built API test target.

```sh
docker compose -p campus-moderator-real up --build -d --wait --wait-timeout 420
docker compose -p campus-moderator-real -f docker-compose.yml -f docker-compose.test.yml \
  run --rm --build --no-deps -e TEST_MODEL=real tests npm run test:e2e
docker compose -p campus-moderator-real stop
```

Pick an unused project name. If the API port is occupied, set `API_PORT` when starting the stack. RabbitMQ's management port is also bound to loopback. Keep the named model volume between runs and set `MODEL_OFFLINE=1` after the initial download when testing cached startup.

To use disposable native services instead, export `TEST_DATABASE_URL` and `TEST_AMQP_URL` for the isolated stack. Run `npm run test:integration` before starting the API and worker because the integration suite retrieves messages from their queues. Start both apps as above with `APP_ENV=test`, `WORKER_CLASSIFIER=fake`, `AMQP_RETRY_LIMIT=2` for the worker and `RATE_LIMIT_MAX=1200` for the API. Set `TEST_API_URL` and run `npm run test:e2e`. For the real model, use `WORKER_CLASSIFIER=model` and `TEST_MODEL=real`. Scope tests to a database and vhost with no application traffic.

To run the model smoke separately, use the cache and configuration from `.env`.

```sh
RUN_REAL_MODEL=1 uv run --locked --project apps/worker --extra model --env-file .env \
  pytest -q apps/worker/tests -m model
```

## Read the code

1. Start at `apps/api/src/server.ts` for dependency wiring, then `app.ts` and the auth and moderation routes.
2. Follow `modules/moderations/service.ts` into `repository.ts`, the transaction helper, and `migrations/001_initial.sql`.
3. Read the outbox repository and processor, then the AMQP confirm publisher and topology. Compare the events with `contracts/schemas`.
4. Follow `apps/worker/src/campus_moderator/main.py` into the AMQP broker, processor, classifier, and policy modules.
5. Trace the outcome back through the API result handler and the PostgreSQL terminal transition. Read the integration tests for concurrency and recovery cases.
