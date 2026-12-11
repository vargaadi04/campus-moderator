# Security and data handling

The API uses standard-library scrypt with `N=32768, r=8, p=3`, random 16-byte salts, and timing-safe key comparison. Login performs a comparable derivation for unknown accounts. Public registration returns a conflict for an already-used email, so the endpoint can still disclose account existence. The API verifies HS256 signatures, issuer, audience, required claims and expiration. User IDs come from verified subjects. Every history and job read includes the owner in SQL. Fastify applies request validation, size limits, secure HTTP headers, an IP rate limit, and an exact CORS allowlist when configured.

Every API request receives a generated correlation ID. Logs use route templates and selected metadata. The worker reports generic error codes and never includes input text or exception details in inference failures. Credentials go in environment variables or injected secrets. Both applications reject bundled development credentials in production. Run Compose on a local machine with its loopback bindings and development credentials.

Before shared deployment, use TLS for public traffic and protected PostgreSQL and AMQP connections. Issue dedicated roles and broker credentials. Lock down the management UI and Swagger where appropriate. Apply an edge rate limit across replicas and configure trusted proxy addresses deliberately. The process-local limit alone cannot provide global quotas or defend against distributed abuse. JWTs remain valid until expiration, with no central revocation in the MVP.

PostgreSQL stores submitted text in the job and repeats it in the outbox payload. Request, retry and dead-letter queues can also hold it. Backups and broker snapshots may preserve additional copies. Choose retention periods, limit secondary copies and encrypt disks and backups. Run scoped removal once the retention window closes. Individual user deletion in PostgreSQL cascades across jobs, results and outbox, while broker entries and backups need their own controls. Deletion in the MVP is an operator procedure. Protect diagnostic access and avoid submitting personal or confidential data to a portfolio instance.

The worker runs a pinned model revision with safetensors weights and disables Hugging Face remote model code. Treat dependencies, base images, and model releases as supply-chain inputs. Scan and update the locks and rebuild images on an ongoing basis.

## Runtime image verification

The API runtime uses Alpine and excludes the global npm and Yarn tools. The worker uses Wolfi's glibc-based Python 3.13 runtime with only its locked Python dependencies and no runtime pip installation. PostgreSQL retains the upstream initialization scripts and uses Alpine `su-exec` to drop privileges. The RabbitMQ image upgrades its Ubuntu runtime packages at build time. The app containers run as non-root users and Compose publishes the API and management ports on loopback.

On 2026-12-10, local Trivy 0.77.0 scans of the final API, worker, PostgreSQL and RabbitMQ images reported zero high or critical findings. npm audit and pip-audit separately reported zero known findings for the checked dependency sets. The scan reflects the advisory data available on that date and covers the runtime images. [Runtime scanner documentation](https://trivy.dev/docs/latest/guide/scanner/vulnerability/) · [Engineering review](review-report.md)
