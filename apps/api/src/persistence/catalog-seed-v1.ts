import type { Knex } from "knex";
import type { ScopeColumns } from "./operation-scope";

// The v1 catalog is fixed so every demo generation starts with the same prices and stock.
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

export async function seedCatalogV1(db: Knex, context: ScopeColumns) {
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
