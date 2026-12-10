import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import type { Knex } from "knex";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app";
import { createCardSimulator } from "../src/payments/simulator";
import { createPaymentProcessor } from "../src/payments/processing";
import {
  createRiskClient,
  loadRiskProfile,
  type RiskProfile,
} from "../src/risk/client";
import type { AssessmentRequest, Callback } from "../src/risk/contract";
import { createRiskStore } from "../src/risk/store";
import { createDatabase, createRuntime } from "../src/runtime";

const tenantId = "c7ed9a8c-d15e-45cd-9d31-cd539fe17401";
const keyId = "risk-test-current";
const secret = randomBytes(32);
let stub: Server;
let db: Knex;
let api: ReturnType<typeof request>;
let runtime: ReturnType<typeof createRuntime>;
let poll: () => Promise<void>;
const responses = new Map<string, Callback>();
const posted: { payload: AssessmentRequest; key: string }[] = [];
let next: "early" | "lost" | "queued" | "down" = "queued";

function decision(
  payload: AssessmentRequest,
  type: Callback["decision"] | "CANCELLED",
  version = 1,
): Callback {
  return {
    schemaVersion: 1,
    type: "risk.decision.v1",
    eventId: randomUUID(),
    requestId: payload.requestId,
    externalOrderId: payload.externalOrderId,
    orderVersion: payload.orderVersion,
    assessmentId: randomUUID(),
    tenantId,
    demoSessionId: null,
    demoGenerationId: null,
    status:
      type === "REVIEW"
        ? "AWAITING_REVIEW"
        : type === "CANCELLED"
          ? "CANCELLED"
          : type
            ? "COMPLETED"
            : "ERROR",
    decision: type === "CANCELLED" ? null : type,
    decisionVersion: version,
    reasonCodes: [
      type === "CANCELLED"
        ? "ASSESSMENT_CANCELLED"
        : type === "REVIEW"
          ? "MANUAL_REVIEW"
          : type === "APPROVE"
            ? "RISK_APPROVED"
            : type === "DECLINE"
              ? "RISK_DECLINED"
              : "ASSESSMENT_ERROR",
    ],
    occurredAt: new Date().toISOString(),
  };
}

function signed(
  event: Callback,
  signing = secret,
  timestamp = String(Math.floor(Date.now() / 1000)),
) {
  const raw = JSON.stringify(event);
  return api
    .post("/v1/webhooks/risk")
    .type("application/json")
    .set("X-Webhook-Key-Id", keyId)
    .set("X-Webhook-Timestamp", timestamp)
    .set(
      "X-Webhook-Signature",
      createHmac("sha256", signing)
        .update(timestamp + ".")
        .update(raw)
        .digest("hex"),
    )
    .send(raw);
}

beforeAll(async () => {
  const databaseUrl = process.env.STOREFRONT_TEST_DATABASE_URL;
  assert(
    databaseUrl &&
      ["127.0.0.1", "localhost", "[::1]"].includes(
        new URL(databaseUrl).hostname,
      ),
  );
  db = createDatabase(databaseUrl);
  stub = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/token") {
        expect(new URLSearchParams(await text(req)).get("grant_type")).toBe(
          "client_credentials",
        );
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            access_token: "local-oauth-token",
            expires_in: 120,
          }),
        );
        return;
      }
      expect(req.headers.authorization).toBe("Bearer local-oauth-token");
      if (req.method === "GET") {
        const event = responses.get(
          url.searchParams.get("externalOrderId") ?? "",
        );
        if (!event) {
          res.writeHead(404).end();
          return;
        }
        const { eventId, schemaVersion, type, occurredAt, ...result } = event;
        void [eventId, schemaVersion, type, occurredAt];
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(result));
        return;
      }
      const payload = JSON.parse(await text(req)) as AssessmentRequest;
      const key = String(req.headers["idempotency-key"]);
      expect(key).toMatch(/^[\da-f-]{36}$/);
      expect(payload.totalMinor).toBe(
        payload.payments.reduce((sum, payment) => sum + payment.amountMinor, 0),
      );
      expect(
        await db("risk_link").where("request_id", payload.requestId).first(),
      ).toMatchObject({ idempotency_key: key });
      posted.push({ payload, key });
      if (next === "down") {
        res.writeHead(503).end();
        return;
      }
      const event = decision(payload, "APPROVE");
      if (next === "lost") {
        responses.set(payload.externalOrderId, event);
        req.socket.destroy();
        return;
      }
      if (next === "early") {
        responses.set(payload.externalOrderId, event);
        await signed(event).expect(204);
      }
      const {
        assessmentId,
        requestId,
        externalOrderId,
        orderVersion,
        tenantId,
        demoSessionId,
        demoGenerationId,
      } = event;
      res.writeHead(202, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          assessmentId,
          requestId,
          externalOrderId,
          orderVersion,
          tenantId,
          demoSessionId,
          demoGenerationId,
          status: "RECEIVED",
        }),
      );
    })().catch(() => {
      res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  const environment = {
    DATABASE_URL: databaseUrl,
    PAYMENT_MODE: "integrated",
    SYNTHETIC_WEBHOOK_SECRET: randomBytes(32).toString("hex"),
    FRAUD_ENGINE_URL: endpoint,
    FRAUD_TOKEN_URL: endpoint + "/token",
    FRAUD_CLIENT_ID: "ec-test",
    FRAUD_CLIENT_SECRET: "disposable",
    FRAUD_TENANT_ID: tenantId,
    FRAUD_INTEGRATION_ID: "ec-test",
    FRAUD_CALLBACK_KEY_ID: keyId,
    FRAUD_CALLBACK_SECRET: secret.toString("hex"),
  };
  runtime = createRuntime(environment);
  api = request(createApp(runtime));
  const profile: RiskProfile = loadRiskProfile(environment);
  const store = createRiskStore(db, profile, () => {});
  const client = createRiskClient(profile);
  poll = () => store.poll(client);
});

afterAll(async () => {
  if (runtime) await runtime.close();
  if (db) await db.destroy();
  if (stub)
    await new Promise<void>((resolve, reject) =>
      stub.close((error) => (error ? reject(error) : resolve())),
    );
});

async function order() {
  const auth = "Bearer " + randomBytes(32).toString("base64url");
  const available = await db("inventory")
    .whereRaw("physical - reserved >= 1")
    .orderByRaw("physical - reserved DESC")
    .first<{ sku_id: string }>("sku_id");
  assert(available);
  await api
    .put(`/v1/cart/items/${available.sku_id}`)
    .set("Authorization", auth)
    .send({ quantity: 1 })
    .expect(200);
  const preview = await api
    .get("/v1/cart/checkout-preview")
    .set("Authorization", auth)
    .expect(200);
  const created = await api
    .post("/v1/orders")
    .set("Authorization", auth)
    .set("Checkout-Quote", preview.body.quote as string)
    .set("Idempotency-Key", randomUUID())
    .send({
      cartId: preview.body.cartId,
      shippingAddressId: "synthetic-address-1",
      payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
    })
    .expect(201);
  return created.body.orderId as string;
}

async function read(id: string) {
  const found = await db("orders").where("id", id).first();
  assert(found);
  return found;
}

async function intent(id: string) {
  const found = await db("risk_link")
    .where("order_id", id)
    .first<{ payload: AssessmentRequest; assessment_id: string | null }>();
  assert(found);
  return found;
}

async function due(id: string) {
  await db("risk_link")
    .where("order_id", id)
    .whereNotNull("next_at")
    .update({ next_at: db.raw("clock_timestamp()") });
}

test("signed approval before HTTP 202 captures once and duplicate delivery preserves identity", async () => {
  next = "early";
  const id = await order();
  const payment = createPaymentProcessor(db, createCardSimulator(db));
  await payment.advance(id);
  expect(await read(id)).toMatchObject({
    risk_state: "PENDING",
    state: "PENDING",
  });
  expect(await db("payment_attempt").where("order_id", id)).toHaveLength(0);
  await poll();
  expect(await read(id)).toMatchObject({
    risk_state: "APPROVED",
    state: "PENDING",
  });
  const [receipt] = await db("risk_callback_receipt").whereRaw(
    "payload->>'externalOrderId' = ?",
    [id],
  );
  expect(receipt.state).toBe("APPLIED");
  const event = responses.get(id);
  assert(event);
  await signed(event).expect(204);
  await signed({
    ...receipt.payload,
    occurredAt: "2026-12-09T12:00:00Z",
  }).expect(409);
  await Promise.all([payment.advance(id), payment.advance(id)]);
  expect(await read(id)).toMatchObject({ state: "CONFIRMED" });
  expect(await db("payment").where("order_id", id).first()).toMatchObject({
    state: "PAID",
  });
  expect(
    await db("stock_movement").where({ order_id: id, kind: "CONSUME" }),
  ).toHaveLength(1);
});

test("lost 202 recovers by authenticated lookup and a lost transport retains its original intent", async () => {
  next = "lost";
  const id = await order();
  await poll();
  expect(await read(id)).toMatchObject({ risk_state: "PENDING" });
  await due(id);
  await poll();
  expect(await read(id)).toMatchObject({ risk_state: "APPROVED" });
  expect(
    posted.filter((post) => post.payload.externalOrderId === id),
  ).toHaveLength(1);
});

test("review remains pending, older and forged callbacks cannot authorize, and cancellation maps to error", async () => {
  next = "queued";
  const id = await order();
  const { payload } = await intent(id);
  const reviewed = decision(payload, "REVIEW", 2);
  await signed(reviewed, randomBytes(32)).expect(401);
  await signed(reviewed, secret, "100").expect(401);
  await signed({ ...reviewed, tenantId: randomUUID() }).expect(403);
  await signed({
    ...reviewed,
    demoSessionId: randomUUID(),
    demoGenerationId: 1,
  }).expect(403);
  await signed(reviewed).expect(204);
  const review = await read(id);
  expect(review).toMatchObject({
    state: "PENDING",
    risk_state: "REVIEW",
    reservation_expires_at: review.hard_deadline,
  });
  const stale = {
    ...decision(payload, "APPROVE"),
    assessmentId: reviewed.assessmentId,
  };
  await signed(stale).expect(204);
  await signed({
    ...decision(payload, "CANCELLED", 3),
    assessmentId: reviewed.assessmentId,
  }).expect(204);
  expect(await read(id)).toMatchObject({
    state: "PENDING",
    risk_state: "ERROR",
    risk_reason: "ASSESSMENT_CANCELLED",
  });
  expect(await db("payment_attempt").where("order_id", id)).toHaveLength(0);
});

test("decline releases inventory and technical error or a conflicting binding stays fail-closed", async () => {
  const declined = await order();
  const unavailable = await order();
  const conflict = await order();
  await signed(decision((await intent(declined)).payload, "DECLINE")).expect(
    204,
  );
  expect(await read(declined)).toMatchObject({
    state: "CANCELLED",
    risk_state: "DECLINED",
  });
  expect(
    await db("stock_movement").where({ order_id: declined, kind: "RELEASE" }),
  ).toHaveLength(1);
  await signed(decision((await intent(unavailable)).payload, null)).expect(204);
  expect(await read(unavailable)).toMatchObject({
    state: "PENDING",
    risk_state: "ERROR",
  });
  await poll();
  expect((await intent(conflict)).assessment_id).toBeTruthy();
  await signed(decision((await intent(conflict)).payload, "APPROVE")).expect(
    409,
  );
  expect(await read(conflict)).toMatchObject({
    state: "PENDING",
    risk_state: "ERROR",
  });
  for (const id of [declined, unavailable, conflict])
    expect(await db("payment_attempt").where("order_id", id)).toHaveLength(0);
});

test("unmatched receipts are committed while outages and stale order versions cannot capture", async () => {
  const id = await order();
  const { payload } = await intent(id);
  const unmatched = decision(
    { ...payload, externalOrderId: randomUUID() },
    "APPROVE",
  );
  await signed(unmatched).expect(204);
  expect(
    await db("risk_callback_receipt")
      .where("event_id", unmatched.eventId)
      .first(),
  ).toMatchObject({ state: "PENDING_MATCH" });
  await poll();
  expect(
    await db("risk_callback_receipt")
      .where("event_id", unmatched.eventId)
      .first(),
  ).toMatchObject({ attempts: 1 });
  next = "down";
  const outage = await order();
  await poll();
  expect(await read(outage)).toMatchObject({
    state: "PENDING",
    risk_state: "PENDING",
  });
  await db("risk_link")
    .where("order_id", outage)
    .update({ deadline_at: db.raw("clock_timestamp()") });
  await due(outage);
  await poll();
  expect(await read(outage)).toMatchObject({
    state: "PENDING",
    risk_state: "ERROR",
    risk_reason: "ASSESSMENT_UNAVAILABLE",
  });
  await db("orders").where("id", id).update({ order_version: 2 });
  await signed(decision(payload, "APPROVE")).expect(204);
  expect(await read(id)).toMatchObject({
    state: "PENDING",
    risk_state: "PENDING",
    order_version: 2,
  });
  expect(
    await db("payment_attempt").whereIn("order_id", [id, outage]),
  ).toHaveLength(0);
});
