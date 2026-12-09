import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE demo_session_local ADD COLUMN local_owner_hash text,
      ADD CONSTRAINT demo_local_owner_hash
        CHECK (local_owner_hash IS NULL OR local_owner_hash ~ '^[0-9a-f]{64}$');

    CREATE TABLE demo_reset_local (
      session_id uuid NOT NULL REFERENCES demo_session_local (session_id),
      reset_id uuid NOT NULL,
      source_generation bigint NOT NULL CHECK (source_generation BETWEEN 1 AND 9007199254740990),
      target_generation bigint NOT NULL CHECK (target_generation = source_generation + 1),
      started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      completed_at timestamptz,
      CHECK (completed_at IS NULL OR completed_at >= started_at),
      PRIMARY KEY (session_id, reset_id),
      UNIQUE (session_id, source_generation)
    );
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw(
    "LOCK TABLE demo_session_local, demo_reset_local IN ACCESS EXCLUSIVE MODE",
  );
  if (
    await db("demo_session_local")
      .whereNotNull("local_owner_hash")
      .first("session_id")
  ) {
    throw new Error(
      "Keep demo ownership and reset history with a forward migration",
    );
  }
  await db.schema.dropTable("demo_reset_local");
  await db.raw("ALTER TABLE demo_session_local DROP COLUMN local_owner_hash");
}
