#!/usr/bin/env bash
set -euo pipefail

product="$(node -p 'require("./package.json").name')"
project="identity-check-$product-$(openssl rand -hex 8)"
compose=(docker compose --env-file /dev/null -p "$project" --profile identity)

export KEYCLOAK_DB_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_OPERATOR_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_OPERATOR_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_OPERATOR_REDIRECT_URI="http://127.0.0.1:53101/admin/auth/callback"
export KEYCLOAK_OPERATOR_RETURN_URI="http://127.0.0.1:53101/admin/"
export KEYCLOAK_WEB_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_API_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_A_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_B_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_DEMO_ADMIN_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SYNTHETIC_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export DEMO_RESET_TEST_DATABASE_URL="postgresql://ecommerce:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5541}/ecommerce"

cleanup() {
  result=$?
  if [[ -n "${operator_pid:-}" ]]; then
    kill -TERM "$operator_pid" 2>/dev/null || true
    wait "$operator_pid" || true
  fi
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}

trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 140 keycloak postgres
npm run test:identity
npm run test:service-auth
MIGRATION_DATABASE_URL="$DEMO_RESET_TEST_DATABASE_URL" npm run db:migrate
npm run test:demo-reset

export ADMIN_PUBLIC_ORIGIN="http://127.0.0.1:53101"
export ADMIN_OIDC_ISSUER="http://127.0.0.1:${KEYCLOAK_PORT:-8181}/realms/ecommerce-local"
DATABASE_URL="$DEMO_RESET_TEST_DATABASE_URL" NODE_ENV=development PAYMENT_MODE=standalone \
  SYNTHETIC_WEBHOOK_SECRET="$(openssl rand -hex 32)" PORT=53101 HOST=127.0.0.1 node apps/api/dist/main.js &
operator_pid=$!
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "$ADMIN_PUBLIC_ORIGIN/health/ready" >/dev/null
node --test scripts/store-admin-smoke.mjs
