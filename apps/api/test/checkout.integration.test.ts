import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { trace } from "@opentelemetry/api";
import knex, { type Knex } from "knex";
import pino from "pino";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app";
import {
  IdempotencyConflict,
  runIdempotent,
} from "../src/persistence/idempotency";
import {
  createCheckoutStore,
  type CheckoutStore,
} from "../src/storefront/checkout";
import { createStorefrontStore } from "../src/storefront/store";
import { finishReservation } from "../src/storefront/reservations";
import type { CartSnapshot, OrderView } from "../src/storefront/types";

let db: Knex;
let client: ReturnType<typeof request>;
let checkout: CheckoutStore;
const owners: string[] = [];
const skus: string[] = [];
const products: string[] = [];
const scope = {
  session_id: "00000000-0000-0000-0000-000000000000",
  generation: 0,
};

beforeAll(() => {
  const url = process.env.STOREFRONT_TEST_DATABASE_URL;
  assert(
    url,
    "STOREFRONT_TEST_DATABASE_URL must point to a disposable database",
  );
  assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname));
  db = knex({ client: "pg", connection: url });
  checkout = createCheckoutStore(db);
  client = request(
    createApp({
      checkReadiness: async () => {},
      logger: pino({ level: "silent" }),
      tracer: trace.getTracer("checkout-test"),
      storefront: createStorefrontStore(db),
      checkout,
    }),
  );
});

afterAll(async () => {
  if (!db) return;
  try {
    await db.transaction(async (trx) => {
      const carts = await trx("cart")
        .where(scope)
        .whereIn("owner_hash", owners)
        .pluck("id");
      const orders = await trx("orders")
        .where(scope)
        .whereIn("cart_id", carts)
        .pluck("id");
      const messages = await trx("outbox")
        .where(scope)
        .whereIn("aggregate_id", orders)
        .pluck("message_id");
      await trx("outbox_delivery").whereIn("message_id", messages).delete();
      await trx("outbox").whereIn("message_id", messages).delete();
      for (const table of [
        "stock_movement",
        "reservation",
        "payment",
        "order_item",
      ]) {
        await trx(table).where(scope).whereIn("order_id", orders).delete();
      }
      await trx("orders").where(scope).whereIn("id", orders).delete();
      await trx("idempotency_record")
        .where(scope)
        .whereIn("actor_id", owners)
        .delete();
      await trx("cart_item").where(scope).whereIn("cart_id", carts).delete();
      await trx("cart").where(scope).whereIn("id", carts).delete();
      await trx("inventory").where(scope).whereIn("sku_id", skus).delete();
      await trx("catalog_sku").where(scope).whereIn("id", skus).delete();
      await trx("catalog_product")
        .where(scope)
        .whereIn("id", products)
        .delete();
    });
  } finally {
    await db.destroy();
  }
});

async function sku(physical: number, price = 1200) {
  const product = randomUUID();
  const id = randomUUID();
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
      id,
      product_id: product,
      code: id,
      price_minor: price,
      currency: "BRL",
    });
    await trx("inventory").insert({ ...scope, sku_id: id, physical });
  });
  products.push(product);
  skus.push(id);
  return id;
}

test("scoped orders share durable generation and session quotas under concurrent inserts", async () => {
  const sessionId = randomUUID();
  const ownerHash = "a".repeat(64);
  const sessionRows = { session_id: sessionId };
  const insertOrders = (
    trx: Knex,
    generation: number,
    cartId: string,
    count: number,
  ) =>
    trx.raw<{ rows: { id: string }[] }>(
      `INSERT INTO orders (session_id, generation, cart_id, id, shipping_address_id,
        state, currency, subtotal_minor, shipping_minor, discount_minor, total_minor,
        created_at, reservation_expires_at, hard_deadline)
      SELECT ?, ?, ?, gen_random_uuid(), 'synthetic-address-1',
        'PENDING', 'BRL', 1200, 0, 0, 1200, statement_timestamp(),
        statement_timestamp() + interval '30 minutes', statement_timestamp() + interval '60 minutes'
      FROM generate_series(1, ?::integer) RETURNING id`,
      [sessionId, generation, cartId, count],
    );
  const cartFor = async (generation: number) => {
    const id = randomUUID();
    await db("cart").insert({
      ...sessionRows,
      generation,
      id,
      owner_hash: ownerHash,
    });
    return id;
  };
  try {
    await db("demo_session_local").insert({
      ...sessionRows,
      current_generation: 1,
      state: "READY",
      seed_version: "test",
      local_owner_hash: ownerHash,
      expires_at: db.raw("clock_timestamp() + interval '5 minutes'"),
    });
    const cartId = await cartFor(1);
    const {
      rows: [historical],
    } = await insertOrders(db, 1, cartId, 99);
    assert(historical);
    const makeRequest = (generation: number) => ({
      scope: { sessionId, generation, ownerHash },
      operation: "order.create",
      actorId: ownerHash,
      key: randomUUID(),
      canonicalHash: ownerHash,
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    });
    const persist =
      (cart: string) =>
      async (trx: Knex.Transaction, { generation }: { generation: number }) => {
        const {
          rows: [order],
        } = await insertOrders(trx, generation, cart, 1);
        assert(order);
        return {
          response_status: 201,
          response_body: {},
          resource_id: order.id,
        };
      };
    const first = makeRequest(1);
    const second = makeRequest(1);
    const result = await Promise.allSettled([
      runIdempotent(db, first, persist(cartId)),
      runIdempotent(db, second, persist(cartId)),
    ]);
    const winner = result[0].status === "fulfilled" ? 0 : 1;
    const loser = winner === 0 ? 1 : 0;
    const receipt = result[winner];
    assert(receipt.status === "fulfilled");
    expect(result[loser]).toMatchObject({
      status: "rejected",
      reason: { code: "P0101" },
    });
    const accepted = winner === 0 ? first : second;
    await expect(runIdempotent(db, accepted, persist(cartId))).resolves.toEqual(
      receipt.value,
    );
    await expect(
      runIdempotent(
        db,
        { ...accepted, canonicalHash: "b".repeat(64) },
        persist(cartId),
      ),
    ).rejects.toBeInstanceOf(IdempotencyConflict);
    expect(
      await db("idempotency_record").where(sessionRows).pluck("key"),
    ).toEqual([accepted.key]);
    await db("orders")
      .where({ ...sessionRows, generation: 1, id: historical.id })
      .delete();
    await expect(
      runIdempotent(db, makeRequest(1), persist(cartId)),
    ).rejects.toMatchObject({ code: "P0101" });

    for (const generation of [2, 3]) {
      await db("demo_session_local")
        .where(sessionRows)
        .update({ current_generation: generation });
      await insertOrders(db, generation, await cartFor(generation), 100);
    }
    await db("demo_session_local")
      .where(sessionRows)
      .update({ current_generation: 4 });
    const fresh = await cartFor(4);
    await expect(
      runIdempotent(db, makeRequest(4), persist(fresh)),
    ).rejects.toMatchObject({ code: "P0102" });
    expect(await db("orders").where({ ...sessionRows, generation: 4 })).toEqual(
      [],
    );
    expect(
      await db("demo_order_usage")
        .where(sessionRows)
        .orderBy("generation")
        .pluck("accepted"),
    ).toEqual(["300", "100", "100", "100"]);
  } finally {
    await db.transaction(async (trx) => {
      for (const table of [
        "idempotency_record",
        "orders",
        "cart",
        "demo_order_usage",
        "demo_session_local",
      ])
        await trx(table).where(sessionRows).delete();
    });
  }
});

function guest() {
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  owners.push(hash);
  return { header: `Bearer ${token}`, hash };
}

async function review(header: string) {
  const response = await client
    .get("/v1/cart/checkout-preview")
    .set("Authorization", header)
    .expect(200);
  const { cartId, quote } = response.body as CartSnapshot;
  assert(cartId && quote);
  return { cartId, quote, key: randomUUID(), header };
}

async function cart(...ids: string[]) {
  const { header, hash } = guest();
  for (const id of ids) {
    await client
      .put(`/v1/cart/items/${id}`)
      .set("Authorization", header)
      .send({ quantity: 1 })
      .expect(200);
  }
  return { ...(await review(header)), hash };
}

function place(
  attempt: Awaited<ReturnType<typeof review>>,
  instrumentRef = "synthetic-card-1",
) {
  return client
    .post("/v1/orders")
    .set("Authorization", attempt.header)
    .set("Idempotency-Key", attempt.key)
    .set("Checkout-Quote", attempt.quote)
    .send({
      cartId: attempt.cartId,
      shippingAddressId: "synthetic-address-1",
      payment: { method: "CARD", instrumentRef },
    });
}

function inventory(id: string) {
  return db("inventory").where({ ...scope, sku_id: id });
}

test("settlement rejects missing or inconsistent reservations without applying stock effects", async () => {
  const id = await sku(2);
  const order = (await place(await cart(id)).expect(201)).body as OrderView;
  await expect(
    db.transaction(async (trx) => {
      await trx("inventory")
        .where({ ...scope, sku_id: id })
        .update({ reserved: 0 });
      await finishReservation(trx, scope, order.orderId, "CONSUME");
    }),
  ).rejects.toThrow("Reserved inventory is inconsistent");
  expect(await inventory(id).first()).toMatchObject({
    physical: 2,
    reserved: 1,
  });
  expect(
    await db("reservation")
      .where({ ...scope, order_id: order.orderId })
      .first(),
  ).toMatchObject({ state: "ACTIVE" });
  await db.transaction((trx) =>
    finishReservation(trx, scope, order.orderId, "RELEASE"),
  );
  await expect(
    db.transaction((trx) =>
      finishReservation(trx, scope, order.orderId, "RELEASE"),
    ),
  ).rejects.toThrow("Order has no active reservations");
  expect(await inventory(id).first()).toMatchObject({
    physical: 2,
    reserved: 0,
  });
  expect(
    await db("stock_movement").where({
      ...scope,
      order_id: order.orderId,
      kind: "RELEASE",
    }),
  ).toHaveLength(1);
});

test("two carts compete for one unit and the order is visible only to its owner", async () => {
  const id = await sku(1);
  const attempts = await Promise.all([cart(id), cart(id)] as const);
  await client
    .post("/v1/orders")
    .send({})
    .expect(401, { code: "UNAUTHENTICATED" });
  const results = await Promise.all([place(attempts[0]), place(attempts[1])]);
  expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
  const winner = results[0].status === 201 ? 0 : 1;
  const loser = winner === 0 ? 1 : 0;
  const order = results[winner].body as OrderView;
  expect(order).toMatchObject({
    status: "PENDING",
    currency: "BRL",
    totalMinor: 1200,
  });
  const location = results[winner].headers.location;
  assert(location);
  expect(location).toBe(`/v1/orders/${order.orderId}`);
  await client
    .get(location)
    .set("Authorization", attempts[winner].header)
    .expect(200, order);
  await client
    .get(location)
    .set("Authorization", attempts[loser].header)
    .expect(404);
  await client
    .post("/v1/orders")
    .set("Authorization", attempts[loser].header)
    .set("Idempotency-Key", randomUUID())
    .send({
      cartId: attempts[winner].cartId,
      shippingAddressId: "synthetic-address-1",
      payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
    })
    .expect(404, { code: "CART_NOT_FOUND" });
  expect(
    await db("orders").whereIn(
      "cart_id",
      attempts.map(({ cartId }) => cartId),
    ),
  ).toHaveLength(1);
  expect(await inventory(id).first()).toMatchObject({
    reserved: 1,
    physical: 1,
  });
  expect(
    await db("reservation").where("order_id", order.orderId).first(),
  ).toMatchObject({ state: "ACTIVE", quantity: 1 });
  expect(
    await db("stock_movement").where("order_id", order.orderId).pluck("kind"),
  ).toEqual(["RESERVE"]);
  expect(
    await db("payment").where("order_id", order.orderId).first(),
  ).toMatchObject({ state: "PENDING", amount_minor: 1200, paid_minor: "0" });
  const stored = await db("orders").where("id", order.orderId).first();
  expect(
    stored.reservation_expires_at.getTime() - stored.created_at.getTime(),
  ).toBe(30 * 60_000);
  expect(stored.hard_deadline.getTime() - stored.created_at.getTime()).toBe(
    60 * 60_000,
  );
  const commands = await db("outbox").where({
    aggregate_id: order.orderId,
    type: "payment.process",
  });
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({
    type: "payment.process",
    payload: { orderId: order.orderId },
  });
  expect(
    await db("outbox_delivery")
      .where("message_id", commands[0].message_id)
      .first(),
  ).toMatchObject({ destination: "ec.payment.process.v1", status: "PENDING" });
  expect(
    await db("outbox")
      .where({ aggregate_id: order.orderId, stream_id: "ec.orders" })
      .select("type", "stream_sequence"),
  ).toEqual([{ type: "order.created", stream_sequence: "1" }]);
});

test("concurrent retries reuse the same order and preserve the price snapshot", async () => {
  const id = await sku(3);
  const attempt = await cart(id);
  const responses = await Promise.all(
    Array.from({ length: 10 }, () => place(attempt).expect(201)),
  );
  const [original] = responses;
  assert(original);
  for (const response of responses) {
    expect(response.body).toEqual(original.body);
    expect(response.headers.location).toBe(original.headers.location);
  }
  await place(attempt, "synthetic-card-2").expect(409, {
    code: "CHECKOUT_CONFLICT",
  });
  await place(attempt, "4111111111111111").expect(400, {
    code: "INVALID_CHECKOUT",
  });
  await db("catalog_sku")
    .where({ ...scope, id })
    .update({ price_minor: 1975 });
  await place(attempt).expect(201, original.body);
  const order = original.body as OrderView;
  expect(await db("orders").where("cart_id", attempt.cartId)).toHaveLength(1);
  expect(
    await db("idempotency_record").where("actor_id", attempt.hash),
  ).toHaveLength(1);
  expect(
    await db("order_item").where("order_id", order.orderId).first(),
  ).toMatchObject({ unit_minor: 1200, quantity: 1 });
  expect(await inventory(id).first()).toMatchObject({ reserved: 1 });
  const empty = await client
    .get("/v1/cart")
    .set("Authorization", attempt.header)
    .expect(200);
  expect(empty.body.count).toBe(0);
});

test("a stock shortage leaves every line unchanged and a price change requires a fresh quote", async () => {
  const ids = [await sku(1), await sku(1)].sort();
  const [first, second] = ids;
  assert(first && second);
  const attempt = await cart(first, second);
  await inventory(second).update({ physical: 0 });
  await place(attempt).expect(409, { code: "CHECKOUT_CONFLICT" });
  expect(
    await db("inventory").where(scope).whereIn("sku_id", ids).pluck("reserved"),
  ).toEqual([0, 0]);
  expect(await db("orders").where("cart_id", attempt.cartId)).toHaveLength(0);
  expect(
    await db("idempotency_record").where("actor_id", attempt.hash),
  ).toHaveLength(0);
  expect(await db("cart_item").where("cart_id", attempt.cartId)).toHaveLength(
    2,
  );

  await inventory(second).update({ physical: 1 });
  await db("catalog_sku")
    .where({ ...scope, id: second })
    .update({ price_minor: 1400 });
  await place(attempt).expect(409, { code: "CHECKOUT_CONFLICT" });
  expect(
    await db("inventory").where(scope).whereIn("sku_id", ids).pluck("reserved"),
  ).toEqual([0, 0]);
  const result = await place(await review(attempt.header)).expect(201);
  expect(result.body.totalMinor).toBe(2600);
});

test("an outbox failure rolls back checkout writes and the same key can retry", async () => {
  const ids = [await sku(1), await sku(1)];
  const attempt = await cart(...ids);
  await db.raw(`
    CREATE FUNCTION checkout_test_reject_outbox() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.type = 'payment.process' AND EXISTS (
        SELECT 1 FROM payment
        WHERE order_id = NEW.aggregate_id
          AND instrument_ref = 'synthetic-force-rollback'
      ) THEN
        RAISE EXCEPTION 'Test outbox failure';
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER checkout_test_reject_outbox BEFORE INSERT ON outbox
    FOR EACH ROW EXECUTE FUNCTION checkout_test_reject_outbox();
  `);
  try {
    await place(attempt, "synthetic-force-rollback").expect(503, {
      code: "CHECKOUT_UNAVAILABLE",
    });
    expect(await db("orders").where("cart_id", attempt.cartId)).toHaveLength(0);
    expect(
      await db("inventory")
        .where(scope)
        .whereIn("sku_id", ids)
        .pluck("reserved"),
    ).toEqual([0, 0]);
    expect(
      await db("idempotency_record").where("actor_id", attempt.hash),
    ).toHaveLength(0);
    expect(await db("cart_item").where("cart_id", attempt.cartId)).toHaveLength(
      2,
    );
  } finally {
    await db.raw(`
      DROP TRIGGER checkout_test_reject_outbox ON outbox;
      DROP FUNCTION checkout_test_reject_outbox();
    `);
  }
  await place(attempt, "synthetic-force-rollback").expect(201);
});

test("expiry releases the reservation once across runners, retaining physical stock", async () => {
  const id = await sku(1);
  const attempt = await cart(id);
  const result = await place(attempt).expect(201);
  const order = result.body as OrderView;
  await db("orders")
    .where("id", order.orderId)
    .update({
      created_at: db.raw("statement_timestamp() - interval '31 minutes'"),
      reservation_expires_at: db.raw(
        "statement_timestamp() - interval '1 minute'",
      ),
      hard_deadline: db.raw("statement_timestamp() + interval '29 minutes'"),
    });
  const expired = await Promise.all([
    checkout.expirePending(),
    checkout.expirePending(),
  ]);
  expect(expired.sort()).toEqual([0, 1]);
  expect(await checkout.expirePending()).toBe(0);
  expect(await inventory(id).first()).toMatchObject({
    reserved: 0,
    physical: 1,
  });
  expect(
    await db("reservation").where("order_id", order.orderId).first(),
  ).toMatchObject({ state: "EXPIRED" });
  expect(
    await db("stock_movement")
      .where("order_id", order.orderId)
      .orderBy("kind")
      .pluck("kind"),
  ).toEqual(["EXPIRE", "RESERVE"]);
  expect(
    await db("payment").where("order_id", order.orderId).first(),
  ).toMatchObject({ state: "CANCELLED", paid_minor: "0" });
  expect(
    await db("outbox")
      .where("aggregate_id", order.orderId)
      .whereNull("stream_id")
      .orderBy("type")
      .pluck("type"),
  ).toEqual(["order.expired", "payment.process"]);
  expect(
    await db("outbox")
      .where({ aggregate_id: order.orderId, stream_id: "ec.orders" })
      .orderBy("stream_sequence")
      .select("type", "stream_sequence"),
  ).toEqual([
    { type: "order.created", stream_sequence: "1" },
    { type: "order.cancelled", stream_sequence: "2" },
  ]);
  const current = await client
    .get(`/v1/orders/${order.orderId}`)
    .set("Authorization", attempt.header)
    .expect(200);
  expect(current.body.status).toBe("CANCELLED");
  await place(attempt).expect(201, order);
  expect(await inventory(id).first()).toMatchObject({ reserved: 0 });
  await place(await cart(id)).expect(201);
});
