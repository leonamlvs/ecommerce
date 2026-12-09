import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE idempotency_record (
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      operation text NOT NULL CHECK (octet_length(operation) BETWEEN 1 AND 64),
      actor_id text NOT NULL CHECK (octet_length(actor_id) BETWEEN 1 AND 255),
      key text NOT NULL CHECK (octet_length(key) BETWEEN 1 AND 255),
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[0-9a-f]{64}$'),
      response_status smallint NOT NULL CHECK (response_status BETWEEN 200 AND 299),
      response_body jsonb NOT NULL CHECK (jsonb_typeof(response_body) = 'object'),
      resource_id uuid NOT NULL,
      expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
      PRIMARY KEY (session_id, generation, operation, actor_id, key),
      CONSTRAINT idempotency_record_scope CHECK (
        (session_id = '00000000-0000-0000-0000-000000000000' AND generation = 0) OR
        (session_id <> '00000000-0000-0000-0000-000000000000' AND
          generation BETWEEN 1 AND 9007199254740991)
      )
    );
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable("idempotency_record");
}
