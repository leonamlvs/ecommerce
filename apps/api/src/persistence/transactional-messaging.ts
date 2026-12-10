import type { Knex } from "knex";
import {
  type OperationScope,
  type ScopeColumns,
  type ScopedEffect,
  withOperationScope,
} from "./operation-scope";

type OutboxMessage = Readonly<{
  messageId: string;
  type: string;
  schemaVersion: number;
  aggregateId: string;
  aggregateVersion: number;
  correlationId: string;
  causationId?: string;
  traceparent?: string;
  streamId?: string;
  payload: Readonly<Record<string, unknown>>;
  destinations: readonly [string, ...string[]];
}>;

/** Enqueue inside the same scoped transaction as the business change. */
export async function enqueueOutbox(
  transaction: Knex.Transaction,
  scope: ScopeColumns,
  message: OutboxMessage,
): Promise<void> {
  if (!message.destinations.length) {
    throw new TypeError("An outbox message requires a delivery destination");
  }
  await transaction("outbox").insert({
    ...scope,
    message_id: message.messageId,
    type: message.type,
    schema_version: message.schemaVersion,
    ...(message.streamId ? { stream_id: message.streamId } : {}),
    aggregate_id: message.aggregateId,
    aggregate_version: message.aggregateVersion,
    correlation_id: message.correlationId,
    causation_id: message.causationId ?? null,
    traceparent: message.traceparent ?? null,
    payload: message.payload,
  });
  await transaction("outbox_delivery").insert(
    message.destinations.map((destination) => ({
      ...scope,
      message_id: message.messageId,
      destination,
    })),
  );
}

type InboxMessage = Readonly<{
  scope: OperationScope;
  consumerId: string;
  messageId: string;
  canonicalHash: string;
}>;

export class InboxMessageConflict extends Error {
  constructor() {
    super("Inbox message ID already used with different content");
    this.name = "InboxMessageConflict";
  }
}

/** Provide an authorized scope and a hash of the validated message. ACK only after this resolves. */
export function processInbox(
  db: Knex,
  message: InboxMessage,
  effect: ScopedEffect<void>,
): Promise<"processed" | "duplicate"> {
  return withOperationScope(db, message.scope, async (transaction, scope) => {
    const identity = {
      ...scope,
      consumer_id: message.consumerId,
      message_id: message.messageId,
    };
    // A concurrent insert waits for commit or rollback. A subsequent read in
    // READ COMMITTED sees the winning row if the insert did not claim it.
    const claimed: { message_id: string }[] = await transaction("inbox")
      .insert({ ...identity, canonical_hash: message.canonicalHash })
      .onConflict(Object.keys(identity))
      .ignore()
      .returning("message_id");
    if (claimed.length) {
      await effect(transaction, scope);
      return "processed";
    }

    const record = await transaction<{ canonical_hash: string }>("inbox")
      .where(identity)
      .first("canonical_hash");
    if (!record)
      throw new Error("Inbox record disappeared during deduplication");
    if (record.canonical_hash !== message.canonicalHash) {
      throw new InboxMessageConflict();
    }
    return "duplicate";
  });
}
