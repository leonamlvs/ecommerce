import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    DO $role$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ecommerce_sales') THEN
        CREATE ROLE ecommerce_sales NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      END IF;
    END
    $role$;

    CREATE TABLE public.sales_projection_build (
      id uuid PRIMARY KEY,
      status text NOT NULL CHECK (status IN ('BUILDING', 'ACTIVE', 'RETIRED', 'FAILED')),
      cluster_id text,
      fence bigint NOT NULL DEFAULT 1 CHECK (fence > 0),
      paused boolean NOT NULL DEFAULT false,
      error_code text,
      verified_digest text CHECK (verified_digest ~ '^[a-f0-9]{64}$'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      activated_at timestamptz
    );
    CREATE UNIQUE INDEX sales_projection_one_candidate ON public.sales_projection_build (status) WHERE status = 'BUILDING';
    CREATE UNIQUE INDEX sales_projection_one_active ON public.sales_projection_build (status) WHERE status = 'ACTIVE';
    CREATE TABLE public.sales_projection_state (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      active_build uuid REFERENCES public.sales_projection_build(id)
    );
    INSERT INTO public.sales_projection_state DEFAULT VALUES;

    CREATE TABLE public.sales_projection_partition (
      build_id uuid NOT NULL REFERENCES public.sales_projection_build(id),
      topic text NOT NULL,
      partition_id integer NOT NULL CHECK (partition_id >= 0),
      next_offset bigint NOT NULL DEFAULT 0 CHECK (next_offset >= 0),
      cut_offset bigint NOT NULL CHECK (cut_offset >= 0),
      broker_end_offset bigint NOT NULL CHECK (broker_end_offset >= 0),
      sampled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      processed_at timestamptz,
      PRIMARY KEY (build_id, topic, partition_id)
    );
    CREATE TABLE public.sales_projection_record (
      build_id uuid NOT NULL,
      topic text NOT NULL,
      partition_id integer NOT NULL,
      broker_offset bigint NOT NULL CHECK (broker_offset >= 0),
      message_id uuid NOT NULL,
      canonical_hash text NOT NULL CHECK (canonical_hash ~ '^[a-f0-9]{64}$'),
      PRIMARY KEY (build_id, topic, partition_id, broker_offset),
      FOREIGN KEY (build_id, topic, partition_id) REFERENCES public.sales_projection_partition
    );
    CREATE TABLE public.sales_projection_required_event (
      build_id uuid NOT NULL REFERENCES public.sales_projection_build(id),
      message_id uuid NOT NULL,
      PRIMARY KEY (build_id, message_id)
    );
    CREATE TABLE public.sales_daily (
      build_id uuid NOT NULL REFERENCES public.sales_projection_build(id),
      session_id uuid NOT NULL,
      generation bigint NOT NULL CHECK (generation >= 0),
      day date NOT NULL,
      currency text NOT NULL CHECK (currency = 'BRL'),
      confirmed_count bigint NOT NULL DEFAULT 0 CHECK (confirmed_count >= 0),
      cancelled_count bigint NOT NULL DEFAULT 0 CHECK (cancelled_count >= 0),
      gross_minor numeric(28,0) NOT NULL DEFAULT 0 CHECK (gross_minor >= 0),
      paid_minor numeric(28,0) NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
      refunded_minor numeric(28,0) NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
      PRIMARY KEY (build_id, session_id, generation, day, currency)
    );

    CREATE VIEW public.sales_event_source AS
      SELECT event.message_id, event.type, event.schema_version, event.aggregate_id,
        event.aggregate_version, event.stream_id, event.stream_sequence, event.session_id, event.generation,
        event.correlation_id, event.causation_id, event.traceparent, event.occurred_at, event.payload,
        delivery.status = 'CONFIRMED' AS confirmed
      FROM public.outbox event JOIN public.outbox_delivery delivery USING (message_id)
      WHERE event.stream_id IN ('ec.orders','ec.payments') AND delivery.destination = event.stream_id || '.v1';
    GRANT USAGE ON SCHEMA public TO ecommerce_sales;
    GRANT SELECT ON public.sales_event_source TO ecommerce_sales;
    GRANT SELECT, INSERT ON public.sales_projection_record, public.sales_projection_required_event TO ecommerce_sales;
    GRANT SELECT, INSERT, UPDATE ON public.sales_projection_build, public.sales_projection_partition, public.sales_daily TO ecommerce_sales;
    GRANT SELECT, UPDATE (active_build) ON public.sales_projection_state TO ecommerce_sales;

    ALTER TABLE public.kafka_event_inbox ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.kafka_event_cursor ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.kafka_partition_block ENABLE ROW LEVEL SECURITY;
    CREATE POLICY sales_group_only ON public.kafka_event_inbox TO ecommerce_sales USING (consumer_group ~ '^ec-sales-[a-f0-9-]{36}$');
    CREATE POLICY sales_group_only ON public.kafka_event_cursor TO ecommerce_sales USING (consumer_group ~ '^ec-sales-[a-f0-9-]{36}$');
    CREATE POLICY sales_group_only ON public.kafka_partition_block TO ecommerce_sales USING (consumer_group ~ '^ec-sales-[a-f0-9-]{36}$');
    GRANT SELECT, INSERT ON public.kafka_event_inbox, public.kafka_event_cursor, public.kafka_partition_block TO ecommerce_sales;
    GRANT UPDATE (last_sequence) ON public.kafka_event_cursor TO ecommerce_sales;
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve the sales projection history",
  );
}
