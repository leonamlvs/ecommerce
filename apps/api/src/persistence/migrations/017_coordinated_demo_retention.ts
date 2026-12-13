import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    ALTER TABLE public.demo_session_local ADD COLUMN coordinated_expires_at timestamptz;
    UPDATE public.demo_session_local AS session SET coordinated_expires_at =
      CASE WHEN state IN ('EXPIRED', 'PURGED') THEN least(expires_at, statement_timestamp()) ELSE expires_at END
    WHERE EXISTS (SELECT FROM public.demo_coordinated_reset AS reset WHERE reset.session_id = session.session_id);

    CREATE INDEX demo_coordinated_retention
      ON public.demo_session_local (coordinated_expires_at, session_id)
      WHERE coordinated_expires_at IS NOT NULL;

    CREATE FUNCTION public.purge_coordinated_demo_batch() RETURNS void
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      expired uuid;
      relation text;
      row_order text;
      remaining integer := 128;
      removed integer;
    BEGIN
      SELECT session_id INTO expired FROM public.demo_session_local
      WHERE coordinated_expires_at <= statement_timestamp() - interval '24 hours'
        AND expires_at <= statement_timestamp()
      ORDER BY coordinated_expires_at, session_id LIMIT 1 FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN RETURN; END IF;

      -- Delete children before parents. Catalog deletes also update the cache revision.
      FOREACH relation IN ARRAY ARRAY[
        'synthetic_dispute_revision', 'synthetic_dispute', 'risk_link', 'risk_callback_receipt',
        'outbox_delivery', 'outbox', 'inbox', 'kafka_stream_counter', 'sales_daily',
        'payment_receipt', 'financial_fact', 'financial_operation', 'payment_attempt',
        'sim_card_operation', 'payment_webhook', 'payment',
        'stock_movement', 'reservation', 'order_item', 'orders', 'idempotency_record',
        'cart_item', 'cart', 'inventory', 'catalog_sku', 'catalog_product', 'catalog_cache_revision',
        'demo_order_usage', 'demo_coordinated_reset'
      ] LOOP
        row_order := CASE WHEN relation = 'financial_operation' THEN 'ORDER BY related_capture_id IS NULL' ELSE '' END;
        EXECUTE format(
          'DELETE FROM public.%1$I WHERE ctid IN
            (SELECT ctid FROM public.%1$I WHERE session_id = $1 %2$s LIMIT $2)',
          relation, row_order
        ) USING expired, remaining;
        GET DIAGNOSTICS removed = ROW_COUNT;
        remaining := remaining - removed;
        IF remaining = 0 THEN RETURN; END IF;
      END LOOP;

      DELETE FROM public.demo_session_local WHERE session_id = expired;
    END;
    $$;
    REVOKE ALL ON FUNCTION public.purge_coordinated_demo_batch() FROM PUBLIC;
  `);
}

export async function down(): Promise<void> {
  throw new Error(
    "Use a forward migration to preserve coordinated demo retention",
  );
}
