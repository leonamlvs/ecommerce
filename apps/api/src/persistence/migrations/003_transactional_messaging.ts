import type { Knex } from "knex";

const validScope = `
  (session_id = '00000000-0000-0000-0000-000000000000' AND generation = 0) OR
  (session_id <> '00000000-0000-0000-0000-000000000000' AND
    generation BETWEEN 1 AND 9007199254740991)
`;

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE outbox (
      message_id uuid PRIMARY KEY,
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      type text NOT NULL CHECK (length(btrim(type)) BETWEEN 1 AND 128),
      schema_version integer NOT NULL CHECK (schema_version > 0),
      aggregate_id uuid NOT NULL,
      aggregate_version bigint NOT NULL CHECK (aggregate_version BETWEEN 1 AND 9007199254740991),
      correlation_id text NOT NULL CHECK (length(btrim(correlation_id)) BETWEEN 1 AND 128),
      causation_id uuid,
      traceparent text,
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (${validScope}),
      UNIQUE (session_id, generation, message_id)
    );

    CREATE TABLE outbox_delivery (
      message_id uuid NOT NULL,
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      destination text NOT NULL CHECK (octet_length(destination) BETWEEN 1 AND 128 AND destination = btrim(destination)),
      status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      confirmed_at timestamptz,
      CHECK ((status = 'CONFIRMED') = (confirmed_at IS NOT NULL)),
      PRIMARY KEY (message_id, destination),
      FOREIGN KEY (session_id, generation, message_id)
        REFERENCES outbox (session_id, generation, message_id)
    );

    CREATE INDEX outbox_delivery_pending
      ON outbox_delivery (destination, available_at, message_id)
      WHERE status = 'PENDING';

    CREATE TABLE inbox (
      consumer_id text NOT NULL CHECK (octet_length(consumer_id) BETWEEN 1 AND 128 AND consumer_id = btrim(consumer_id)),
      session_id uuid NOT NULL,
      generation bigint NOT NULL,
      message_id uuid NOT NULL,
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[0-9a-f]{64}$'),
      processed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (${validScope}),
      PRIMARY KEY (consumer_id, session_id, generation, message_id)
    );
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable("inbox");
  await db.schema.dropTable("outbox_delivery");
  await db.schema.dropTable("outbox");
}
