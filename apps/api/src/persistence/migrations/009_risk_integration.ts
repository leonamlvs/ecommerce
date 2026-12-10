import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    DO $migration$
    DECLARE reason_constraint text;
    BEGIN
      SELECT conname INTO STRICT reason_constraint FROM pg_constraint
      WHERE conrelid = 'orders'::regclass AND contype = 'c'
        AND pg_get_constraintdef(oid) LIKE '%NOT_REQUIRED%risk_reason%';
      EXECUTE format('ALTER TABLE orders DROP CONSTRAINT %I', reason_constraint);
    END
    $migration$;
    ALTER TABLE orders
      DROP CONSTRAINT orders_risk_state_check,
      ADD CONSTRAINT orders_risk_state_check CHECK
        (risk_state IN ('PENDING','NOT_REQUIRED','REVIEW','APPROVED','DECLINED','ERROR')),
      ADD CONSTRAINT orders_risk_reason_check CHECK ((risk_state = 'PENDING') = (risk_reason IS NULL));

    ALTER TABLE outbox_delivery
      DROP CONSTRAINT outbox_delivery_status_check,
      ADD CHECK (status IN ('PENDING','CONFIRMED','ABANDONED'));

    CREATE TABLE risk_link (
      session_id uuid NOT NULL, generation bigint NOT NULL, order_id uuid NOT NULL,
      order_version integer NOT NULL CHECK (order_version > 0),
      integration_id text NOT NULL, tenant_id uuid NOT NULL, request_id uuid NOT NULL, idempotency_key uuid NOT NULL,
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[a-f0-9]{64}$'),
      assessment_id text, decision_version bigint NOT NULL DEFAULT 0 CHECK (decision_version >= 0),
      decision_hash text CHECK (decision_hash ~ '^[a-f0-9]{64}$'),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      next_at timestamptz, lease uuid, deadline_at timestamptz NOT NULL,
      blocked boolean NOT NULL DEFAULT false,
      PRIMARY KEY (session_id, generation, order_id, order_version),
      UNIQUE (session_id, generation, tenant_id, integration_id, request_id),
      UNIQUE (session_id, generation, tenant_id, integration_id, assessment_id),
      UNIQUE (session_id, generation, tenant_id, integration_id, idempotency_key),
      FOREIGN KEY (session_id, generation, order_id) REFERENCES orders (session_id, generation, id),
      FOREIGN KEY (session_id, generation, request_id) REFERENCES outbox (session_id, generation, message_id),
      CHECK ((decision_version = 0) = (decision_hash IS NULL)),
      CHECK (decision_version = 0 OR assessment_id IS NOT NULL)
    );
    CREATE INDEX risk_link_pending ON risk_link (session_id, generation, next_at, order_id)
      WHERE next_at IS NOT NULL;
    CREATE TABLE risk_callback_receipt (
      session_id uuid NOT NULL, generation bigint NOT NULL, tenant_id uuid NOT NULL,
      integration_id text NOT NULL, event_id text NOT NULL,
      payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
      payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      state text NOT NULL CHECK (state IN ('PENDING_MATCH','APPLIED','IGNORED','CONFLICT','ABANDONED')),
      next_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      received_at timestamptz NOT NULL DEFAULT clock_timestamp(), conflict_at timestamptz,
      PRIMARY KEY (session_id, generation, tenant_id, integration_id, event_id)
    );
    CREATE INDEX risk_callback_pending ON risk_callback_receipt (session_id, generation, next_at)
      WHERE state = 'PENDING_MATCH';
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve risk decisions and receipts",
  );
}
