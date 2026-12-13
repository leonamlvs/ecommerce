import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE public.demo_order_usage (
      session_id uuid NOT NULL,
      generation bigint NOT NULL CHECK (generation >= 0),
      accepted bigint NOT NULL CHECK (accepted > 0),
      PRIMARY KEY (session_id, generation)
    );

    CREATE FUNCTION public.count_demo_order() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      -- Generation zero is the cumulative counter for this demo session.
      INSERT INTO public.demo_order_usage AS usage (session_id, generation, accepted)
        VALUES (NEW.session_id, 0, 1)
        ON CONFLICT (session_id, generation) DO UPDATE
          SET accepted = usage.accepted + 1 WHERE usage.accepted < 300;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Demo session order quota exceeded' USING ERRCODE = 'P0102';
      END IF;

      INSERT INTO public.demo_order_usage AS usage (session_id, generation, accepted)
        VALUES (NEW.session_id, NEW.generation, 1)
        ON CONFLICT (session_id, generation) DO UPDATE
          SET accepted = usage.accepted + 1 WHERE usage.accepted < 100;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Demo generation order quota exceeded' USING ERRCODE = 'P0101';
      END IF;
      RETURN NULL;
    END;
    $$;

    CREATE CONSTRAINT TRIGGER demo_order_quota AFTER INSERT ON public.orders
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.generation > 0)
      EXECUTE FUNCTION public.count_demo_order();

    INSERT INTO public.demo_order_usage (session_id, generation, accepted)
      SELECT session_id, coalesce(generation, 0), count(*)
      FROM public.orders WHERE generation > 0
      GROUP BY GROUPING SETS ((session_id), (session_id, generation));
  `);
}

export async function down(): Promise<void> {
  throw new Error("Use a forward migration to preserve cumulative order usage");
}
