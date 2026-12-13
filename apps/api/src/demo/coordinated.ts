import type { Knex } from "knex";
import { seedCatalogV1 } from "../persistence/catalog-seed-v1";
import { LocalDemoProblem } from "./reset";

const seedVersion = "catalog-v1";
const stages = { prepare: 1, seed: 2, activate: 3 } as const;
type Stage = keyof typeof stages;

export function coordinatedCommand(stage: string, body: unknown) {
  if (
    !Object.hasOwn(stages, stage) ||
    !body ||
    typeof body !== "object" ||
    Object.keys(body).length !== 3 ||
    !("resetId" in body) ||
    typeof body.resetId !== "string" ||
    !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(body.resetId) ||
    !("generation" in body) ||
    typeof body.generation !== "number" ||
    !Number.isSafeInteger(body.generation) ||
    body.generation < 1 ||
    !("expiresAt" in body) ||
    typeof body.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(body.expiresAt)) ||
    new Date(body.expiresAt).toISOString() !== body.expiresAt
  )
    throw new LocalDemoProblem(400, "INVALID_DEMO_INPUT");
  return {
    stage: stage as Stage,
    resetId: body.resetId,
    generation: body.generation,
    expiresAt: body.expiresAt,
  };
}

type Command = ReturnType<typeof coordinatedCommand>;

export function expireCoordinatedDemo(
  db: Knex,
  sessionId: string,
  owner: string,
) {
  const identity = { session_id: sessionId, local_owner_hash: owner };
  return db.transaction(async (trx) => {
    const table = () => trx("public.demo_session_local");
    // An expiry may arrive before the first prepare. Keep a terminal row for late retries.
    await table()
      .insert({
        ...identity,
        current_generation: 1,
        state: "EXPIRED",
        seed_version: seedVersion,
        expires_at: trx.raw("clock_timestamp()"),
        coordinated_expires_at: trx.raw("clock_timestamp()"),
      })
      .onConflict("session_id")
      .ignore();
    const session = await table()
      .where(identity)
      .forUpdate()
      .first<{ state: string }>();
    if (!session) throw new LocalDemoProblem(404, "DEMO_SESSION_NOT_FOUND");
    if (!["EXPIRED", "PURGED"].includes(session.state))
      await table()
        .where(identity)
        .update({
          state: "EXPIRED",
          coordinated_expires_at: trx.raw(
            "least(expires_at, clock_timestamp())",
          ),
        });
    return { sessionId, state: "EXPIRED" };
  });
}

export function coordinateDemo(
  db: Knex,
  sessionId: string,
  owner: string,
  command: Command,
) {
  const { stage, resetId, generation, expiresAt } = command;
  const phase = stages[stage];
  const reply = { sessionId, resetId, generation, phase: stage };
  const identity = { session_id: sessionId, local_owner_hash: owner };
  return db.transaction(async (trx) => {
    async function requireLive() {
      const {
        rows: [time],
      } = await trx.raw<{ rows: [{ valid: boolean }] }>(
        "SELECT ?::timestamptz > clock_timestamp() AND ?::timestamptz <= clock_timestamp() + interval '2 hours' AS valid",
        [expiresAt, expiresAt],
      );
      if (!time.valid) throw new LocalDemoProblem(410, "DEMO_SESSION_EXPIRED");
    }
    const conflict = () => new LocalDemoProblem(409, "DEMO_RESET_CONFLICT");
    await requireLive();
    const table = () => trx("public.demo_session_local");
    if (generation === 1 && phase === 1) {
      await table()
        .insert({
          ...identity,
          current_generation: 1,
          state: "PROVISIONING",
          seed_version: seedVersion,
          expires_at: expiresAt,
          coordinated_expires_at: expiresAt,
        })
        .onConflict("session_id")
        .ignore();
    }
    const session = await table().where(identity).forUpdate().first<{
      current_generation: string;
      state: string;
      expires_at: Date;
    }>();
    if (!session) throw new LocalDemoProblem(404, "DEMO_SESSION_NOT_FOUND");
    await requireLive();
    if (["EXPIRED", "PURGED"].includes(session.state))
      throw new LocalDemoProblem(410, "DEMO_SESSION_EXPIRED");
    if (session.expires_at.toISOString() !== expiresAt) throw conflict();

    const reset = () =>
      trx("public.demo_coordinated_reset").where({
        session_id: sessionId,
        reset_id: resetId,
      });
    const existing = await reset().first<{
      generation: string;
      phase: number;
    }>();
    if (existing) {
      if (+existing.generation !== generation) throw conflict();
      if (existing.phase >= phase) return reply;
      if (
        existing.phase !== phase - 1 ||
        +session.current_generation !== generation ||
        !["PROVISIONING", "RESETTING"].includes(session.state)
      )
        throw conflict();
      if (stage === "seed")
        await seedCatalogV1(trx, { session_id: sessionId, generation });
      if (stage === "activate")
        await table().where(identity).update({ state: "READY" });
      await reset().update({ phase });
    } else {
      if (stage !== "prepare") throw conflict();
      if (
        generation === 1
          ? session.state !== "PROVISIONING"
          : +session.current_generation + 1 !== generation ||
            session.state !== "READY"
      )
        throw conflict();
      const updated = await trx("public.demo_coordinated_reset")
        .insert({ session_id: sessionId, reset_id: resetId, generation, phase })
        .onConflict(["session_id", "generation"])
        .ignore()
        .returning("reset_id");
      if (!updated.length) throw conflict();
      if (generation > 1)
        await table()
          .where(identity)
          .update({ current_generation: generation, state: "RESETTING" });
    }
    await requireLive();
    return reply;
  });
}
