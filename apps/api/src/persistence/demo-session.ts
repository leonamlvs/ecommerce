import type { Knex } from "knex";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type DemoGeneration = Readonly<{
  sessionId: string;
  generation: number;
  ownerHash?: string;
}>;

export class DemoGenerationUnavailable extends Error {
  constructor() {
    super("Demo session generation is unavailable");
    this.name = "DemoGenerationUnavailable";
  }
}

export async function withReadyDemoGeneration<Result>(
  db: Knex,
  scope: DemoGeneration,
  effect: (transaction: Knex.Transaction) => Promise<Result>,
): Promise<Result> {
  const { sessionId, generation, ownerHash } = scope;
  if (
    !uuid.test(sessionId) ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  ) {
    throw new DemoGenerationUnavailable();
  }

  return db.transaction(
    async (transaction) => {
      const session = await transaction("demo_session_local")
        .where({
          session_id: sessionId,
          ...(ownerHash === undefined ? {} : { local_owner_hash: ownerHash }),
        })
        .forShare()
        .first("session_id");
      if (!session) throw new DemoGenerationUnavailable();

      // Read the database clock after acquiring the lock, including time spent waiting.
      async function requireCurrentGeneration() {
        const current = await transaction("demo_session_local")
          .where({
            session_id: sessionId,
            current_generation: generation,
            state: "READY",
          })
          .whereRaw("expires_at > clock_timestamp()")
          .first("session_id");
        if (!current) throw new DemoGenerationUnavailable();
      }

      await requireCurrentGeneration();
      const result = await effect(transaction);
      await requireCurrentGeneration();
      return result;
    },
    { isolationLevel: "read committed" },
  );
}
