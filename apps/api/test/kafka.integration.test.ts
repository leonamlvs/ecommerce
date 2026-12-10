import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import knex from "knex";
import { Partitioners } from "kafkajs";
import { afterAll, beforeAll, expect, test } from "vitest";
import { type KafkaEvent, streamKey } from "../src/messaging/kafka-event";
import { createKafkaInbox } from "../src/messaging/kafka-inbox";
import {
  createKafkaRelay,
  kafkaClient,
  runKafkaConsumer,
} from "../src/messaging/kafka-transport";
import { standaloneScope } from "../src/persistence/operation-scope";
import { enqueueOutbox } from "../src/persistence/transactional-messaging";
import { createCheckoutStore } from "../src/storefront/checkout";
import { createStorefrontStore } from "../src/storefront/store";
import { createPaymentProcessor } from "../src/payments/processing";
import { createCardSimulator } from "../src/payments/simulator";

function localDb(name: string) {
  const value = process.env[name];
  assert(
    value && new URL(value).hostname === "127.0.0.1",
    "Use the disposable Kafka check script",
  );
  return knex({ client: "pg", connection: value });
}
const adminDb = localDb("MIGRATION_DATABASE_URL");
const publisherDb = localDb("KAFKA_DATABASE_URL");
const appDb = localDb("KAFKA_RUNTIME_TEST_URL");
const address = process.env.KAFKA_BROKERS;
assert(address && /^127\.0\.0\.1:\d+$/.test(address));
const kafka = kafkaClient([address], "kafka-integration");
const broker = kafka.admin();
const producer = kafka.producer({
  allowAutoTopicCreation: false,
  createPartitioner: Partitioners.DefaultPartitioner,
});
const topic = "ec.orders.v1";
const streamId = "ec.orders";
const relay = createKafkaRelay(publisherDb, producer, (code) => {
  throw new Error(code);
});
const brokerGroup = () => "kafka-test-" + randomUUID();
function externalFirst(): KafkaEvent {
  const id = randomUUID();
  return {
    producer: "ecommerce",
    messageId: randomUUID(),
    occurredAt: new Date().toISOString(),
    type: "order.created",
    schemaVersion: 1,
    streamId,
    streamSequence: 1,
    correlationId: id,
    aggregateId: id,
    aggregateVersion: 1,
    scope: { sessionId: standaloneScope.session_id, generation: 0 },
    payload: { orderId: id, totalMinor: 1200, currency: "BRL" },
  };
}
async function emit(id: string, version: number, rollback = false) {
  await appDb.transaction(async (trx) => {
    const { type, payload } = {
      ...externalFirst(),
      type: version === 1 ? "order.created" : "order.confirmed",
      payload: { orderId: id, totalMinor: 1200, currency: "BRL" },
    };
    await enqueueOutbox(trx, standaloneScope, {
      messageId: randomUUID(),
      schemaVersion: 1,
      streamId,
      aggregateId: id,
      aggregateVersion: version,
      type,
      correlationId: id,
      payload,
      destinations: [topic],
    });
    if (rollback) throw new Error("rollback");
  });
}
async function firstAggregate() {
  const id = randomUUID();
  await emit(id, 1);
  return id;
}

beforeAll(async () => {
  await Promise.all([producer.connect(), broker.connect()]);
}, 15_000);

afterAll(async () => {
  await Promise.all([producer.disconnect(), broker.disconnect()]);
  await Promise.all([
    adminDb.destroy(),
    publisherDb.destroy(),
    appDb.destroy(),
  ]);
});

async function publish(event: KafkaEvent) {
  const [sent] = await producer.send({
    topic,
    acks: -1,
    messages: [{ key: streamKey(event), value: JSON.stringify(event) }],
  });
  assert(sent?.baseOffset !== undefined);
  return { partition: sent.partition, offset: sent.baseOffset };
}

async function offset(groupId: string, partition: number, subject = topic) {
  const [groupTopic] = await broker.fetchOffsets({
    groupId,
    topics: [subject],
  });
  return groupTopic?.partitions.find((entry) => entry.partition === partition)
    ?.offset;
}

test("a fenced relay replays a confirmed broker write after a crash and preserves dense order", async () => {
  const aggregate = await firstAggregate();
  await expect(emit(aggregate, 2, true)).rejects.toThrow("rollback");
  await emit(aggregate, 3);
  await Promise.all([emit(aggregate, 5), emit(aggregate, 5)]);
  const persisted = await adminDb("outbox")
    .where({ aggregate_id: aggregate, stream_id: streamId })
    .orderBy("stream_sequence");
  expect(
    persisted.map((row) => [
      Number(row.aggregate_version),
      Number(row.stream_sequence),
    ]),
  ).toEqual([
    [1, 1],
    [3, 2],
    [5, 3],
    [5, 4],
  ]);

  const lease = randomUUID();
  const { rows } = await publisherDb.raw<{
    rows: { topic: string; envelope: KafkaEvent }[];
  }>("SELECT * FROM public.claim_kafka_delivery(?)", [lease]);
  expect(rows).toHaveLength(1);
  const first = rows[0]!.envelope;
  expect(first.streamSequence).toBe(1);
  await publish(first);
  expect(await relay()).toBe(0);

  await adminDb("outbox_delivery")
    .where({ message_id: first.messageId, destination: topic })
    .update({
      available_at: adminDb.raw("clock_timestamp() - interval '1 second'"),
    });
  expect((await Promise.all([relay(), relay()])).sort()).toEqual([0, 1]);
  const stale = await publisherDb.raw<{ rows: { settled: boolean }[] }>(
    "SELECT public.settle_kafka_delivery(?, ?, ?, ?) AS settled",
    [first.messageId, topic, lease, true],
  );
  expect(stale.rows[0]?.settled).toBe(false);
  for (let i = 0; i < 3; i++) expect(await relay()).toBe(1);
  expect(await relay()).toBe(0);
  const late = await publish(first);
  expect(late.offset).toBe("5");

  const group = brokerGroup();
  const consumer = kafka.consumer({
    groupId: group,
    allowAutoTopicCreation: false,
  });
  try {
    await consumer.connect();
    await runKafkaConsumer(publisherDb, consumer, group, () => {});
    await expect
      .poll(() => offset(group, late.partition), { timeout: 10_000 })
      .toBe("6");
    const applied = await adminDb("kafka_event_inbox")
      .where({ consumer_group: group })
      .orderBy("stream_sequence");
    expect(applied.map((row) => Number(row.stream_sequence))).toEqual([
      1, 2, 3, 4,
    ]);
    expect(
      await adminDb("kafka_partition_block").where({ consumer_group: group }),
    ).toHaveLength(0);
  } finally {
    await consumer.disconnect();
  }
}, 25_000);

test("a sequence gap is durable and the broker offset stays at the first unhandled record even after restart", async () => {
  const first = externalFirst();
  const sent = await publish(first);
  const gap = await publish({
    ...first,
    messageId: randomUUID(),
    streamSequence: 3,
  });
  await publish({ ...first, messageId: randomUUID(), streamSequence: 4 });
  expect(sent.partition).toBe(gap.partition);
  const group = brokerGroup();

  for (let i = 0; i < 2; i++) {
    const consumer = kafka.consumer({
      groupId: group,
      allowAutoTopicCreation: false,
    });
    try {
      let blocked = false;
      await consumer.connect();
      await runKafkaConsumer(publisherDb, consumer, group, (code) => {
        if (code === "KAFKA_PARTITION_BLOCKED") blocked = true;
      });
      await expect.poll(() => blocked, { timeout: 10_000 }).toBe(true);
      expect(await offset(group, gap.partition)).toBe(gap.offset);
      expect(
        await adminDb("kafka_partition_block")
          .where({ consumer_group: group })
          .first(),
      ).toMatchObject({ reason: "SEQUENCE_GAP", blocked_offset: gap.offset });
      expect(
        await adminDb("kafka_event_cursor")
          .where({ consumer_group: group, stream_key: streamKey(first) })
          .first(),
      ).toMatchObject({ last_sequence: "1" });
    } finally {
      await consumer.disconnect();
    }
  }
}, 25_000);

test("a conflicting duplicate and an unsupported schema are incidents rather than successful receipts", async () => {
  const first = externalFirst();
  const group = brokerGroup();
  const persist = createKafkaInbox(publisherDb, group);
  expect(
    await persist(
      { topic, partition: 0, offset: "0" },
      streamKey(first),
      JSON.stringify(first),
    ),
  ).toBe("applied");
  expect(
    await persist(
      { topic, partition: 0, offset: "1" },
      streamKey(first),
      JSON.stringify(first),
    ),
  ).toBe("duplicate");
  expect(
    await persist(
      { topic, partition: 0, offset: "2" },
      streamKey(first),
      JSON.stringify({ ...first, messageId: randomUUID() }),
    ),
  ).toBe("blocked");
  expect(
    await persist(
      { topic, partition: 1, offset: "0" },
      streamKey(first),
      JSON.stringify({ ...first, schemaVersion: 2 }),
    ),
  ).toBe("blocked");
  const incidents = await adminDb("kafka_partition_block")
    .where({ consumer_group: group })
    .orderBy("partition");
  expect(incidents.map((row) => row.reason)).toEqual([
    "EVENT_CONFLICT",
    "INVALID_EVENT",
  ]);
  expect(
    await adminDb("kafka_event_inbox").where({ consumer_group: group }),
  ).toHaveLength(1);
});
test("checkout, settlement, refund and cancellation reach both Kafka streams", async () => {
  const sku = await appDb("inventory")
    .where(standaloneScope)
    .where("physical", ">", 0)
    .first("sku_id");
  assert(sku);
  const token = randomBytes(32).toString("base64url");
  const checkout = createCheckoutStore(appDb, true);
  const cart = await createStorefrontStore(appDb).changeCart(
    token,
    sku.sku_id,
    { mode: "set", quantity: 1 },
  );
  assert(cart.cartId);
  const created = await checkout.place(
    token,
    randomUUID(),
    {
      cartId: cart.cartId,
      shippingAddressId: "synthetic-address-1",
      payment: { method: "CARD", instrumentRef: "synthetic-card-1" },
    },
    cart.quote,
  );
  const id = created.resource_id;
  const processor = createPaymentProcessor(appDb, createCardSimulator(appDb));
  await processor.advance(id);
  expect(await appDb("orders").where({ id }).first("state")).toEqual({
    state: "CONFIRMED",
  });
  await checkout.cancel(token, id);
  await processor.advance(id);
  expect(await appDb("orders").where({ id }).first("state")).toEqual({
    state: "CANCELLED",
  });
  for (let i = 0; i < 6 && (await relay()); i++) {
    /* drain both streams */
  }
  const events = await adminDb("outbox")
    .join("outbox_delivery", "outbox_delivery.message_id", "outbox.message_id")
    .where("outbox.aggregate_id", id)
    .whereIn("destination", ["ec.orders.v1", "ec.payments.v1"])
    .orderBy(["stream_id", "stream_sequence"])
    .select("type", "status", "payload");
  expect(events.map((row) => [row.type, row.status])).toEqual([
    ["order.created", "CONFIRMED"],
    ["order.confirmed", "CONFIRMED"],
    ["order.cancelled", "CONFIRMED"],
    ["payment.paid", "CONFIRMED"],
    ["payment.refunded", "CONFIRMED"],
  ]);
  expect(events[3]?.payload.amountMinor).toBe(events[4]?.payload.amountMinor);
  expect(events[3]?.payload.operationId).not.toBe(
    events[4]?.payload.operationId,
  );
}, 20_000);

test("an exhausted predecessor blocks its own stream while another stream progresses", async () => {
  const blocked = await firstAggregate();
  const independent = await firstAggregate();
  await emit(blocked, 3);
  const first = await adminDb("outbox")
    .where({ aggregate_id: blocked, stream_id: streamId, stream_sequence: 1 })
    .first("message_id");
  assert(first);
  await adminDb("outbox_delivery")
    .where({ message_id: first.message_id, destination: topic })
    .update({
      attempts: 8,
      available_at: adminDb.raw("clock_timestamp() - interval '1 second'"),
    });
  const { rows } = await publisherDb.raw<{ rows: { blocked: boolean }[] }>(
    "SELECT public.has_blocked_kafka_delivery() AS blocked",
  );
  expect(rows[0]?.blocked).toBe(true);
  expect(await relay()).toBe(1);
  expect(await relay()).toBe(0);
  const deliveries = await adminDb("outbox")
    .join("outbox_delivery", "outbox_delivery.message_id", "outbox.message_id")
    .whereIn("outbox.aggregate_id", [blocked, independent])
    .where("destination", topic)
    .select("outbox.aggregate_id as aggregate", "stream_sequence", "status");
  expect(deliveries).toEqual(
    expect.arrayContaining([
      { aggregate: blocked, stream_sequence: "1", status: "PENDING" },
      { aggregate: blocked, stream_sequence: "2", status: "PENDING" },
      { aggregate: independent, stream_sequence: "1", status: "CONFIRMED" },
    ]),
  );
});
