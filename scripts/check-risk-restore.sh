#!/usr/bin/env bash
set -euo pipefail
umask 077

project="${1:?Pass the disposable risk smoke project suffix}"
[[ "$project" =~ ^[0-9a-f]{12}$ ]]
target="risk-restore-$(openssl rand -hex 6)"
scratch="$(mktemp -d)"

cleanup() {
  local result=$?
  if [[ -n "${started:-}" ]]; then
    docker rm -f "$target" >/dev/null || result=1
  fi
  rm -f -- "$scratch"/{ecommerce,fraud_engine,keycloak}.{dump,source,restored}
  rmdir -- "$scratch"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

source_container() {
  local container
  container="$(docker ps -q --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2")"
  [[ "$container" =~ ^[0-9a-f]{12,64}$ ]]
  printf '%s\n' "$container"
}

fingerprint() {
  local container="$1" user="$2" database="$3"
  shift 3
  local table
  for table in "$@"; do
    docker exec "$container" psql -XqAt -v ON_ERROR_STOP=1 -U "$user" -d "$database" \
      -c "SELECT to_jsonb(record)::text FROM public.$table AS record ORDER BY 1" | sha256sum
  done
}

backup() {
  local container="$1" database="$2"
  shift 2
  docker exec "$container" pg_dump -Fc -U "$database" -d "$database" > "$scratch/$database.dump"
  fingerprint "$container" "$database" "$database" "$@" > "$scratch/$database.source"
}

restore() {
  local database="$1"
  shift
  docker exec -i "$target" pg_restore --exit-on-error --single-transaction -U postgres -d "$database" \
    < "$scratch/$database.dump"
  fingerprint "$target" postgres "$database" "$@" > "$scratch/$database.restored"
  cmp -s "$scratch/$database.source" "$scratch/$database.restored" ||
    { echo "Restored data differs for $database" >&2; return 1; }
}

ec="$(source_container "ec-risk-$project" postgres)"
fe="$(source_container "fe-risk-$project" postgres)"
identity="$(source_container "fe-risk-$project" keycloak-db)"
commerce_tables=(orders payment financial_operation financial_fact stock_movement risk_callback_receipt outbox_delivery kafka_event_inbox sales_projection_record sales_daily)
risk_tables=(assessment_policy_revision assessment_policy_active assessment_acceptance assessment_result assessment_execution assessment_tenant_load inbox outbox_delivery)
identity_tables=(realm client user_entity)

snapshot_started=$SECONDS
backup "$ec" ecommerce "${commerce_tables[@]}"
backup "$fe" fraud_engine "${risk_tables[@]}"
backup "$identity" keycloak "${identity_tables[@]}"
recovery_point_age=$((SECONDS - snapshot_started))
(( recovery_point_age <= 86400 ))

export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
docker run -d --name "$target" --network none --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_PASSWORD postgres:17.12-bookworm@sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7 >/dev/null
started=1
for (( attempt = 1; attempt <= 45; attempt++ )); do
  if docker exec "$target" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  if (( attempt == 45 )); then echo 'Restore server did not become ready.' >&2; exit 1; fi
  sleep 1
done

restore_started=$SECONDS
docker exec -i "$target" psql -Xq -v ON_ERROR_STOP=1 -U postgres <<'SQL'
CREATE ROLE ecommerce NOLOGIN;
CREATE ROLE ecommerce_sales NOLOGIN;
CREATE ROLE fraud_engine NOLOGIN BYPASSRLS;
CREATE ROLE fraud_engine_app NOLOGIN;
CREATE ROLE fraud_engine_kafka NOLOGIN;
CREATE ROLE keycloak NOLOGIN;
CREATE DATABASE ecommerce OWNER ecommerce;
CREATE DATABASE fraud_engine OWNER fraud_engine;
CREATE DATABASE keycloak OWNER keycloak;
SQL
restore ecommerce "${commerce_tables[@]}"
restore fraud_engine "${risk_tables[@]}"
restore keycloak "${identity_tables[@]}"

commerce="$(docker exec "$target" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d ecommerce -c "
  SELECT (SELECT count(*) FROM orders WHERE state = 'CONFIRMED') = 1
     AND (SELECT count(*) FROM payment WHERE state = 'PAID') = 2
     AND (SELECT count(*) FROM sales_daily WHERE confirmed_count = 1 AND paid_minor = gross_minor AND gross_minor > 0) = 1
     AND NOT has_table_privilege('ecommerce_sales', 'public.orders', 'SELECT')")"
[[ "$commerce" == t ]]
risk="$(docker exec "$target" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d fraud_engine -c "
  SELECT (SELECT count(*) FROM assessment_result WHERE decision = 'APPROVE') = 1
     AND NOT EXISTS (SELECT FROM assessment_tenant_load WHERE pending <> 0 OR running <> 0)
     AND NOT (SELECT rolbypassrls FROM pg_roles WHERE rolname = 'fraud_engine_app')")"
[[ "$risk" == t ]]

restore_duration=$((SECONDS - restore_started))
(( restore_duration <= 1800 ))
printf 'Restore verified for commerce, fraud and identity. Recovery point age %ss. RTO after PostgreSQL readiness %ss.\n' \
  "$recovery_point_age" "$restore_duration"
