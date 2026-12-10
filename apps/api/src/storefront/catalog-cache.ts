import { createHash } from "node:crypto";
import { metrics } from "@opentelemetry/api";
import { createClient } from "@redis/client";
import type { ScopeColumns } from "../persistence/operation-scope";
import type { CatalogQuery } from "./store";
import type { CatalogItem, CatalogPage } from "./types";

type CatalogMetadata = Omit<CatalogItem, "available">;
type CachedPage = Omit<CatalogPage, "items"> & { items: CatalogMetadata[] };

const ttlSeconds = 60;
const commandTimeoutMs = 75;
const maxPageBytes = 64 * 1024;
const maxRefreshes = 64;
const lookup = metrics
  .getMeter("ecommerce.storefront")
  .createCounter("catalog.cache.lookups");
const skuId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function catalogCacheKey(
  environment: string,
  scope: ScopeColumns,
  revision: string,
  query: CatalogQuery,
) {
  const filter = createHash("sha256")
    .update(
      JSON.stringify([
        query.search,
        query.category,
        query.minMinor,
        query.maxMinor,
        query.available,
        query.sort,
        query.page,
        query.limit,
      ]),
    )
    .digest("hex");
  return `ec:catalog:v1:${environment}:${scope.session_id}:${scope.generation}:${revision}:${filter}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function item(value: unknown): value is CatalogMetadata {
  return (
    record(value) &&
    Object.keys(value).length === 11 &&
    typeof value.id === "string" &&
    skuId.test(value.id) &&
    [
      "code",
      "slug",
      "category",
      "name",
      "nameEn",
      "description",
      "descriptionEn",
    ].every((field) => typeof value[field] === "string") &&
    typeof value.photo === "number" &&
    Number.isSafeInteger(value.photo) &&
    value.photo >= 0 &&
    typeof value.unitMinor === "number" &&
    Number.isSafeInteger(value.unitMinor) &&
    value.unitMinor > 0 &&
    value.unitMinor <= 100_000_000 &&
    value.currency === "BRL"
  );
}

function pageFrom(raw: string, query: CatalogQuery): CachedPage | undefined {
  if (Buffer.byteLength(raw) > maxPageBytes) return;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }
  if (
    !record(data) ||
    !Array.isArray(data.items) ||
    data.items.length > query.limit ||
    !data.items.every(item) ||
    new Set(data.items.map(({ id }) => id)).size !== data.items.length ||
    typeof data.hasMore !== "boolean" ||
    data.page !== query.page
  )
    return;
  return { items: data.items, hasMore: data.hasMore, page: data.page };
}

export function createCatalogCache(raw: string, environment: string) {
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  const local =
    url && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "rediss:" && !(local && url.protocol === "redis:")) ||
    !url.hostname ||
    !url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "" && url.pathname !== "/" && url.pathname !== "/0")
  )
    throw new Error(
      "CATALOG_REDIS_URL must be a credentialed Redis URL with TLS outside loopback",
    );
  const namespace = /^[a-zA-Z0-9_-]{1,32}$/.test(environment)
    ? environment
    : "development";
  const client = createClient({
    url: url.href,
    disableClientInfo: true,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 128,
    socket: { connectTimeout: 500 },
  });
  // A cache connection never gates API startup or PostgreSQL readiness.
  client.on("error", () => {});
  void client.connect().catch(() => {});
  const running = new Map<string, Promise<CatalogPage>>();
  let retryAt = 0;
  const available = () => client.isReady && performance.now() >= retryAt;

  async function request<T>(run: () => Promise<T>) {
    let deadline: NodeJS.Timeout | undefined;
    try {
      // The Redis client's command abort option only covers commands still queued for writing.
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error("Catalog cache deadline exceeded")),
            commandTimeoutMs,
          ).unref();
        }),
      ]);
    } catch (error) {
      retryAt = performance.now() + 1000;
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }

  return {
    available,
    key: (scope: ScopeColumns, revision: string, query: CatalogQuery) =>
      catalogCacheKey(namespace, scope, revision, query),
    async get(key: string, query: CatalogQuery) {
      try {
        const raw = await request(() => client.get(key));
        const page = raw === null ? undefined : pageFrom(raw, query);
        lookup.add(1, { outcome: page ? "hit" : "miss" });
        return page;
      } catch {
        lookup.add(1, { outcome: "unavailable" });
        return undefined;
      }
    },
    refresh(key: string, load: () => Promise<CatalogPage>) {
      const pending = running.get(key);
      if (pending) return pending;
      if (!available() || running.size >= maxRefreshes) return load();

      const refreshing = load()
        .then(async (page) => {
          const raw = JSON.stringify({
            ...page,
            items: page.items.map((item) => ({
              ...item,
              available: undefined,
            })),
          });
          if (Buffer.byteLength(raw) <= maxPageBytes) {
            try {
              await request(() => client.set(key, raw, { EX: ttlSeconds }));
            } catch {
              lookup.add(1, { outcome: "write_failed" });
            }
          }
          return page;
        })
        .finally(() => running.delete(key));
      running.set(key, refreshing);
      return refreshing;
    },
    close() {
      if (client.isOpen) client.destroy();
    },
  };
}

export type CatalogCache = ReturnType<typeof createCatalogCache>;
