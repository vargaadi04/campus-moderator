#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

project="campus-moderator-test-$(date +%s)-$$"
compose() {
  docker compose -p "$project" -f docker-compose.yml -f docker-compose.test.yml "$@"
}
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose logs --no-color api worker postgres rabbitmq migrate || true
  fi
  if [ "${KEEP_TEST_VOLUMES:-0}" = 1 ]; then
    compose stop
  else
    compose down --volumes --remove-orphans
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

compose config --quiet
compose build postgres rabbitmq migrate worker tests
compose up -d --wait --wait-timeout 120 postgres rabbitmq
compose run --rm --no-deps migrate
compose run --rm --no-deps tests npm run test:integration
compose up -d --wait --wait-timeout 120 api worker
compose run --rm --no-deps tests npm run test:e2e
