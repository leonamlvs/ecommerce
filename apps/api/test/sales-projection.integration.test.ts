import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import knex from "knex";
import { Partitioners } from "kafkajs";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { type KafkaEvent, streamKey } from "../src/messaging/kafka-event";
import {
  createKafkaRelay,
  kafkaClient,
} from "../src/messaging/kafka-transport";
import { createPaymentProcessor } from "../src/payments/processing";
import { createCardSimulator } from "../src/payments/simulator";
import { standaloneScope } from "../src/persistence/operation-scope";
import {
  activeBuild,
  builds,
  groupFor,
  ingestSalesRecord,
  readSalesProjection,
} from "../src/sales/model";
import {
  rebuildSalesProjection,
  recoverSalesRebuild,
  tailSalesProjection,
} from "../src/sales/replay";
import { createCheckoutStore } from "../src/storefront/checkout";
import { createStorefrontStore } from "../src/storefront/store";

const connection = process.env.KAFKA_DATABASE_URL;
const salesConnection = process.env.SALES_DATABASE_URL;
const brokerAddress = process.env.KAFKA_BROKERS;
assert(connection && new URL(connection).hostname === "127.0.0.1");
assert(salesConnection && new URL(salesConnection).hostname === "127.0.0.1");
assert(brokerAddress && /^127\.0\.0\.1:\d+$/.test(brokerAddress));
const db = knex({ client: "pg", connection, pool: { min: 0, max: 12 } });
const salesDb = knex({
  client: "pg",
  connection: salesConnection,
  pool: { min: 0, max: 8 },
});
const kafka = kafkaClient([brokerAddress], "sales-projection-check");
const producer = kafka.producer({
  createPartitioner: Partitioners.DefaultPartitioner,
});
const admin = kafka.admin();
const messages: {
  topic: string;
  partition: number;
  offset: string;
  key: string;
  value: string;
}[] = [];
const relay = createKafkaRelay(
  db,
  {
    async send(request) {
      const result = await producer.send(request);
      const first = result[0];
      const message = request.messages[0];
      assert(first?.baseOffset !== undefined && message?.key && message.value);
      messages.push({
        topic: request.topic,
        partition: first.partition,
        offset: first.baseOffset,
        key: message.key.toString(),
        value: message.value.toString(),
      });
      return result;
    },
  },
  (code) => {
    throw new Error(code);
  },
);

beforeAll(async () => {
  await producer.connect();
  await admin.connect();
});
afterAll(async () => {
  await producer.disconnect();
  await admin.disconnect();
  await db.destroy();
  await salesDb.destroy();
});

async function checkoutOrder() {
  const { sku_id } = await db("inventory")
    .where(standaloneScope)
    .where("physical", ">", 0)
    .orderBy("sku_id")
    .first("sku_id");
  const token = randomBytes(32).toString("base64url");
  const checkout = createCheckoutStore(db, true);
  const { cartId, quote } = await createStorefrontStore(db).changeCart(
    token,
    sku_id,
    { mode: "set", quantity: 1 },
  );
  assert(cartId);
  const { resource_id: id } = await checkout.place(
    token,
    randomUUID(),
    {
      cartId,
      shippingAddressId: "synthetic-address-1",
      payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
    },
    quote,
  );
  return { id, checkout, token };
}

const processor = createPaymentProcessor(db, createCardSimulator(db));
async function drainRelay() {
  for (let turns = 0; turns < 20; turns++) {
    if (!(await relay())) return;
  }
  throw new Error("Kafka delivery remained pending");
}

async function ledger() {
  return Promise.all(
    [
      "orders",
      "financial_operation",
      "financial_fact",
      "payment_receipt",
      "stock_movement",
    ].map((table) =>
      db(table).orderByRaw("to_jsonb(??)::text", [table]).select("*"),
    ),
  );
}

function rebuild() {
  return rebuildSalesProjection(salesDb, kafka, () => {});
}

async function gateCandidate() {
  await db.raw(`
    CREATE FUNCTION public.hold_sales_candidate() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT FROM sales_projection_build WHERE id = NEW.build_id AND status = 'BUILDING') THEN
        PERFORM pg_advisory_xact_lock(512013);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER sales_candidate_gate BEFORE INSERT ON sales_projection_record
      FOR EACH ROW EXECUTE FUNCTION public.hold_sales_candidate();
  `);
  const gate = await db.client.acquireConnection();
  await db.raw("SELECT pg_advisory_lock(512013)").connection(gate);
  const unlock = () =>
    db.raw("SELECT pg_advisory_unlock(512013)").connection(gate);
  return {
    unlock,
    async wait() {
      await expect
        .poll(
          async () => {
            const { rows } = await db.raw<{ rows: { waiting: boolean }[] }>(`
      SELECT EXISTS (SELECT FROM pg_stat_activity WHERE wait_event = 'advisory'
        AND query LIKE 'insert into "public"."sales_projection_record"%') AS waiting
    `);
            return rows[0]?.waiting;
          },
          { timeout: 12_000 },
        )
        .toBe(true);
    },
    async close() {
      await unlock();
      await db.client.releaseConnection(gate);
      await db.raw(
        "DROP TRIGGER sales_candidate_gate ON sales_projection_record; DROP FUNCTION public.hold_sales_candidate()",
      );
    },
  };
}

test("an isolated build reproduces daily sales, covers active tail progress, and fences the previous writer", async () => {
  await expect(salesDb("orders").first("id")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(salesDb("outbox").first("message_id")).rejects.toMatchObject({
    code: "42501",
  });
  const first = await checkoutOrder();
  await processor.advance(first.id);
  await first.checkout.cancel(first.token, first.id);
  await processor.advance(first.id);
  await drainRelay();
  const earliest = messages.find((row) => row.topic === "ec.orders.v1");
  assert(earliest);
  await producer.send({
    topic: earliest.topic,
    acks: -1,
    messages: [{ key: earliest.key, value: earliest.value }],
  });

  const before = await ledger();
  const started = await rebuild();
  const baseline = await readSalesProjection(db);
  const original = await activeBuild(db);
  assert(original);
  expect(baseline).toMatchObject({
    status: "ACTIVE",
    buildId: started.buildId,
    lag: "0",
    data: [{ confirmedOrders: "1", cancelledOrders: "1", netMinor: "0" }],
  });
  expect(await ledger()).toEqual(before);
  const gross = BigInt(baseline.data[0].grossMinor);
  expect(gross).toBeGreaterThan(0n);

  // Hold the candidate after its initial cut so the active build still tails.
  const gate = await gateCandidate();
  const stop = new AbortController();
  const tail = tailSalesProjection(salesDb, kafka, () => {}, stop.signal);
  let pending: ReturnType<typeof rebuild> | undefined;
  try {
    pending = rebuild();
    void pending.catch(() => {});
    await gate.wait();
    const concurrent = await checkoutOrder();
    await processor.advance(concurrent.id);
    await drainRelay();

    await expect
      .poll(
        async () => (await readSalesProjection(db)).data[0]?.confirmedOrders,
        { timeout: 12_000 },
      )
      .toBe("2");
    expect(await activeBuild(db)).toMatchObject({
      id: original.id,
      fence: original.fence,
    });
    const during = await ledger();
    const expected = await readSalesProjection(db);
    expect(expected.data[0]).toMatchObject({
      confirmedOrders: "2",
      cancelledOrders: "1",
      grossMinor: (gross * 2n).toString(),
      paidMinor: (gross * 2n).toString(),
      refundedMinor: gross.toString(),
      netMinor: gross.toString(),
    });

    await gate.unlock();
    const rebuilt = await pending;
    expect(rebuilt.buildId).not.toBe(started.buildId);
    expect(rebuilt.digest).not.toBe(started.digest);
    const current = await readSalesProjection(db);
    expect(current).toMatchObject({
      status: "ACTIVE",
      buildId: rebuilt.buildId,
      data: expected.data,
    });
    expect(await ledger()).toEqual(during);
    expect(await builds(db).where({ id: original.id }).first()).toMatchObject({
      status: "RETIRED",
      paused: true,
    });
    expect(
      await ingestSalesRecord(
        salesDb,
        original,
        earliest,
        earliest.key,
        earliest.value,
      ),
    ).toBe("pause");
    const receipts = await db("kafka_event_inbox").whereIn("consumer_group", [
      groupFor(original.id),
      groupFor(rebuilt.buildId),
    ]);
    expect(
      receipts.filter(
        (entry) => entry.consumer_group === groupFor(rebuilt.buildId),
      ),
    ).toHaveLength(
      receipts.filter((entry) => entry.consumer_group === groupFor(original.id))
        .length,
    );
  } finally {
    await gate.unlock();
    await pending?.catch(() => {});
    stop.abort();
    await tail;
    await gate.close();
  }
}, 60_000);

test("a failed, interrupted, gapped, or truncated rebuild preserves the active build", async () => {
  const original = await activeBuild(db);
  assert(original);
  const before = await readSalesProjection(db);
  await db.raw(`
    CREATE FUNCTION public.alter_candidate_sales() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT FROM sales_projection_build WHERE id = NEW.build_id AND status = 'BUILDING') THEN
        NEW.confirmed_count = NEW.confirmed_count + 1;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER corrupt_sales_candidate BEFORE INSERT OR UPDATE ON sales_daily
      FOR EACH ROW EXECUTE FUNCTION public.alter_candidate_sales();
  `);
  try {
    await expect(rebuild()).rejects.toMatchObject({
      code: "SALES_TOTAL_MISMATCH",
    });
    expect(await activeBuild(db)).toMatchObject({
      id: original.id,
      paused: false,
    });
    expect((await activeBuild(db))?.fence).not.toBe(original.fence);
  } finally {
    await db.raw(
      "DROP TRIGGER corrupt_sales_candidate ON sales_daily; DROP FUNCTION public.alter_candidate_sales()",
    );
  }

  const interrupted = randomUUID();
  await builds(db).insert({ id: interrupted, status: "BUILDING" });
  await builds(db).where({ id: original.id }).update({ paused: true });
  await recoverSalesRebuild(salesDb);
  expect(await builds(db).where({ id: interrupted }).first()).toMatchObject({
    status: "FAILED",
    error_code: "REBUILD_INTERRUPTED",
  });
  expect(await activeBuild(db)).toMatchObject({
    id: original.id,
    paused: false,
  });

  const gap = await checkoutOrder();
  await gap.checkout.cancel(gap.token, gap.id);
  const source = await db("outbox")
    .where({ aggregate_id: gap.id, type: "order.cancelled" })
    .select(
      "*",
      db.raw(
        `to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS utc`,
      ),
    )
    .first();
  const event: KafkaEvent = {
    messageId: source.message_id,
    producer: "ecommerce",
    type: source.type,
    schemaVersion: 1,
    correlationId: source.correlation_id,
    occurredAt: source.utc,
    aggregateId: gap.id,
    aggregateVersion: Number(source.aggregate_version),
    payload: source.payload,
    streamId: source.stream_id,
    streamSequence: Number(source.stream_sequence),
    scope: { sessionId: standaloneScope.session_id, generation: 0 },
    ...(source.traceparent ? { traceparent: source.traceparent } : {}),
  };
  assert.equal(event.streamSequence, 2);
  const beforeFailure = await ledger();
  const earliest = messages.find(
    (row) => row.topic === "ec.orders.v1" && row.offset === "0",
  );
  assert(earliest);
  await producer.send({
    topic: "ec.orders.v1",
    acks: -1,
    messages: [
      {
        partition: earliest.partition,
        key: streamKey(event),
        value: JSON.stringify(event),
      },
    ],
  });
  await expect(rebuild()).rejects.toMatchObject({ code: "SEQUENCE_GAP" });

  const gate = await gateCandidate();
  const replayKafka = kafkaClient(
    [brokerAddress],
    "sales-projection-retention",
  );
  const observer = replayKafka.admin();
  const fetchOffsets = observer.fetchTopicOffsets.bind(observer);
  let sawTruncation = false;
  vi.spyOn(replayKafka, "admin").mockReturnValue(observer);
  vi.spyOn(observer, "fetchTopicOffsets").mockImplementation(async (topic) => {
    const offsets = await fetchOffsets(topic);
    if (offsets.some((offset) => BigInt(offset.low) > 0n)) sawTruncation = true;
    return offsets;
  });
  const pending = rebuildSalesProjection(salesDb, replayKafka, () => {});
  void pending.catch(() => {});
  try {
    await gate.wait();
    await admin.fetchTopicOffsets(earliest.topic);
    await admin.deleteTopicRecords({
      topic: earliest.topic,
      partitions: [{ partition: earliest.partition, offset: "1" }],
    });
    await expect.poll(() => sawTruncation, { timeout: 10_000 }).toBe(true);
    await gate.unlock();
    await expect(pending).rejects.toMatchObject({ code: "HISTORY_TRUNCATED" });
  } finally {
    await gate.unlock();
    await pending.catch(() => {});
    await gate.close();
  }
  expect(await activeBuild(db)).toMatchObject({
    id: original.id,
    paused: false,
  });
  expect((await readSalesProjection(db)).data).toEqual(before.data);
  expect(await ledger()).toEqual(beforeFailure);
  const failures = await builds(db)
    .where({ status: "FAILED" })
    .pluck("error_code");
  expect(failures).toEqual(
    expect.arrayContaining([
      "SALES_TOTAL_MISMATCH",
      "REBUILD_INTERRUPTED",
      "SEQUENCE_GAP",
      "HISTORY_TRUNCATED",
    ]),
  );
}, 60_000);
