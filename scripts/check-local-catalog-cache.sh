#!/usr/bin/env bash
set -euo pipefail

project="catalog-cache-$(openssl rand -hex 8)"
compose=(docker compose --env-file /dev/null -p "$project" --profile cache)
export POSTGRES_PORT="${POSTGRES_PORT:-5541}"
export REDIS_PORT="${REDIS_PORT:-6379}"
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export REDIS_PASSWORD="$(openssl rand -hex 24)"
export CATALOG_CACHE_TEST_DATABASE_URL="postgresql://ecommerce:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT}/ecommerce"
export CATALOG_CACHE_TEST_REDIS_URL="redis://catalog:${REDIS_PASSWORD}@127.0.0.1:${REDIS_PORT}/0"

cleanup() {
  local result=$?
  if [[ "$result" != 0 ]]; then "${compose[@]}" logs --tail 30 redis >&2 || true; fi
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}

trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 60 postgres redis
MIGRATION_DATABASE_URL="$CATALOG_CACHE_TEST_DATABASE_URL" npm run db:migrate
npm run test:catalog-cache
