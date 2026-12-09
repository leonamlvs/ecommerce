import type { Knex } from "knex";
import { seedCatalogV1 } from "../persistence/catalog-seed-v1";

const seedVersion = "catalog-v1";

export class LocalDemoProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

type Session = {
  current_generation: string;
  state: string;
  expires_at: Date;
  seed_version: string;
};
type Reset = {
  source_generation: string;
  target_generation: string;
  completed_at: Date | null;
};
type Identity = { session_id: string; local_owner_hash: string };

function sessionView(sessionId: string, row: Session) {
  return {
    sessionId,
    generation: Number(row.current_generation),
    state: row.state,
    seedVersion: row.seed_version,
    expiresAt: row.expires_at.toISOString(),
  };
}

async function lockOwner(trx: Knex.Transaction, identity: Identity) {
  const row = await trx("demo_session_local")
    .where(identity)
    .forUpdate()
    .first<Session>();
  if (!row) throw new LocalDemoProblem(404, "DEMO_SESSION_NOT_FOUND");
  return row;
}

async function requireLive(trx: Knex, identity: Identity) {
  const row = await trx("demo_session_local")
    .where(identity)
    .whereRaw("expires_at > clock_timestamp()")
    .whereNotIn("state", ["EXPIRED", "PURGED"])
    .first<Session>();
  if (!row) throw new LocalDemoProblem(410, "DEMO_SESSION_EXPIRED");
  return row;
}

function conflict() {
  return new LocalDemoProblem(409, "DEMO_RESET_CONFLICT");
}

export function createLocalDemo(db: Knex) {
  return {
    bootstrap(sessionId: string, ownerHash: string) {
      const identity = { session_id: sessionId, local_owner_hash: ownerHash };
      return db.transaction(async (trx) => {
        const inserted = await trx("demo_session_local")
          .insert({
            ...identity,
            current_generation: 1,
            state: "PROVISIONING",
            seed_version: seedVersion,
            expires_at: trx.raw("clock_timestamp() + interval '2 hours'"),
          })
          .onConflict("session_id")
          .ignore()
          .returning("session_id");
        if (!inserted.length) await lockOwner(trx, identity);
        if (inserted.length) {
          await seedCatalogV1(trx, { session_id: sessionId, generation: 1 });
          await trx("demo_session_local")
            .where(identity)
            .update({ state: "READY" });
        }
        return sessionView(sessionId, await requireLive(trx, identity));
      });
    },
    async read(sessionId: string, ownerHash: string) {
      const identity = { session_id: sessionId, local_owner_hash: ownerHash };
      const row = await db("demo_session_local")
        .where(identity)
        .select("*", db.raw("expires_at <= clock_timestamp() AS expired"))
        .first<Session & { expired: boolean }>();
      if (!row) throw new LocalDemoProblem(404, "DEMO_SESSION_NOT_FOUND");
      if (row.expired || row.state === "EXPIRED" || row.state === "PURGED") {
        throw new LocalDemoProblem(410, "DEMO_SESSION_EXPIRED");
      }
      return sessionView(sessionId, row);
    },
    async reset(
      sessionId: string,
      ownerHash: string,
      resetId: string,
      source: number,
    ) {
      const identity = { session_id: sessionId, local_owner_hash: ownerHash };
      const resetIdentity = { session_id: sessionId, reset_id: resetId };
      const target = source + 1;
      const result = { sessionId, resetId, generation: target };
      const completed = await db.transaction(async (trx) => {
        const session = await lockOwner(trx, identity);
        await requireLive(trx, identity);
        const prior = await trx("demo_reset_local")
          .where(resetIdentity)
          .first<Reset>();
        if (prior) {
          if (
            Number(prior.source_generation) !== source ||
            Number(prior.target_generation) !== target
          )
            throw conflict();
          if (prior.completed_at) return true;
          if (
            Number(session.current_generation) !== target ||
            (session.state !== "RESETTING" && session.state !== "RESET_FAILED")
          )
            throw conflict();
          if (session.state === "RESET_FAILED") {
            await trx("demo_session_local")
              .where(identity)
              .update({ state: "RESETTING" });
          }
          return false;
        }
        if (
          session.state !== "READY" ||
          Number(session.current_generation) !== source
        )
          throw conflict();
        await trx("demo_session_local")
          .where(identity)
          .update({ current_generation: target, state: "RESETTING" });
        await trx("demo_reset_local").insert({
          ...resetIdentity,
          source_generation: source,
          target_generation: target,
        });
        return false;
      });
      if (completed) return result;

      try {
        await db.transaction(async (trx) => {
          const session = await lockOwner(trx, identity);
          await requireLive(trx, identity);
          const operation = await trx("demo_reset_local")
            .where(resetIdentity)
            .first<Reset>();
          if (operation?.completed_at) return;
          if (
            !operation ||
            Number(session.current_generation) !== target ||
            (session.state !== "RESETTING" && session.state !== "RESET_FAILED")
          )
            throw conflict();

          // Seed and activation share a local transaction. The previous transaction already fenced the old generation.
          await seedCatalogV1(trx, {
            session_id: sessionId,
            generation: target,
          });
          await requireLive(trx, identity);
          await trx("demo_reset_local")
            .where(resetIdentity)
            .update({ completed_at: trx.raw("clock_timestamp()") });
          await trx("demo_session_local")
            .where(identity)
            .update({ seed_version: seedVersion, state: "READY" });
        });
        return result;
      } catch (error) {
        await db("demo_session_local")
          .where({
            ...identity,
            current_generation: target,
            state: "RESETTING",
          })
          .update({
            state: db.raw(
              "CASE WHEN expires_at <= clock_timestamp() THEN 'EXPIRED' ELSE 'RESET_FAILED' END",
            ),
          });
        throw error;
      }
    },
  };
}
