#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

case "${1:-}" in
  api)
    npm ci --no-fund --no-audit
    npm run typecheck
    npm run lint
    npm run format:check
    npm run build
    npm run test:coverage
    npm audit --omit=dev --audit-level=moderate
    ;;
  worker)
    uv sync --locked --project apps/worker
    uv run --locked --project apps/worker ruff check apps/worker/src apps/worker/tests benchmarks/inference.py evaluation/scripts
    uv run --locked --project apps/worker ruff format --check apps/worker/src apps/worker/tests benchmarks/inference.py evaluation/scripts
    uv run --locked --project apps/worker mypy --config-file apps/worker/pyproject.toml apps/worker/src
    uv run --locked --project apps/worker pytest -q apps/worker/tests -m 'not model' \
      --cov=campus_moderator --cov-report=term-missing --cov-report=xml:apps/worker/coverage.xml
    requirements_file=$(mktemp)
    trap 'rm -f "$requirements_file"' EXIT
    # PyPI advisories index the upstream torch version without the CPU wheel's local tag.
    requirements=$(uv export --no-dev --no-emit-project --no-hashes --extra model \
      --locked --project apps/worker --quiet)
    printf '%s\n' "$requirements" | sed -E 's/^(torch==[0-9.]+)\+cpu/\1/' > "$requirements_file"
    uv run --locked --project apps/worker pip-audit --disable-pip --no-deps -r "$requirements_file"
    ;;
  *)
    echo "Usage: sh scripts/check.sh api|worker" >&2
    exit 2
    ;;
esac
