import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Admin, Consumer, Kafka } from "kafkajs";
import type { Knex } from "knex";
import { eventTopics } from "../messaging/kafka-event";
import {
  activeBuild,
  builds,
  captureConfirmedEvents,
  groupFor,
  ingestSalesRecord,
  partitions,
  rebuildLock,
  SalesReplayError,
  state,
  verifySalesCut,
  type Build,
  type Position,
} from "./model";

type BrokerPartition = {
  topic: string;
  partition_id: number;
  low: string;
  high: string;
};
type BrokerSnapshot = { clusterId: string; partitions: BrokerPartition[] };
type Report = (code: string) => void;

async function brokerSnapshot(admin: Admin): Promise<BrokerSnapshot> {
  const { clusterId } = await admin.describeCluster();
  if (!clusterId) throw new SalesReplayError("BROKER_ID_UNAVAILABLE");
  const metadata = await admin.fetchTopicMetadata({ topics: [...eventTopics] });
  if (metadata.topics.length !== eventTopics.length)
    throw new SalesReplayError("PARTITION_CHANGED");

  const partitions = await Promise.all(
    eventTopics.map(async (topic) => {
      const expected = metadata.topics.find(
        (entry) => entry.name === topic,
      )?.partitions;
      const offsets = await admin.fetchTopicOffsets(topic);
      if (
        !expected?.length ||
        expected.length !== offsets.length ||
        expected.some(
          (entry) =>
            !offsets.some((offset) => offset.partition === entry.partitionId),
        )
      )
        throw new SalesReplayError("PARTITION_CHANGED");
      return offsets.map(({ partition, low, high }) => ({
        topic,
        partition_id: partition,
        low,
        high,
      }));
    }),
  );
  return { clusterId, partitions: partitions.flat() };
}

function checkWindow(
  build: Build,
  checkpoints: Position[],
  snapshot: BrokerSnapshot,
  replay: boolean,
) {
  if (snapshot.clusterId !== build.cluster_id)
    throw new SalesReplayError("BROKER_CHANGED");
  if (checkpoints.length !== snapshot.partitions.length)
    throw new SalesReplayError("PARTITION_CHANGED");

  for (const entry of snapshot.partitions) {
    const checkpoint = checkpoints.find(
      (row) =>
        row.topic === entry.topic && row.partition_id === entry.partition_id,
    );
    if (!checkpoint) throw new SalesReplayError("PARTITION_CHANGED");
    const next = BigInt(checkpoint.next_offset);
    if (BigInt(entry.low) > (replay ? 0n : next))
      throw new SalesReplayError("HISTORY_TRUNCATED");
    const high = BigInt(entry.high);
    if (high < next || high < BigInt(checkpoint.broker_end_offset))
      throw new SalesReplayError("HISTORY_TRUNCATED");
  }
}

async function sample(db: Knex, build: Build, snapshot: BrokerSnapshot) {
  for (const { topic, partition_id, high } of snapshot.partitions)
    await partitions(db, build.id)
      .where({ topic, partition_id })
      .where("broker_end_offset", "<=", high)
      .update({ broker_end_offset: high, sampled_at: db.fn.now() });
}

async function connectConsumer(
  kafka: Kafka,
  db: Knex,
  build: Build,
  report: Report,
) {
  const consumer = kafka.consumer({
    groupId: groupFor(build.id),
    allowAutoTopicCreation: false,
  });
  let crashed = false;
  consumer.on(consumer.events.CRASH, ({ payload }) => {
    report("SALES_CONSUMER_CRASH");
    if (!payload.restart) crashed = true;
  });
  try {
    await consumer.connect();
    await startReading(consumer, db, build);
    return { close: () => consumer.disconnect(), failed: () => crashed };
  } catch (error) {
    await consumer.disconnect().catch(() => {});
    throw error;
  }
}

async function startReading(consumer: Consumer, db: Knex, build: Build) {
  await consumer.subscribe({ topics: [...eventTopics], fromBeginning: true });
  await consumer.run({
    autoCommit: false,
    eachMessage: async ({ topic, partition, message, pause }) => {
      const position = { topic, partition, offset: message.offset };
      const result = await ingestSalesRecord(
        db,
        build,
        position,
        message.key?.toString(),
        message.value?.toString(),
      );
      if (result === "pause") {
        pause();
        return;
      }
      await consumer.commitOffsets([
        { topic, partition, offset: (BigInt(message.offset) + 1n).toString() },
      ]);
    },
  });
}

async function replayToCut(
  kafka: Kafka,
  admin: Admin,
  db: Knex,
  build: Build,
  deadline: number,
  report: Report,
  signal?: AbortSignal,
) {
  const session = await connectConsumer(kafka, db, build, report);
  try {
    while (Date.now() < deadline && !signal?.aborted) {
      const current = await builds(db).where({ id: build.id }).first();
      if (current?.error_code) throw new SalesReplayError(current.error_code);
      if (session.failed()) throw new SalesReplayError("CONSUMER_FAILED");
      const checkpoints = await partitions(db, build.id).select("*");
      const snapshot = await brokerSnapshot(admin);
      checkWindow(build, checkpoints, snapshot, true);
      await sample(db, build, snapshot);
      if (checkpoints.every((row) => row.next_offset === row.cut_offset))
        return;
      await delay(250);
    }
    throw new SalesReplayError(
      signal?.aborted ? "REPLAY_CANCELLED" : "REPLAY_TIMEOUT",
    );
  } finally {
    await session.close();
  }
}

async function freezeActive(db: Knex) {
  return db.transaction(async (trx) => {
    const pointer = await state(trx).forUpdate().first();
    const previousId = pointer?.active_build ?? null;
    if (!previousId) return null;
    await builds(trx)
      .where({ id: previousId })
      .update({ paused: true, fence: trx.raw("fence + 1") });
    return previousId;
  });
}

async function abandonBuild(db: Knex, errorCode: string, id?: string) {
  await db.transaction(async (trx) => {
    const pointer = await state(trx).forUpdate().first();
    const candidates = builds(trx).where({ status: "BUILDING" });
    if (id) candidates.andWhere({ id });
    await candidates.update({
      status: "FAILED",
      error_code: errorCode,
      fence: trx.raw("fence + 1"),
    });
    if (pointer?.active_build)
      await builds(trx)
        .where({ id: pointer.active_build, paused: true })
        .update({ paused: false, fence: trx.raw("fence + 1") });
  });
}

export async function recoverSalesRebuild(db: Knex) {
  if (!(await builds(db).where({ status: "BUILDING" }).first("id"))) return;
  await db.transaction(async (trx) => {
    const { rows } = await trx.raw<{ rows: { locked: boolean }[] }>(
      "SELECT pg_try_advisory_xact_lock(" + rebuildLock + ") AS locked",
    );
    if (!rows[0]?.locked) return;
    const pointer = await state(trx).forUpdate().first();
    await builds(trx)
      .where({ status: "BUILDING" })
      .update({
        status: "FAILED",
        error_code: "REBUILD_INTERRUPTED",
        fence: trx.raw("fence + 1"),
      });
    if (pointer?.active_build)
      await builds(trx)
        .where({ id: pointer.active_build, paused: true })
        .update({ paused: false, fence: trx.raw("fence + 1") });
  });
}

async function activate(db: Knex, build: Build, previousId: string | null) {
  return db.transaction(async (trx) => {
    const pointer = await state(trx).forUpdate().first();
    if ((pointer?.active_build ?? null) !== previousId)
      throw new SalesReplayError("ACTIVE_BUILD_CHANGED");
    const candidate = await builds(trx)
      .where({ id: build.id })
      .forUpdate()
      .first();
    if (!candidate || candidate.status !== "BUILDING" || candidate.error_code)
      throw new SalesReplayError(candidate?.error_code ?? "CANDIDATE_CHANGED");
    const checkpoints = await partitions(trx, build.id).select("*");
    if (
      !checkpoints.length ||
      checkpoints.some((row) => row.next_offset !== row.cut_offset)
    )
      throw new SalesReplayError("CUT_NOT_REACHED");
    const digest = await verifySalesCut(trx, build.id, previousId);
    if (previousId)
      await builds(trx).where({ id: previousId }).update({ status: "RETIRED" });
    await builds(trx)
      .where({ id: build.id })
      .update({
        status: "ACTIVE",
        activated_at: trx.fn.now(),
        verified_digest: digest,
        fence: trx.raw("fence + 1"),
      });
    await state(trx).update({ active_build: build.id });
    return { buildId: build.id, digest };
  });
}

export async function rebuildSalesProjection(
  db: Knex,
  kafka: Kafka,
  report: Report,
  signal?: AbortSignal,
) {
  const connection = await db.client.acquireConnection();
  let locked = false;
  const admin = kafka.admin();
  const id = randomUUID();
  try {
    const { rows } = await db
      .raw<{ rows: { locked: boolean }[] }>(
        "SELECT pg_try_advisory_lock(" + rebuildLock + ") AS locked",
      )
      .connection(connection);
    locked = rows[0]?.locked === true;
    if (!locked) throw new SalesReplayError("REBUILD_ALREADY_RUNNING");
    await abandonBuild(db, "REBUILD_INTERRUPTED");
    const [created] = await builds(db)
      .insert({ id, status: "BUILDING" })
      .returning("*");
    if (!created) throw new SalesReplayError("CANDIDATE_MISSING");
    await admin.connect();

    const deadline = Date.now() + 90_000;
    await captureConfirmedEvents(db, id);
    const initial = await brokerSnapshot(admin);
    if (initial.partitions.some((entry) => entry.low !== "0"))
      throw new SalesReplayError("HISTORY_TRUNCATED");
    const build = { ...created, cluster_id: initial.clusterId };
    await builds(db).where({ id }).update({ cluster_id: initial.clusterId });
    await db("public.sales_projection_partition").insert(
      initial.partitions.map(({ topic, partition_id, high }) => ({
        build_id: id,
        topic,
        partition_id,
        cut_offset: high,
        broker_end_offset: high,
      })),
    );
    await replayToCut(kafka, admin, db, build, deadline, report, signal);

    const previousId = await freezeActive(db);
    await captureConfirmedEvents(db, id);
    const checkpoints = await partitions(db, id).select("*");
    const final = await brokerSnapshot(admin);
    checkWindow(build, checkpoints, final, true);
    if (previousId) {
      const previous = await builds(db)
        .where({ id: previousId })
        .first("cluster_id");
      if (previous?.cluster_id !== final.clusterId)
        throw new SalesReplayError("BROKER_CHANGED");
      const old = await partitions(db, previousId).select("*");
      if (
        old.length !== checkpoints.length ||
        old.some(
          (row) =>
            !final.partitions.some(
              (entry) =>
                entry.topic === row.topic &&
                entry.partition_id === row.partition_id &&
                BigInt(entry.high) >= BigInt(row.next_offset),
            ),
        )
      )
        throw new SalesReplayError("HISTORY_CHANGED");
    }
    for (const { topic, partition_id, high } of final.partitions)
      await partitions(db, id).where({ topic, partition_id }).update({
        cut_offset: high,
        broker_end_offset: high,
        sampled_at: db.fn.now(),
      });
    await replayToCut(kafka, admin, db, build, deadline, report, signal);
    if (signal?.aborted) throw new SalesReplayError("REPLAY_CANCELLED");
    const reached = await partitions(db, id).select("*");
    checkWindow(build, reached, await brokerSnapshot(admin), true);
    return await activate(db, build, previousId);
  } catch (error) {
    if (locked)
      await abandonBuild(
        db,
        error instanceof SalesReplayError ? error.code : "REBUILD_FAILED",
        id,
      );
    throw error;
  } finally {
    await admin.disconnect().catch(() => {});
    try {
      if (locked)
        await db
          .raw("SELECT pg_advisory_unlock(" + rebuildLock + ")")
          .connection(connection);
    } finally {
      await db.client.releaseConnection(connection);
    }
  }
}

export async function tailSalesProjection(
  db: Knex,
  kafka: Kafka,
  report: Report,
  signal: AbortSignal,
) {
  const admin = kafka.admin();
  let session: Awaited<ReturnType<typeof connectConsumer>> | undefined;
  let identity: string | undefined;
  try {
    await admin.connect();
    while (!signal.aborted) {
      try {
        await recoverSalesRebuild(db);
        const build = await activeBuild(db);
        const next =
          build && !build.paused && !build.error_code
            ? build.id + ":" + build.fence
            : undefined;
        if (identity !== next || session?.failed()) {
          await session?.close();
          identity = undefined;
          session = undefined;
        }
        if (next && build) {
          const checkpoints = await partitions(db, build.id).select("*");
          try {
            const snapshot = await brokerSnapshot(admin);
            checkWindow(build, checkpoints, snapshot, false);
            await sample(db, build, snapshot);
            if (!session) {
              session = await connectConsumer(kafka, db, build, report);
              identity = next;
            }
          } catch (error) {
            if (!(error instanceof SalesReplayError)) throw error;
            await builds(db)
              .where({ id: build.id, fence: build.fence, status: "ACTIVE" })
              .update({ error_code: error.code });
            report(error.code);
          }
        }
      } catch {
        report("SALES_TAIL_UNAVAILABLE");
      }
      await delay(750, undefined, { signal }).catch(() => {});
    }
  } finally {
    try {
      await session?.close();
    } finally {
      await admin.disconnect();
    }
  }
}
