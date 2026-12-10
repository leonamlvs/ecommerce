import express, { type ErrorRequestHandler, type Request } from "express";
import type { Logger } from "pino";
import { IdempotencyConflict } from "../persistence/idempotency";
import type { CheckoutStore } from "./checkout";
import type { CheckoutRequest, PaymentComponent } from "./types";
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

export function inputNumber(value: unknown, min: number, max: number) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw invalid();
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max)
    throw invalid();
  return number;
}

export function catalogQuery(query: Request["query"]): CatalogQuery {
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

export function payloadQuantity(body: unknown, minimum: number) {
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

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function syntheticInstrument(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^synthetic-[A-Za-z0-9][A-Za-z0-9._:-]{0,117}$/.test(value)
  );
}

function component(value: unknown): PaymentComponent {
  if (
    !object(value) ||
    typeof value.amountMinor !== "number" ||
    !Number.isSafeInteger(value.amountMinor) ||
    value.amountMinor < 1 ||
    value.amountMinor > 100_000_000
  )
    throw invalid();
  if (
    value.method === "CARD" &&
    Object.keys(value).length === 3 &&
    syntheticInstrument(value.instrumentRef)
  )
    return {
      method: "CARD",
      amountMinor: value.amountMinor,
      instrumentRef: value.instrumentRef,
    };
  if (value.method === "PIX" && Object.keys(value).length === 2)
    return { method: "PIX", amountMinor: value.amountMinor };
  throw invalid();
}

function checkoutPayload(body: unknown): CheckoutRequest {
  if (
    !object(body) ||
    Object.keys(body).length !== 3 ||
    typeof body.cartId !== "string" ||
    !skuIdPattern.test(body.cartId) ||
    body.shippingAddressId !== "synthetic-address-1"
  )
    throw invalid();
  const base = {
    cartId: body.cartId.toLowerCase(),
    shippingAddressId: body.shippingAddressId as "synthetic-address-1",
  };
  if (
    object(body.payment) &&
    Object.keys(body.payment).length === 2 &&
    body.payment.method === "CARD" &&
    syntheticInstrument(body.payment.instrumentRef)
  )
    return {
      ...base,
      payment: { method: "CARD", instrumentRef: body.payment.instrumentRef },
    };
  if (
    !Array.isArray(body.payments) ||
    body.payments.length < 1 ||
    body.payments.length > 2
  )
    throw invalid();
  const payments = body.payments.map(component);
  if (new Set(payments.map(({ method }) => method)).size !== payments.length)
    throw invalid();
  return { ...base, payments };
}

export function storefrontRoutes(
  store: StorefrontStore,
  logger: Logger,
  checkout?: CheckoutStore,
) {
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
  if (checkout) {
    router.post("/orders", express.json({ limit: "1kb" }), async (req, res) => {
      const token = guestToken(req);
      const key = req.get("Idempotency-Key");
      const quote = req.get("Checkout-Quote") ?? null;
      if (
        !key ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key) ||
        (quote !== null && !/^[a-f0-9]{64}$/.test(quote))
      )
        throw invalid();
      const result = await checkout.place(
        token,
        key,
        checkoutPayload(req.body as unknown),
        quote,
      );
      res
        .location(`/v1/orders/${result.resource_id}`)
        .status(result.response_status)
        .json(result.response_body);
    });
    router.post("/orders/:orderId/cancel", async (req, res) => {
      const token = guestToken(req);
      if (!skuIdPattern.test(req.params.orderId)) throw invalid();
      const order = await checkout.cancel(token, req.params.orderId);
      if (!order) throw new StorefrontProblem(404, "ORDER_NOT_FOUND");
      res.status(202).json(order);
    });
    router.get("/orders/:orderId", async (req, res) => {
      const token = guestToken(req);
      if (!skuIdPattern.test(req.params.orderId)) throw invalid();
      const order = await checkout.read(token, req.params.orderId);
      if (!order) throw new StorefrontProblem(404, "ORDER_NOT_FOUND");
      res.json(order);
    });
  }

  const handleError: ErrorRequestHandler = (error: unknown, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const orderCreation =
      req.method === "POST" && req.route?.path === "/orders";
    if (
      orderCreation &&
      (error instanceof IdempotencyConflict ||
        (error instanceof StorefrontProblem && error.httpStatus === 409))
    ) {
      res.status(409).json({ code: "CHECKOUT_CONFLICT" });
      return;
    }
    const invalidCode = orderCreation ? "INVALID_CHECKOUT" : "INVALID_INPUT";
    if (error instanceof StorefrontProblem) {
      const code =
        error.httpStatus === 400
          ? invalidCode
          : orderCreation && error.httpStatus === 401
            ? "UNAUTHENTICATED"
            : error.code;
      res.status(error.httpStatus).json({ code });
      return;
    }
    if (
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      (error.status === 400 || error.status === 413)
    ) {
      res
        .status(error.status === 413 && orderCreation ? 400 : error.status)
        .json({ code: invalidCode });
      return;
    }
    logger.warn({ code: "STOREFRONT_UNAVAILABLE" }, "Storefront query failed");
    res.status(503).json({
      code: orderCreation ? "CHECKOUT_UNAVAILABLE" : "STOREFRONT_UNAVAILABLE",
    });
  };
  router.use(handleError);
  return router;
}
