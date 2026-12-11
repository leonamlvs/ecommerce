import {
  Router,
  json,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import type { Knex } from "knex";
import type { Logger } from "pino";
import type { OperatorSession } from "../operator-session";
import { withOperationScope } from "../persistence/operation-scope";
import { readSalesProjection } from "../sales/model";
import { parseDispute } from "../disputes/contract";
import { DisputeProblem, type DisputeStore } from "../disputes/store";
import { uuid } from "../risk/contract";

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
  disputes: DisputeStore,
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
    response.locals.operatorSubject = access.subject;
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
  router.get("/orders/:id/disputes", async (req, res) => {
    if (!uuid.test(req.params.id))
      throw new DisputeProblem(404, "ORDER_NOT_FOUND");
    res.json(await disputes.list(req.params.id.toLowerCase()));
  });
  router.post(
    "/orders/:id/disputes",
    (req, _res, next) => {
      if (!operator.sameOrigin(req))
        throw new DisputeProblem(403, "OPERATOR_FORBIDDEN");
      if (!uuid.test(req.params.id))
        throw new DisputeProblem(404, "ORDER_NOT_FOUND");
      next();
    },
    json({ limit: "4kb", inflate: false }),
    async (req, res) => {
      const command = parseDispute(req.body);
      if (!command) throw new DisputeProblem(400, "DISPUTE_INVALID");
      res.json(
        await disputes.record(
          req.params.id.toLowerCase(),
          res.locals.operatorSubject,
          command,
        ),
      );
    },
  );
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
      if (error instanceof DisputeProblem) {
        res.status(error.status).json({ code: error.code });
        return;
      }
      if (error && typeof error === "object" && "status" in error) {
        if (
          error.status === 400 ||
          error.status === 413 ||
          error.status === 415
        ) {
          res.status(error.status).json({ code: "DISPUTE_INVALID" });
          return;
        }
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
