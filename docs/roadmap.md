# Roadmap

The MVP implements the owner-scoped job workflow and stores raw text for reproducibility. Future work with clear operational value includes:

- Add a retention policy with a scheduled deletion path covering jobs, outbox rows, dead letters, and backups.
- Build a replay tool that validates parked messages, records approvals, and confirms republish before removal.
- Collect a larger, independently annotated corpus with subgroup, dialect, quotation, and multilingual slices. Evaluate uncertainty and derive thresholds for each deployment.
- Add a human review and appeal workflow if Campus Moderator is adopted for consequential decisions.
- Add cluster-wide quotas and observability when a shared deployment requires them.
- Evaluate broker quorum sizing, database failover, backup restores, and load limits using a representative deployment.
