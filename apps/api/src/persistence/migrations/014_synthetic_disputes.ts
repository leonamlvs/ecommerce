import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.synthetic_dispute (
      session_id uuid NOT NULL, generation bigint NOT NULL,
      id uuid NOT NULL, order_id uuid NOT NULL, payment_id uuid NOT NULL,
      assessment_id uuid, tenant_id uuid, integration_id text,
      PRIMARY KEY (session_id, generation, id),
      FOREIGN KEY (session_id, generation, order_id) REFERENCES public.orders (session_id, generation, id),
      FOREIGN KEY (session_id, generation, payment_id) REFERENCES public.payment (session_id, generation, id),
      CHECK ((assessment_id IS NULL) = (tenant_id IS NULL) AND (tenant_id IS NULL) = (integration_id IS NULL))
    );
    CREATE INDEX synthetic_disputes_by_order ON public.synthetic_dispute (session_id, generation, order_id, id);
    CREATE TABLE public.synthetic_dispute_revision (
      session_id uuid NOT NULL, generation bigint NOT NULL, dispute_id uuid NOT NULL,
      revision integer NOT NULL CHECK (revision > 0),
      status text NOT NULL CHECK (status IN ('OPEN','WON','LOST','CLOSED')),
      reason text NOT NULL CHECK (reason IN ('UNRECOGNIZED_TRANSACTION','SERVICE_NOT_RECEIVED','DUPLICATE_CHARGE','OTHER_SYNTHETIC')),
      label text CHECK (label IN ('FRAUD','LEGITIMATE')),
      amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 1 AND 100000000),
      currency text NOT NULL CHECK (currency = 'BRL'),
      observed_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds', clock_timestamp()),
      actor_subject text NOT NULL,
      feedback_message_id uuid,
      PRIMARY KEY (session_id, generation, dispute_id, revision),
      FOREIGN KEY (session_id, generation, dispute_id) REFERENCES public.synthetic_dispute (session_id, generation, id),
      FOREIGN KEY (session_id, generation, feedback_message_id) REFERENCES public.outbox (session_id, generation, message_id),
      CHECK (status <> 'OPEN' OR label IS NULL)
    );
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve dispute evidence");
}
