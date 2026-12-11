# ADR 001 · Monorepo

**Context.** The TypeScript API and Python worker have separate runtimes and releases but depend on an identical wire contract.

**Alternatives.** Separate repositories could ship independent versions through a contract registry. A single service could remove the cross-runtime contract and lockstep testing.

**Decision.** Keep separate npm and uv environments and container images in one repository. Share JSON Schemas, topology values and examples.

**Tradeoffs and consequences.** Changes can update both validators together. CI must handle two toolchains. Independent deployments still require backward-compatible changes or a versioned rollout.
