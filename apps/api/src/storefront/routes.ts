import express, { type ErrorRequestHandler, type Request } from "express";
import type { Logger } from "pino";
import {
  StorefrontProblem,
  type CatalogQuery,
  type StorefrontStore,
} from "./store";

const skuIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const categories = new Set(["packs", "hydration", "camping", "accessories"]);

function invalid() {
  return new StorefrontProblem(400, "INVALID_INPUT");
}

function inputNumber(value: unknown, min: number, max: number) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw invalid();
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max)
    throw invalid();
  return number;
}

function catalogQuery(query: Request["query"]): CatalogQuery {
  const {
    q = "",
    category,
    sort = "featured",
    page = "1",
    limit = "6",
    minMinor,
    maxMinor,
    available,
  } = query;
  if (
    typeof q !== "string" ||
    q.length > 100 ||
    q.includes("\0") ||
    (category !== undefined &&
      (typeof category !== "string" || !categories.has(category))) ||
    (sort !== "featured" && sort !== "price-asc" && sort !== "price-desc") ||
    (available !== undefined && available !== "1")
  )
    throw invalid();
  const min =
    minMinor === undefined ? undefined : inputNumber(minMinor, 0, 100_000_000);
  const max =
    maxMinor === undefined ? undefined : inputNumber(maxMinor, 0, 100_000_000);
  if (min !== undefined && max !== undefined && min > max) throw invalid();
  return {
    search: q.trim(),
    category,
    sort,
    minMinor: min,
    maxMinor: max,
    available: available === "1",
    page: inputNumber(page, 1, 1000),
    limit: inputNumber(limit, 1, 24),
  };
}

function guestToken(req: Request) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
    req.get("authorization") ?? "",
  )?.[1];
  if (!token) throw new StorefrontProblem(401, "CART_SESSION_REQUIRED");
  return token;
}

function payloadQuantity(body: unknown, minimum: number) {
  if (
    typeof body !== "object" ||
    body === null ||
    Object.keys(body).length !== 1 ||
    !("quantity" in body) ||
    typeof body.quantity !== "number" ||
    !Number.isInteger(body.quantity) ||
    body.quantity < minimum ||
    body.quantity > 10
  )
    throw invalid();
  return body.quantity;
}

export function storefrontRoutes(store: StorefrontStore, logger: Logger) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.get("/catalog", async (req, res) => {
    res.json(await store.list(catalogQuery(req.query)));
  });
  router.get("/cart", async (req, res) => {
    res.json(await store.cart(guestToken(req)));
  });
  router.get("/cart/checkout-preview", async (req, res) => {
    const snapshot = await store.cart(guestToken(req));
    if (snapshot.items.length !== 0 && !snapshot.canReview) {
      throw new StorefrontProblem(409, "CART_REVIEW_REQUIRED");
    }
    if (!snapshot.canReview) throw new StorefrontProblem(409, "CART_EMPTY");
    res.json(snapshot);
  });
  router.all(
    "/cart/items/:skuId",
    express.json({ limit: "1kb" }),
    async (req, res, next) => {
      if (req.method !== "POST" && req.method !== "PUT") return next();
      const token = guestToken(req);
      const skuId = req.params.skuId;
      if (!skuIdPattern.test(skuId)) throw invalid();
      const mode = req.method === "POST" ? "add" : "set";
      res.json(
        await store.changeCart(token, skuId, {
          mode,
          quantity: payloadQuantity(
            req.body as unknown,
            mode === "add" ? 1 : 0,
          ),
        }),
      );
    },
  );

  const handleError: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    next,
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof StorefrontProblem) {
      res.status(error.httpStatus).json({ code: error.code });
      return;
    }
    if (
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      (error.status === 400 || error.status === 413)
    ) {
      res.status(error.status).json({ code: "INVALID_INPUT" });
      return;
    }
    logger.warn({ code: "STOREFRONT_UNAVAILABLE" }, "Storefront query failed");
    res.status(503).json({ code: "STOREFRONT_UNAVAILABLE" });
  };
  router.use(handleError);
  return router;
}
