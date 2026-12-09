import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import knex, { type Knex } from "knex";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../src/app";
import { withReadyDemoGeneration } from "../src/persistence/demo-session";
import { createRuntime } from "../src/runtime";
import type { CatalogPage, CartSnapshot } from "../src/storefront/types";

const base = "/internal/demo/sessions";
const issuer = `http://127.0.0.1:${process.env.KEYCLOAK_PORT ?? "8181"}/realms/ecommerce-local`;
const admin = "ecommerce-demo-admin";
let db: Knex;
let runtime: ReturnType<typeof createRuntime>;
let client: ReturnType<typeof request>;
let env: NodeJS.ProcessEnv;
let directory: string;
let grantFile: string;
let adminToken: string;
let serviceToken: string;
let wrongAudience: string;
let withoutScope: string;
let subject: string;
const sessions: string[] = [];

async function issue(
  clientId: string,
  secret: string | undefined,
  scope: string,
) {
  assert(secret, "Disposable Keycloak credentials are required");
  const response = await fetch(issuer + "/protocol/openid-connect/token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: secret,
      grant_type: "client_credentials",
      scope,
    }),
  });
  assert.equal(response.status, 200);
  const payload = (await response.json()) as { access_token?: string };
  assert(payload.access_token);
  return payload.access_token;
}

function installGrant(integrationId = "local-reset-test") {
  return writeFile(
    grantFile,
    JSON.stringify([
      {
        clientId: admin,
        subject,
        integrationId,
        tenantId: "commerce",
      },
    ]),
    { mode: 0o600 },
  );
}

beforeAll(async () => {
  const url = process.env.DEMO_RESET_TEST_DATABASE_URL;
  assert(
    url,
    "DEMO_RESET_TEST_DATABASE_URL must point to a disposable PostgreSQL",
  );
  assert(["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname));
  db = knex({ client: "pg", connection: url });
  directory = await mkdtemp(join(tmpdir(), "ec-demo-reset-"));
  grantFile = join(directory, "authorization.json");
  env = {
    ...process.env,
    HOST: "127.0.0.1",
    DATABASE_URL: url,
    LOCAL_DEMO_RESET: "enabled",
    SERVICE_AUTH_ISSUER: issuer,
    SERVICE_AUTH_GRANTS_FILE: grantFile,
  };
  const secret = process.env.KEYCLOAK_DEMO_ADMIN_SECRET;
  [adminToken, wrongAudience, withoutScope, serviceToken] = await Promise.all([
    issue(admin, secret, "identity-audience demo:reset"),
    issue(admin, secret, "demo:reset"),
    issue(admin, secret, "identity-audience"),
    issue(
      "ecommerce-service-a",
      process.env.KEYCLOAK_SERVICE_A_SECRET,
      "identity-audience service:context:read",
    ),
  ]);
  const claims = adminToken.split(".")[1];
  assert(claims);
  subject = (
    JSON.parse(Buffer.from(claims, "base64url").toString()) as { sub: string }
  ).sub;
  assert(subject);
  runtime = createRuntime(env);
  client = request(createApp(runtime));
}, 20_000);

beforeEach(() => installGrant());

afterAll(async () => {
  try {
    await runtime?.close();
    if (db) {
      await db.transaction(async (trx) => {
        for (const table of [
          "cart_item",
          "cart",
          "inventory",
          "catalog_sku",
          "catalog_product",
          "demo_reset_local",
          "demo_session_local",
        ]) {
          await trx(table).whereIn("session_id", sessions).delete();
        }
      });
    }
  } finally {
    await db?.destroy();
    if (directory) {
      await rm(grantFile, { force: true });
      await rmdir(directory);
    }
  }
});

function newSession() {
  const id = randomUUID();
  sessions.push(id);
  return id;
}

function bootstrap(id: string, token = adminToken) {
  return client.put(`${base}/${id}`).auth(token, { type: "bearer" });
}

function reset(id: string, resetId = randomUUID(), expectedGeneration = 1) {
  return client
    .post(`${base}/${id}/reset`)
    .auth(adminToken, { type: "bearer" })
    .send({ resetId, expectedGeneration });
}

function catalog(id: string, generation = 1) {
  return client
    .get(`${base}/${id}/generations/${generation}/catalog?limit=24`)
    .auth(adminToken, { type: "bearer" });
}

function cart(id: string, generation = 1) {
  return client
    .get(`${base}/${id}/generations/${generation}/cart`)
    .auth(adminToken, { type: "bearer" });
}

function putItem(id: string, sku: string, quantity: number, generation = 1) {
  return client
    .put(`${base}/${id}/generations/${generation}/cart/items/${sku}`)
    .auth(adminToken, { type: "bearer" })
    .send({ quantity });
}

test("Keycloak audience, dedicated scope, current grant and original session owner are required", async () => {
  const id = newSession();
  const path = `${base}/${id}`;
  await request(createApp({ ...runtime, localDemo: undefined }))
    .put(path)
    .auth(adminToken, { type: "bearer" })
    .expect(404);
  await client.put(path).expect(401).expect("WWW-Authenticate", "Bearer");
  await bootstrap(id, wrongAudience).expect(401);
  await bootstrap(id, serviceToken).expect(403);
  await bootstrap(id, withoutScope).expect(403);
  await bootstrap(id).set("X-Demo-Context", "spoofed").expect(403);
  await client
    .get("/internal/service-context")
    .auth(adminToken, { type: "bearer" })
    .expect(403);
  expect(await db("demo_session_local").where("session_id", id)).toHaveLength(
    0,
  );
  await bootstrap(id).expect(200);
  await writeFile(grantFile, "[]");
  await reset(id).expect(403);
  await installGrant("different-owner");
  await reset(id).expect(404);
  await bootstrap(id).expect(404);
  await cart(id).expect(409);
  expect(await db("demo_reset_local").where("session_id", id)).toHaveLength(0);
});

test("a concurrent reset restores an independent generation and preserves another session and standalone stock", async () => {
  const id = newSession();
  const other = newSession();
  const original = await bootstrap(id).expect(200);
  await bootstrap(id).expect(200, original.body);
  await bootstrap(other).expect(200);
  const items = ((await catalog(id).expect(200)).body as CatalogPage).items;
  const unrelatedItems = (
    (await catalog(other).expect(200)).body as CatalogPage
  ).items;
  const [sku] = items;
  const [unrelatedSku] = unrelatedItems;
  assert(sku && unrelatedSku);
  expect(items).toHaveLength(8);
  await putItem(id, sku.id, 2).expect(200);
  await putItem(other, unrelatedSku.id, 3).expect(200);
  const previousStock = await db("inventory")
    .where({ session_id: "00000000-0000-0000-0000-000000000000" })
    .orderBy("sku_id");
  await db("inventory")
    .where({ session_id: id, generation: 1, sku_id: sku.id })
    .decrement("physical", 1);
  const resetId = randomUUID();
  await reset(id, resetId, 2).expect(409);
  const [first, duplicate] = await Promise.all([
    reset(id, resetId).expect(200),
    reset(id, resetId).expect(200),
  ]);
  expect(first.body).toEqual({ sessionId: id, resetId, generation: 2 });
  expect(duplicate.body).toEqual(first.body);
  await reset(id, resetId, 2).expect(409);
  await reset(id).expect(409);
  await cart(id).expect(409);
  await putItem(id, sku.id, 1).expect(409);
  const restored = ((await catalog(id, 2).expect(200)).body as CatalogPage)
    .items;
  const data = (items: CatalogPage["items"]) =>
    items.map(({ code, currency, unitMinor, available }) => ({
      code,
      currency,
      unitMinor,
      available,
    }));
  expect(data(restored)).toEqual(data(items));
  expect(restored[0]?.id).not.toBe(sku.id);
  expect(((await cart(id, 2).expect(200)).body as CartSnapshot).items).toEqual(
    [],
  );
  expect(((await cart(other).expect(200)).body as CartSnapshot).count).toBe(3);
  expect(
    ((await catalog(other).expect(200)).body as CatalogPage).items,
  ).toEqual(unrelatedItems);
  expect(
    await db("inventory")
      .where({ session_id: "00000000-0000-0000-0000-000000000000" })
      .orderBy("sku_id"),
  ).toEqual(previousStock);
  expect(await db("demo_reset_local").where("session_id", id)).toMatchObject([
    {
      source_generation: "1",
      target_generation: "2",
      completed_at: expect.any(Date),
    },
  ]);
}, 15_000);

test("seed failure leaves an empty fenced generation and the same reset can resume", async () => {
  const id = newSession();
  await bootstrap(id).expect(200);
  const resetId = randomUUID();
  await db.raw(`
    CREATE FUNCTION demo_test_seed_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.generation = 2 AND NEW.slug = 'nuvem' THEN RAISE EXCEPTION 'Test seed failure'; END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER demo_test_seed_failure BEFORE INSERT ON catalog_product
      FOR EACH ROW EXECUTE FUNCTION demo_test_seed_failure();
  `);
  try {
    await reset(id, resetId).expect(503, { code: "DEMO_SESSION_UNAVAILABLE" });
    const response = await client
      .get(`${base}/${id}`)
      .auth(adminToken, { type: "bearer" })
      .expect(200);
    expect(response.body).toMatchObject({
      state: "RESET_FAILED",
      generation: 2,
    });
    expect(
      await db("catalog_product").where({ session_id: id, generation: 2 }),
    ).toHaveLength(0);
    await catalog(id).expect(409);
    await catalog(id, 2).expect(409);
    await reset(id, randomUUID(), 2).expect(409);
  } finally {
    await db.raw(
      "DROP TRIGGER demo_test_seed_failure ON catalog_product; DROP FUNCTION demo_test_seed_failure()",
    );
  }
  await reset(id, resetId).expect(200, {
    sessionId: id,
    resetId,
    generation: 2,
  });
  expect(
    await db("catalog_product").where({ session_id: id, generation: 2 }),
  ).toHaveLength(8);
});

test("reset waits for a fenced write while another demo session remains available", async () => {
  const id = newSession();
  const other = newSession();
  await bootstrap(id).expect(200);
  await bootstrap(other).expect(200);
  const barrier = new EventEmitter();
  const locked = once(barrier, "locked");
  const release = once(barrier, "release");
  const effect = withReadyDemoGeneration(
    db,
    { sessionId: id, generation: 1 },
    async (trx) => {
      barrier.emit("locked");
      await release;
      await trx("inventory")
        .where({ session_id: id, generation: 1 })
        .decrement("physical", 1)
        .where("physical", ">", 0);
    },
  );
  await locked;
  const pending = reset(id)
    .expect(200)
    .then((result) => result);
  try {
    await vi.waitFor(
      async () => {
        const { rows } = await db.raw<{ rows: [{ waiting: boolean }] }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%"demo_session_local"%for update%'
        ) AS waiting
      `);
        expect(rows[0].waiting).toBe(true);
      },
      { timeout: 3500 },
    );
    await catalog(other).expect(200);
  } finally {
    barrier.emit("release");
    await Promise.all([effect, pending]);
  }
  await catalog(id).expect(409);
  await catalog(id, 2).expect(200);
}, 12_000);

test("expired sessions and the standalone sentinel cannot be reset", async () => {
  const id = newSession();
  await bootstrap("00000000-0000-0000-0000-000000000000").expect(400);
  await bootstrap(id).expect(200);
  await db("demo_session_local")
    .where("session_id", id)
    .update({ expires_at: db.raw("clock_timestamp()") });
  await reset(id).expect(410, { code: "DEMO_SESSION_EXPIRED" });
  await bootstrap(id).expect(410);
  await cart(id).expect(409);
  expect(await db("demo_reset_local").where("session_id", id)).toHaveLength(0);
  expect(() => createRuntime({ ...env, NODE_ENV: "production" })).toThrow();
  expect(() => createRuntime({ ...env, HOST: "0.0.0.0" })).toThrow();
  expect(() =>
    createRuntime({
      ...env,
      DATABASE_URL: "postgresql://example.invalid/ecommerce",
    }),
  ).toThrow();
  expect(() =>
    createRuntime({
      ...env,
      DATABASE_URL: "postgresql://127.0.0.1/ecommerce?host=example.invalid",
    }),
  ).toThrow();
});

test("expiration during the seed prevents activation and discards all new rows", async () => {
  const id = newSession();
  await bootstrap(id).expect(200);
  await db.raw(`
    CREATE FUNCTION demo_test_seed_at_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.generation = 2 AND NEW.slug = 'nuvem' THEN
        PERFORM pg_sleep_until(expires_at) FROM demo_session_local WHERE session_id = NEW.session_id;
      END IF;
      RETURN NEW;
    END;
    $$;
    CREATE TRIGGER demo_test_seed_at_expiry BEFORE INSERT ON catalog_product
      FOR EACH ROW EXECUTE FUNCTION demo_test_seed_at_expiry();
  `);
  try {
    const expiry = db.raw("clock_timestamp() + interval '3 seconds'");
    await db("demo_session_local")
      .where("session_id", id)
      .update({ expires_at: expiry });
    const resetId = randomUUID();
    await reset(id, resetId).expect(410, { code: "DEMO_SESSION_EXPIRED" });
    const row = await db("demo_session_local").where("session_id", id).first();
    expect(row).toMatchObject({ state: "EXPIRED", current_generation: "2" });
    expect(
      await db("catalog_product").where({ session_id: id, generation: 2 }),
    ).toHaveLength(0);
    expect(
      await db("demo_reset_local")
        .where({ session_id: id, reset_id: resetId })
        .first(),
    ).toMatchObject({ completed_at: null });
    await reset(id, resetId).expect(410);
  } finally {
    await db.raw(
      "DROP TRIGGER demo_test_seed_at_expiry ON catalog_product; DROP FUNCTION demo_test_seed_at_expiry()",
    );
  }
}, 12_000);
