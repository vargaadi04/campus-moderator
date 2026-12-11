FROM ghcr.io/astral-sh/uv:0.11.26 AS uv

FROM python:3.13-slim-trixie AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_PROJECT_ENVIRONMENT=/opt/venv UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /app
COPY apps/worker/pyproject.toml apps/worker/uv.lock ./
ARG MODEL_DEPENDENCIES=1
RUN if [ "$MODEL_DEPENDENCIES" = 1 ]; then set -- --extra model; else set --; fi     && uv sync --locked --no-dev --no-install-project "$@"
COPY apps/worker/src src
RUN if [ "$MODEL_DEPENDENCIES" = 1 ]; then set -- --extra model; else set --; fi     && uv sync --locked --no-dev --no-editable "$@"

RUN install -d -o 10001 -g 10001 /model-cache

FROM cgr.dev/chainguard/wolfi-base:latest
RUN apk add --no-cache python-3.13 libstdc++
WORKDIR /app
ENV PYTHONPATH=/app/site-packages PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    CONTRACTS_DIR=/app/contracts MODEL_CACHE_DIR=/model-cache/hub HF_HOME=/model-cache \
    HF_HUB_DISABLE_TELEMETRY=1
COPY --from=build /opt/venv/lib/python3.13/site-packages /app/site-packages
COPY --from=build --chown=10001:10001 /model-cache /model-cache
COPY contracts contracts
USER 10001:10001
EXPOSE 8081
HEALTHCHECK --interval=10s --timeout=5s \
  CMD ["python3.13", "-c", "from urllib.request import urlopen; urlopen('http://127.0.0.1:8081/health', timeout=3).close()"]
ENTRYPOINT []
CMD ["python3.13", "-m", "campus_moderator.main"]
