import {
  Router,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import type { Knex } from "knex";
import type { Logger } from "pino";
import type { OperatorSession } from "../operator-session";
import { withOperationScope } from "../persistence/operation-scope";
import { readSalesProjection } from "../sales/model";

const states = [
  "PENDING",
  "CAPTURE_PENDING",
  "CONFIRMED",
  "CANCELLATION_PENDING",
  "CANCELLED",
];

export function storeAdminRoutes(
  db: Knex,
  operator: OperatorSession,
  logger: Logger,
) {
  const router = Router();
  router.use(async (request, response, next) => {
    response.set("Cache-Control", "no-store");
    const access = await operator.authorize(request);
    if ("status" in access) {
      const codes = {
        401: "OPERATOR_LOGIN_REQUIRED",
        403: "OPERATOR_FORBIDDEN",
        503: "OPERATOR_UNAVAILABLE",
      };
      response.status(access.status).json({ code: codes[access.status] });
      return;
    }
    next();
  });

  function page(value: unknown) {
    if (value === undefined) return 1;
    if (typeof value === "string" && /^(?:[1-9]\d?|100)$/.test(value))
      return Number(value);
  }
  const perPage = 20;
  router.get("/sales", async (_req, res) => {
    res.json(await readSalesProjection(db));
  });
  router.get("/orders", async (req, res) => {
    const number = page(req.query.page);
    const state = req.query.state;
    if (
      number === undefined ||
      (state !== undefined &&
        (typeof state !== "string" || !states.includes(state)))
    ) {
      res.status(400).json({ code: "INVALID_FILTER" });
      return;
    }
    const rows = await withOperationScope(
      db,
      "standalone",
      async (trx, scope) => {
        const orders = trx("orders as o").where({
          "o.session_id": scope.session_id,
          "o.generation": scope.generation,
        });
        if (state) orders.where("o.state", state);
        return orders
          .orderBy([{ column: "o.created_at", order: "desc" }, "o.id"])
          .offset((number - 1) * perPage)
          .limit(perPage + 1)
          .select(
            "o.id",
            "o.state",
            "o.risk_state as risk",
            "o.currency",
            "o.total_minor as totalMinor",
            "o.created_at as createdAt",
            trx.raw(`(
            SELECT COALESCE(sum(p.paid_minor), 0)::text FROM payment p
            WHERE p.session_id = o.session_id AND p.generation = o.generation AND p.order_id = o.id
          ) AS "paidMinor"`),
            trx.raw(`(
            SELECT COALESCE(sum(p.refunded_minor), 0)::text FROM payment p
            WHERE p.session_id = o.session_id AND p.generation = o.generation AND p.order_id = o.id
          ) AS "refundedMinor"`),
          );
      },
    );
    res.json({ data: rows.slice(0, perPage), hasNext: rows.length > perPage });
  });

  router.get("/inventory", async (req, res) => {
    const number = page(req.query.page);
    if (number === undefined) {
      res.status(400).json({ code: "INVALID_FILTER" });
      return;
    }
    const rows = await withOperationScope(
      db,
      "standalone",
      async (trx, scope) =>
        trx("inventory as i")
          .join("catalog_sku as s", function () {
            this.on("i.session_id", "=", "s.session_id")
              .on("i.generation", "=", "s.generation")
              .on("i.sku_id", "=", "s.id");
          })
          .join("catalog_product as p", function () {
            this.on("s.session_id", "=", "p.session_id")
              .on("s.generation", "=", "p.generation")
              .on("s.product_id", "=", "p.id");
          })
          .where({
            "i.session_id": scope.session_id,
            "i.generation": scope.generation,
          })
          .orderBy(["s.code", "s.id"])
          .offset((number - 1) * perPage)
          .limit(perPage + 1)
          .select(
            "s.id",
            "s.code",
            "p.name",
            "p.name_en as nameEn",
            "i.physical",
            "i.reserved",
            trx.raw("i.physical - i.reserved AS available"),
          ),
    );
    res.json({ data: rows.slice(0, perPage), hasNext: rows.length > perPage });
  });

  router.use(
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) {
        next(error);
        return;
      }
      logger.warn(
        { code: "STORE_ADMIN_UNAVAILABLE" },
        "Store administration request failed",
      );
      res.status(503).json({ code: "STORE_ADMIN_UNAVAILABLE" });
    },
  );
  return router;
}
