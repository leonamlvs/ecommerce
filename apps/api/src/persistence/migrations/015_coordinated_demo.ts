import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.demo_coordinated_reset (
      session_id uuid NOT NULL REFERENCES public.demo_session_local (session_id),
      reset_id uuid NOT NULL,
      generation bigint NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
      phase integer NOT NULL CHECK (phase BETWEEN 1 AND 3),
      PRIMARY KEY (session_id, reset_id),
      UNIQUE (session_id, generation)
    );
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve the coordinated reset history",
  );
}
