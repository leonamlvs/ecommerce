import type { Knex } from "knex";

const scope = "session_id, generation";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    DO $migration$
    DECLARE entry record;
    BEGIN
      FOR entry IN
        SELECT conrelid::regclass AS relation, conname FROM pg_constraint
        WHERE (conrelid = 'financial_operation'::regclass AND
          (pg_get_constraintdef(oid) = 'UNIQUE (session_id, generation, attempt_id, kind)'
           OR (contype = 'c' AND pg_get_constraintdef(oid) LIKE '%AUTHORIZE%CAPTURE%deadline%')))
        OR (conrelid = 'sim_card_operation'::regclass
            AND pg_get_constraintdef(oid) = 'UNIQUE (session_id, generation, simulator_payment_id, kind)')
        OR (conrelid = 'payment_attempt'::regclass
            AND pg_get_constraintdef(oid) = 'UNIQUE (session_id, generation, payment_id)')
        OR (conrelid = 'orders'::regclass AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%CONFIRMED%confirmed_at%')
      LOOP
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', entry.relation, entry.conname);
      END LOOP;
    END
    $migration$;

    ALTER TABLE orders
      ADD CONSTRAINT confirmed_order_timestamp CHECK (
        (state <> 'CONFIRMED' OR confirmed_at IS NOT NULL)
        AND (confirmed_at IS NULL OR state IN ('CONFIRMED','CANCELLATION_PENDING','CANCELLED'))
      );
    ALTER TABLE stock_movement DROP CONSTRAINT stock_movement_kind_check,
      ADD CHECK (kind IN ('RESERVE','EXPIRE','CONSUME','RELEASE','RESTORE'));

    ALTER TABLE payment DROP CONSTRAINT payment_method_check,
      ALTER COLUMN instrument_ref DROP NOT NULL,
      ADD CHECK ((method = 'CARD' AND instrument_ref IS NOT NULL) OR method = 'PIX'),
      DROP CONSTRAINT payment_state_check,
      ADD CHECK (state IN ('PENDING','AUTHORIZED','PAID','CANCELLED','REFUNDED','VOIDED','PARTIALLY_REFUNDED'));

    ALTER TABLE payment_attempt ADD COLUMN order_version integer NOT NULL DEFAULT 1 CHECK (order_version > 0);
    UPDATE payment_attempt a SET order_version = o.order_version
    FROM orders o WHERE o.session_id = a.session_id AND o.generation = a.generation AND o.id = a.order_id;
    CREATE INDEX payment_attempt_by_order ON payment_attempt (${scope}, order_id, payment_id, created_at, id);

    ALTER TABLE financial_operation DROP CONSTRAINT financial_operation_kind_check,
      ADD CHECK (kind IN ('AUTHORIZE','SETTLE','CAPTURE','VOID','REFUND')),
      ADD CONSTRAINT financial_operation_deadline_check
        CHECK ((kind IN ('AUTHORIZE','SETTLE','CAPTURE')) = (deadline IS NOT NULL));
    CREATE UNIQUE INDEX financial_attempt_action ON financial_operation (${scope}, attempt_id, kind) WHERE kind <> 'REFUND';
    CREATE INDEX financial_refund_by_receipt ON financial_operation (${scope}, related_capture_id) WHERE kind = 'REFUND';

    ALTER TABLE sim_card_operation DROP CONSTRAINT sim_card_operation_kind_check,
      ADD CHECK (kind IN ('AUTHORIZE','SETTLE','CAPTURE','VOID','REFUND')),
      ADD COLUMN receipt_key uuid;
    UPDATE sim_card_operation refund SET receipt_key = capture.operation_key
    FROM sim_card_operation capture
    WHERE refund.session_id = capture.session_id AND refund.generation = capture.generation
      AND refund.simulator_payment_id = capture.simulator_payment_id AND capture.kind = 'CAPTURE'
      AND refund.kind = 'REFUND';
    ALTER TABLE sim_card_operation ADD CHECK ((kind = 'REFUND') = (receipt_key IS NOT NULL));
    CREATE UNIQUE INDEX sim_attempt_action ON sim_card_operation (${scope}, simulator_payment_id, kind) WHERE kind <> 'REFUND';
    CREATE INDEX sim_refund_by_receipt ON sim_card_operation (${scope}, receipt_key) WHERE kind = 'REFUND';

    CREATE TABLE financial_fact (
      session_id uuid NOT NULL, generation bigint NOT NULL,
      provider_ref uuid NOT NULL UNIQUE,
      operation_id uuid NOT NULL, fact jsonb NOT NULL,
      recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (${scope}, provider_ref),
      FOREIGN KEY (${scope}, operation_id) REFERENCES financial_operation (${scope}, id) ON DELETE CASCADE
    );
    INSERT INTO financial_fact (${scope}, provider_ref, operation_id, fact)
    SELECT ${scope}, provider_ref, id, fact FROM financial_operation WHERE fact IS NOT NULL;

    CREATE TABLE payment_receipt (
      session_id uuid NOT NULL, generation bigint NOT NULL,
      operation_id uuid NOT NULL, payment_id uuid NOT NULL,
      amount_minor integer NOT NULL CHECK (amount_minor > 0),
      refunded_minor integer NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
      refund_reserved_minor integer NOT NULL DEFAULT 0 CHECK (refund_reserved_minor >= 0),
      CHECK (refunded_minor + refund_reserved_minor <= amount_minor),
      PRIMARY KEY (${scope}, operation_id),
      FOREIGN KEY (${scope}, operation_id) REFERENCES financial_operation (${scope}, id) ON DELETE CASCADE,
      FOREIGN KEY (${scope}, payment_id) REFERENCES payment (${scope}, id)
    );
    CREATE INDEX payment_receipt_component ON payment_receipt (${scope}, payment_id, operation_id);

    INSERT INTO payment_receipt (${scope}, operation_id, payment_id, amount_minor, refunded_minor, refund_reserved_minor)
    SELECT capture.session_id, capture.generation, capture.id, attempt.payment_id, capture.amount_minor,
      coalesce(sum(refund.amount_minor) FILTER (WHERE refund.state = 'CONFIRMED'), 0),
      coalesce(sum(refund.amount_minor) FILTER (WHERE refund.state = 'UNKNOWN'), 0)
    FROM financial_operation capture
    JOIN payment_attempt attempt ON attempt.session_id = capture.session_id AND attempt.generation = capture.generation AND attempt.id = capture.attempt_id
    LEFT JOIN financial_operation refund ON refund.session_id = capture.session_id AND refund.generation = capture.generation AND refund.related_capture_id = capture.id
    WHERE capture.kind = 'CAPTURE' AND capture.state = 'CONFIRMED'
    GROUP BY capture.session_id, capture.generation, capture.id, attempt.payment_id, capture.amount_minor;
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve payment receipts");
}
