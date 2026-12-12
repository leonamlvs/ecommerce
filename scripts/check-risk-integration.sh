#!/usr/bin/env bash
set -euo pipefail

ec="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
fe="$(cd -- "${1:?Pass a built Fraud Engine checkout}" && pwd)"
mode="${2:-test}"
case "$mode" in
  test|trace) export KEYCLOAK_OPERATOR_PASSWORD="$(openssl rand -hex 24)" ;;
  serve) : "${KEYCLOAK_OPERATOR_PASSWORD:?Set a disposable local analyst password}" ;;
  *) echo 'Expected test, trace or serve' >&2; exit 2 ;;
esac
project="$(openssl rand -hex 6)"
fe_compose=(docker compose --env-file /dev/null -f "$fe/compose.yaml" -p "fe-risk-$project" --profile identity --profile messaging)
ec_compose=(docker compose --env-file /dev/null -f "$ec/compose.yaml" -p "ec-risk-$project" --profile cache)
if [[ "$mode" == trace ]]; then
  ec_compose+=(--profile events)
  export KAFKA_PORT=31992 KAFKA_BROKERS=127.0.0.1:31992
  export OTEL_TRACES_EXPORTER=otlp
  export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:-http://127.0.0.1:14318/v1/traces}"
  if [[ ! "$OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" =~ ^http://127\.0\.0\.1:[0-9]{1,5}/v1/traces$ ]]; then
    echo 'The trace check requires a private loopback OTLP endpoint.' >&2
    exit 2
  fi
fi
export RISK_SMOKE_MODE="$mode"
pids=()
image_containers=()
if [[ -n "${RELEASE_ECOMMERCE_IMAGE:-}${RELEASE_FRAUD_IMAGE:-}" ]]; then
  for ref in "${RELEASE_ECOMMERCE_IMAGE:-}" "${RELEASE_FRAUD_IMAGE:-}"; do
    if [[ ! "$ref" =~ ^127\.0\.0\.1:[0-9]{1,5}/[a-z-]+@sha256:[0-9a-f]{64}$ ]]; then
      echo 'Release smoke requires both product digests from the disposable loopback registry.' >&2
      exit 2
    fi
  done
fi
scratch="$(mktemp -d)"

run_product() {
  local product="$1" role="$2"
  shift 2
  local checkout="$ec" image="${RELEASE_ECOMMERCE_IMAGE:-}"
  if [[ "$product" == fe ]]; then checkout="$fe"; image="${RELEASE_FRAUD_IMAGE:-}"; fi
  if [[ -z "$image" ]]; then
    cd "$checkout"
    exec "$@"
  fi

  local -a args=(--rm --name "risk-$project-$role" --network "container:$image_network" --user "$(id -u):$(id -g)"
    --mount "type=bind,src=$scratch,dst=$scratch,readonly")
  local key
  for key in DATABASE_URL MIGRATION_DATABASE_URL HOST PORT NODE_ENV PAYMENT_MODE PAYMENT_TRANSPORT \
    SYNTHETIC_WEBHOOK_SECRET SERVICE_AUTH_ISSUER SERVICE_AUTH_GRANTS_FILE ASSESSMENT_TRANSPORT RABBITMQ_URL \
    FRAUD_ENGINE_URL FRAUD_TOKEN_URL FRAUD_CLIENT_ID FRAUD_CLIENT_SECRET FRAUD_TENANT_ID FRAUD_INTEGRATION_ID \
    FRAUD_CALLBACK_KEY_ID FRAUD_CALLBACK_SECRET FRAUD_SYNTHETIC_DEVICE_REF RISK_CALLBACK_TARGETS_FILE \
    KEYCLOAK_API_CLIENT_SECRET KEYCLOAK_OPERATOR_CLIENT_SECRET ADMIN_REVIEW_GRANTS_FILE ADMIN_PUBLIC_ORIGIN ADMIN_OIDC_ISSUER \
    KEYCLOAK_OPERATOR_REDIRECT_URI KEYCLOAK_OPERATOR_RETURN_URI CATALOG_REDIS_URL STOREFRONT_API_URL NEXT_TELEMETRY_DISABLED \
    OTEL_TRACES_EXPORTER OTEL_EXPORTER_OTLP_TRACES_ENDPOINT; do
    if [[ -v "$key" ]]; then args+=(-e "$key"); fi
  done
  exec docker run "${args[@]}" "$image" "$@"
}
cleanup() {
  local result=$?
  for container in "${image_containers[@]}"; do docker stop -t 3 "$container" >/dev/null 2>&1 || true; done
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" || true; done
  if [[ -n "${image_network:-}" ]]; then docker rm -f "$image_network" >/dev/null || result=1; fi
  if [[ "$result" != 0 && "$result" != 130 && "$result" != 143 ]]; then
    "${fe_compose[@]}" logs --tail 50 rabbitmq >&2 || true
    for log in "$scratch"/*.log; do
      [[ -f "$log" ]] && tail -30 "$log" >&2
    done
  fi
  "${fe_compose[@]}" down --volumes || result=1
  "${ec_compose[@]}" down --volumes || result=1
  rm -f -- "$scratch"/{grants.json,review-grants.json,callbacks.json,fe.log,fe-worker.log,ec-53001.log,ec-53003.log,ec-53004.log,storefront.log,relay.log,standalone-ec.log,standalone-fe.log}
  rmdir -- "$scratch"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_RUNTIME_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PORT=0
export RABBITMQ_PASSWORD="$(openssl rand -hex 24)"
export REDIS_PASSWORD="$(openssl rand -hex 24)" REDIS_PORT=0
export KEYCLOAK_DB_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_OPERATOR_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SECOND_OPERATOR_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_POLICY_AUTHOR_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_POLICY_APPROVER_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_POLICY_PUBLISHER_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_OPERATOR_REDIRECT_URI="http://127.0.0.1:53002/admin/auth/callback"
export KEYCLOAK_OPERATOR_RETURN_URI="http://127.0.0.1:53002/admin/"
export ADMIN_REVIEW_GRANTS_FILE="$scratch/review-grants.json"
export KEYCLOAK_WEB_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_API_CLIENT_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_A_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SERVICE_B_SECRET="$(openssl rand -hex 24)"
export KEYCLOAK_SYNTHETIC_PASSWORD="$(openssl rand -hex 24)"
export KEYCLOAK_PORT=31609 RABBITMQ_PORT=0
export SERVICE_AUTH_ISSUER="http://127.0.0.1:$KEYCLOAK_PORT/realms/fraud-engine-local"
export SERVICE_AUTH_GRANTS_FILE="$scratch/grants.json" RISK_CALLBACK_TARGETS_FILE="$scratch/callbacks.json"
export FRAUD_TOKEN_URL="$SERVICE_AUTH_ISSUER/protocol/openid-connect/token"
export FRAUD_ENGINE_URL="http://127.0.0.1:53002" FRAUD_CLIENT_ID="fraud-engine-service-a" FRAUD_CLIENT_SECRET="$KEYCLOAK_SERVICE_A_SECRET"
export FRAUD_TENANT_ID="c7ed9a8c-d15e-45cd-9d31-cd539fe17401" FRAUD_INTEGRATION_ID="m2-risk-local"
export FRAUD_CALLBACK_KEY_ID="m2-risk-key" FRAUD_CALLBACK_SECRET="$(openssl rand -hex 32)"
export SYNTHETIC_WEBHOOK_SECRET="$(openssl rand -hex 32)"
export NODE_ENV=development HOST=127.0.0.1 PAYMENT_TRANSPORT=database

published_address() {
  local service="$1" port="$2" address
  shift 2
  address="$("$@" port "$service" "$port")" || return 1
  if [[ ! "$address" =~ ^127\.0\.0\.1:[1-9][0-9]*$ ]]; then
    echo "Expected a published loopback address for disposable $service." >&2
    return 1
  fi
  printf '%s\n' "$address"
}

"${ec_compose[@]}" up -d --wait --wait-timeout 65 postgres redis
"${fe_compose[@]}" up -d --wait --wait-timeout 90 postgres rabbitmq
ec_db_address="$(published_address postgres 5432 "${ec_compose[@]}")"
fe_db_address="$(published_address postgres 5432 "${fe_compose[@]}")"
redis_address="$(published_address redis 6379 "${ec_compose[@]}")"
rabbitmq_address="$(published_address rabbitmq 5672 "${fe_compose[@]}")"
export EC_DATABASE_URL="postgresql://ecommerce:${POSTGRES_PASSWORD}@$ec_db_address/ecommerce"
export FE_ADMIN_URL="postgresql://fraud_engine:${POSTGRES_PASSWORD}@$fe_db_address/fraud_engine"
export FE_RUNTIME_URL="postgresql://fraud_engine_app:${POSTGRES_RUNTIME_PASSWORD}@$fe_db_address/fraud_engine"
export CATALOG_REDIS_URL="redis://catalog:${REDIS_PASSWORD}@$redis_address/0"
export RABBITMQ_URL="amqp://fraud_engine_worker:${RABBITMQ_PASSWORD}@$rabbitmq_address/fraud_engine"
"${fe_compose[@]}" up -d --wait --wait-timeout 140 keycloak
if [[ -n "${RELEASE_ECOMMERCE_IMAGE:-}" ]]; then
  image_network="risk-$project-network"
  docker run -d --name "$image_network" --network "ec-risk-${project}_default" \
    -p 127.0.0.1:53001:53001 -p 127.0.0.1:53002:53002 -p 127.0.0.1:53003:53003 \
    -p 127.0.0.1:53004:53004 -p 127.0.0.1:53011:53011 -p 127.0.0.1:53012:53012 \
    "$RELEASE_ECOMMERCE_IMAGE" node -e '
      const net = require("node:net");
      for (const forward of process.argv.slice(1)) {
        const [port, host, target] = forward.split(":");
        net.createServer((socket) => {
          const peer = net.connect(Number(target), host);
          socket.on("error", () => peer.destroy());
          peer.on("error", () => socket.destroy());
          socket.pipe(peer).pipe(socket);
        }).listen(Number(port), "127.0.0.1");
      }
    ' "${fe_db_address##*:}:fe-risk-$project-postgres-1:5432" "${ec_db_address##*:}:ec-risk-$project-postgres-1:5432" \
    "${redis_address##*:}:ec-risk-$project-redis-1:6379" "$KEYCLOAK_PORT:fe-risk-$project-keycloak-1:8080" \
    "${rabbitmq_address##*:}:fe-risk-$project-rabbitmq-1:5672" >/dev/null
  docker network connect "fe-risk-${project}_default" "$image_network"
  export HOST=0.0.0.0
fi
(MIGRATION_DATABASE_URL="$FE_ADMIN_URL" run_product fe migrate-fe node --env-file-if-exists=.env apps/api/dist/persistence/migrate.js)
(MIGRATION_DATABASE_URL="$EC_DATABASE_URL" run_product ec migrate-ec node --env-file-if-exists=.env apps/api/dist/persistence/migrate.js)

if [[ "$mode" == trace ]]; then
  "${ec_compose[@]}" up -d --wait --wait-timeout 100 kafka
  for topic in ec.orders.v1 ec.payments.v1; do
    "${ec_compose[@]}" exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:29092 \
      --create --if-not-exists --topic "$topic" --replication-factor 1 --partitions 3
  done
  sales_password="$(openssl rand -hex 24)"
  "${ec_compose[@]}" exec -T postgres psql -U ecommerce -d ecommerce -v ON_ERROR_STOP=1 -v "sales_password=$sales_password" <<'SQL'
ALTER ROLE ecommerce_sales LOGIN PASSWORD :'sales_password';
SQL
  export SALES_DATABASE_URL="postgresql://ecommerce_sales:$sales_password@$ec_db_address/ecommerce"
  node "$ec/apps/api/dist/messaging/kafka-worker.js" sales-rebuild
  KAFKA_DATABASE_URL="$EC_DATABASE_URL" node "$ec/apps/api/dist/messaging/kafka-worker.js" relay > "$scratch/relay.log" 2>&1 &
  pids+=("$!")
fi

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
  await writeFile(e.ADMIN_REVIEW_GRANTS_FILE, JSON.stringify([
    { ...integration, subject: "389f5c52-ff38-4dbf-9f37-f2089bbbc6f3" },
    { ...integration, subject: "28af4827-320b-4ce9-bd4a-1b52461db753" },
  ]), { mode: 0o600 });
  await writeFile(e.SERVICE_AUTH_GRANTS_FILE, JSON.stringify([{ ...integration, clientId: e.FRAUD_CLIENT_ID, subject }]), { mode: 0o600 });
  await writeFile(e.RISK_CALLBACK_TARGETS_FILE, JSON.stringify([{ ...integration, keyId: e.FRAUD_CALLBACK_KEY_ID, secret: e.FRAUD_CALLBACK_SECRET,
    endpoint: "http://127.0.0.1:53001/v1/webhooks/risk" }]), { mode: 0o600 });
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE

if [[ -n "${RELEASE_FRAUD_IMAGE:-}" ]]; then
  for role in standalone-ec standalone-fe; do
    product="${role#standalone-}"
    database="$EC_DATABASE_URL"
    if [[ "$product" == fe ]]; then database="$FE_RUNTIME_URL"; fi
    image_containers+=("risk-$project-$role")
    (
      unset SERVICE_AUTH_ISSUER SERVICE_AUTH_GRANTS_FILE RISK_CALLBACK_TARGETS_FILE
      DATABASE_URL="$database" PORT=53012 PAYMENT_MODE=standalone run_product "$product" "$role" \
        node apps/api/dist/main.js
    ) > "$scratch/$role.log" 2>&1 &
    pid=$!
    pids+=("$pid")
    curl -fsS --retry 15 --retry-all-errors --max-time 4 --retry-delay 1 http://127.0.0.1:53012/health/ready >/dev/null
    docker stop -t 3 "risk-$project-$role" >/dev/null
    wait "$pid"
  done
  echo 'Both product images responded independently on their readiness endpoints.'
fi
DATABASE_URL="$FE_RUNTIME_URL" PORT=53002 ASSESSMENT_TRANSPORT=rabbitmq ADMIN_PUBLIC_ORIGIN="$FRAUD_ENGINE_URL" ADMIN_OIDC_ISSUER="$SERVICE_AUTH_ISSUER" \
  run_product fe fe-api node apps/api/dist/main.js > "$scratch/fe.log" 2>&1 &
pids+=("$!")
DATABASE_URL="$FE_RUNTIME_URL" ASSESSMENT_TRANSPORT=rabbitmq run_product fe fe-worker node apps/api/dist/worker.js > "$scratch/fe-worker.log" 2>&1 &
pids+=("$!")
if [[ -n "${RELEASE_FRAUD_IMAGE:-}" ]]; then image_containers+=("risk-$project-fe-api" "risk-$project-fe-worker"); fi
for process in 53001:synthetic-device-01 53003:synthetic-device-blocked 53004:synthetic-device-unknown; do
  port="${process%%:*}"
  DATABASE_URL="$EC_DATABASE_URL" PORT="$port" PAYMENT_MODE=integrated FRAUD_SYNTHETIC_DEVICE_REF="${process#*:}" \
    run_product ec "ec-$port" node apps/api/dist/main.js > "$scratch/ec-$port.log" 2>&1 &
  pids+=("$!")
  if [[ -n "${RELEASE_ECOMMERCE_IMAGE:-}" ]]; then image_containers+=("risk-$project-ec-$port"); fi
done
for port in 53001 53002 53003 53004; do
  curl -fsS --retry 10 --retry-all-errors --max-time 4 --retry-delay 1 "http://127.0.0.1:$port/health/ready" >/dev/null
done
STOREFRONT_API_URL="http://127.0.0.1:53001" NEXT_TELEMETRY_DISABLED=1 \
  run_product ec storefront node node_modules/next/dist/bin/next start apps/storefront --hostname "$HOST" --port 53011 > "$scratch/storefront.log" 2>&1 &
pids+=("$!")
if [[ -n "${RELEASE_ECOMMERCE_IMAGE:-}" ]]; then image_containers+=("risk-$project-storefront"); fi
curl -fsS --retry 12 --retry-all-errors --max-time 4 --retry-delay 1 http://127.0.0.1:53011/ >/dev/null

if [[ "$mode" == "serve" ]]; then
  echo 'Storefront at http://127.0.0.1:53011 and review desk at http://127.0.0.1:53002/admin/.'
  echo 'Keep the same browser context for five checkouts. Sign in to the desk as synthetic-analyst-a when the fifth order enters review.'
  wait "${pids[-1]}"
  exit
fi

cd "$ec"
node <<'NODE'
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { setTimeout: pause } = require("node:timers/promises");
const { Client } = require("pg");
const { chromium, expect } = require("@playwright/test");
const { readFile, writeFile } = require("node:fs/promises");
const knex = require("knex");
const { createDisputeStore } = require("./apps/api/dist/disputes/store.js");
const ec = new Client({ connectionString: process.env.EC_DATABASE_URL });
const fe = new Client({ connectionString: process.env.FE_RUNTIME_URL });
async function json(url, headers, status, method = "GET", data) {
  const response = await fetch(url, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  assert.equal(response.status, status);
  return response.json();
}
async function checkout(port, auth, mixed = false, traceparent) {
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
  const order = await json(base + "/orders", { ...headers, "Checkout-Quote": current.quote, "Idempotency-Key": randomUUID(), ...(traceparent ? { traceparent } : {}) }, 201, "POST", {
    cartId: current.cartId, shippingAddressId: "synthetic-address-1", ...tender,
  });
  assert.equal(order.status, "PENDING");
  return order.orderId;
}
const guest = () => "Bearer " + randomBytes(32).toString("base64url");
async function checkoutAsVisitor(page, auth) {
  const storefront = "http://127.0.0.1:53011";
  // Use the synthetic checkout history that triggers the configured review rule.
  await page.context().addCookies([{ name: "terreno_cart", value: auth.slice(7), url: storefront, httpOnly: true, sameSite: "Lax" }]);
  await page.goto(storefront);
  await page.getByRole("button", { name: "Adicionar Mochila Serra 24 L" }).click();
  await page.getByRole("link", { name: /Carrinho\s*1/ }).click();
  await page.getByRole("link", { name: /Revisar pedido/ }).click();
  await page.getByRole("button", { name: "Fazer pedido" }).click();
  await expect(page).toHaveURL(/\/orders\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("status")).toHaveText("Pedido em revisão. Aguardando a análise do pagamento.", { timeout: 20_000 });
  return new URL(page.url()).pathname.split("/").at(-1);
}
async function verify(id, expectedRisk, expectedOrder, paid, receipts = 1) {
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
    if (row.risk_state === expectedRisk && row.state === expectedOrder && row.callbacks === receipts) {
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
async function withRiskScope(operation) {
  await fe.query("BEGIN");
  try {
    await fe.query("SELECT set_config('fraud.tenant_id',$1,true), set_config('fraud.integration_id',$2,true), set_config('fraud.session_id','00000000-0000-0000-0000-000000000000',true), set_config('fraud.generation','0',true)",
      [process.env.FRAUD_TENANT_ID, process.env.FRAUD_INTEGRATION_ID]);
    return await operation();
  } finally {
    await fe.query("COMMIT");
  }
}
async function finishReview(id) {
  const origin = process.env.FRAUD_ENGINE_URL;
  const endpoint = origin + "/v1/admin/review-cases/" + id;
  assert.equal((await fetch(endpoint)).status, 401);
  const browser = await chromium.launch();
  async function signIn(name, password, available = true) {
    const page = await browser.newPage();
    await page.goto(origin + "/admin/");
    await page.getByRole("link", { name: "Entrar com Keycloak" }).click();
    await page.locator("#username").fill(name);
    await page.locator("#password").fill(password);
    await page.locator("#kc-login").click();
    if (available) await expect(page.getByRole("button", { name: id.slice(0, 8) })).toBeVisible();
    else await expect(page.getByText("Seu usuário não tem acesso ao painel.")).toBeVisible();
    return page;
  }
  function action(page, data, source = origin) {
    return page.request.post(endpoint + "/actions", { data, headers: { Origin: source } });
  }
  try {
    const pages = await Promise.all([
      signIn("synthetic-analyst-a", process.env.KEYCLOAK_OPERATOR_PASSWORD),
      signIn("synthetic-analyst-b", process.env.KEYCLOAK_SECOND_OPERATOR_PASSWORD),
    ]);
    const nonOperator = await signIn("synthetic-user", process.env.KEYCLOAK_SYNTHETIC_PASSWORD, false);
    assert.equal((await nonOperator.request.get(endpoint)).status(), 403);
    assert.equal((await nonOperator.request.get(origin + "/v1/admin/feedback")).status(), 403);
    await pages[0].getByRole("tab", { name: "Feedback" }).click();
    await expect(pages[0].getByText("Resultados observados")).toBeVisible();
    await expect(pages[0].getByText("Revisões iniciais", { exact: true })).toBeVisible();
    await pages[0].getByRole("tab", { name: "Mesa de revisão" }).click();
    assert.equal((await action(pages[0], { action: "claim" }, "http://127.0.0.1:1")).status(), 403);

    const registry = process.env.ADMIN_REVIEW_GRANTS_FILE;
    const originalGrants = await readFile(registry, "utf8");
    const otherIntegration = JSON.parse(originalGrants);
    otherIntegration[1].integrationId = "another-isolated-integration";
    await writeFile(registry, JSON.stringify(otherIntegration));
    try {
      assert.equal((await pages[1].request.get(endpoint)).status(), 404);
      assert.equal((await action(pages[1], { action: "claim" })).status(), 404);
    } finally {
      await writeFile(registry, originalGrants);
    }

    const claimed = await Promise.all(pages.map(page => action(page, { action: "claim" })));
    assert.deepEqual(claimed.map(response => response.status()).sort(), [200, 409]);
    const winner = claimed.findIndex(response => response.ok());
    const first = pages[winner], next = pages[1 - winner];
    const { fence } = await claimed[winner].json();
    const renewed = await action(first, { action: "renew", fence });
    assert.equal(renewed.status(), 200);
    assert.equal((await renewed.json()).fence, fence);
    const released = await action(first, { action: "release", fence });
    assert.equal(released.status(), 200);
    const reacquired = await action(first, { action: "claim" });
    assert.equal(reacquired.status(), 200);
    const active = (await reacquired.json()).fence;
    assert(active > fence);

    await withRiskScope(() => fe.query("UPDATE review_case SET lease_until = clock_timestamp() - interval '1 second' WHERE assessment_id = $1", [id]));
    const justification = "Evidências sintéticas revisadas";
    assert.equal((await action(first, { action: "resolve", fence: active, decision: "DECLINE", justification })).status(), 409);
    await next.getByRole("button", { name: id.slice(0, 8) }).click();
    await next.getByRole("button", { name: "Assumir caso" }).click();
    await expect(next.getByRole("button", { name: "Renovar posse" })).toBeVisible();
    const detail = await (await next.request.get(endpoint)).json();
    assert(detail.fence > active);
    assert.equal((await action(first, { action: "resolve", fence: active, decision: "DECLINE", justification })).status(), 409);
    await next.getByRole("textbox", { name: "Justificativa" }).fill(justification);
    await next.getByRole("button", { name: "Aprovar" }).click();
    await expect(next.getByText("APPROVE · v2")).toBeVisible();
    await expect(next.getByText(justification, { exact: false })).toBeVisible();
    assert.equal((await action(next, { action: "resolve", fence: detail.fence, decision: "APPROVE", justification })).status(), 409);
    const { rows: history } = await withRiskScope(() => fe.query(
      "SELECT action, decision, justification, actor_subject FROM review_action WHERE assessment_id = $1 ORDER BY position", [id]));
    assert.deepEqual(history.map(row => row.action), ["CLAIMED", "RENEWED", "RELEASED", "CLAIMED", "EXPIRED", "CLAIMED", "RESOLVED"]);
    assert.equal(history.at(-1).decision, "APPROVE");
    assert.equal(history.at(-1).justification, justification);
    assert(history.at(-1).actor_subject);
    const { rows: versions } = await withRiskScope(() => fe.query(
      "SELECT payload->>'decisionVersion' AS version, payload->>'decision' AS decision FROM outbox WHERE assessment_id = $1 AND type = 'risk.decision.v1' ORDER BY aggregate_version", [id]));
    assert.deepEqual(versions, [{ version: "1", decision: "REVIEW" }, { version: "2", decision: "APPROVE" }]);
  } finally {
    await browser.close();
  }
}

async function verifyDispute(orderId, assessmentId) {
  const e = process.env;
  const db = knex({ client: "pg", connection: e.EC_DATABASE_URL });
  const ledger = async () => (await ec.query(`SELECT * FROM payment WHERE order_id = $1 ORDER BY id`, [orderId])).rows;
  const financialFacts = async () => (await ec.query(`SELECT f.* FROM financial_fact f
    JOIN financial_operation o ON (o.session_id, o.generation, o.id) = (f.session_id, f.generation, f.operation_id)
    JOIN payment_attempt a ON (a.session_id, a.generation, a.id) = (o.session_id, o.generation, o.attempt_id)
    WHERE a.order_id = $1 ORDER BY f.provider_ref`, [orderId])).rows;
  const decision = async () => (await withRiskScope(() => fe.query(`SELECT * FROM assessment_result WHERE assessment_id = $1`, [assessmentId]))).rows;
  async function analytics() {
    const token = await fetch(e.FRAUD_TOKEN_URL, { method: "POST", body: new URLSearchParams({
      grant_type: "client_credentials", client_id: e.FRAUD_CLIENT_ID, client_secret: e.FRAUD_CLIENT_SECRET,
      scope: "identity-audience assessments:feedback",
    }) });
    assert.equal(token.status, 200);
    const access = (await token.json()).access_token;
    return json(e.FRAUD_ENGINE_URL + "/v1/feedback/analytics?maturityDays=0", { Authorization: "Bearer " + access }, 200);
  }
  try {
    const store = createDisputeStore(db, { tenantId: e.FRAUD_TENANT_ID, integrationId: e.FRAUD_INTEGRATION_ID });
    const [originalPayments, originalFacts, originalDecision] = await Promise.all([ledger(), financialFacts(), decision()]);
    assert(originalFacts.length > 0);
    const [payment] = originalPayments;
    const before = await analytics();
    const opened = { disputeId: randomUUID(), paymentId: payment.id, revision: 1, status: "OPEN",
      reason: "UNRECOGNIZED_TRANSACTION", label: null, amountMinor: Number(payment.paid_minor) };
    const record = (revision) => store.record(orderId, "synthetic-test-operator", revision);
    const delivered = count => expect.poll(async () => {
      const { revisions } = await store.list(orderId);
      return revisions.filter(row => row.disputeId === opened.disputeId && row.delivery === "CONFIRMED").length;
    }, { timeout: 12_000 }).toBe(count);

    await record(opened);
    await delivered(1);
    const unconfirmed = await analytics();
    assert.equal(unconfirmed.disputed, before.disputed + 1);
    assert.equal(unconfirmed.unlabeledMatured, before.unlabeledMatured);
    assert.deepEqual(unconfirmed.confusionMatrix, before.confusionMatrix);

    // Recreate an expired claim after Fraud Engine persisted the first attempt.
    await ec.query(`UPDATE outbox_delivery SET status = 'PENDING', confirmed_at = NULL,
      relay_token = $2, available_at = clock_timestamp() - interval '1 second'
      WHERE destination = 'fe.feedback.submit.v1' AND message_id = (
        SELECT feedback_message_id FROM synthetic_dispute_revision WHERE dispute_id = $1 AND revision = 1
      )`, [opened.disputeId, randomUUID()]);
    await delivered(1);
    const { rows: [delivery] } = await ec.query(`SELECT attempts FROM outbox_delivery WHERE destination = 'fe.feedback.submit.v1'
      AND message_id = (SELECT feedback_message_id FROM synthetic_dispute_revision WHERE dispute_id = $1 AND revision = 1)`, [opened.disputeId]);
    assert.equal(delivery.attempts, 2);

    const resolved = { ...opened, revision: 2, status: "LOST", label: "FRAUD" };
    await Promise.all([record(resolved), record(resolved)]);
    await delivered(2);
    const labeled = await analytics();
    assert.equal(labeled.lostDisputes, before.lostDisputes + 1);
    assert.equal(labeled.confusionMatrix.fn, before.confusionMatrix.fn + 1);

    const corrected = { ...resolved, revision: 3, status: "WON", label: "LEGITIMATE" };
    await record(corrected);
    await delivered(3);
    const after = await analytics();
    assert.equal(after.labeled, before.labeled + 1);
    assert.deepEqual(after.confusionMatrix, { ...before.confusionMatrix, tn: before.confusionMatrix.tn + 1 });
    assert.deepEqual(await ledger(), originalPayments);
    assert.deepEqual(await financialFacts(), originalFacts);
    assert.deepEqual(await decision(), originalDecision);
    const { rows } = await withRiskScope(() => fe.query(
      `SELECT revision FROM feedback_revision WHERE external_id = $1 ORDER BY revision`, [opened.disputeId]));
    assert.deepEqual(rows.map(row => row.revision), [1, 2, 3]);
  } finally {
    await db.destroy();
  }
}
async function tracedCheckout() {
  const traceId = randomBytes(16).toString("hex");
  const parentId = randomBytes(8).toString("hex");
  const id = await checkout(53001, guest(), true, `00-${traceId}-${parentId}-01`);
  await verify(id, "APPROVED", "CONFIRMED", "PAID");
  const projectionState = async () => (await ec.query(`
    SELECT confirmed, traceparent, EXISTS (
      SELECT FROM sales_projection_record AS record
      JOIN sales_projection_state AS state ON state.active_build = record.build_id
      WHERE record.message_id = source.message_id
    ) AS projected
    FROM sales_event_source AS source WHERE aggregate_id = $1 AND type = 'order.confirmed'
  `, [id])).rows[0];
  await expect.poll(async () => (await projectionState())?.confirmed, { timeout: 15_000 }).toBe(true);
  const behind = await projectionState();
  assert.equal(behind.projected, false);
  assert.equal(behind.traceparent.split("-")[1], traceId);
  console.log("Projected order absent while the projector is stopped, although Kafka acknowledged the outbox event.");
  const projector = spawn(process.execPath, ["apps/api/dist/messaging/kafka-worker.js", "sales"], { stdio: "inherit" });
  const exit = once(projector, "exit");
  try {
    await expect.poll(async () => (await projectionState())?.projected, { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await ec.query(`
      SELECT paid_minor = gross_minor AND gross_minor > 0 AS reconciled
      FROM sales_daily WHERE confirmed_count = 1
    `)).rows[0]?.reconciled, { timeout: 15_000 }).toBe(true);
  } finally {
    if (projector.exitCode === null) projector.kill("SIGTERM");
    assert.deepEqual(await exit, [0, null]);
  }
  await verify(id, "APPROVED", "CONFIRMED", "PAID");
  console.log("CHECKOUT_TRACE_ID=" + traceId);
}
let visitorBrowser;
(async () => {
  await Promise.all([ec.connect(), fe.connect()]);
  if (process.env.RISK_SMOKE_MODE === "trace") {
    await tracedCheckout();
    return;
  }
  const person = guest();
  const first = await checkout(53001, person, true);
  const approved = await verify(first, "APPROVED", "CONFIRMED", "PAID");
  // Wait for each acceptance before submitting the next purchase for this customer.
  for (let index = 0; index < 3; index++)
    await verify(await checkout(53001, person), "APPROVED", "CONFIRMED", "PAID");
  visitorBrowser = await chromium.launch();
  const visitor = await visitorBrowser.newPage({ viewport: { width: 390, height: 844 } });
  const reviewedOrder = await checkoutAsVisitor(visitor, person);
  const reviewed = await verify(reviewedOrder, "REVIEW", "PENDING", "PENDING");
  const publicReview = await json("http://127.0.0.1:53001/v1/orders/" + reviewedOrder, { Authorization: person }, 200);
  assert.equal(publicReview.riskStatus, "REVIEW");
  await json("http://127.0.0.1:53001/v1/orders/" + reviewedOrder, { Authorization: guest() }, 404);
  const declined = await verify(await checkout(53003, guest(), true), "DECLINED", "CANCELLED", "CANCELLED");
  const error = await verify(await checkout(53004, guest()), "ERROR", "PENDING", "PENDING");
  await fe.query("BEGIN");
  await fe.query("SELECT set_config('fraud.tenant_id',$1,true), set_config('fraud.integration_id',$2,true), set_config('fraud.session_id','00000000-0000-0000-0000-000000000000',true), set_config('fraud.generation','0',true)",
    [process.env.FRAUD_TENANT_ID, process.env.FRAUD_INTEGRATION_ID]);
  const { rows } = await fe.query(`SELECT assessment_id, status, decision FROM assessment_result
    WHERE assessment_id = ANY($1::uuid[])`, [[approved, reviewed, declined, error]]);
  assert.deepEqual(new Set(rows.map(row => row.decision ?? row.status)), new Set(["APPROVE", "REVIEW", "DECLINE", "ERROR"]));
  await fe.query("COMMIT");
  await finishReview(reviewed);
  await verify(reviewedOrder, "APPROVED", "CONFIRMED", "PAID", 2);
  await expect(visitor.getByRole("status")).toHaveText("Pedido confirmado. Pagamento simulado concluído.", { timeout: 20_000 });
  const isolated = await visitorBrowser.newPage();
  assert.equal((await isolated.goto(visitor.url())).status(), 404);
  const final = await json("http://127.0.0.1:53001/v1/orders/" + reviewedOrder, { Authorization: person }, 200);
  assert.equal(final.riskStatus, undefined);
  await verifyDispute(first, approved);
  console.log("Automatic and manual decisions and late dispute feedback verified with Keycloak, RabbitMQ and PostgreSQL");
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => Promise.allSettled([ec.end(), fe.end(), visitorBrowser?.close()]));
NODE

if [[ "$mode" == trace && "${DEMO_CHECK_RESTORE:-0}" == 1 ]]; then
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" || true; done
  pids=()
  bash "$ec/scripts/check-risk-restore.sh" "$project"
fi
