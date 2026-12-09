import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import knex, { type Knex } from "knex";
import { trace } from "@opentelemetry/api";
import pino from "pino";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "../src/app";
import { createStorefrontStore } from "../src/storefront/store";
import type { CatalogPage } from "../src/storefront/types";

let db: Knex;
let client: ReturnType<typeof request>;
const ownerHashes: string[] = [];

beforeAll(() => {
  const url = process.env.STOREFRONT_TEST_DATABASE_URL;
  assert(
    url,
    "STOREFRONT_TEST_DATABASE_URL must point to a disposable database",
  );
  assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname));
  db = knex({ client: "pg", connection: url });
  client = request(
    createApp({
      checkReadiness: async () => {},
      logger: pino({ level: "silent" }),
      tracer: trace.getTracer("storefront-test"),
      storefront: createStorefrontStore(db),
    }),
  );
});

afterAll(async () => {
  if (!db) return;
  try {
    const carts = await db("cart")
      .whereIn("owner_hash", ownerHashes)
      .pluck("id");
    await db("cart_item").whereIn("cart_id", carts).delete();
    await db("cart").whereIn("owner_hash", ownerHashes).delete();
  } finally {
    await db.destroy();
  }
});

function guest() {
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  ownerHashes.push(hash);
  return { header: `Bearer ${token}`, hash };
}

async function item() {
  const response = await client.get("/v1/catalog").expect(200);
  const data = response.body as CatalogPage;
  const item = data.items[0];
  assert(item);
  return item;
}

test("the catalog searches both languages, filters and paginates in stable order", async () => {
  const first = await client.get("/v1/catalog?limit=3").expect(200);
  const next = await client.get("/v1/catalog?limit=3&page=2").expect(200);
  const codes = [...first.body.items, ...next.body.items].map(
    (entry) => entry.code,
  );
  expect(new Set(codes).size).toBe(6);
  expect(first.body).toMatchObject({ hasMore: true, page: 1 });

  const filter = await client
    .get("/v1/catalog")
    .query({
      q: "bottle",
      category: "hydration",
      sort: "price-asc",
      minMinor: 8000,
      maxMinor: 11000,
      available: 1,
    })
    .expect(200);
  expect(
    filter.body.items.map((entry: { unitMinor: number }) => entry.unitMinor),
  ).toEqual([8990, 10990]);
  const out = await client
    .get("/v1/catalog")
    .query({ q: "Vaga-lume", available: 1 })
    .expect(200);
  expect(out.body.items).toEqual([]);
  expect(
    (await client.get("/v1/catalog").query({ q: "%_" }).expect(200)).body.items,
  ).toEqual([]);
  await client.get("/v1/catalog?limit=25").expect(400);
});

test("cart mutations serialize by anonymous session and validate untrusted input", async () => {
  const product = await item();
  const path = `/v1/cart/items/${product.id}`;
  const buyer = guest();
  const other = guest();
  await client.get("/v1/cart").expect(401);
  await client
    .post(path)
    .set("Authorization", buyer.header)
    .send({ quantity: 1, unitMinor: 1 })
    .expect(400);
  await Promise.all(
    [1, 1].map((quantity) =>
      client
        .post(path)
        .set("Authorization", buyer.header)
        .send({ quantity })
        .expect(200),
    ),
  );
  const result = await client
    .get("/v1/cart")
    .set("Authorization", buyer.header)
    .expect(200);
  expect(result.body).toMatchObject({
    count: 2,
    totalMinor: 2 * product.unitMinor,
  });
  expect(await db("cart").where("owner_hash", buyer.hash)).toHaveLength(1);
  expect(
    (
      await client
        .get("/v1/cart")
        .set("Authorization", other.header)
        .expect(200)
    ).body.count,
  ).toBe(0);
  await client
    .put(path)
    .set("Authorization", buyer.header)
    .send({ quantity: 0 })
    .expect(200);
  expect(
    (
      await client
        .get("/v1/cart")
        .set("Authorization", buyer.header)
        .expect(200)
    ).body.items,
  ).toEqual([]);
});

test("the checkout preview recalculates prices and rejects unavailable stock without reserving it", async () => {
  const product = await item();
  const buyer = guest();
  const preview = "/v1/cart/checkout-preview";
  const set = `/v1/cart/items/${product.id}`;
  const sku = () => db("catalog_sku").where("id", product.id);
  const stock = () => db("inventory").where("sku_id", product.id);
  const stockBefore = await stock().first();
  await client.get(preview).set("Authorization", buyer.header).expect(409);
  await client
    .put(set)
    .set("Authorization", buyer.header)
    .send({ quantity: 2 })
    .expect(200);
  try {
    const changedPrice = product.unitMinor + 100;
    await sku().update({ price_minor: changedPrice });
    const checkout = await client
      .get(preview)
      .set("Authorization", buyer.header)
      .expect(200);
    expect(checkout.body).toMatchObject({
      currency: "BRL",
      totalMinor: 2 * changedPrice,
      shippingMinor: 0,
      discountMinor: 0,
      items: [
        {
          code: product.code,
          quantity: 2,
          unitMinor: changedPrice,
          priceChanged: true,
        },
      ],
    });
    expect(await stock().first()).toEqual(stockBefore);
    await stock().update({ physical: 1 });
    await client
      .get(preview)
      .set("Authorization", buyer.header)
      .expect(409, { code: "CART_REVIEW_REQUIRED" });
    await client
      .put(set)
      .set("Authorization", buyer.header)
      .send({ quantity: 3 })
      .expect(409);
    const cart = await client
      .get("/v1/cart")
      .set("Authorization", buyer.header)
      .expect(200);
    expect(cart.body.items[0]).toMatchObject({
      quantity: 2,
      purchasable: false,
    });
  } finally {
    await sku().update({ price_minor: product.unitMinor });
    await stock().update({ physical: stockBefore.physical });
  }
});
