import type { Knex } from "knex";
import { createHash } from "node:crypto";
import {
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
} from "@opentelemetry/api";
import { eventHash, type KafkaEvent } from "../messaging/kafka-event";
import {
  decodeKafkaEvent,
  persistKafkaEvent,
  type RecordPosition,
} from "../messaging/kafka-inbox";
import { standaloneScope } from "../persistence/operation-scope";

export type Build = {
  id: string;
  status: "BUILDING" | "ACTIVE" | "RETIRED" | "FAILED";
  cluster_id: string | null;
  fence: string;
  paused: boolean;
  error_code: string | null;
  verified_digest: string | null;
  activated_at: Date | null;
};
export type Position = {
  build_id: string;
  topic: string;
  partition_id: number;
  next_offset: string;
  cut_offset: string;
  broker_end_offset: string;
  sampled_at: Date;
  processed_at: Date | null;
};
export const groupFor = (id: string) => "ec-sales-" + id;
export const rebuildLock = "hashtextextended('ecommerce-sales-rebuild', 0)";
export const builds = (db: Knex) => db<Build>("public.sales_projection_build");
export const partitions = (db: Knex, id: string) =>
  db<Position>("public.sales_projection_partition").where({ build_id: id });
export const state = (db: Knex) =>
  db<{ singleton: boolean; active_build: string | null }>(
    "public.sales_projection_state",
  ).where({ singleton: true });
const records = (db: Knex) => db("public.sales_projection_record");
const daily = (db: Knex) => db("public.sales_daily");
type BuildFence = Pick<Build, "id" | "fence">;

export async function activeBuild(db: Knex): Promise<Build | undefined> {
  return builds(db)
    .join("public.sales_projection_state", "active_build", "id")
    .first("sales_projection_build.*");
}

async function isSourceEvent(trx: Knex.Transaction, event: KafkaEvent) {
  return Boolean(
    await trx("public.sales_event_source")
      .where({
        message_id: event.messageId,
        type: event.type,
        schema_version: event.schemaVersion,
        aggregate_id: event.aggregateId,
        aggregate_version: event.aggregateVersion,
        stream_id: event.streamId,
        stream_sequence: event.streamSequence,
        session_id: event.scope.sessionId,
        generation: event.scope.generation,
        correlation_id: event.correlationId,
        causation_id: event.causationId ?? null,
        traceparent: event.traceparent ?? null,
      })
      .whereRaw("occurred_at = ?::timestamptz AND payload = ?::jsonb", [
        event.occurredAt,
        JSON.stringify(event.payload),
      ])
      .first("message_id"),
  );
}

async function accumulate(
  trx: Knex.Transaction,
  buildId: string,
  event: KafkaEvent,
) {
  if (event.type === "order.created") return;
  const identity = {
    build_id: buildId,
    session_id: event.scope.sessionId,
    generation: event.scope.generation,
    day: event.occurredAt.slice(0, 10),
    currency: event.payload.currency,
  };
  const values = {
    confirmed_count: Number(event.type === "order.confirmed"),
    cancelled_count: Number(event.type === "order.cancelled"),
    gross_minor:
      event.type === "order.confirmed" ? event.payload.totalMinor : 0,
    paid_minor: event.type === "payment.paid" ? event.payload.amountMinor : 0,
    refunded_minor:
      event.type === "payment.refunded" ? event.payload.amountMinor : 0,
  };

  await daily(trx)
    .insert({ ...identity, ...values })
    .onConflict(Object.keys(identity))
    .merge(
      Object.fromEntries(
        Object.keys(values).map((column) => [
          column,
          trx.raw("sales_daily.?? + excluded.??", [column, column]),
        ]),
      ),
    );
}

export async function ingestSalesRecord(
  db: Knex,
  build: BuildFence,
  position: RecordPosition,
  kafkaKey?: string,
  value?: string,
) {
  let span: Span | undefined;
  const startTime = Date.now();
  try {
    const result = await db.transaction(
      async (trx): Promise<"stored" | "pause"> => {
        const current = await builds(trx)
          .where({ id: build.id })
          .forUpdate()
          .first();
        if (
          !current ||
          current.fence !== build.fence ||
          current.paused ||
          current.error_code ||
          (current.status !== "BUILDING" && current.status !== "ACTIVE")
        )
          return "pause";

        async function block(error: string) {
          await builds(trx)
            .where({ id: build.id })
            .update({ error_code: error });
          return "pause" as const;
        }

        const key = {
          build_id: build.id,
          topic: position.topic,
          partition_id: position.partition,
        };
        const checkpoint = await partitions(trx, build.id)
          .where({ topic: position.topic, partition_id: position.partition })
          .first();
        if (!checkpoint) return block("PARTITION_CHANGED");
        const offset = BigInt(position.offset);
        const next = BigInt(checkpoint.next_offset);
        if (
          current.status === "BUILDING" &&
          offset >= BigInt(checkpoint.cut_offset)
        )
          return "pause";
        if (offset > next) return block("OFFSET_GAP");

        const event = decodeKafkaEvent(position.topic, kafkaKey, value);
        if (!event) return block("INVALID_EVENT");
        const hash = eventHash(event);
        if (offset < next) {
          const receipt = await records(trx)
            .where({ ...key, broker_offset: position.offset })
            .first();
          return receipt?.message_id === event.messageId &&
            receipt.canonical_hash === hash
            ? "stored"
            : block("OFFSET_CONFLICT");
        }
        if (!(await isSourceEvent(trx, event))) return block("OUTBOX_MISMATCH");

        const parent = event.traceparent
          ? propagation.extract(ROOT_CONTEXT, {
              traceparent: event.traceparent,
            })
          : ROOT_CONTEXT;
        span = trace.getTracer("ecommerce.sales").startSpan(
          current.status === "ACTIVE" ? "sales.project" : "sales.rebuild",
          {
            startTime,
            kind: SpanKind.CONSUMER,
            attributes: {
              "messaging.system": "kafka",
              "messaging.destination.name": position.topic,
              "sales.event.type": event.type,
            },
          },
          parent,
        );
        const result = await persistKafkaEvent(
          trx,
          groupFor(build.id),
          position,
          event,
          (tx, applied) => accumulate(tx, build.id, applied),
        );
        if (result === "blocked") {
          const incident = await trx("public.kafka_partition_block")
            .where({
              consumer_group: groupFor(build.id),
              topic: position.topic,
              partition: position.partition,
            })
            .first("reason");
          return block(incident?.reason ?? "STREAM_BLOCKED");
        }
        await records(trx).insert({
          ...key,
          broker_offset: position.offset,
          message_id: event.messageId,
          canonical_hash: hash,
        });
        await partitions(trx, build.id)
          .where({ topic: position.topic, partition_id: position.partition })
          .update({
            next_offset: (offset + 1n).toString(),
            processed_at: trx.fn.now(),
          });
        return "stored";
      },
    );
    if (result === "pause") span?.setStatus({ code: SpanStatusCode.ERROR });
    return result;
  } catch (error) {
    span?.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span?.end();
  }
}

export async function captureConfirmedEvents(db: Knex, buildId: string) {
  // A committed delivery already has a broker acknowledgement. Capture identities
  // before fetching the broker end offsets, so the cut must contain these events.
  await db.raw(
    `
    INSERT INTO public.sales_projection_required_event (build_id, message_id)
    SELECT ?, event.message_id
    FROM public.sales_event_source event WHERE event.confirmed
    ON CONFLICT DO NOTHING
  `,
    [buildId],
  );
}

const metricColumns = `
  confirmed_count::text, cancelled_count::text, gross_minor::text, paid_minor::text, refunded_minor::text
`;

export async function verifySalesCut(
  trx: Knex.Transaction,
  buildId: string,
  previousId: string | null,
) {
  const missing = await trx.raw<{ rows: { missing: boolean }[] }>(
    `
    SELECT EXISTS (
      SELECT FROM public.sales_projection_required_event expected
      WHERE expected.build_id = ? AND NOT EXISTS (
        SELECT FROM public.kafka_event_inbox receipt
        WHERE receipt.consumer_group = ? AND receipt.message_id = expected.message_id
      )
    ) AS missing
  `,
    [buildId, groupFor(buildId)],
  );
  if (missing.rows[0]?.missing)
    throw new SalesReplayError("INCOMPLETE_HISTORY");

  if (previousId) {
    const prefix = await trx.raw<{ rows: { changed: boolean }[] }>(
      `
      SELECT EXISTS (
        SELECT FROM public.sales_projection_record old
        LEFT JOIN public.sales_projection_record fresh
          ON fresh.build_id = ? AND fresh.topic = old.topic AND fresh.partition_id = old.partition_id
            AND fresh.broker_offset = old.broker_offset
        WHERE old.build_id = ? AND (fresh.message_id, fresh.canonical_hash)
          IS DISTINCT FROM (old.message_id, old.canonical_hash)
      ) AS changed
    `,
      [buildId, previousId],
    );
    if (prefix.rows[0]?.changed) throw new SalesReplayError("HISTORY_CHANGED");
  }

  const oracle = await trx.raw<{ rows: unknown[] }>(
    `
    SELECT event.session_id, event.generation::text,
      ((event.occurred_at AT TIME ZONE 'UTC')::date)::text AS day, event.payload->>'currency' AS currency,
      count(*) FILTER (WHERE event.type = 'order.confirmed')::text AS confirmed_count,
      count(*) FILTER (WHERE event.type = 'order.cancelled')::text AS cancelled_count,
      coalesce(sum((event.payload->>'totalMinor')::numeric) FILTER (WHERE event.type = 'order.confirmed'),0)::text AS gross_minor,
      coalesce(sum((event.payload->>'amountMinor')::numeric) FILTER (WHERE event.type = 'payment.paid'),0)::text AS paid_minor,
      coalesce(sum((event.payload->>'amountMinor')::numeric) FILTER (WHERE event.type = 'payment.refunded'),0)::text AS refunded_minor
    FROM public.kafka_event_inbox receipt JOIN public.sales_event_source event ON event.message_id = receipt.message_id
    WHERE receipt.consumer_group = ? AND event.type <> 'order.created'
    GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4
  `,
    [groupFor(buildId)],
  );
  const projected = await daily(trx)
    .where({ build_id: buildId })
    .select(
      trx.raw(
        "session_id, generation::text, day::text, currency," + metricColumns,
      ),
    )
    .orderByRaw("session_id, generation::text, day, currency");
  const serialized = JSON.stringify(projected);
  if (JSON.stringify(oracle.rows) !== serialized)
    throw new SalesReplayError("SALES_TOTAL_MISMATCH");
  return createHash("sha256").update(serialized).digest("hex");
}

export class SalesReplayError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function readSalesProjection(db: Knex) {
  return db.transaction(
    async (trx) => {
      const build = await activeBuild(trx);
      if (!build) return { status: "UNAVAILABLE", data: [] } as const;
      const lag = await partitions(trx, build.id).first(
        trx.raw(`
      coalesce(sum(greatest(broker_end_offset - next_offset, 0)), 0)::text as lag,
      max(processed_at) as "asOf", min(sampled_at) as "sampledAt"
    `),
      );
      const data = await daily(trx)
        .where({ build_id: build.id, ...standaloneScope })
        .orderBy("day", "desc")
        .limit(30)
        .select(
          trx.raw(`day::text, currency, confirmed_count::text AS "confirmedOrders",
        cancelled_count::text AS "cancelledOrders", gross_minor::text AS "grossMinor",
        paid_minor::text AS "paidMinor", refunded_minor::text AS "refundedMinor",
        (paid_minor - refunded_minor)::text AS "netMinor"`),
        );
      return {
        status: build.error_code
          ? "BLOCKED"
          : build.paused
            ? "PAUSED"
            : "ACTIVE",
        buildId: build.id,
        ...lag,
        data,
      };
    },
    { isolationLevel: "repeatable read", readOnly: true },
  );
}
