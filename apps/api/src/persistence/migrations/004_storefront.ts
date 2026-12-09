import type { Knex } from "knex";

const standalone = "00000000-0000-0000-0000-000000000000";
const scope = "session_id, generation";
const scopeCheck = `CHECK (
  (session_id = '${standalone}' AND generation = 0) OR
  (session_id <> '${standalone}' AND generation BETWEEN 1 AND 9007199254740991)
)`;

// The local seed is part of the first runnable storefront.
const products = [
  [
    "serra-24",
    "packs",
    "Mochila Serra 24 L",
    "Serra 24 L Backpack",
    "Ajuste leve para trilhas de um dia.",
    "A lightweight fit for day hikes.",
    0,
    34990,
    12,
  ],
  [
    "cume-750",
    "hydration",
    "Garrafa Cume 750 mL",
    "Cume 750 mL Bottle",
    "Aço inox com isolamento térmico.",
    "Insulated stainless steel.",
    1,
    10990,
    20,
  ],
  [
    "abrigo",
    "camping",
    "Caneca Abrigo",
    "Abrigo Camp Mug",
    "Esmaltada, leve e fácil de limpar.",
    "Light enamel, easy to clean.",
    2,
    5990,
    24,
  ],
  [
    "nuvem",
    "camping",
    "Saco de dormir Nuvem",
    "Nuvem Sleeping Bag",
    "Compacto para noites no acampamento.",
    "Packs down for nights outdoors.",
    3,
    42990,
    6,
  ],
  [
    "horizonte",
    "accessories",
    "Chapéu Horizonte",
    "Horizonte Sun Hat",
    "Aba larga para dias ensolarados.",
    "A wide brim for sunny days.",
    4,
    8990,
    15,
  ],
  [
    "vaga-lume",
    "accessories",
    "Lanterna Vaga-lume",
    "Vaga-lume Headlamp",
    "Foco regulável com faixa ajustável.",
    "An adjustable beam and strap.",
    5,
    12990,
    0,
  ],
  [
    "serra-18",
    "packs",
    "Mochila Serra 18 L",
    "Serra 18 L Backpack",
    "A versão compacta para passeios curtos.",
    "A compact version for shorter outings.",
    0,
    28990,
    8,
  ],
  [
    "cume-500",
    "hydration",
    "Garrafa Cume 500 mL",
    "Cume 500 mL Bottle",
    "Isolamento térmico em formato compacto.",
    "Insulation in a compact format.",
    1,
    8990,
    18,
  ],
] as const;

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

  const context = { session_id: standalone, generation: 0 };
  for (const [index, product] of products.entries()) {
    const [
      slug,
      category,
      name,
      nameEn,
      description,
      descriptionEn,
      photo,
      price,
      stock,
    ] = product;
    const [{ id: productId }] = await db("catalog_product")
      .insert({
        ...context,
        slug,
        category,
        name,
        name_en: nameEn,
        description,
        description_en: descriptionEn,
        photo,
        published: true,
      })
      .returning("id");
    const [{ id: skuId }] = await db("catalog_sku")
      .insert({
        ...context,
        product_id: productId,
        code: `TR-${String(index + 1).padStart(3, "0")}`,
        price_minor: price,
        currency: "BRL",
      })
      .returning("id");
    await db("inventory").insert({
      ...context,
      sku_id: skuId,
      physical: stock,
    });
  }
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
