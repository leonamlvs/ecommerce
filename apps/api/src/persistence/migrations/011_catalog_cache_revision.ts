import type { Knex } from "knex";

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE catalog_cache_revision (
      session_id uuid NOT NULL, generation bigint NOT NULL,
      revision uuid NOT NULL DEFAULT gen_random_uuid(),
      PRIMARY KEY (session_id, generation)
    );

    INSERT INTO catalog_cache_revision (session_id, generation)
    SELECT DISTINCT session_id, generation FROM catalog_product;

    CREATE FUNCTION advance_catalog_cache_revision() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public AS $revision$
    BEGIN
      IF TG_OP = 'TRUNCATE' THEN
        UPDATE public.catalog_cache_revision SET revision = gen_random_uuid();
      ELSE
        IF TG_OP <> 'INSERT' THEN
          INSERT INTO public.catalog_cache_revision (session_id, generation)
          VALUES (OLD.session_id, OLD.generation)
          ON CONFLICT (session_id, generation) DO UPDATE SET revision = gen_random_uuid();
        END IF;
        IF TG_OP = 'INSERT' OR (
          TG_OP = 'UPDATE' AND (NEW.session_id, NEW.generation) IS DISTINCT FROM (OLD.session_id, OLD.generation)
        ) THEN
          INSERT INTO public.catalog_cache_revision (session_id, generation)
          VALUES (NEW.session_id, NEW.generation)
          ON CONFLICT (session_id, generation) DO UPDATE SET revision = gen_random_uuid();
        END IF;
      END IF;
      RETURN NULL;
    END
    $revision$;

    CREATE TRIGGER catalog_product_revision AFTER INSERT OR UPDATE OR DELETE ON catalog_product
      FOR EACH ROW EXECUTE FUNCTION advance_catalog_cache_revision();
    CREATE TRIGGER catalog_sku_revision AFTER INSERT OR UPDATE OR DELETE ON catalog_sku
      FOR EACH ROW EXECUTE FUNCTION advance_catalog_cache_revision();
    CREATE TRIGGER catalog_product_truncated AFTER TRUNCATE ON catalog_product
      FOR EACH STATEMENT EXECUTE FUNCTION advance_catalog_cache_revision();
    CREATE TRIGGER catalog_sku_truncated AFTER TRUNCATE ON catalog_sku
      FOR EACH STATEMENT EXECUTE FUNCTION advance_catalog_cache_revision();
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.raw(`
    DROP TRIGGER catalog_sku_truncated ON catalog_sku;
    DROP TRIGGER catalog_product_truncated ON catalog_product;
    DROP TRIGGER catalog_sku_revision ON catalog_sku;
    DROP TRIGGER catalog_product_revision ON catalog_product;
    DROP FUNCTION advance_catalog_cache_revision();
    DROP TABLE catalog_cache_revision;
  `);
}
