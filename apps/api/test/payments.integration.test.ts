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
  type Command,
  createCardSimulator,
  type PaymentFact,
} from "../src/payments/simulator";
import { createOperation } from "../src/payments/ledger";
import { createPaymentWebhook } from "../src/payments/webhook";
import { createCheckoutStore } from "../src/storefront/checkout";
import { createStorefrontStore } from "../src/storefront/store";
import type { CheckoutRequest } from "../src/storefront/types";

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
      checkout: createCheckoutStore(db, true),
      storefront: createStorefrontStore(db),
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

async function order(standalone = true, amount = 1200, pix?: number) {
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
      price_minor: amount,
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
  const key = randomUUID();
  const payment = {
    method: "CARD" as const,
    instrumentRef: "synthetic-card-1",
  };
  const base = {
    cartId: cart.cartId,
    shippingAddressId: "synthetic-address-1" as const,
  };
  const request: CheckoutRequest =
    pix === undefined
      ? { ...base, payment }
      : {
          ...base,
          payments: [
            { method: "PIX" as const, amountMinor: pix },
            ...(pix < amount
              ? [{ ...payment, amountMinor: amount - pix }]
              : []),
          ],
        };
  const created = await checkout.place(token, key, request, cart.quote);
  expect(created.response_body.status).toBe("PENDING");
  const id = created.resource_id;
  return {
    id,
    token,
    key,
    request,
    quote: cart.quote,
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

async function recordSimulatorResult(
  command: Command,
  outcome: PaymentFact["outcome"],
  amount = command.amount_minor,
) {
  await db("sim_card_operation")
    .insert({
      ...scope,
      operation_key: command.id,
      simulator_payment_id: command.attempt_id,
      kind: command.kind,
      amount_minor: amount,
      outcome,
      provider_ref: randomUUID(),
      event_id: randomUUID(),
      occurred_at: db.fn.now(),
      receipt_key: command.related_capture_id,
    })
    .onConflict(["session_id", "generation", "operation_key"])
    .ignore();
  const fact = await simulator.lookup(scope, command.id);
  assert(fact);
  return fact;
}

test("Pix plus card confirms only after both components and keeps reversed input idempotent", async () => {
  const cart = await order(true, 1200, 500);
  const components = cart.request.payments;
  assert(components);
  const retry = () =>
    client
      .post("/v1/orders")
      .set("Authorization", "Bearer " + cart.token)
      .set("Idempotency-Key", cart.key)
      .set("Checkout-Quote", cart.quote!)
      .send({
        ...cart.request,
        payments: components.slice().reverse(),
      });
  await retry()
    .expect(201)
    .expect(({ body }) => expect(body.orderId).toBe(cart.id));

  const processor = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      if (command.kind === "CAPTURE") throw new Error("Card response delayed");
      return simulator.execute(scope, command);
    },
  });
  await expect(processor.advance(cart.id)).rejects.toThrow(
    "Card response delayed",
  );
  expect(await cart.row().first()).toMatchObject({
    state: "CAPTURE_PENDING",
    confirmed_at: null,
  });
  expect(await cart.movements()).toEqual(["RESERVE"]);
  const payments = () =>
    db("payment").where("order_id", cart.id).orderBy("method");
  expect(await payments()).toMatchObject([
    { method: "CARD", state: "AUTHORIZED", paid_minor: "0" },
    { method: "PIX", state: "PAID", paid_minor: "500" },
  ]);
  const recovery = createPaymentProcessor(db, simulator);
  await Promise.all([recovery.advance(cart.id), recovery.advance(cart.id)]);
  expect(await cart.row().first()).toMatchObject({ state: "CONFIRMED" });
  expect(await payments()).toMatchObject([
    { method: "CARD", paid_minor: "700" },
    { method: "PIX", paid_minor: "500" },
  ]);
  expect(await cart.movements()).toEqual(["RESERVE", "CONSUME"]);
});

test("definitive card failures compensate a settled Pix without consuming stock", async () => {
  const cart = await order(true, 10000, 3500);
  const processor = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      if (command.kind === "CAPTURE")
        return recordSimulatorResult(command, "FAILED");
      return simulator.execute(scope, command);
    },
  });
  await processor.advance(cart.id);
  expect(await cart.row().first()).toMatchObject({
    state: "CANCELLED",
    confirmed_at: null,
  });
  expect(await cart.movements()).toEqual(["RESERVE", "RELEASE"]);
  expect(
    await db("payment").where("order_id", cart.id).orderBy("method"),
  ).toMatchObject([
    { method: "CARD", paid_minor: "0", state: "VOIDED" },
    {
      method: "PIX",
      paid_minor: "3500",
      refunded_minor: "3500",
      state: "REFUNDED",
    },
  ]);
  expect(await db("payment_attempt").where("order_id", cart.id)).toHaveLength(
    3,
  );
});

test("buyer cancellation wins against late mixed capture and recovers failed and partial refunds", async () => {
  const cart = await order(true, 10000, 3000);
  let capture: PaymentFact | undefined;
  let failed = false;
  let partial = false;
  const stopping = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      const fact = await simulator.execute(scope, command);
      if (command.kind === "CAPTURE") {
        capture = fact;
        throw new Error("Capture response lost");
      }
      return fact;
    },
  });
  await expect(stopping.advance(cart.id)).rejects.toThrow(
    "Capture response lost",
  );
  assert(capture);
  await client
    .post(`/v1/orders/${cart.id}/cancel`)
    .set("Authorization", "Bearer " + randomBytes(32).toString("base64url"))
    .expect(404);
  await client
    .post(`/v1/orders/${cart.id}/cancel`)
    .set("Authorization", "Bearer " + cart.token)
    .expect(202);
  await webhook(JSON.stringify(capture)).expect(204);
  const recovery = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      if (command.kind === "REFUND" && !failed) {
        failed = true;
        return recordSimulatorResult(command, "FAILED");
      }
      if (command.kind === "REFUND" && !partial) {
        partial = true;
        return recordSimulatorResult(
          command,
          "CONFIRMED",
          Math.floor(command.amount_minor / 2),
        );
      }
      return simulator.execute(scope, command);
    },
  });
  await recovery.advance(cart.id);
  expect(failed && partial).toBe(true);
  expect(await cart.row().first()).toMatchObject({
    state: "CANCELLED",
    confirmed_at: null,
  });
  expect(await cart.movements()).toEqual(["RESERVE", "RELEASE"]);
  expect(
    await db("payment").where("order_id", cart.id).orderBy("method"),
  ).toMatchObject([
    {
      method: "CARD",
      paid_minor: "7000",
      refunded_minor: "7000",
      refund_reserved_minor: "0",
    },
    {
      method: "PIX",
      paid_minor: "3000",
      refunded_minor: "3000",
      refund_reserved_minor: "0",
    },
  ]);
});

test("late receipt adds 4000 to an existing 6000 reserve and cancellation reserves only the remainder", async () => {
  const cart = await order(true, 10000);
  let earlier: Command | undefined;
  const runner = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      if (command.kind === "CAPTURE" && !earlier) {
        earlier = command;
        return recordSimulatorResult(command, "FAILED");
      }
      return simulator.execute(scope, command);
    },
  });
  await runner.advance(cart.id);
  assert(earlier);
  const previous = earlier;
  expect(await cart.row().first()).toMatchObject({ state: "CONFIRMED" });
  const payment = await cart.payment();
  const original = await db("payment_receipt")
    .where("payment_id", payment.id)
    .first();
  const collected = await db("financial_operation")
    .where("id", original.operation_id)
    .first();
  await db.transaction(async (trx) => {
    await trx("orders").where("id", cart.id).forUpdate().first("id");
    await trx("payment")
      .where("id", payment.id)
      .increment("refund_reserved_minor", 6000);
    await trx("payment_receipt")
      .where("operation_id", original.operation_id)
      .increment("refund_reserved_minor", 6000);
    await createOperation(
      trx,
      scope,
      collected.attempt_id,
      "REFUND",
      6000,
      null,
      original.operation_id,
    );
  });
  await db("sim_card_operation").where("operation_key", previous.id).update({
    outcome: "CONFIRMED",
    provider_ref: randomUUID(),
    event_id: randomUUID(),
    occurred_at: db.fn.now(),
  });
  const late = await simulator.lookup(scope, previous.id);
  assert(late);
  await Promise.all([
    webhook(JSON.stringify(late)).expect(204),
    webhook(JSON.stringify(late)).expect(204),
  ]);

  const interrupted = createPaymentProcessor(db, {
    ...simulator,
    async execute(scope, command) {
      if (command.kind === "REFUND")
        throw new Error("Refund result unavailable");
      return simulator.execute(scope, command);
    },
  });
  await Promise.allSettled([
    interrupted.advance(cart.id),
    interrupted.advance(cart.id),
    interrupted.advance(cart.id),
  ]);
  expect(await cart.row().first()).toMatchObject({ state: "CONFIRMED" });
  expect(await cart.payment()).toMatchObject({
    paid_minor: "20000",
    refunded_minor: "0",
    refund_reserved_minor: "10000",
  });
  const refunds = () =>
    db("financial_operation")
      .where("kind", "REFUND")
      .whereIn(
        "attempt_id",
        db("payment_attempt").where("order_id", cart.id).select("id"),
      )
      .orderBy("amount_minor")
      .pluck<number[]>("amount_minor");
  expect(await refunds()).toEqual([4000, 6000]);
  expect(
    await db("financial_fact").where("operation_id", previous.id),
  ).toHaveLength(2);
  await client
    .post(`/v1/orders/${cart.id}/cancel`)
    .set("Authorization", "Bearer " + cart.token)
    .expect(202);
  await client
    .post(`/v1/orders/${cart.id}/cancel`)
    .set("Authorization", "Bearer " + cart.token)
    .expect(202);
  await Promise.allSettled([
    interrupted.advance(cart.id),
    interrupted.advance(cart.id),
  ]);
  expect(await cart.payment()).toMatchObject({
    paid_minor: "20000",
    refund_reserved_minor: "20000",
  });
  expect((await refunds()).reduce((sum, value) => sum + value, 0)).toBe(20000);
  const processor = createPaymentProcessor(db, simulator);
  await Promise.all([processor.advance(cart.id), processor.advance(cart.id)]);
  expect(await cart.row().first()).toMatchObject({ state: "CANCELLED" });
  expect(await cart.payment()).toMatchObject({
    paid_minor: "20000",
    refunded_minor: "20000",
    refund_reserved_minor: "0",
  });
  expect(
    await db("payment_receipt")
      .where("payment_id", payment.id)
      .orderBy("operation_id"),
  ).toMatchObject([
    { amount_minor: 10000, refunded_minor: 10000, refund_reserved_minor: 0 },
    { amount_minor: 10000, refunded_minor: 10000, refund_reserved_minor: 0 },
  ]);
  expect(await cart.movements()).toEqual(["RESERVE", "CONSUME", "RESTORE"]);
});

test("Pix-only settles without a card authorization or capture", async () => {
  const cart = await order(true, 1400, 1400);
  await createPaymentProcessor(db, simulator).advance(cart.id);
  expect(await cart.row().first()).toMatchObject({
    state: "CONFIRMED",
    capture_deadline: expect.any(Date),
  });
  expect(await cart.payment()).toMatchObject({
    method: "PIX",
    paid_minor: "1400",
  });
  expect(await cart.operations("financial_operation")).toMatchObject([
    { kind: "SETTLE", state: "CONFIRMED" },
  ]);
  expect(await cart.movements()).toEqual(["RESERVE", "CONSUME"]);
});
