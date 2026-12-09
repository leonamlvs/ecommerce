import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { DemoGenerationUnavailable } from "../src/persistence/demo-session";
import {
  IdempotencyConflict,
  runIdempotent,
} from "../src/persistence/idempotency";

const probeTable = "idempotency_probe_" + randomUUID().replaceAll("-", "");
const keys: string[] = [];
const sessionIds: string[] = [];
let db: Knex;
let probeCreated = false;

beforeAll(async () => {
  const connection = process.env.IDEMPOTENCY_TEST_DATABASE_URL;
  assert(
    connection,
    "IDEMPOTENCY_TEST_DATABASE_URL must point to a disposable database",
  );
  assert(
    ["127.0.0.1", "localhost", "[::1]"].includes(new URL(connection).hostname),
  );
  db = knex({ client: "pg", connection });
  await db.schema.createTable(probeTable, (table) => {
    table.uuid("id").primary();
    table.text("key").notNullable();
  });
  probeCreated = true;
});

afterAll(async () => {
  try {
    if (probeCreated) {
      if (keys.length)
        await db("idempotency_record").whereIn("key", keys).delete();
      if (sessionIds.length) {
        await db("demo_session_local")
          .whereIn("session_id", sessionIds)
          .delete();
      }
      await db.schema.dropTable(probeTable);
    }
  } finally {
    await db?.destroy();
  }
});

function hash(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

function request() {
  const key = randomUUID();
  keys.push(key);
  return {
    actorId: randomUUID(),
    operation: "checkout",
    key,
    canonicalHash: hash("first intent"),
    expiresAt: new Date("2099-01-01T00:00:00Z"),
  };
}

function effect(key: string) {
  return vi.fn(async (transaction: Knex.Transaction) => {
    const id = randomUUID();
    await transaction(probeTable).insert({ id, key });
    return {
      resource_id: id,
      response_status: 201,
      response_body: { orderId: id, currency: "BRL" },
    };
  });
}

async function createSession() {
  const sessionId = randomUUID();
  sessionIds.push(sessionId);
  await db("demo_session_local").insert({
    session_id: sessionId,
    current_generation: 1,
    state: "READY",
    seed_version: "test-v1",
    expires_at: db.raw("clock_timestamp() + interval '5 minutes'"),
  });
  return { sessionId, generation: 1 };
}

test("ten concurrent retries and a later retry return one persisted result", async () => {
  expect(
    await db("knex_migrations").where("name", "002_idempotency_record.js"),
  ).toHaveLength(1);
  const input = { ...request(), scope: "standalone" as const };
  const write = effect(input.key);
  const results = await Promise.all(
    Array.from({ length: 10 }, () => runIdempotent(db, input, write)),
  );
  const record = await db("idempotency_record").where("key", input.key).first();
  const result = await runIdempotent(db, input, write);

  expect(write).toHaveBeenCalledOnce();
  expect(results).toEqual(Array.from({ length: 10 }, () => result));
  expect(record).toMatchObject({ ...result, expires_at: input.expiresAt });
  expect(await db(probeTable).where("key", input.key).pluck("id")).toEqual([
    result.resource_id,
  ]);
});

test("one hash wins a race for the key and the other has no effect", async () => {
  const first = { ...request(), scope: "standalone" as const };
  const second = { ...first, canonicalHash: hash("different intent") };
  const write = effect(first.key);
  const inputs = [first, second];
  const outcomes = await Promise.allSettled(
    inputs.map((input) => runIdempotent(db, input, write)),
  );
  const records = await db("idempotency_record").where("key", first.key);

  expect(write).toHaveBeenCalledOnce();
  expect(records).toHaveLength(1);
  expect(await db(probeTable).where("key", first.key).pluck("id")).toEqual([
    records[0]?.resource_id,
  ]);
  for (const [index, input] of inputs.entries()) {
    if (input.canonicalHash === records[0]?.canonical_hash) {
      expect(outcomes[index]).toMatchObject({
        status: "fulfilled",
        value: { resource_id: records[0].resource_id },
      });
    } else {
      expect(outcomes[index]).toMatchObject({
        status: "rejected",
        reason: expect.any(IdempotencyConflict),
      });
    }
  }
});

test("a failed effect leaves no record or domain write and the retry can succeed", async () => {
  const input = { ...request(), scope: "standalone" as const };
  const write = effect(input.key);
  const failure = new Error("failure after domain write");
  await expect(
    runIdempotent(db, input, async (transaction) => {
      await write(transaction);
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await db("idempotency_record").where("key", input.key)).toEqual([]);
  expect(await db(probeTable).where("key", input.key)).toEqual([]);

  const result = await runIdempotent(db, input, write);
  expect(await db("idempotency_record").where("key", input.key)).toHaveLength(
    1,
  );
  expect(await db(probeTable).where("key", input.key).pluck("id")).toEqual([
    result.resource_id,
  ]);
});

test("the database rolls back the effect if the response cannot be persisted", async () => {
  const input = { ...request(), scope: "standalone" as const };
  const write = effect(input.key);
  await expect(
    runIdempotent(db, input, async (transaction) => ({
      ...(await write(transaction)),
      response_status: 503,
    })),
  ).rejects.toMatchObject({ code: "23514" });
  expect(await db("idempotency_record").where("key", input.key)).toEqual([]);
  expect(await db(probeTable).where("key", input.key)).toEqual([]);
});

test("keys are independent across actors, operations, sessions and generations", async () => {
  const identity = request();
  const scope = await createSession();
  const otherSession = await createSession();
  const original = { ...identity, scope };
  const write = effect(identity.key);
  const initial = await Promise.all([
    runIdempotent(db, original, write),
    runIdempotent(db, { ...original, actorId: randomUUID() }, write),
    runIdempotent(db, { ...original, operation: "other-operation" }, write),
    runIdempotent(db, { ...identity, scope: otherSession }, write),
    runIdempotent(db, { ...identity, scope: "standalone" }, write),
  ]);
  await expect(
    runIdempotent(
      db,
      {
        ...original,
        scope: { ...scope, sessionId: scope.sessionId.toUpperCase() },
      },
      write,
    ),
  ).resolves.toEqual(initial[0]);
  await db("demo_session_local")
    .where("session_id", scope.sessionId)
    .update({ current_generation: 2 });

  await expect(runIdempotent(db, original, write)).rejects.toBeInstanceOf(
    DemoGenerationUnavailable,
  );
  const current = await runIdempotent(
    db,
    {
      ...identity,
      scope: { ...scope, generation: 2 },
    },
    write,
  );
  const ids = [...initial, current].map((result) => result.resource_id);

  expect(write).toHaveBeenCalledTimes(6);
  expect(new Set(ids).size).toBe(6);
  expect(
    await db("idempotency_record")
      .where("key", identity.key)
      .pluck("resource_id"),
  ).toEqual(expect.arrayContaining(ids));
  expect(await db(probeTable).where("key", identity.key)).toHaveLength(6);
});
