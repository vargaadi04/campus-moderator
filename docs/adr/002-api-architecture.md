# ADR 002 · API layering

**Context.** HTTP validation, authentication logic, and SQL concurrency use different boundaries.

**Alternatives.** Put queries directly in Fastify handlers or adopt a framework with a dependency injection container and an ORM.

**Decision.** Compose Fastify routes, application services, and parameterized PostgreSQL repositories explicitly in `server.ts`.

**Tradeoffs and consequences.** Services can use test repositories and the SQL remains visible. The code maintains small interfaces and response mapping by hand.
