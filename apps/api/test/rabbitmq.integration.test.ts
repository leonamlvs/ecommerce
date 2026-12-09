import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Channel, ChannelModel, ConfirmChannel } from "amqplib";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  consumePayments,
  createPaymentHandler,
} from "../src/messaging/payment-consumer";
import { createPaymentOutbox } from "../src/messaging/payment-outbox";
import {
  connectRabbit,
  createConfirmedPublisher,
  declarePaymentQueues,
  paymentDlq,
  paymentExchange,
  paymentQueue,
  rabbitEndpoint,
} from "../src/messaging/rabbitmq";
import { createPaymentProcessor } from "../src/payments/processing";
import { createCardSimulator } from "../src/payments/simulator";
import { standaloneScope } from "../src/persistence/operation-scope";
import { createCheckoutStore } from "../src/storefront/checkout";
import { createStorefrontStore } from "../src/storefront/store";

let db: Knex;
let broker: ChannelModel;
let publisher: ConfirmChannel;
const fixtures: { cartId: string; product: string; sku: string }[] = [];
const scope = standaloneScope;

beforeAll(async () => {
  const database = process.env.STOREFRONT_TEST_DATABASE_URL;
  const rabbit = rabbitEndpoint(process.env.RABBITMQ_TEST_URL);
  assert(database, "Integration requires disposable PostgreSQL and RabbitMQ");
  for (const connection of [database, rabbit]) {
    assert(
      ["127.0.0.1", "localhost", "[::1]"].includes(
        new URL(connection).hostname,
      ),
    );
  }
  db = knex({ client: "pg", connection: database });
  broker = await connectRabbit(rabbit);
  broker.on("error", () => {});
  publisher = await broker.createConfirmChannel();
  await declarePaymentQueues(publisher);
}, 20_000);

afterAll(async () => {
  await broker?.close().catch(() => {});
  if (!db) return;
  try {
    await db.transaction(async (trx) => {
      const orderIds = trx("orders")
        .where(scope)
        .whereIn(
          "cart_id",
          fixtures.map(({ cartId }) => cartId),
        )
        .select("id");
      const attempts = trx("payment_attempt")
        .where(scope)
        .whereIn("order_id", orderIds.clone())
        .select("id");
      const messages = trx("outbox")
        .where(scope)
        .whereIn("aggregate_id", orderIds.clone())
        .select("message_id");
      await trx("inbox")
        .where(scope)
        .whereIn("message_id", messages.clone())
        .delete();
      await trx("outbox_delivery")
        .whereIn("message_id", messages.clone())
        .delete();
      await trx("outbox")
        .where(scope)
        .whereIn("aggregate_id", orderIds.clone())
        .delete();
      await trx("idempotency_record")
        .where(scope)
        .whereIn("resource_id", orderIds.clone())
        .delete();
      await trx("sim_card_operation")
        .where(scope)
        .whereIn("simulator_payment_id", attempts.clone())
        .delete();
      await trx("financial_operation")
        .where(scope)
        .whereIn("attempt_id", attempts.clone())
        .delete();
      await trx("payment_attempt")
        .where(scope)
        .whereIn("order_id", orderIds.clone())
        .delete();
      for (const table of [
        "stock_movement",
        "reservation",
        "payment",
        "order_item",
      ]) {
        await trx(table)
          .where(scope)
          .whereIn("order_id", orderIds.clone())
          .delete();
      }
      await trx("orders")
        .where(scope)
        .whereIn(
          "cart_id",
          fixtures.map(({ cartId }) => cartId),
        )
        .delete();
      await trx("cart_item")
        .where(scope)
        .whereIn(
          "cart_id",
          fixtures.map(({ cartId }) => cartId),
        )
        .delete();
      await trx("cart")
        .where(scope)
        .whereIn(
          "id",
          fixtures.map(({ cartId }) => cartId),
        )
        .delete();
      await trx("inventory")
        .where(scope)
        .whereIn(
          "sku_id",
          fixtures.map(({ sku }) => sku),
        )
        .delete();
      await trx("catalog_sku")
        .where(scope)
        .whereIn(
          "id",
          fixtures.map(({ sku }) => sku),
        )
        .delete();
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

async function checkout() {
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
  const { resource_id: id } = await createCheckoutStore(
    db,
    true,
    "rabbitmq",
  ).place(
    token,
    randomUUID(),
    {
      cartId: cart.cartId,
      shippingAddressId: "synthetic-address-1",
      payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
    },
    cart.quote,
  );
  return {
    id,
    order: () => db("orders").where({ ...scope, id }),
    inventory: () =>
      db("inventory")
        .where({ ...scope, sku_id: sku })
        .first(),
    movements: () =>
      db("stock_movement")
        .where({ ...scope, order_id: id })
        .orderBy("occurred_at")
        .pluck("kind"),
  };
}

async function nextMessage(channel: Channel, queue: string) {
  for (let i = 0; i < 120; i++) {
    const message = await channel.get(queue, { noAck: false });
    if (message) return message;
    await delay(100);
  }
  throw new Error("Expected RabbitMQ message did not arrive");
}

async function crashAfterProcessing() {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const { setTimeout: delay } = require('node:timers/promises');
    const knex = require('knex');
    const { connectRabbit, rabbitEndpoint, paymentQueue } = require('./apps/api/dist/messaging/rabbitmq');
    const { createPaymentHandler } = require('./apps/api/dist/messaging/payment-consumer');
    const { createCardSimulator } = require('./apps/api/dist/payments/simulator');
    const { createPaymentProcessor } = require('./apps/api/dist/payments/processing');
    (async () => {
      const db = knex({ client: 'pg', connection: process.env.STOREFRONT_TEST_DATABASE_URL });
      const broker = await connectRabbit(rabbitEndpoint(process.env.RABBITMQ_TEST_URL));
      const channel = await broker.createChannel();
      const handle = createPaymentHandler(db, createPaymentProcessor(db, createCardSimulator(db)).advance);
      for (let i = 0; i < 80; i++) {
        const job = await channel.get(paymentQueue, { noAck: false });
        if (job) {
          process.send(await handle(job));
          return;
        }
        await delay(100);
      }
      throw new Error('No job arrived for the crash test');
    })().catch(() => process.exit(1));
  `,
    ],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  const exit = once(child, "exit");
  const timeout = AbortSignal.timeout(10_000);
  try {
    const [receipt] = await Promise.race([
      once(child, "message", { signal: timeout }),
      exit.then(() => {
        throw new Error("Worker exited before its database commit");
      }),
    ]);
    expect(receipt).toBe("processed");
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    expect((await exit)[1]).toBe("SIGKILL");
  }
}

test("T-06 recovers a confirmed publish and a killed consumer without duplicating checkout effects", async () => {
  const cart = await checkout();
  const processor = createPaymentProcessor(db, createCardSimulator(db));
  const outbox = createPaymentOutbox(db);
  const publish = createConfirmedPublisher(publisher);
  expect(await processor.poll()).toBe(0);
  expect(
    await db("payment_attempt").where({ ...scope, order_id: cart.id }),
  ).toHaveLength(0);

  const [initial] = await outbox.claim();
  assert(initial);
  expect(initial.envelope.aggregateId).toBe(cart.id);
  const messageId = initial.envelope.messageId;
  expect(await outbox.claim()).toEqual([]);
  await publish(initial);
  const delivery = () => db("outbox_delivery").where({ message_id: messageId });
  expect(await delivery().first()).toMatchObject({
    status: "PENDING",
    attempts: 1,
    confirmed_at: null,
  });

  await crashAfterProcessing();
  expect(await cart.order().first()).toMatchObject({ state: "CONFIRMED" });
  expect(
    await db("inbox").where({ ...scope, message_id: messageId }),
  ).toHaveLength(1);

  await delivery().update({ available_at: db.fn.now() });
  const [recovered] = await outbox.claim();
  assert(recovered);
  expect(recovered.envelope).toEqual(initial.envelope);
  expect(await outbox.confirm(initial)).toBe(0);
  await publish(recovered);
  expect(await outbox.confirm(recovered)).toBe(1);

  const channel = await broker.createChannel();
  try {
    const handle = createPaymentHandler(db, processor.advance);
    const flags = [];
    for (let i = 0; i < 2; i++) {
      const message = await nextMessage(channel, paymentQueue);
      flags.push(message.fields.redelivered);
      expect(await handle(message)).toBe("duplicate");
      channel.ack(message);
    }
    expect(flags).toContain(true);
  } finally {
    await channel.close();
  }
  expect(await delivery().first()).toMatchObject({
    status: "CONFIRMED",
    attempts: 2,
    relay_token: null,
  });
  expect(await cart.inventory()).toMatchObject({ physical: 0, reserved: 0 });
  expect(await cart.movements()).toEqual(["RESERVE", "CONSUME"]);
  const attempt = await db("payment_attempt")
    .where({ ...scope, order_id: cart.id })
    .first();
  expect(
    await db("sim_card_operation").where({
      ...scope,
      simulator_payment_id: attempt.id,
      kind: "CAPTURE",
    }),
  ).toHaveLength(1);
}, 25_000);

test("an unroutable job stays pending while the SQL recovery path completes payment", async () => {
  const cart = await checkout();
  const outbox = createPaymentOutbox(db);
  const publish = createConfirmedPublisher(publisher);
  const [delivery] = await outbox.claim();
  assert(delivery);
  const row = () =>
    db("outbox_delivery").where("message_id", delivery.envelope.messageId);
  await publisher.unbindQueue(
    paymentQueue,
    paymentExchange,
    delivery.destination,
  );
  try {
    await expect(publish(delivery)).rejects.toThrow("unroutable");
    await outbox.defer(delivery);
    expect(await row().first()).toMatchObject({
      status: "PENDING",
      confirmed_at: null,
      relay_token: null,
    });
    expect(await outbox.claim()).toEqual([]);
    await cart.order().update({ payment_next_at: db.fn.now() });
    expect(
      await createPaymentProcessor(db, createCardSimulator(db)).poll(),
    ).toBe(0);
    expect(await cart.order().first()).toMatchObject({ state: "CONFIRMED" });
    expect(await cart.movements()).toEqual(["RESERVE", "CONSUME"]);
  } finally {
    await publisher.bindQueue(
      paymentQueue,
      paymentExchange,
      delivery.destination,
    );
  }
  await row().update({ available_at: db.fn.now() });
  const [recovered] = await outbox.claim();
  assert(recovered);
  await publish(recovered);
  await outbox.confirm(recovered);
  const channel = await broker.createChannel();
  try {
    const message = await nextMessage(channel, paymentQueue);
    const processor = createPaymentProcessor(db, createCardSimulator(db));
    await createPaymentHandler(db, processor.advance)(message);
    channel.ack(message);
  } finally {
    await channel.close();
  }
  expect(await cart.movements()).toEqual(["RESERVE", "CONSUME"]);
}, 15_000);

test("reconciliation delivered before the original payment job keeps an expired checkout cancelled", async () => {
  const cart = await checkout();
  await cart.order().update({
    created_at: db.raw("statement_timestamp() - interval '31 minutes'"),
    reservation_expires_at: db.raw(
      "statement_timestamp() - interval '1 minute'",
    ),
    hard_deadline: db.raw("statement_timestamp() + interval '29 minutes'"),
  });
  expect(await createCheckoutStore(db).expirePending()).toBe(1);
  const outbox = createPaymentOutbox(db);
  const jobs = await outbox.claim();
  const expired = jobs.find(
    ({ destination }) => destination === "ec.order.reconcile.v1",
  );
  const payment = jobs.find(
    ({ destination }) => destination === "ec.payment.process.v1",
  );
  assert(expired && payment);
  const publish = createConfirmedPublisher(publisher);
  const channel = await broker.createChannel();
  const processor = createPaymentProcessor(db, createCardSimulator(db));
  const handle = createPaymentHandler(db, processor.advance);
  try {
    for (const job of [expired, payment]) {
      await publish(job);
      expect(await outbox.confirm(job)).toBe(1);
      const message = await nextMessage(channel, paymentQueue);
      expect(message.fields.routingKey).toBe(job.destination);
      expect(await handle(message)).toBe("processed");
      channel.ack(message);
    }
  } finally {
    await channel.close();
  }
  expect(await cart.order().first()).toMatchObject({ state: "CANCELLED" });
  expect(
    await db("payment_attempt").where({ ...scope, order_id: cart.id }),
  ).toHaveLength(0);
  expect(await cart.inventory()).toMatchObject({ physical: 1, reserved: 0 });
  expect(await cart.movements()).toEqual(["RESERVE", "EXPIRE"]);
}, 15_000);

test("invalid jobs go directly to the DLQ and transient failures exhaust the broker retry limit", async () => {
  const cart = await checkout();
  const outbox = createPaymentOutbox(db);
  const publish = createConfirmedPublisher(publisher);
  const [delivery] = await outbox.claim();
  assert(delivery);
  const processPayment = createPaymentHandler(
    db,
    createPaymentProcessor(db, createCardSimulator(db)).advance,
  );
  const outcomes: string[] = [];
  const consumer = await broker.createChannel();
  const inspect = await broker.createChannel();
  const stop = await consumePayments(
    consumer,
    async (message) => {
      if (message.content.includes('"schemaVersion":7'))
        return processPayment(message);
      throw new Error("Test recoverable processing failure");
    },
    (reason) => outcomes.push(reason),
  );
  try {
    await publish({
      ...delivery,
      envelope: { ...delivery.envelope, schemaVersion: 7 },
    });
    const invalid = await nextMessage(inspect, paymentDlq);
    expect(invalid.properties.headers?.["x-first-death-reason"]).toBe(
      "rejected",
    );
    inspect.ack(invalid);

    const start = Date.now();
    await publish(delivery);
    await outbox.confirm(delivery);
    const exhausted = await nextMessage(inspect, paymentDlq);
    expect(exhausted.properties.headers?.["x-first-death-reason"]).toBe(
      "delivery_limit",
    );
    expect(Date.now() - start).toBeGreaterThanOrEqual(3000);
    expect(outcomes).toEqual(["invalid", "retry", "retry", "retry", "retry"]);
    inspect.ack(exhausted);
  } finally {
    await stop();
    await Promise.all([consumer.close(), inspect.close()]);
  }
  expect(
    await db("inbox").where({
      ...scope,
      message_id: delivery.envelope.messageId,
    }),
  ).toHaveLength(0);
  expect(await cart.inventory()).toMatchObject({ physical: 1, reserved: 1 });
}, 20_000);
