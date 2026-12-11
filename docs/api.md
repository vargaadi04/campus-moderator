# API reference

The local base URL is `http://localhost:3000`. Use `Content-Type: application/json` for JSON POST requests and `Authorization: Bearer <accessToken>` on moderation endpoints. Swagger serves the machine-readable specification at `/docs/json`.

| Method and path               | Behavior                                                                                                                                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/auth/register`  | Takes `email` and `password`. Trims and lowercases email. Returns 201 with `id`, `email` and `createdAt`. Returns 409 for a duplicate account. The registration password length range is 12–128 characters. |
| `POST /api/v1/auth/login`     | Returns `accessToken`, `tokenType` and `expiresIn` in seconds. Invalid credentials yield 401.                                                                                                               |
| `POST /api/v1/moderations`    | Takes `text`. Returns 202 with `id`, `status: PENDING`, and `createdAt`, plus a `Location` header for the new job.                                                                                          |
| `GET /api/v1/moderations/:id` | Returns an owned job. Missing and other users' IDs both yield 404.                                                                                                                                          |
| `GET /api/v1/moderations`     | Lists an owner's jobs newest-first with `limit` (1–100, default 20), optional `status`, and optional `cursor`.                                                                                              |
| `GET /health`                 | Reports process liveness.                                                                                                                                                                                   |
| `GET /ready`                  | Reports migration and broker connectivity readiness. Returns 503 until ready.                                                                                                                               |

For a second page, copy `nextCursor` into `cursor` and keep the same filter. An absent next page is indicated by `nextCursor: null`. A status filter applies to the status observed during each request. Job state may change between pages.

A job always includes `id`, `status`, `text`, `createdAt`, `completedAt`, `result`, and `failure`. Pending jobs have null terminal fields. Completed jobs have decision, six label-score pairs, model name and revision, policy version, successful processing attempt, and processing time in milliseconds. Failed jobs have a completion timestamp and a failure object with `code` and `attempt`. The failure codes are `TEXT_TOO_LONG`, `INFERENCE_REJECTED`, and `INFERENCE_RETRIES_EXHAUSTED`.

Text can contain 1–2,000 Unicode code points and must contain a non-whitespace character. NUL and malformed Unicode are rejected. The default HTTP body limit is 32 KiB. If a valid submission tokenizes beyond 512 tokens, the worker records a failure after acceptance. An API 202 reports a durable submission, with completion delivered asynchronously.

Application errors use a consistent envelope. The API generates the request ID and includes it in the `X-Correlation-ID` response header.

```json
{
  "error": {
    "code": "JOB_NOT_FOUND",
    "message": "Moderation job not found",
    "requestId": "00000000-0000-4000-8000-000000000001"
  }
}
```

| HTTP status | Typical reasons                                                   |
| ----------- | ----------------------------------------------------------------- |
| 400         | Invalid JSON, body or query schema, cursor, or text               |
| 401         | Invalid credentials or missing, invalid or expired JWT            |
| 404         | Unknown route or no job owned by the authenticated user at the ID |
| 409         | Duplicate email                                                   |
| 413         | Request exceeds the configured body limit                         |
| 415         | Unsupported content type                                          |
| 429         | Rate limit reached. The response includes `Retry-After`.          |
| 500 / 503   | Sanitized application failure or known dependency outage          |

A correlation ID starting at POST propagates to the outbox and worker outcome. Each subsequent GET has its own HTTP request ID.

During a PostgreSQL outage, known connection failures return HTTP 503 with `DATABASE_UNAVAILABLE`. During a RabbitMQ outage, the API can still accept submissions when PostgreSQL is available. The outbox holds those jobs until the broker reconnects.
