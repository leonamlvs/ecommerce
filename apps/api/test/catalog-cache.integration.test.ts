import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { trace } from "@opentelemetry/api";
import { createClient } from "@redis/client";
import knex, { type Knex } from "knex";
import pino from "pino";
import request from "supertest";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createApp } from "../src/app";
import { createLocalDemo } from "../src/demo/reset";
import {
  standaloneScope,
  type OperationScope,
} from "../src/persistence/operation-scope";
import { createRuntime } from "../src/runtime";
import {
  catalogCacheKey,
  createCatalogCache,
  type CatalogCache,
} from "../src/storefront/catalog-cache";
import { createCheckoutStore } from "../src/storefront/checkout";
import {
  createStorefrontStore,
  type CatalogQuery,
} from "../src/storefront/store";
import type { CatalogItem, CatalogPage } from "../src/storefront/types";

const url = "/v1/catalog";
const query: CatalogQuery = {
  search: "",
  available: false,
  sort: "featured",
  page: 1,
  limit: 6,
};
let db: Knex;
let redis: ReturnType<typeof createClient>;
let cache: CatalogCache;
let catalog: ReturnType<typeof request>;
let databaseUrl: string;
let redisUrl: string;

function local(name: string) {
  const value = process.env[name];
  assert(
    value && new URL(value).hostname === "127.0.0.1",
    "A disposable loopback test service is required",
  );
  return value;
}

function api(
  source: CatalogCache | undefined,
  scope: OperationScope = "standalone",
) {
  return request(
    createApp({
      checkReadiness: async () => {},
      logger: pino({ level: "silent" }),
      tracer: trace.getTracer("catalog-cache-test"),
      storefront: createStorefrontStore(db, scope, source),
      checkout: createCheckoutStore(db),
    }),
  );
}

beforeAll(async () => {
  databaseUrl = local("CATALOG_CACHE_TEST_DATABASE_URL");
  redisUrl = local("CATALOG_CACHE_TEST_REDIS_URL");
  db = knex({ client: "pg", connection: databaseUrl });
  redis = createClient({
    url: redisUrl,
    disableClientInfo: true,
    socket: { reconnectStrategy: false },
  });
  redis.on("error", () => {});
  await redis.connect();
  cache = createCatalogCache(redisUrl, "cache-test");
  await vi.waitFor(() => expect(cache.available()).toBe(true));
  catalog = api(cache);
});

afterAll(async () => {
  cache?.close();
  if (redis?.isOpen) redis.destroy();
  await db?.destroy();
});

async function revision() {
  const row = await db("catalog_cache_revision")
    .where(standaloneScope)
    .first<{ revision: string }>("revision");
  assert(row);
  return row.revision;
}

async function getPage(path = url) {
  return (await catalog.get(path).expect(200)).body as CatalogPage;
}

function first(page: CatalogPage): CatalogItem {
  assert(page.items[0]);
  return page.items[0];
}

test("a warm page skips the catalog query, expires and recovers from invalid Redis data", async () => {
  const current = await revision();
  const key = cache.key(standaloneScope, current, query);
  const expected = await getPage();
  const serialized = await redis.get(key);
  assert(serialized);
  expect(JSON.parse(serialized).items[0]).not.toHaveProperty("available");
  expect(await redis.pTTL(key)).toBeGreaterThan(0);
  expect(await redis.pTTL(key)).toBeLessThanOrEqual(60_000);

  const selects: string[] = [];
  const record = ({ sql }: { sql: string }) => selects.push(sql);
  db.on("query", record);
  try {
    expect(await getPage()).toEqual(expected);
    expect(
      selects.some((sql) => sql.includes('"catalog_product" as "product"')),
    ).toBe(false);
    expect(selects.some((sql) => sql.includes('"inventory"'))).toBe(true);
  } finally {
    db.removeListener("query", record);
  }

  await redis.set(key, "damaged", { EX: 60 });
  expect(await getPage()).toEqual(expected);
  expect(await redis.get(key)).toBe(serialized);
  await redis.set(key, serialized, { PX: 25 });
  await vi.waitFor(async () => expect(await redis.get(key)).toBeNull());
  expect(await getPage()).toEqual(expected);
  expect(await redis.get(key)).toBe(serialized);
  const filtered = "/v1/catalog?sort=price-desc&category=hydration&limit=2";
  expect(await getPage(filtered)).toEqual(
    (await api(undefined).get(filtered).expect(200)).body,
  );
});

test("metadata invalidation follows commit, survives rollback and rechecks a racing cache hit", async () => {
  const product = first(await getPage());
  const old = await revision();
  const oldKey = cache.key(standaloneScope, old, query);
  const sku = () =>
    db("catalog_sku").where({ ...standaloneScope, id: product.id });
  const patchedPrice = product.unitMinor + 12;
  const writer = await db.transaction();
  try {
    await writer("catalog_sku")
      .where({ ...standaloneScope, id: product.id })
      .update({ price_minor: patchedPrice });
    expect(await revision()).toBe(old);
    expect(first(await getPage()).unitMinor).toBe(product.unitMinor);
    const racingReader = api({
      ...cache,
      async get(key, parameters) {
        const entry = await cache.get(key, parameters);
        assert(entry, "The old entry must already be warm");
        await writer.commit();
        return entry;
      },
    });
    const page = (await racingReader.get(url).expect(200)).body as CatalogPage;
    expect(first(page).unitMinor).toBe(patchedPrice);
    expect(await revision()).not.toBe(old);
    expect(await redis.get(oldKey)).not.toBeNull();
    expect(first(await getPage()).unitMinor).toBe(patchedPrice);
    const committed = await revision();

    const rolledBack = await db.transaction();
    await rolledBack("catalog_product")
      .where({ ...standaloneScope, slug: product.slug })
      .update({ published: false });
    await rolledBack.rollback();
    expect(await revision()).toBe(committed);
    expect(first(await getPage()).id).toBe(product.id);

    const metadata = () =>
      db("catalog_product").where({ ...standaloneScope, slug: product.slug });
    try {
      await metadata().update({ published: false });
      expect(
        (await getPage()).items.some((item) => item.id === product.id),
      ).toBe(false);
    } finally {
      await metadata().update({ published: true });
    }
  } finally {
    if (!writer.isCompleted()) await writer.rollback();
    await sku().update({ price_minor: product.unitMinor });
  }
});

test("cached catalog discovery never substitutes for live stock or checkout", async () => {
  const product = first(await getPage());
  const current = await revision();
  const key = cache.key(standaloneScope, current, query);
  const metadata = await redis.get(key);
  const buyer = () => "Bearer " + randomBytes(32).toString("base64url");
  const inventory = db("inventory").where({
    ...standaloneScope,
    sku_id: product.id,
  });
  await inventory.clone().update({ physical: 1, reserved: 0 });
  const quotes = await Promise.all(
    [buyer(), buyer()].map(async (authorization) => {
      await catalog
        .put(`/v1/cart/items/${product.id}`)
        .set("Authorization", authorization)
        .send({ quantity: 1 })
        .expect(200);
      const { body } = await catalog
        .get("/v1/cart/checkout-preview")
        .set("Authorization", authorization)
        .expect(200);
      return {
        authorization,
        quote: body.quote as string,
        cartId: body.cartId as string,
      };
    }),
  );
  const place = ({ authorization, quote, cartId }: (typeof quotes)[number]) =>
    catalog
      .post("/v1/orders")
      .set("Authorization", authorization)
      .set("Checkout-Quote", quote)
      .set("Idempotency-Key", randomUUID())
      .send({
        cartId,
        shippingAddressId: "synthetic-address-1",
        payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
      });
  const [winner, other] = quotes;
  assert(winner && other);
  await place(winner).expect(201);
  await place(other).expect(409);
  expect(await inventory.clone().first()).toMatchObject({
    physical: 1,
    reserved: 1,
  });
  expect(await revision()).toBe(current);
  expect(await redis.get(key)).toBe(metadata);
  expect(first(await getPage()).available).toBe(0);
  expect(
    (await getPage(url + "?available=1")).items.some(
      (item) => item.id === product.id,
    ),
  ).toBe(false);
});

test("cache keys and catalog rows are isolated by demo session and generation", async () => {
  const demo = createLocalDemo(db);
  const sessionId = randomUUID();
  const otherId = randomUUID();
  const ownerHash = randomBytes(32).toString("hex");
  await demo.bootstrap(sessionId, ownerHash);
  await demo.bootstrap(otherId, ownerHash);
  const firstGeneration = { sessionId, generation: 1, ownerHash };
  const firstStore = createStorefrontStore(db, firstGeneration, cache);
  const otherStore = createStorefrontStore(
    db,
    { sessionId: otherId, generation: 1, ownerHash },
    cache,
  );
  const original = first(await firstStore.list(query));
  const sku = db("catalog_sku").where({
    session_id: sessionId,
    generation: 1,
    id: original.id,
  });
  await sku.update({ price_minor: original.unitMinor + 412 });
  expect(first(await firstStore.list(query)).unitMinor).toBe(
    original.unitMinor + 412,
  );
  expect(first(await otherStore.list(query)).unitMinor).toBe(
    original.unitMinor,
  );
  await demo.reset(sessionId, ownerHash, randomUUID(), 1);
  await expect(firstStore.list(query)).rejects.toThrow(
    "Demo session generation is unavailable",
  );
  expect(
    first(
      await createStorefrontStore(
        db,
        { ...firstGeneration, generation: 2 },
        cache,
      ).list(query),
    ).unitMinor,
  ).toBe(original.unitMinor);
});

test("the runtime falls back to SQL when a connected Redis stops responding", async () => {
  const target = new URL(redisUrl);
  const redisPort = Number(target.port);
  const forwarded = new Set<ReturnType<typeof createConnection>>();
  let stall = false;
  const proxy = createServer((client) => {
    const upstream = createConnection({
      host: target.hostname,
      port: redisPort,
    });
    for (const socket of [client, upstream]) forwarded.add(socket);
    client.pipe(upstream);
    upstream.on("data", (chunk) => {
      if (!stall) client.write(chunk);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("close", () => {
      upstream.destroy();
      forwarded.delete(client);
      forwarded.delete(upstream);
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  target.port = String((proxy.address() as AddressInfo).port);
  const runtime = createRuntime({
    DATABASE_URL: databaseUrl,
    CATALOG_REDIS_URL: target.href,
    NODE_ENV: "test",
  });
  try {
    const routed = request(createApp(runtime));
    const current = await revision();
    const key = catalogCacheKey("test", standaloneScope, current, query);
    const expected = (await api(undefined).get(url).expect(200))
      .body as CatalogPage;
    await vi.waitFor(async () => {
      expect((await routed.get(url).expect(200)).body).toEqual(expected);
      expect(await redis.get(key)).not.toBeNull();
    });
    stall = true;
    await routed.get("/health/ready").expect(200);
    const start = performance.now();
    expect((await routed.get(url).expect(200)).body).toEqual(expected);
    expect(performance.now() - start).toBeLessThan(500);
  } finally {
    await runtime.close();
    for (const socket of forwarded) socket.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});
