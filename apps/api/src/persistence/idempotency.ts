import type { Knex } from "knex";
import { type DemoGeneration, withReadyDemoGeneration } from "./demo-session";

const standaloneSession = "00000000-0000-0000-0000-000000000000";

type IdempotentRequest = Readonly<{
  scope: DemoGeneration | "standalone";
  actorId: string;
  operation: string;
  key: string;
  canonicalHash: string;
  expiresAt: Date;
}>;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type StoredResponse = {
  response_status: number;
  response_body: Record<string, Json>;
  resource_id: string;
};

export class IdempotencyConflict extends Error {
  constructor() {
    super("Idempotency key already used with different content");
    this.name = "IdempotencyConflict";
  }
}

/** The caller supplies authorized scope and a contract-specific hash. The effect only writes through the transaction. */
export async function runIdempotent(
  db: Knex,
  request: IdempotentRequest,
  effect: (transaction: Knex.Transaction) => Promise<StoredResponse>,
): Promise<StoredResponse> {
  const { scope, operation, actorId, key, canonicalHash, expiresAt } = request;
  const sessionId =
    scope === "standalone" ? standaloneSession : scope.sessionId.toLowerCase();
  const generation = scope === "standalone" ? 0 : scope.generation;
  const identity = {
    session_id: sessionId,
    generation,
    operation,
    actor_id: actorId,
    key,
  };
  type IdempotencyRecord = StoredResponse &
    typeof identity & { canonical_hash: string; expires_at: Date };
  const fields = [
    { value: operation, maxBytes: 64 },
    { value: actorId, maxBytes: 255 },
    { value: key, maxBytes: 255 },
  ];
  if (
    !/^[0-9a-f]{64}$/.test(canonicalHash) ||
    !Number.isFinite(expiresAt.getTime()) ||
    fields.some(
      ({ value, maxBytes }) =>
        !value.trim() ||
        value.includes("\0") ||
        /[\uD800-\uDFFF]/u.test(value) ||
        Buffer.byteLength(value) > maxBytes,
    )
  ) {
    throw new TypeError("Invalid idempotency request");
  }

  async function execute(transaction: Knex.Transaction) {
    // Serialize the identity before running the effect. A hash collision only adds
    // contention because the primary key and lookup still use the full identity.
    const lockKey = JSON.stringify([
      sessionId,
      generation,
      operation,
      actorId,
      key,
    ]);
    await transaction.raw(
      "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))",
      [lockKey],
    );
    const responseColumns = [
      "response_status",
      "response_body",
      "resource_id",
    ] as const;
    const record = await transaction<IdempotencyRecord>("idempotency_record")
      .where(identity)
      .first("canonical_hash", ...responseColumns);
    if (record) {
      const { canonical_hash, ...response } = record;
      if (canonical_hash !== canonicalHash) throw new IdempotencyConflict();
      return response;
    }

    const { response_status, response_body, resource_id } =
      await effect(transaction);
    const [stored] = await transaction<IdempotencyRecord>("idempotency_record")
      .insert({
        ...identity,
        response_status,
        response_body,
        resource_id,
        canonical_hash: canonicalHash,
        expires_at: expiresAt,
      })
      .returning(responseColumns);
    if (!stored) throw new Error("Could not persist idempotency response");
    return stored;
  }

  if (scope === "standalone") {
    return db.transaction(execute, { isolationLevel: "read committed" });
  }
  return withReadyDemoGeneration(db, { sessionId, generation }, execute);
}
