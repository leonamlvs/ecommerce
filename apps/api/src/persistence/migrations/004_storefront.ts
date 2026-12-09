import type { Knex } from "knex";
import { seedCatalogV1 } from "../catalog-seed-v1";

const standalone = "00000000-0000-0000-0000-000000000000";
const scope = "session_id, generation";
const scopeCheck = `CHECK (
  (session_id = '${standalone}' AND generation = 0) OR
  (session_id <> '${standalone}' AND generation BETWEEN 1 AND 9007199254740991)
)`;

export async function up(db: Knex): Promise<void> {
  await db.raw(`
    CREATE TABLE catalog_product (
      session_id uuid NOT NULL, generation bigint NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      slug text NOT NULL, category text NOT NULL, name text NOT NULL, name_en text NOT NULL,
      description text NOT NULL, description_en text NOT NULL, photo integer NOT NULL CHECK (photo >= 0),
      published boolean NOT NULL DEFAULT false,
      ${scopeCheck},
      PRIMARY KEY (${scope}, id), UNIQUE (${scope}, slug)
    );
    CREATE INDEX catalog_product_discovery ON catalog_product (${scope}, category, slug) WHERE published;

    CREATE TABLE catalog_sku (
      session_id uuid NOT NULL, generation bigint NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      product_id uuid NOT NULL, code text NOT NULL,
      price_minor integer NOT NULL CHECK (price_minor BETWEEN 1 AND 100000000),
      currency text NOT NULL CHECK (currency = 'BRL'),
      PRIMARY KEY (${scope}, id), UNIQUE (${scope}, code),
      FOREIGN KEY (${scope}, product_id) REFERENCES catalog_product (${scope}, id)
    );

    CREATE TABLE inventory (
      session_id uuid NOT NULL, generation bigint NOT NULL, sku_id uuid NOT NULL,
      physical integer NOT NULL CHECK (physical >= 0),
      reserved integer NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND physical),
      PRIMARY KEY (${scope}, sku_id),
      FOREIGN KEY (${scope}, sku_id) REFERENCES catalog_sku (${scope}, id)
    );

    CREATE TABLE cart (
      session_id uuid NOT NULL, generation bigint NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
      owner_hash text NOT NULL CHECK (owner_hash ~ '^[0-9a-f]{64}$'),
      ${scopeCheck},
      PRIMARY KEY (${scope}, id), UNIQUE (${scope}, owner_hash)
    );

    CREATE TABLE cart_item (
      session_id uuid NOT NULL, generation bigint NOT NULL, cart_id uuid NOT NULL, sku_id uuid NOT NULL,
      quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 10),
      added_unit_minor integer NOT NULL CHECK (added_unit_minor BETWEEN 1 AND 100000000),
      PRIMARY KEY (${scope}, cart_id, sku_id),
      FOREIGN KEY (${scope}, cart_id) REFERENCES cart (${scope}, id),
      FOREIGN KEY (${scope}, sku_id) REFERENCES catalog_sku (${scope}, id)
    );
  `);

  await seedCatalogV1(db, { session_id: standalone, generation: 0 });
}

export async function down(db: Knex): Promise<void> {
  for (const table of [
    "cart_item",
    "cart",
    "inventory",
    "catalog_sku",
    "catalog_product",
  ]) {
    await db.schema.dropTable(table);
  }
}
