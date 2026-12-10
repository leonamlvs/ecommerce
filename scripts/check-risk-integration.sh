#!/usr/bin/env bash
set -euo pipefail

ec="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fe="$(cd -- "${1:?Pass a built Fraud Engine checkout}" && pwd)"
scratch="$(mktemp -d)"
project="$(openssl rand -hex 6)"
fe_compose=(docker compose --env-file /dev/null -f "$fe/compose.yaml" -p "fe-risk-$project" --profile identity --profile messaging)
ec_compose=(docker compose --env-file /dev/null -f "$ec/compose.yaml" -p "ec-risk-$project")
pids=()
cleanup() {
  local result=$?
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" || true; done
  if [[ "$result" != 0 ]]; then
    "${fe_compose[@]}" logs --tail 50 rabbitmq >&2 || true
    for log in "$scratch"/*.log; do
      [[ -f "$log" ]] && tail -30 "$log" >&2
    done
  fi
  POSTGRES_PORT=57548 "${fe_compose[@]}" down --volumes || result=1
  POSTGRES_PORT=57549 "${ec_compose[@]}" down --volumes || result=1
  rm -f -- "$scratch"/{grants.json,callbacks.json,fe.log,fe-worker.log,ec-53001.log,ec-53003.log,ec-53004.log}
  rmdir -- "$scratch"
  exit "$result"
}
trap cleanup EXIT

export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
export RABBITMQ_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_DB_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_WEB_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_API_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_A_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_B_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SYNTHETIC_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_PORT=58185 RABBITMQ_PORT=57576
export FE_ADMIN_URL="postgresql://fraud_engine:${POSTGRES_PASSWORD}@127.0.0.1:57548/fraud_engine"
export FE_RUNTIME_URL="postgresql://fraud_engine_app:${POSTGRES_RUNTIME_PASSWORD}@127.0.0.1:57548/fraud_engine"
export EC_DATABASE_URL="postgresql://ecommerce:${POSTGRES_PASSWORD}@127.0.0.1:57549/ecommerce"
export RABBITMQ_URL="amqp://fraud_engine_worker:${RABBITMQ_PASSWORD}@127.0.0.1:57576/fraud_engine"
export SERVICE_AUTH_ISSUER="http://127.0.0.1:58185/realms/fraud-engine-local"
export SERVICE_AUTH_GRANTS_FILE="$scratch/grants.json" RISK_CALLBACK_TARGETS_FILE="$scratch/callbacks.json"
export FRAUD_TOKEN_URL="$SERVICE_AUTH_ISSUER/protocol/openid-connect/token"
export FRAUD_ENGINE_URL="http://127.0.0.1:53002" FRAUD_CLIENT_ID="fraud-engine-service-a" FRAUD_CLIENT_SECRET="$KEYCLOAK_SERVICE_A_SECRET"
export FRAUD_TENANT_ID="c7ed9a8c-d15e-45cd-9d31-cd539fe17401" FRAUD_INTEGRATION_ID="m2-risk-local"
export FRAUD_CALLBACK_KEY_ID="m2-risk-key" FRAUD_CALLBACK_SECRET="$(openssl rand -hex 32)"
export SYNTHETIC_WEBHOOK_SECRET="$(openssl rand -hex 32)"
export NODE_ENV=development HOST=127.0.0.1 PAYMENT_TRANSPORT=database

POSTGRES_PORT=57549 "${ec_compose[@]}" up -d --wait --wait-timeout 65 postgres
POSTGRES_PORT=57548 "${fe_compose[@]}" up -d --wait --wait-timeout 90 postgres rabbitmq
POSTGRES_PORT=57548 "${fe_compose[@]}" up -d --wait --wait-timeout 140 keycloak
(cd "$fe" && MIGRATION_DATABASE_URL="$FE_ADMIN_URL" npm run db:migrate)
(cd "$ec" && MIGRATION_DATABASE_URL="$EC_DATABASE_URL" npm run db:migrate)

node <<'NODE'
const assert = require("node:assert/strict");
const { writeFile } = require("node:fs/promises");
(async () => {
  const e = process.env;
  const response = await fetch(e.FRAUD_TOKEN_URL, { method: "POST", body: new URLSearchParams({
    grant_type: "client_credentials", client_id: e.FRAUD_CLIENT_ID, client_secret: e.FRAUD_CLIENT_SECRET,
    scope: "identity-audience assessments:read assessments:write",
  }) });
  assert.equal(response.status, 200);
  const token = (await response.json()).access_token;
  const subject = JSON.parse(Buffer.from(token.split(".")[1], "base64url")).sub;
  const integration = { tenantId: e.FRAUD_TENANT_ID, integrationId: e.FRAUD_INTEGRATION_ID };
  await writeFile(e.SERVICE_AUTH_GRANTS_FILE, JSON.stringify([{ ...integration, clientId: e.FRAUD_CLIENT_ID, subject }]), { mode: 0o600 });
  await writeFile(e.RISK_CALLBACK_TARGETS_FILE, JSON.stringify([{ ...integration, keyId: e.FRAUD_CALLBACK_KEY_ID, secret: e.FRAUD_CALLBACK_SECRET,
    endpoint: "http://127.0.0.1:53001/v1/webhooks/risk" }]), { mode: 0o600 });
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE

DATABASE_URL="$FE_RUNTIME_URL" PORT=53002 ASSESSMENT_TRANSPORT=rabbitmq node "$fe/apps/api/dist/main.js" > "$scratch/fe.log" 2>&1 &
pids+=("$!")
DATABASE_URL="$FE_RUNTIME_URL" ASSESSMENT_TRANSPORT=rabbitmq node "$fe/apps/api/dist/worker.js" > "$scratch/fe-worker.log" 2>&1 &
pids+=("$!")
for process in 53001:synthetic-device-01 53003:synthetic-device-blocked 53004:synthetic-device-unknown; do
  port="${process%%:*}"
  DATABASE_URL="$EC_DATABASE_URL" PORT="$port" PAYMENT_MODE=integrated FRAUD_SYNTHETIC_DEVICE_REF="${process#*:}"     node "$ec/apps/api/dist/main.js" > "$scratch/ec-$port.log" 2>&1 &
  pids+=("$!")
done
for port in 53001 53002 53003 53004; do
  curl -fsS --retry 10 --retry-connrefused --retry-delay 1 "http://127.0.0.1:$port/health/ready" >/dev/null
done

cd "$ec"
node <<'NODE'
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { setTimeout: pause } = require("node:timers/promises");
const { Client } = require("pg");
const ec = new Client({ connectionString: process.env.EC_DATABASE_URL });
const fe = new Client({ connectionString: process.env.FE_RUNTIME_URL });
async function json(url, headers, status, method = "GET", data) {
  const response = await fetch(url, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  assert.equal(response.status, status);
  return response.json();
}
async function checkout(port, auth, mixed = false) {
  const base = `http://127.0.0.1:${port}/v1`;
  const catalog = await json(base + "/catalog", {}, 200);
  const sku = catalog.items.find(item => item.available > 1).id;
  const headers = { Authorization: auth, "Content-Type": "application/json" };
  await json(base + "/cart/items/" + sku, headers, 200, "PUT", { quantity: 1 });
  const current = await json(base + "/cart/checkout-preview", headers, 200);
  const card = { method: "CARD", instrumentRef: "synthetic-card-1" };
  const pix = Math.floor(current.totalMinor / 2);
  const tender = mixed
    ? { payments: [{ method: "PIX", amountMinor: pix }, { ...card, amountMinor: current.totalMinor - pix }] }
    : { payment: card };
  const order = await json(base + "/orders", { ...headers, "Checkout-Quote": current.quote, "Idempotency-Key": randomUUID() }, 201, "POST", {
    cartId: current.cartId, shippingAddressId: "synthetic-address-1", ...tender,
  });
  assert.equal(order.status, "PENDING");
  return order.orderId;
}
const guest = () => "Bearer " + randomBytes(32).toString("base64url");
async function verify(id, expectedRisk, expectedOrder, paid) {
  let observed;
  for (let retry = 0; retry < 150; retry++) {
    const { rows: [row] } = await ec.query(`
      SELECT o.risk_state, o.state, link.assessment_id,
        (SELECT COUNT(*)::int FROM payment p WHERE p.order_id = o.id AND p.state = $2) AS matched,
        (SELECT COUNT(*)::int FROM payment p WHERE p.order_id = o.id) AS payments,
        (SELECT COUNT(*)::int FROM risk_callback_receipt receipt
          WHERE receipt.payload->>'externalOrderId' = o.id::text AND receipt.state IN ('APPLIED','IGNORED')) AS callbacks,
        (SELECT COUNT(*)::int FROM stock_movement movement WHERE movement.order_id = o.id AND movement.kind = 'CONSUME') AS captures
      FROM orders o JOIN risk_link link ON link.order_id = o.id
      WHERE o.id = $1
    `, [id, paid]);
    assert(row);
    observed = [row.risk_state, row.state, row.matched, row.callbacks].join("/");
    if (row.risk_state === expectedRisk && row.state === expectedOrder && row.callbacks === 1) {
      assert(row.payments > 0);
      assert.equal(row.matched, row.payments);
      assert.equal(row.captures, expectedOrder === "CONFIRMED" ? 1 : 0);
      assert(row.assessment_id);
      return row.assessment_id;
    }
    await pause(100);
  }
  throw new Error(`Order did not reach ${expectedRisk}/${expectedOrder}. Last risk/order/payment/receipts: ${observed}`);
}
(async () => {
  await Promise.all([ec.connect(), fe.connect()]);
  const person = guest();
  const first = await checkout(53001, person, true);
  const approved = await verify(first, "APPROVED", "CONFIRMED", "PAID");
  // Wait for each acceptance before submitting the next purchase for this customer.
  for (let index = 0; index < 3; index++)
    await verify(await checkout(53001, person), "APPROVED", "CONFIRMED", "PAID");
  const reviewed = await verify(await checkout(53001, person), "REVIEW", "PENDING", "PENDING");
  const declined = await verify(await checkout(53003, guest(), true), "DECLINED", "CANCELLED", "CANCELLED");
  const error = await verify(await checkout(53004, guest()), "ERROR", "PENDING", "PENDING");
  await fe.query("BEGIN");
  await fe.query("SELECT set_config('fraud.tenant_id',$1,true), set_config('fraud.integration_id',$2,true), set_config('fraud.session_id','00000000-0000-0000-0000-000000000000',true), set_config('fraud.generation','0',true)",
    [process.env.FRAUD_TENANT_ID, process.env.FRAUD_INTEGRATION_ID]);
  const { rows } = await fe.query(`SELECT assessment_id, status, decision FROM assessment_result
    WHERE assessment_id = ANY($1::uuid[])`, [[approved, reviewed, declined, error]]);
  assert.deepEqual(new Set(rows.map(row => row.decision ?? row.status)), new Set(["APPROVE", "REVIEW", "DECLINE", "ERROR"]));
  await fe.query("COMMIT");
  console.log("APPROVE, REVIEW, DECLINE and ERROR verified end to end with OAuth2, signed callbacks and two isolated PostgreSQL databases");
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => Promise.allSettled([ec.end(), fe.end()]));
NODE
