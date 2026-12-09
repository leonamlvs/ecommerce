import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE orders
      DROP CONSTRAINT orders_state_check, DROP CONSTRAINT orders_risk_state_check,
      ADD COLUMN risk_reason text,
      ADD COLUMN capture_deadline timestamptz,
      ADD COLUMN confirmed_at timestamptz,
      ADD COLUMN payment_next_at timestamptz,
      ADD CHECK (state IN ('PENDING','CAPTURE_PENDING','CONFIRMED','CANCELLATION_PENDING','CANCELLED')),
      ADD CHECK (risk_state IN ('PENDING','NOT_REQUIRED')),
      ADD CHECK ((risk_state = 'NOT_REQUIRED') = (risk_reason IS NOT NULL)),
      ADD CHECK ((state = 'CONFIRMED') = (confirmed_at IS NOT NULL)),
      ADD CHECK (state <> 'CAPTURE_PENDING' OR capture_deadline IS NOT NULL),
      ADD CHECK (capture_deadline IS NULL OR capture_deadline <= hard_deadline);
    CREATE INDEX orders_payment_due ON orders (session_id, generation, payment_next_at, id)
      WHERE payment_next_at IS NOT NULL;
    CREATE INDEX orders_capture_due ON orders (session_id, generation, capture_deadline, id)
      WHERE state = 'CAPTURE_PENDING';
    CREATE INDEX payment_process_trace ON outbox (session_id, generation, aggregate_id)
      WHERE type = 'payment.process';
    ALTER TABLE reservation DROP CONSTRAINT reservation_state_check,
      ADD CHECK (state IN ('ACTIVE','EXPIRED','CONSUMED','RELEASED'));
    ALTER TABLE stock_movement DROP CONSTRAINT stock_movement_kind_check,
      ADD CHECK (kind IN ('RESERVE','EXPIRE','CONSUME','RELEASE'));
    ALTER TABLE payment DROP CONSTRAINT payment_state_check,
      ADD CHECK (state IN ('PENDING','AUTHORIZED','PAID','CANCELLED','REFUNDED','VOIDED'));

    CREATE TABLE payment_attempt (
      session_id uuid NOT NULL, generation bigint NOT NULL, id uuid NOT NULL,
      payment_id uuid NOT NULL, order_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (session_id, generation, id),
      UNIQUE (session_id, generation, payment_id),
      FOREIGN KEY (session_id, generation, payment_id) REFERENCES payment (session_id, generation, id),
      FOREIGN KEY (session_id, generation, order_id) REFERENCES orders (session_id, generation, id)
    );
    CREATE TABLE financial_operation (
      session_id uuid NOT NULL, generation bigint NOT NULL, id uuid NOT NULL,
      attempt_id uuid NOT NULL, kind text NOT NULL CHECK (kind IN ('AUTHORIZE','CAPTURE','VOID','REFUND')),
      related_capture_id uuid,
      amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 1 AND 100000000),
      state text NOT NULL CHECK (state IN ('UNKNOWN','CONFIRMED','FAILED')),
      deadline timestamptz,
      provider_ref uuid UNIQUE, fact jsonb,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (session_id, generation, id), UNIQUE (session_id, generation, attempt_id, kind),
      FOREIGN KEY (session_id, generation, attempt_id) REFERENCES payment_attempt (session_id, generation, id),
      FOREIGN KEY (session_id, generation, related_capture_id) REFERENCES financial_operation (session_id, generation, id),
      CHECK ((state = 'UNKNOWN') = (fact IS NULL)), CHECK ((fact IS NULL) = (provider_ref IS NULL)),
      CHECK ((kind IN ('AUTHORIZE','CAPTURE')) = (deadline IS NOT NULL)),
      CHECK ((kind = 'REFUND') = (related_capture_id IS NOT NULL))
    );
    CREATE TABLE sim_card_operation (
      session_id uuid NOT NULL, generation bigint NOT NULL, operation_key uuid NOT NULL,
      simulator_payment_id uuid NOT NULL, kind text NOT NULL CHECK (kind IN ('AUTHORIZE','CAPTURE','VOID','REFUND')),
      amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 1 AND 100000000),
      outcome text NOT NULL CHECK (outcome IN ('CONFIRMED','FAILED')),
      provider_ref uuid NOT NULL UNIQUE, event_id uuid NOT NULL UNIQUE,
      occurred_at timestamptz NOT NULL,
      PRIMARY KEY (session_id, generation, operation_key),
      UNIQUE (session_id, generation, simulator_payment_id, kind)
    );
    CREATE TABLE payment_webhook (
      session_id uuid NOT NULL, generation bigint NOT NULL, provider text NOT NULL CHECK (provider = 'synthetic'),
      event_id text NOT NULL, payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
      operation_key text NOT NULL, payload jsonb NOT NULL, conflicting boolean NOT NULL,
      received_at timestamptz NOT NULL DEFAULT clock_timestamp(), reconciled_at timestamptz,
      PRIMARY KEY (session_id, generation, provider, event_id, payload_hash)
    );
    CREATE INDEX webhook_pending_operation ON payment_webhook (session_id, generation, operation_key)
      WHERE reconciled_at IS NULL;
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve the payment ledger");
}
