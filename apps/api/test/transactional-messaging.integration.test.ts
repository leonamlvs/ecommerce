import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import knex, { type Knex } from "knex";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { DemoGenerationUnavailable } from "../src/persistence/demo-session";
import { runIdempotent } from "../src/persistence/idempotency";
import type { ScopeColumns } from "../src/persistence/operation-scope";
import {
  enqueueOutbox,
  InboxMessageConflict,
  processInbox,
} from "../src/persistence/transactional-messaging";

const probeTable = "messaging_probe_" + randomUUID().replaceAll("-", "");
const messageIds: string[] = [];
const sessionIds: string[] = [];
let db: Knex;
let probeCreated = false;

beforeAll(async () => {
  const connection = process.env.MESSAGING_TEST_DATABASE_URL;
  assert(
    connection,
    "MESSAGING_TEST_DATABASE_URL must point to a disposable database",
  );
  assert(
    ["127.0.0.1", "localhost", "[::1]"].includes(new URL(connection).hostname),
  );
  db = knex({ client: "pg", connection });
  await db.schema.createTable(probeTable, (table) => {
    table.uuid("message_id").notNullable();
    table.uuid("session_id").notNullable();
    table.bigInteger("generation").notNullable();
  });
  probeCreated = true;
});

afterAll(async () => {
  try {
    if (probeCreated) {
      if (messageIds.length) {
        await db("idempotency_record").whereIn("key", messageIds).delete();
        for (const table of ["inbox", "outbox_delivery", "outbox"]) {
          await db(table).whereIn("message_id", messageIds).delete();
        }
      }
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

function messageId() {
  const id = randomUUID();
  messageIds.push(id);
  return id;
}

function hash(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

function inboxMessage() {
  return {
    scope: "standalone" as const,
    consumerId: "order-command",
    messageId: messageId(),
    canonicalHash: hash("validated message"),
  };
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

function writeEffect(id: string) {
  return vi.fn(async (transaction: Knex.Transaction, scope: ScopeColumns) => {
    await transaction(probeTable).insert({ ...scope, message_id: id });
  });
}

function checkout(scope: { sessionId: string; generation: number }) {
  const id = messageId();
  const request = {
    scope,
    key: id,
    operation: "checkout",
    actorId: randomUUID(),
    canonicalHash: hash("synthetic checkout"),
    expiresAt: new Date("2099-01-01T00:00:00Z"),
  };
  const message = {
    messageId: id,
    aggregateId: randomUUID(),
    aggregateVersion: 1,
    schemaVersion: 1,
    type: "OrderAccepted",
    correlationId: id,
    payload: { currency: "BRL" },
    destinations: ["order-work", "order-audit"] as const,
  };
  const write = writeEffect(id);
  const effect = vi.fn(
    async (transaction: Knex.Transaction, scope: ScopeColumns) => {
      await write(transaction, scope);
      await enqueueOutbox(transaction, scope, message);
      return {
        response_status: 201,
        response_body: { orderId: message.aggregateId },
        resource_id: message.aggregateId,
      };
    },
  );
  return { id, request, message, effect };
}

test("the checkout effect commits with the outbox and a retry keeps the same two destinations", async () => {
  const scope = await createSession();
  const { id, request, message, effect } = checkout(scope);
  const result = await runIdempotent(db, request, async (trx, scopeColumns) => {
    const response = await effect(trx, scopeColumns);
    expect(await db("outbox").where("message_id", id)).toEqual([]);
    return response;
  });
  await expect(runIdempotent(db, request, effect)).resolves.toEqual(result);
  expect(effect).toHaveBeenCalledOnce();
  expect(await db(probeTable).where("message_id", id)).toHaveLength(1);
  expect(await db("outbox").where("message_id", id)).toMatchObject([
    {
      session_id: scope.sessionId,
      generation: "1",
      message_id: id,
      aggregate_id: message.aggregateId,
      correlation_id: id,
      payload: message.payload,
    },
  ]);
  expect(
    await db("outbox_delivery").where("message_id", id).orderBy("destination"),
  ).toMatchObject([
    {
      session_id: scope.sessionId,
      generation: "1",
      destination: "order-audit",
      status: "PENDING",
      confirmed_at: null,
    },
    {
      session_id: scope.sessionId,
      generation: "1",
      destination: "order-work",
      status: "PENDING",
      confirmed_at: null,
    },
  ]);
  await expect(
    db("outbox_delivery").insert({
      message_id: id,
      session_id: scope.sessionId,
      generation: 2,
      destination: "other-generation",
    }),
  ).rejects.toMatchObject({ code: "23503" });
});

test("throwing after enqueue rolls the effect, response and delivery intent back", async () => {
  const { id, request, effect } = checkout(await createSession());
  const failure = new Error("failure after enqueue");
  await expect(
    runIdempotent(db, request, async (trx, scope) => {
      await effect(trx, scope);
      throw failure;
    }),
  ).rejects.toBe(failure);
  for (const table of [probeTable, "outbox_delivery", "outbox"]) {
    expect(await db(table).where("message_id", id)).toEqual([]);
  }
  expect(await db("idempotency_record").where("key", id)).toEqual([]);
});

test("concurrent deliveries and redelivery after a lost ACK produce one effect and detect conflicts", async () => {
  const input = inboxMessage();
  const write = writeEffect(input.messageId);
  const outcomes = await Promise.all(
    Array.from({ length: 10 }, () => processInbox(db, input, write)),
  );
  expect(outcomes.filter((outcome) => outcome === "processed")).toHaveLength(1);
  await expect(processInbox(db, input, write)).resolves.toBe("duplicate");
  await expect(
    processInbox(
      db,
      { ...input, canonicalHash: hash("changed message") },
      write,
    ),
  ).rejects.toBeInstanceOf(InboxMessageConflict);
  expect(write).toHaveBeenCalledOnce();
  expect(
    await db(probeTable).where("message_id", input.messageId),
  ).toHaveLength(1);
  expect(await db("inbox").where("message_id", input.messageId)).toMatchObject([
    { canonical_hash: input.canonicalHash, consumer_id: input.consumerId },
  ]);
});

test("a failed consumer rolls back its inbox claim and business effect", async () => {
  const input = inboxMessage();
  const write = writeEffect(input.messageId);
  const failure = new Error("failure before commit");
  await expect(
    processInbox(db, input, async (trx, scope) => {
      await write(trx, scope);
      throw failure;
    }),
  ).rejects.toBe(failure);
  expect(await db("inbox").where("message_id", input.messageId)).toEqual([]);
  expect(await db(probeTable).where("message_id", input.messageId)).toEqual([]);
  await expect(processInbox(db, input, write)).resolves.toBe("processed");
  expect(await db("inbox").where("message_id", input.messageId)).toHaveLength(
    1,
  );
  expect(
    await db(probeTable).where("message_id", input.messageId),
  ).toHaveLength(1);
});

test("deduplication isolates logical consumers and sessions and rejects an obsolete generation", async () => {
  const scope = await createSession();
  const otherSession = await createSession();
  const input = { ...inboxMessage(), scope };
  const write = writeEffect(input.messageId);
  await expect(processInbox(db, input, write)).resolves.toBe("processed");
  await expect(
    processInbox(db, { ...input, consumerId: "order-audit" }, write),
  ).resolves.toBe("processed");
  await expect(
    processInbox(db, { ...input, scope: otherSession }, write),
  ).resolves.toBe("processed");

  await db("demo_session_local")
    .where("session_id", scope.sessionId)
    .update({ current_generation: 2 });
  await expect(processInbox(db, input, write)).rejects.toBeInstanceOf(
    DemoGenerationUnavailable,
  );
  expect(write).toHaveBeenCalledTimes(3);
  expect(
    await db(probeTable).where({ message_id: input.messageId, generation: 2 }),
  ).toEqual([]);
  await expect(
    processInbox(db, { ...input, scope: { ...scope, generation: 2 } }, write),
  ).resolves.toBe("processed");
  await expect(
    processInbox(db, { ...input, scope: otherSession }, write),
  ).resolves.toBe("duplicate");
  expect(write).toHaveBeenCalledTimes(4);
  expect(await db("inbox").where("message_id", input.messageId)).toHaveLength(
    4,
  );
});
