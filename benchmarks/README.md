# Campus Moderator benchmarks

## Docker Desktop on Apple Silicon

The final stack ran on Linux arm64 with Docker Engine 29.10.1 and Compose 5.8.1. The host had 16 GiB RAM. Docker exposed 10 logical CPUs and 7.75 GiB RAM. The worker used Python 3.13.18, PyTorch 2.15.0+cpu, Transformers 5.27.0, and a two-thread PyTorch setting. PostgreSQL was 18.7 and RabbitMQ was 4.2.9.

The initial clean Docker project loaded the model from an empty cache in 22.687 s including the network download. The final image loaded from its populated cache in 3.843 s with networking disabled for model loads. A separate serial inference run used four inputs of 9, 20, 82 and 156 tokens, 10 warmups and 120 timed classifications.

| Single-worker inference |     Mean |      p50 |       p95 |       p99 | Texts/s |
| ----------------------- | -------: | -------: | --------: | --------: | ------: |
| Warm, cached model      | 74.40 ms | 70.97 ms | 113.99 ms | 130.75 ms |   13.44 |

Each full-stack scenario used 120 measured jobs, eight warmups, a 100 ms outbox poll interval and 120 ms client polling. Latency cells below show p50 / p95 / p99 in milliseconds. Each condition ran once.

| Stage                           | 1 worker × 1 outstanding | 1 worker × 8 outstanding | 2 workers × 8 outstanding |
| ------------------------------- | -----------------------: | -----------------------: | ------------------------: |
| HTTP submission                 |       1.96 / 3.31 / 3.84 |     3.62 / 10.53 / 16.88 |       4.88 / 9.19 / 13.30 |
| HTTP status read                |       1.89 / 3.22 / 4.71 |       2.48 / 4.78 / 8.29 |       2.98 / 5.44 / 18.00 |
| Job lifetime from DB timestamps |          118 / 214 / 228 |          606 / 708 / 750 |           589 / 810 / 878 |
| Publish-to-worker dispatch      |               2 / 6 / 20 |          462 / 576 / 630 |           367 / 555 / 618 |
| Worker inference                |           72 / 116 / 126 |           77 / 132 / 171 |           152 / 239 / 320 |
| Client-observed completion      | 128.38 / 251.45 / 252.19 | 627.53 / 756.41 / 880.41 |  628.98 / 898.11 / 905.28 |
| Completed jobs/s                |                     5.44 |                    11.48 |                     11.68 |

The dispatch interval starts immediately before the confirmed publish and ends when the worker begins handling the delivery. It is an approximation that combines transport, queue residence, prefetch buffering and worker scheduling. The DB timestamp interval approximates the server-side lifetime. Client-observed completion also includes polling delay.

| Condition                 | Docker stats snapshots | Stack peak memory | Largest worker peak memory | Stack peak sampled CPU |
| ------------------------- | ---------------------: | ----------------: | -------------------------: | ---------------------: |
| 1 worker × 1 outstanding  |                     12 |        670.32 MiB |                 420.90 MiB |                282.72% |
| 1 worker × 8 outstanding  |                      6 |        782.43 MiB |                 420.80 MiB |                569.60% |
| 2 workers × 8 outstanding |                      6 |       1044.08 MiB |                 419.30 MiB |                684.96% |

CPU and memory are peaks among `docker stats --no-stream` samples of the API, worker, PostgreSQL and RabbitMQ containers. Docker CPU percentages use 100% as one CPU's capacity. The reported memory is sampled container memory, with no claim about transient peaks or the host's total use. Both worker replicas processed 64 jobs including warmups. At eight outstanding requests, the extra worker shortened median dispatch by 95 ms and raised observed p95 completion from 756 ms to 898 ms. Throughput differed by 0.20 jobs/s. These short trials confirm independent replicas and show a latency tradeoff under local contention. [Measured Docker results](docker-arm64.json)

## Reproduce the Docker measurements

Use an isolated, ready test stack. The client creates a test account and retains its jobs. Set the API rate limit and outbox interval before starting the stack. The `--compose-project` option reads only the named project's API and worker logs and correlates confirmed publishes with the benchmark's completed jobs.

```sh
RATE_LIMIT_MAX=5000 OUTBOX_INTERVAL_MS=100 docker compose -p campus-moderator-bench up --build -d --wait --wait-timeout 420
docker compose -p campus-moderator-bench exec -T -e MODEL_OFFLINE=1 worker \
  python3.13 - --samples 120 --warmup 10 < benchmarks/inference.py
node benchmarks/end-to-end.mjs --samples 120 --concurrency 1 --workers 1 --poll-ms 120 --compose-project campus-moderator-bench
node benchmarks/end-to-end.mjs --samples 120 --concurrency 8 --workers 1 --poll-ms 120 --compose-project campus-moderator-bench
RATE_LIMIT_MAX=5000 OUTBOX_INTERVAL_MS=100 docker compose -p campus-moderator-bench up -d --wait --scale worker=2
node benchmarks/end-to-end.mjs --samples 120 --concurrency 8 --workers 2 --poll-ms 120 --compose-project campus-moderator-bench
docker compose -p campus-moderator-bench stop
```

Run eight warmup jobs before each timed client trial using `--samples 8 --concurrency 4`. While the client is running, sample `docker stats --no-stream` with the IDs from `docker compose -p campus-moderator-bench ps -q api postgres rabbitmq worker`.

## Earlier native CPU inference

Measured on macOS 26.7.3, Apple silicon arm64 with 10 available logical CPUs, Python 3.13.15, PyTorch 2.15.0, Transformers 5.27.0, and 2 PyTorch threads. The local model cache was used offline. Four fixed texts span 9, 20, 82 and 156 tokens. Ten warmups precede 100 synchronous CPU classifications. End-to-end tokenization, model execution and score extraction are included.

| Metric                      |   Measurement |
| --------------------------- | ------------: |
| Model load from local cache |       1.325 s |
| Mean                        |      21.29 ms |
| p50                         |      15.72 ms |
| p95                         |      34.04 ms |
| p99                         |      34.93 ms |
| Inference throughput        | 46.97 texts/s |

The model load figure includes importing the model runtime and initializing the classifier. It excludes the first network download. [Raw inference measurements](inference-local.json)

## Earlier native HTTP to persisted result

Measured with native Fastify, PostgreSQL 18.6, RabbitMQ 4.2.9 and real Python workers on the same host. Each run submitted 80 jobs with up to 10 outstanding, a 100 ms outbox poll interval and status reads every 200 ms. All workers used two PyTorch threads and the same model cache and coverage instrumentation. Each process loaded its own model into memory.

| Workers | Submission p50 | Submission p95 | Completion p50 | Completion p95 | Completed jobs/s |
| ------- | -------------: | -------------: | -------------: | -------------: | ---------------: |
| 1       |        3.19 ms |       12.56 ms |      211.90 ms |      418.11 ms |            34.93 |
| 3       |        2.63 ms |       11.94 ms |      208.19 ms |      411.72 ms |            38.62 |

Completion time includes HTTP polling, which can add up to roughly one poll interval. These are single runs with a closed-loop client. The roughly 11% throughput difference reflects this host, shared CPU, instrumentation and poll settings. Additional workers can overlap inference at the cost of more model memory and CPU contention. The results omit p99 because each run has fewer than 100 samples. [One-worker results](end-to-end-1-worker.json) · [Three-worker results](end-to-end-3-workers.json)

## Reproduce the native benchmarks

Run inference from the root using the pinned environment and the settings in `.env`. To measure cached loading, populate the model cache first and set `MODEL_OFFLINE=1`.

```sh
uv run --locked --project apps/worker --extra model --env-file .env \
  python benchmarks/inference.py --samples 100 --warmup 10
```

With a disposable real-model stack, set the API's `RATE_LIMIT_MAX` to at least 1500 for the benchmark and set `OUTBOX_INTERVAL_MS=100` to reproduce the local scheduling interval. Wait until the expected workers are ready before each run. The script creates an account and retains its jobs in that stack.

```sh
node benchmarks/end-to-end.mjs --samples 80 --concurrency 10 --workers 1 --poll-ms 200
docker compose up -d --scale worker=3
node benchmarks/end-to-end.mjs --samples 80 --concurrency 10 --workers 3 --poll-ms 200
```

Use `--url` for a non-default host and `--output` to save a JSON result. The supplied worker count is scenario metadata, so set it to the number actually running.
