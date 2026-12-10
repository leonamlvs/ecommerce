import type { Knex } from "knex";
import {
  eventHash,
  parseKafkaEvent,
  streamKey,
  type KafkaEvent,
} from "./kafka-event";

export type RecordPosition = {
  topic: string;
  partition: number;
  offset: string;
};
type BlockReason = "INVALID_EVENT" | "SEQUENCE_GAP" | "EVENT_CONFLICT";

export function decodeKafkaEvent(topic: string, key?: string, value?: string) {
  try {
    const event = parseKafkaEvent(JSON.parse(value ?? ""), topic);
    return event && key === streamKey(event) ? event : undefined;
  } catch {
    return undefined;
  }
}

export async function persistKafkaEvent(
  trx: Knex.Transaction,
  group: string,
  position: RecordPosition,
  event: KafkaEvent | undefined,
  apply?: (trx: Knex.Transaction, event: KafkaEvent) => Promise<void>,
): Promise<"applied" | "duplicate" | "blocked"> {
  const partition = {
    consumer_group: group,
    topic: position.topic,
    partition: position.partition,
  };
  await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
    JSON.stringify([
      "kafka-consumer",
      group,
      position.topic,
      position.partition,
    ]),
  ]);
  if (
    await trx("public.kafka_partition_block")
      .where(partition)
      .first("blocked_offset")
  )
    return "blocked";

  async function block(reason: BlockReason) {
    await trx("public.kafka_partition_block").insert({
      ...partition,
      blocked_offset: position.offset,
      reason,
    });
    return "blocked" as const;
  }

  if (!event) return block("INVALID_EVENT");
  const key = streamKey(event);
  const cursorKey = { consumer_group: group, stream_key: key };
  const cursors = trx<{
    consumer_group: string;
    stream_key: string;
    last_sequence: string;
  }>("public.kafka_event_cursor");
  await cursors
    .clone()
    .insert(cursorKey)
    .onConflict(Object.keys(cursorKey))
    .ignore();
  const cursor = await cursors
    .clone()
    .where(cursorKey)
    .forUpdate()
    .first("last_sequence");
  if (!cursor) throw new Error("Kafka event cursor is missing");
  const last = Number(cursor.last_sequence);
  const seq = event.streamSequence;
  const canonicalHash = eventHash(event);
  const inbox = trx("public.kafka_event_inbox");
  if (seq <= last) {
    const receipt = await inbox
      .clone()
      .where({ ...cursorKey, stream_sequence: seq })
      .first("message_id", "canonical_hash");
    return receipt?.message_id === event.messageId &&
      receipt.canonical_hash === canonicalHash
      ? "duplicate"
      : block("EVENT_CONFLICT");
  }
  if (seq !== last + 1) return block("SEQUENCE_GAP");
  const [inserted] = await inbox
    .insert({
      ...cursorKey,
      stream_sequence: seq,
      message_id: event.messageId,
      canonical_hash: canonicalHash,
    })
    .onConflict()
    .ignore()
    .returning("message_id");
  if (!inserted) return block("EVENT_CONFLICT");
  await apply?.(trx, event);
  await cursors.where(cursorKey).update({ last_sequence: String(seq) });
  return "applied";
}

export function createKafkaInbox(db: Knex, group: string) {
  return (position: RecordPosition, key?: string, value?: string) =>
    db.transaction((trx) =>
      persistKafkaEvent(
        trx,
        group,
        position,
        decodeKafkaEvent(position.topic, key, value),
      ),
    );
}
