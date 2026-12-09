import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE demo_session_local (
      session_id uuid PRIMARY KEY,
      current_generation bigint NOT NULL,
      state text NOT NULL,
      seed_version text NOT NULL,
      expires_at timestamptz NOT NULL,
      CONSTRAINT demo_session_demo_id
        CHECK (session_id <> '00000000-0000-0000-0000-000000000000'::uuid),
      CONSTRAINT demo_session_generation_range
        CHECK (current_generation BETWEEN 1 AND 9007199254740991),
      CONSTRAINT demo_session_state
        CHECK (state IN ('PROVISIONING', 'READY', 'RESETTING', 'RESET_FAILED', 'EXPIRED', 'PURGED')),
      CONSTRAINT demo_session_seed_version CHECK (length(btrim(seed_version)) > 0),
      CONSTRAINT demo_session_finite_expiry CHECK (isfinite(expires_at))
    );

    CREATE FUNCTION prevent_demo_generation_regression() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.session_id <> OLD.session_id OR NEW.current_generation < OLD.current_generation THEN
        RAISE EXCEPTION 'Demo session identity and generation cannot regress'
          USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END;
    $$;

    CREATE TRIGGER demo_session_generation_monotonic
      BEFORE UPDATE ON demo_session_local
      FOR EACH ROW EXECUTE FUNCTION prevent_demo_generation_regression();
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable("demo_session_local");
  await db.raw("DROP FUNCTION prevent_demo_generation_regression()");
}
