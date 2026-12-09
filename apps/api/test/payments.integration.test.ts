import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { trace } from "@opentelemetry/api";
import knex, { type Knex } from "knex";
import pino from "pino";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app";
import { createPaymentProcessor } from "../src/payments/processing";
import {
  type CardSimulator,
  createCardSimulator,
  type PaymentFact,
} from "../src/payments/simulator";
import { createPaymentWebhook } from "../src/payments/webhook";
import { createCheckoutStore } from "../src/storefront/checkout";
import { createStorefrontStore } from "../src/storefront/store";

const scope = {
  session_id: "00000000-0000-0000-0000-000000000000",
  generation: 0,
};
const secret = randomBytes(32);
const fixtures: { cartId: string; product: string; sku: string }[] = [];
let db: Knex;
let simulator: CardSimulator;
let client: ReturnType<typeof request>;

beforeAll(() => {
  const url = process.env.STOREFRONT_TEST_DATABASE_URL;
  assert(
    url,
    "STOREFRONT_TEST_DATABASE_URL must point to a disposable database",
  );
  assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname));
  db = knex({ client: "pg", connection: url });
  simulator = createCardSimulator(db);
  const logger = pino({ level: "silent" });
  client = request(
    createApp({
      checkReadiness: async () => {},
      logger,
      tracer: trace.getTracer("payment-test"),
      paymentWebhook: createPaymentWebhook(db, secret, logger),
    }),
  );
});

afterAll(async () => {
  if (!db) return;
  try {
    await db.transaction(async (trx) => {
      const carts = fixtures.map(({ cartId }) => cartId);
      const orders = await trx("orders")
        .where(scope)
        .whereIn("cart_id", carts)
        .pluck("id");
      const attempts = await trx("payment_attempt")
        .where(scope)
        .whereIn("order_id", orders)
        .pluck("id");
      const ops = await trx("sim_card_operation")
        .where(scope)
        .whereIn("simulator_payment_id", attempts)
        .pluck("operation_key");
      const messages = await trx("outbox")
        .where(scope)
        .whereIn("aggregate_id", orders)
        .pluck("message_id");
      await trx("outbox_delivery").whereIn("message_id", messages).delete();
      await trx("outbox").whereIn("message_id", messages).delete();
      await trx("idempotency_record")
        .where(scope)
        .whereIn("resource_id", orders)
        .delete();
      await trx("payment_webhook")
        .where(scope)
        .whereIn("operation_key", ops)
        .delete();
      await trx("sim_card_operation")
        .where(scope)
        .whereIn("simulator_payment_id", attempts)
        .delete();
      await trx("financial_operation")
        .where(scope)
        .whereIn("attempt_id", attempts)
        .delete();
      await trx("payment_attempt")
        .where(scope)
        .whereIn("order_id", orders)
        .delete();
      for (const table of [
        "stock_movement",
        "reservation",
        "payment",
        "order_item",
      ]) {
        await trx(table).where(scope).whereIn("order_id", orders).delete();
      }
      await trx("orders").where(scope).whereIn("id", orders).delete();
      await trx("cart_item").where(scope).whereIn("cart_id", carts).delete();
      await trx("cart").where(scope).whereIn("id", carts).delete();
      const skus = fixtures.map(({ sku }) => sku);
      await trx("inventory").where(scope).whereIn("sku_id", skus).delete();
      await trx("catalog_sku").where(scope).whereIn("id", skus).delete();
      await trx("catalog_product")
        .where(scope)
        .whereIn(
          "id",
          fixtures.map(({ product }) => product),
        )
        .delete();
    });
  } finally {
    await db.destroy();
  }
});

async function order(standalone = true) {
  const product = randomUUID();
  const sku = randomUUID();
  await db.transaction(async (trx) => {
    await trx("catalog_product").insert({
      ...scope,
      id: product,
      slug: product,
      category: "camping",
      name: "Produto de teste",
      name_en: "Test product",
      description: "Item de teste",
      description_en: "Test item",
      photo: 0,
      published: true,
    });
    await trx("catalog_sku").insert({
      ...scope,
      id: sku,
      product_id: product,
      code: sku,
      price_minor: 1200,
      currency: "BRL",
    });
    await trx("inventory").insert({ ...scope, sku_id: sku, physical: 1 });
  });
  const token = randomBytes(32).toString("base64url");
  const cart = await createStorefrontStore(db).changeCart(token, sku, {
    mode: "set",
    quantity: 1,
  });
  assert(cart.cartId);
  fixtures.push({ cartId: cart.cartId, product, sku });
  const checkout = createCheckoutStore(db, standalone);
  const created = await checkout.place(
    token,
    randomUUID(),
    {
      cartId: cart.cartId,
      shippingAddressId: "synthetic-address-1",
      payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
    },
    cart.quote,
  );
  expect(created.response_body.status).toBe("PENDING");
  const id = created.resource_id;
  return {
    id,
    row: () => db("orders").where({ ...scope, id }),
    payment: () =>
      db("payment")
        .where({ ...scope, order_id: id })
        .first(),
    inventory: () =>
      db("inventory")
        .where({ ...scope, sku_id: sku })
        .first(),
    movements: () =>
      db("stock_movement")
        .where({ ...scope, order_id: id })
        .orderBy("occurred_at")
        .pluck("kind"),
    operations: async (table: "financial_operation" | "sim_card_operation") => {
      const attempt = await db("payment_attempt")
        .where({ ...scope, order_id: id })
        .first<{ id: string }>();
      assert(attempt);
      const key =
        table === "sim_card_operation" ? "simulator_payment_id" : "attempt_id";
      return db(table).where({ ...scope, [key]: attempt.id });
    },
    checkout,
  };
}

function webhook(
  body: string,
  timestamp = String(Math.floor(Date.now() / 1000)),
  signed = body,
) {
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(signed)
    .digest("hex");
  return client
    .post("/v1/webhooks/payments/synthetic")
    .set("Content-Type", "application/json")
    .set("X-Webhook-Timestamp", timestamp)
    .set("X-Webhook-Key-Id", "synthetic-v1")
    .set("X-Webhook-Signature", signature)
    .send(body);
}

test("the default configuration leaves risk pending and never starts a payment", async () => {
  const cart = await order(false);
  expect(await createPaymentProcessor(db, simulator).poll()).toBe(0);
  expect(await cart.row().first()).toMatchObject({
    state: "PENDING",
    risk_state: "PENDING",
    risk_reason: null,
    payment_next_at: null,
  });
  expect(await db("payment_attempt").where("order_id", cart.id)).toHaveLength(
    0,
  );
  expect(await cart.payment()).toMatchObject({ paid_minor: "0" });
  expect(await cart.inventory()).toMatchObject({ physical: 1, reserved: 1 });
});

test("a lost capture response recovers the same result through lookup and confirms stock once", async () => {
  const cart = await order();
  let captureFact: PaymentFact | undefined;
  const interrupted = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      const fact = await simulator.execute(scope, command);
      if (command.kind === "CAPTURE") {
        captureFact = fact;
        throw new Error("Simulated lost capture response");
      }
      return fact;
    },
  });
  await expect(interrupted.advance(cart.id)).rejects.toThrow(
    "Simulated lost capture response",
  );
  assert(captureFact);
  expect(await cart.row().first()).toMatchObject({
    state: "CAPTURE_PENDING",
    risk_state: "NOT_REQUIRED",
    risk_reason: "STANDALONE_MODE",
  });
  expect(
    (await cart.operations("financial_operation")).find(
      ({ kind }) => kind === "CAPTURE",
    ),
  ).toMatchObject({ state: "UNKNOWN", fact: null });
  expect(await cart.payment()).toMatchObject({
    state: "AUTHORIZED",
    paid_minor: "0",
  });

  const processor = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      if (command.kind === "CAPTURE")
        throw new Error("Capture was submitted twice");
      return simulator.execute(scope, command);
    },
  });
  await Promise.all([processor.advance(cart.id), processor.advance(cart.id)]);
  expect(await cart.row().first()).toMatchObject({
    state: "CONFIRMED",
    payment_next_at: null,
  });
  expect(await cart.payment()).toMatchObject({
    state: "PAID",
    paid_minor: "1200",
    refunded_minor: "0",
  });
  expect(await cart.inventory()).toMatchObject({ physical: 0, reserved: 0 });
  expect(await cart.movements()).toEqual(["RESERVE", "CONSUME"]);
  expect(
    (await cart.operations("financial_operation")).find(
      ({ kind }) => kind === "CAPTURE",
    ),
  ).toMatchObject({ state: "CONFIRMED", fact: captureFact });
  expect(
    (await cart.operations("sim_card_operation")).filter(
      ({ kind }) => kind === "CAPTURE",
    ),
  ).toHaveLength(1);
  expect(
    await db("outbox").where({
      aggregate_id: cart.id,
      type: "order.confirmed",
    }),
  ).toHaveLength(1);
});

test("signed events are durably deduplicated and out-of-order delivery cannot override the simulator", async () => {
  const cart = await order();
  let capture: PaymentFact | undefined;
  let authorize: PaymentFact | undefined;
  const processor = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      const fact = await simulator.execute(scope, command);
      if (command.kind === "AUTHORIZE") authorize = fact;
      if (command.kind === "CAPTURE") {
        capture = fact;
        throw new Error("Deliver capture over the webhook first");
      }
      return fact;
    },
  });
  await expect(processor.advance(cart.id)).rejects.toThrow();
  assert(capture && authorize);
  const raw = JSON.stringify(capture);
  await webhook(raw, undefined, raw + "\n").expect(401, {
    code: "INVALID_SIGNATURE",
  });
  await webhook(raw, String(Math.floor(Date.now() / 1000) - 301)).expect(401);
  await webhook(JSON.stringify({ ...capture, amountMinor: -1 })).expect(400);
  expect(
    await db("payment_webhook").where("event_id", capture.eventId),
  ).toHaveLength(0);
  await Promise.all([webhook(raw).expect(204), webhook(raw).expect(204)]);
  expect(
    await db("payment_webhook").where("event_id", capture.eventId).first(),
  ).toMatchObject({ conflicting: false, reconciled_at: null });
  await webhook(JSON.stringify({ ...capture, amountMinor: 1320 })).expect(409);
  await webhook(JSON.stringify(authorize)).expect(204);
  expect(await cart.payment()).toMatchObject({ paid_minor: "0" });
  expect(await createPaymentProcessor(db, simulator).poll()).toBe(0);
  expect(await cart.payment()).toMatchObject({ paid_minor: "1200" });
  expect(await cart.movements()).toEqual(["RESERVE", "CONSUME"]);
  const receipts = await db("payment_webhook")
    .where("event_id", capture.eventId)
    .orderBy("conflicting");
  expect(receipts).toHaveLength(2);
  expect(receipts.map(({ conflicting }) => conflicting)).toEqual([false, true]);
  expect(
    receipts.every(({ reconciled_at }) => reconciled_at instanceof Date),
  ).toBe(true);
});

test("capture observed at the deadline releases stock and refunds once across competing runners", async () => {
  const cart = await order();
  const first = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      const fact = await simulator.execute(scope, command);
      if (command.kind === "CAPTURE")
        throw new Error("Delay capture result past the deadline");
      return fact;
    },
  });
  await expect(first.advance(cart.id)).rejects.toThrow();
  await cart
    .row()
    .update({ capture_deadline: db.raw("statement_timestamp()") });
  const processor = createPaymentProcessor(db, simulator);
  await Promise.all([
    cart.checkout.expirePending(),
    processor.advance(cart.id),
    processor.advance(cart.id),
  ]);
  expect(await cart.row().first()).toMatchObject({
    state: "CANCELLED",
    confirmed_at: null,
    payment_next_at: null,
  });
  expect(await cart.payment()).toMatchObject({
    state: "REFUNDED",
    paid_minor: "1200",
    refunded_minor: "1200",
    refund_reserved_minor: "0",
  });
  expect(await cart.inventory()).toMatchObject({ physical: 1, reserved: 0 });
  expect(await cart.movements()).toEqual(["RESERVE", "EXPIRE"]);
  const operations = await cart.operations("financial_operation");
  const captured = operations.find(({ kind }) => kind === "CAPTURE");
  assert(captured);
  expect(operations.filter(({ kind }) => kind === "REFUND")).toMatchObject([
    { state: "CONFIRMED", related_capture_id: captured.id },
  ]);
  expect(
    (await cart.operations("sim_card_operation")).filter(
      ({ kind }) => kind === "REFUND",
    ),
  ).toHaveLength(1);
  expect(
    await db("outbox").where({
      aggregate_id: cart.id,
      type: "order.confirmed",
    }),
  ).toHaveLength(0);
});

test("a capture that has not started by the deadline has no charge and voids the authorization", async () => {
  const cart = await order();
  const first = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      if (command.kind === "CAPTURE") throw new Error("Crash before capture");
      return simulator.execute(scope, command);
    },
  });
  await expect(first.advance(cart.id)).rejects.toThrow("Crash before capture");
  // Both durable copies of the deadline are advanced to the same instant.
  await db.transaction(async (trx) => {
    await trx("orders")
      .where({ ...scope, id: cart.id })
      .update({ capture_deadline: trx.fn.now() });
    await trx("financial_operation")
      .where({ ...scope, kind: "CAPTURE" })
      .whereIn(
        "attempt_id",
        trx("payment_attempt")
          .where({ ...scope, order_id: cart.id })
          .select("id"),
      )
      .update({ deadline: trx.fn.now() });
  });
  await createPaymentProcessor(db, simulator).advance(cart.id);
  expect(await cart.row().first()).toMatchObject({ state: "CANCELLED" });
  expect(await cart.payment()).toMatchObject({
    state: "VOIDED",
    paid_minor: "0",
    refunded_minor: "0",
  });
  expect(await cart.movements()).toEqual(["RESERVE", "EXPIRE"]);
  expect(
    (await cart.operations("sim_card_operation")).find(
      ({ kind }) => kind === "CAPTURE",
    ),
  ).toMatchObject({ outcome: "FAILED" });
});

test("a lost refund response keeps the reservation until the simulator confirms the same refund", async () => {
  const cart = await order();
  const interrupted = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      const fact = await simulator.execute(scope, command);
      if (command.kind === "CAPTURE" || command.kind === "REFUND") {
        throw new Error(`Lost ${command.kind} response`);
      }
      return fact;
    },
  });
  await expect(interrupted.advance(cart.id)).rejects.toThrow(
    "Lost CAPTURE response",
  );
  await cart.row().update({ capture_deadline: db.fn.now() });
  await expect(interrupted.advance(cart.id)).rejects.toThrow(
    "Lost REFUND response",
  );
  expect(await cart.row().first()).toMatchObject({
    state: "CANCELLATION_PENDING",
  });
  expect(await cart.payment()).toMatchObject({
    paid_minor: "1200",
    refunded_minor: "0",
    refund_reserved_minor: "1200",
  });
  await createPaymentProcessor(db, simulator).advance(cart.id);
  expect(await cart.row().first()).toMatchObject({
    state: "CANCELLED",
    confirmed_at: null,
  });
  expect(await cart.payment()).toMatchObject({
    paid_minor: "1200",
    refunded_minor: "1200",
    refund_reserved_minor: "0",
  });
  expect(
    (await cart.operations("sim_card_operation")).filter(
      ({ kind }) => kind === "REFUND",
    ),
  ).toHaveLength(1);
});
