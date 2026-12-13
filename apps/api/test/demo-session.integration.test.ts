import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  DemoGenerationUnavailable,
  withReadyDemoGeneration,
} from "../src/persistence/demo-session";

const workerName = "session-fence-" + randomUUID();
const probeTable = "session_probe_" + randomUUID().replaceAll("-", "");
const sessionIds: string[] = [];
let control: Knex;
let worker: Knex;
let probeCreated = false;

beforeAll(async () => {
  const connectionString = process.env.SESSION_TEST_DATABASE_URL;
  assert(
    connectionString,
    "SESSION_TEST_DATABASE_URL must point to a disposable database",
  );
  const url = new URL(connectionString);
  assert(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  control = knex({ client: "pg", connection: connectionString });
  worker = knex({
    client: "pg",
    connection: { connectionString, application_name: workerName },
  });
  await control.schema.createTable(probeTable, (table) => {
    table.uuid("session_id").notNullable();
    table.bigInteger("generation").notNullable();
    table.text("label").notNullable();
    table.primary(["session_id", "generation", "label"]);
  });
  probeCreated = true;
});

afterAll(async () => {
  try {
    if (probeCreated) {
      if (sessionIds.length) {
        await control("demo_session_local")
          .whereIn("session_id", sessionIds)
          .delete();
      }
      await control.schema.dropTable(probeTable);
    }
  } finally {
    await Promise.all([control?.destroy(), worker?.destroy()]);
  }
});

async function createSession({ state = "READY", expired = false } = {}) {
  const sessionId = randomUUID();
  sessionIds.push(sessionId);
  await control("demo_session_local").insert({
    session_id: sessionId,
    current_generation: 1,
    state,
    seed_version: "test-v1",
    expires_at: control.raw(
      expired
        ? "clock_timestamp() - interval '1 minute'"
        : "clock_timestamp() + interval '5 minutes'",
    ),
  });
  return sessionId;
}

function record(
  transaction: Knex.Transaction,
  sessionId: string,
  generation: number,
  label: string,
) {
  return transaction(probeTable).insert({
    session_id: sessionId,
    generation,
    label,
  });
}

test("Knex records the first migration once and PostgreSQL rejects invalid session data", async () => {
  const migrations = await control("knex_migrations").where(
    "name",
    "001_demo_session_local.js",
  );
  expect(migrations).toHaveLength(1);

  const sessionId = await createSession();
  const session = () =>
    control("demo_session_local").where("session_id", sessionId);
  await expect(
    session().update({ current_generation: 0 }),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    session().update({ expires_at: "infinity" }),
  ).rejects.toMatchObject({ code: "23514" });
  await session().update({ current_generation: 2 });
  await expect(
    session().update({ current_generation: 1 }),
  ).rejects.toMatchObject({ code: "23514" });
  expect((await session().first())?.current_generation).toBe("2");
});

test("inactive, expired and absent sessions produce no effects", async () => {
  const inactive = await createSession({ state: "RESETTING" });
  const expired = await createSession({ expired: true });
  const effect = vi.fn(async () => {});
  for (const sessionId of [inactive, expired, randomUUID()]) {
    await expect(
      withReadyDemoGeneration(worker, { sessionId, generation: 1 }, effect),
    ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
  }
  expect(effect).not.toHaveBeenCalled();
});

test("coordinated retention deletes at most one batch and keeps local reset scopes", async () => {
  const old = await createSession({ state: "EXPIRED", expired: true });
  const recent = await createSession({ state: "EXPIRED", expired: true });
  const local = await createSession({ state: "EXPIRED", expired: true });
  const sessions = (sessionId: string) =>
    control("demo_session_local").where("session_id", sessionId);
  const inbox = (sessionId: string) =>
    control("inbox").where("session_id", sessionId);
  try {
    for (const sessionId of [old, recent, local])
      await control.raw(
        `
        INSERT INTO inbox (session_id, generation, consumer_id, message_id, canonical_hash)
        SELECT ?, 1, 'test-retention', gen_random_uuid(), repeat('a', 64) FROM generate_series(1, 130)`,
        [sessionId],
      );
    await sessions(old).update({
      expires_at: control.raw("statement_timestamp() - interval '25 hours'"),
      coordinated_expires_at: control.raw(
        "statement_timestamp() - interval '25 hours'",
      ),
    });
    await sessions(recent).update({
      coordinated_expires_at: control.raw(
        "statement_timestamp() - interval '23 hours'",
      ),
    });
    await sessions(local).update({
      expires_at: control.raw("statement_timestamp() - interval '25 hours'"),
    });

    await control.raw("SELECT public.purge_coordinated_demo_batch()");
    expect(await inbox(old).pluck("message_id")).toHaveLength(2);
    expect(await sessions(old).first("session_id")).toBeDefined();
    await control.raw("SELECT public.purge_coordinated_demo_batch()");
    await control.raw("SELECT public.purge_coordinated_demo_batch()");
    expect(await inbox(old).pluck("message_id")).toHaveLength(0);
    expect(await sessions(old).first("session_id")).toBeUndefined();
    expect(await inbox(recent).pluck("message_id")).toHaveLength(130);
    expect(await inbox(local).pluck("message_id")).toHaveLength(130);
  } finally {
    for (const sessionId of [old, recent, local])
      await inbox(sessionId).delete();
  }
});

test("an old request waits for the session lock and cannot write into the next generation", async () => {
  const sessionId = await createSession();
  const unrelated = await createSession();
  const staleEffect = vi.fn((transaction: Knex.Transaction) =>
    record(transaction, sessionId, 2, "stale"),
  );
  let stale: Promise<unknown> | undefined;
  await control.transaction(async (reset) => {
    await reset("demo_session_local")
      .where("session_id", sessionId)
      .update({ current_generation: 2 });
    stale = withReadyDemoGeneration(
      worker,
      { sessionId, generation: 1 },
      staleEffect,
    ).catch((error: unknown) => error);
    await vi.waitFor(
      async () => {
        await reset.raw("SELECT pg_stat_clear_snapshot()");
        const result = await reset.raw<{ rows: { blocked: boolean }[] }>(
          `SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE application_name = ? AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        ) AS blocked`,
          [workerName],
        );
        expect(result.rows[0]?.blocked).toBe(true);
      },
      { timeout: 2000, interval: 20 },
    );

    await withReadyDemoGeneration(
      worker,
      { sessionId: unrelated, generation: 1 },
      async (trx) => {
        await record(trx, unrelated, 1, "unrelated");
      },
    );
  });
  await expect(stale).resolves.toBeInstanceOf(DemoGenerationUnavailable);
  expect(staleEffect).not.toHaveBeenCalled();
  expect(await control(probeTable).where("session_id", sessionId)).toEqual([]);
  await withReadyDemoGeneration(
    worker,
    { sessionId, generation: 2 },
    async (transaction) => {
      await record(transaction, sessionId, 2, "current");
    },
  );
  expect(await control(probeTable).orderBy("label").pluck("label")).toEqual([
    "current",
    "unrelated",
  ]);
});

test("an exception rolls back a protected write", async () => {
  const sessionId = await createSession();
  const induced = new Error("test effect failed after inserting");
  await expect(
    withReadyDemoGeneration(
      worker,
      { sessionId, generation: 1 },
      async (transaction) => {
        await record(transaction, sessionId, 1, "rolled-back");
        throw induced;
      },
    ),
  ).rejects.toBe(induced);
  expect(await control(probeTable).where("session_id", sessionId)).toEqual([]);
});

test("expiry during an effect rolls back its write", async () => {
  const sessionId = await createSession();
  await control("demo_session_local")
    .where("session_id", sessionId)
    .update({
      expires_at: control.raw("clock_timestamp() + interval '1 second'"),
    });
  const effect = vi.fn(async (transaction: Knex.Transaction) => {
    await record(transaction, sessionId, 1, "expired-during-effect");
    await transaction.raw(
      "SELECT pg_sleep_until(expires_at) FROM demo_session_local WHERE session_id = ?",
      [sessionId],
    );
  });

  await expect(
    withReadyDemoGeneration(worker, { sessionId, generation: 1 }, effect),
  ).rejects.toBeInstanceOf(DemoGenerationUnavailable);
  expect(effect).toHaveBeenCalledOnce();
  expect(await control(probeTable).where("session_id", sessionId)).toEqual([]);
});
