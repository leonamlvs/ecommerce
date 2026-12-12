#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
project="critical-coverage-$(openssl rand -hex 6)"
compose=(docker compose --env-file /dev/null -p "$project")
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PORT=31606
export MIGRATION_DATABASE_URL="postgresql://ecommerce:$POSTGRES_PASSWORD@127.0.0.1:$POSTGRES_PORT/ecommerce"
export STOREFRONT_TEST_DATABASE_URL="$MIGRATION_DATABASE_URL" IDEMPOTENCY_TEST_DATABASE_URL="$MIGRATION_DATABASE_URL"
cleanup() {
  local result=$?
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}
trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 65 postgres
npm run db:migrate
npx --no-install vitest run --no-file-parallelism --coverage.enabled \
  --coverage.reporter=text --coverage.reporter=json-summary --coverage.thresholds.perFile --coverage.thresholds.lines=80 --coverage.thresholds.branches=80 \
  --coverage.include=apps/api/src/persistence/idempotency.ts \
  --coverage.include=apps/api/src/storefront/checkout.ts \
  --coverage.include=apps/api/src/storefront/reservations.ts \
  --coverage.include=apps/api/src/payments/ledger.ts \
  apps/api/test/{idempotency,checkout,payments,risk}.integration.test.ts
