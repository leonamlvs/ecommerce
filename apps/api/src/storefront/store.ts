import { createHash } from "node:crypto";
import type { Knex } from "knex";
import {
  type ScopeColumns,
  type OperationScope,
  standaloneScope,
  withOperationScope,
} from "../persistence/operation-scope";

import type { CatalogItem, CatalogPage, CartLine, CartSnapshot } from "./types";
import type { CatalogCache } from "./catalog-cache";

export type CatalogQuery = {
  search: string;
  category?: string;
  minMinor?: number;
  maxMinor?: number;
  available: boolean;
  sort: "featured" | "price-asc" | "price-desc";
  page: number;
  limit: number;
};

export class StorefrontProblem extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const available = "coalesce(stock.physical - stock.reserved, 0)";
const catalogColumns = {
  id: "sku.id",
  code: "sku.code",
  slug: "product.slug",
  category: "product.category",
  name: "product.name",
  nameEn: "product.name_en",
  description: "product.description",
  descriptionEn: "product.description_en",
  photo: "product.photo",
  unitMinor: "sku.price_minor",
  currency: "sku.currency",
} as const;

function catalogRows(trx: Knex.Transaction, scope: ScopeColumns) {
  return trx("catalog_sku as sku")
    .join("catalog_product as product", function () {
      this.on("product.session_id", "=", "sku.session_id")
        .on("product.generation", "=", "sku.generation")
        .on("product.id", "=", "sku.product_id");
    })
    .leftJoin("inventory as stock", function () {
      this.on("stock.session_id", "=", "sku.session_id")
        .on("stock.generation", "=", "sku.generation")
        .on("stock.sku_id", "=", "sku.id");
    })
    .where({
      "sku.session_id": scope.session_id,
      "sku.generation": scope.generation,
    });
}

export function guestHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function cartSnapshot(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  ownerHash: string,
): Promise<CartSnapshot> {
  const rows: (CatalogItem & {
    cartId: string;
    quantity: number;
    published: boolean;
    addedUnitMinor: number;
  })[] = await catalogRows(trx, scope)
    .join("cart_item as item", function () {
      this.on("item.session_id", "=", "sku.session_id")
        .on("item.generation", "=", "sku.generation")
        .on("item.sku_id", "=", "sku.id");
    })
    .join("cart as cart", function () {
      this.on("cart.session_id", "=", "item.session_id")
        .on("cart.generation", "=", "item.generation")
        .on("cart.id", "=", "item.cart_id");
    })
    .where("cart.owner_hash", ownerHash)
    .select(
      catalogColumns,
      {
        cartId: "cart.id",
        quantity: "item.quantity",
        addedUnitMinor: "item.added_unit_minor",
        published: "product.published",
      },
      trx.raw(`${available} AS available`),
    )
    .orderBy("sku.code");

  const items: CartLine[] = rows.map((row) => ({
    id: row.id,
    code: row.code,
    name: row.name,
    nameEn: row.nameEn,
    description: row.description,
    descriptionEn: row.descriptionEn,
    photo: row.photo,
    unitMinor: row.unitMinor,
    quantity: row.quantity,
    available: row.published ? row.available : 0,
    lineMinor: row.unitMinor * row.quantity,
    priceChanged: row.unitMinor !== row.addedUnitMinor,
    purchasable: row.published && row.available >= row.quantity,
  }));
  const subtotalMinor = items.reduce((sum, line) => sum + line.lineMinor, 0);
  const cartId = rows[0]?.cartId ?? null;
  const quote = cartId
    ? createHash("sha256")
        .update(
          JSON.stringify([
            cartId,
            items.map(({ id, quantity, unitMinor }) => [
              id,
              quantity,
              unitMinor,
            ]),
          ]),
        )
        .digest("hex")
    : null;
  return {
    cartId,
    quote,
    items,
    currency: "BRL",
    subtotalMinor,
    count: items.reduce((sum, line) => sum + line.quantity, 0),
    shippingMinor: 0,
    discountMinor: 0,
    totalMinor: subtotalMinor,
    canReview:
      items.length > 0 &&
      items.every((line) => line.purchasable) &&
      subtotalMinor <= 100_000_000,
  };
}

type CartChange = { mode: "add" | "set"; quantity: number };

async function queryCatalog(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  query: CatalogQuery,
): Promise<CatalogPage> {
  const select = catalogRows(trx, scope).where("product.published", true);
  if (query.search) {
    const pattern = `%${query.search.replace(/[!%_]/g, "!$&")}%`;
    select.whereRaw(
      `concat_ws(' ', product.name, product.name_en,
            product.description, product.description_en, sku.code) ILIKE ? ESCAPE '!'`,
      [pattern],
    );
  }
  if (query.category) select.where("product.category", query.category);
  if (query.minMinor !== undefined)
    select.where("sku.price_minor", ">=", query.minMinor);
  if (query.maxMinor !== undefined)
    select.where("sku.price_minor", "<=", query.maxMinor);
  if (query.available) select.whereRaw(`${available} > 0`);
  if (query.sort !== "featured")
    select.orderBy(
      "sku.price_minor",
      query.sort === "price-asc" ? "asc" : "desc",
    );
  const items: CatalogItem[] = await select
    .select(catalogColumns, trx.raw(`${available} AS available`))
    .orderBy("sku.code")
    .limit(query.limit + 1)
    .offset((query.page - 1) * query.limit);
  return {
    items: items.slice(0, query.limit),
    page: query.page,
    hasMore: items.length > query.limit,
  };
}

export function createStorefrontStore(
  db: Knex,
  operationScope: OperationScope = "standalone",
  cache?: CatalogCache,
) {
  function readCacheContext<Result>(
    effect: (connection: Knex, scope: ScopeColumns) => Promise<Result>,
  ) {
    return operationScope === "standalone"
      ? effect(db, standaloneScope)
      : withOperationScope(db, operationScope, effect);
  }

  return {
    async list(query: CatalogQuery): Promise<CatalogPage> {
      const load = () =>
        withOperationScope(db, operationScope, (trx, scope) =>
          queryCatalog(trx, scope, query),
        );
      // The stock-filtered page is ranked and paginated by the live SQL query.
      if (!cache?.available() || query.available) return load();

      const identity = await readCacheContext(async (trx, scope) => {
        const row = await trx("catalog_cache_revision")
          .where(scope)
          .first<{ revision: string }>("revision");
        return row ? { scope, revision: row.revision } : undefined;
      });
      if (!identity) return load();

      const key = cache.key(identity.scope, identity.revision, query);
      const page = await cache.get(key, query);
      if (page) {
        const quantities = await readCacheContext(async (trx, scope) => {
          // Recheck the revision and fetch stock in the same PostgreSQL statement.
          const stock = trx("inventory")
            .where(scope)
            .whereIn(
              "sku_id",
              page.items.map(({ id }) => id),
            )
            .select("sku_id", trx.raw("physical - reserved AS available"));
          return trx("catalog_cache_revision")
            .where({ ...scope, revision: identity.revision })
            .first<{ quantities: Record<string, number> }>(
              trx.raw(
                "(SELECT coalesce(jsonb_object_agg(sku_id, available), '{}'::jsonb) FROM (?) AS stock) AS quantities",
                [stock],
              ),
            );
        });
        if (quantities)
          return {
            ...page,
            items: page.items.map((item) => ({
              ...item,
              available: quantities.quantities[item.id] ?? 0,
            })),
          };
        return load();
      }

      return cache.refresh(key, load);
    },
    cart(token: string) {
      return withOperationScope(db, operationScope, (trx, scope) =>
        cartSnapshot(trx, scope, guestHash(token)),
      );
    },
    changeCart(token: string, skuId: string, change: CartChange) {
      return withOperationScope(db, operationScope, async (trx, scope) => {
        const ownerHash = guestHash(token);
        const owner = { ...scope, owner_hash: ownerHash };
        if (change.quantity > 0) {
          await trx("cart")
            .insert(owner)
            .onConflict(Object.keys(owner))
            .ignore();
        }
        const cart = await trx<{ id: string }>("cart")
          .where(owner)
          .forUpdate()
          .first("id");
        if (!cart) return cartSnapshot(trx, scope, ownerHash);
        const identity = { ...scope, cart_id: cart.id, sku_id: skuId };
        if (change.quantity === 0) {
          await trx("cart_item").where(identity).delete();
          return cartSnapshot(trx, scope, ownerHash);
        }
        const current = await trx<{ quantity: number }>("cart_item")
          .where(identity)
          .first("quantity");
        const quantity =
          change.quantity +
          (change.mode === "add" ? (current?.quantity ?? 0) : 0);
        if (quantity > 10) throw new StorefrontProblem(409, "QUANTITY_LIMIT");
        if (!current) {
          const { rows } = await trx.raw<{ rows: { full: boolean }[] }>(
            "SELECT count(*) >= 20 AS full FROM cart_item WHERE session_id = ? AND generation = ? AND cart_id = ?",
            [scope.session_id, scope.generation, cart.id],
          );
          if (rows[0]?.full) throw new StorefrontProblem(409, "CART_LIMIT");
        }
        const item: { unitMinor: number; available: number } | undefined =
          await catalogRows(trx, scope)
            .where({ "sku.id": skuId, "product.published": true })
            .first(
              { unitMinor: "sku.price_minor" },
              trx.raw(`${available} AS available`),
            );
        if (!item) throw new StorefrontProblem(404, "PRODUCT_UNAVAILABLE");
        if (item.available < quantity)
          throw new StorefrontProblem(409, "STOCK_UNAVAILABLE");
        await trx("cart_item")
          .insert({ ...identity, quantity, added_unit_minor: item.unitMinor })
          .onConflict(Object.keys(identity))
          .merge(["quantity"]);
        return cartSnapshot(trx, scope, ownerHash);
      });
    },
  };
}

export type StorefrontStore = ReturnType<typeof createStorefrontStore>;
