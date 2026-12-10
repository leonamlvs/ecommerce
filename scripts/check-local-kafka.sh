#!/usr/bin/env bash
set -euo pipefail

project="ecommerce-kafka-check-$(openssl rand -hex 8)"
compose=(docker compose --env-file /dev/null -p "$project" --profile events)
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PORT="${POSTGRES_PORT:-5541}"
export KAFKA_PORT="${KAFKA_PORT:-59092}"
export KAFKA_BROKERS="127.0.0.1:$KAFKA_PORT"
export MIGRATION_DATABASE_URL="postgresql://ecommerce:$POSTGRES_PASSWORD@127.0.0.1:$POSTGRES_PORT/ecommerce"

cleanup() {
  result=$?
  "${compose[@]}" down --volumes || result=1
  exit "$result"
}
trap cleanup EXIT
"${compose[@]}" up -d --wait --wait-timeout 100 postgres kafka
npm run db:migrate
export KAFKA_DATABASE_URL="$MIGRATION_DATABASE_URL"
export KAFKA_RUNTIME_TEST_URL="$MIGRATION_DATABASE_URL"

for topic in ec.orders.v1 ec.payments.v1; do
  "${compose[@]}" exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:29092 \
    --create --if-not-exists --topic "$topic" --replication-factor 1 --partitions 3
done
npm run test:kafka
