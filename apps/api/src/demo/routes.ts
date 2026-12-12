import { createHash } from "node:crypto";
import express, { type ErrorRequestHandler } from "express";
import type { Knex } from "knex";
import type { Logger } from "pino";
import { DemoGenerationUnavailable } from "../persistence/demo-session";
import { standaloneScope } from "../persistence/operation-scope";
import { type AuthorizeService, serviceContext } from "../service-auth";
import {
  catalogQuery,
  inputNumber,
  payloadQuantity,
} from "../storefront/routes";
import { StorefrontProblem, createStorefrontStore } from "../storefront/store";
import { LocalDemoProblem, createLocalDemo } from "./reset";
import {
  coordinateDemo,
  coordinatedCommand,
  expireCoordinatedDemo,
} from "./coordinated";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const params = "/:sessionId";
const scoped = `${params}/generations/:generation`;
const json = express.json({ limit: "1kb" });

function invalid() {
  return new LocalDemoProblem(400, "INVALID_DEMO_INPUT");
}

function sessionId(value: string) {
  if (!uuid.test(value) || value === standaloneScope.session_id)
    throw invalid();
  return value.toLowerCase();
}

function resetRequest(value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 2 ||
    !("resetId" in value) ||
    typeof value.resetId !== "string" ||
    !uuid.test(value.resetId) ||
    !("expectedGeneration" in value) ||
    typeof value.expectedGeneration !== "number" ||
    !Number.isSafeInteger(value.expectedGeneration) ||
    value.expectedGeneration < 1 ||
    value.expectedGeneration >= Number.MAX_SAFE_INTEGER
  )
    throw invalid();
  return {
    resetId: value.resetId.toLowerCase(),
    expectedGeneration: value.expectedGeneration,
  };
}

export function demoRoutes(
  db: Knex,
  authorize: AuthorizeService,
  logger: Logger,
  coordinated = false,
) {
  const router = express.Router();
  const demo = createLocalDemo(db);

  router.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const decision = await serviceContext(authorize, req.headers);
    if (decision.status !== 200) {
      if (decision.status === 401) res.set("WWW-Authenticate", "Bearer");
      res.status(decision.status).json(decision.body);
      return;
    }
    res.locals.ownerHash = createHash("sha256")
      .update(
        JSON.stringify([
          ...(coordinated ? ["coordinator"] : []),
          decision.body.integrationId,
          decision.identity.clientId,
          decision.identity.subject,
        ]),
      )
      .digest("hex");
    next();
  });

  if (coordinated) {
    router.post(`${params}/expire`, async (req, res) => {
      res.json(
        await expireCoordinatedDemo(
          db,
          sessionId(req.params.sessionId),
          res.locals.ownerHash as string,
        ),
      );
    });
    router.post(`${params}/reset/:phase`, json, async (req, res) => {
      res.json(
        await coordinateDemo(
          db,
          sessionId(req.params.sessionId),
          res.locals.ownerHash as string,
          coordinatedCommand(req.params.phase, req.body),
        ),
      );
    });
  } else {
    router.put(params, async (req, res) => {
      res.json(
        await demo.bootstrap(
          sessionId(req.params.sessionId),
          res.locals.ownerHash as string,
        ),
      );
    });
    router.post(`${params}/reset`, json, async (req, res) => {
      const request = resetRequest(req.body as unknown);
      res.json(
        await demo.reset(
          sessionId(req.params.sessionId),
          res.locals.ownerHash as string,
          request.resetId,
          request.expectedGeneration,
        ),
      );
    });
  }
  router.get(params, async (req, res) => {
    res.json(
      await demo.read(
        sessionId(req.params.sessionId),
        res.locals.ownerHash as string,
      ),
    );
  });

  function store(
    raw: { sessionId: string; generation: string },
    ownerHash: string,
  ) {
    return createStorefrontStore(db, {
      sessionId: sessionId(raw.sessionId),
      generation: inputNumber(raw.generation, 1, Number.MAX_SAFE_INTEGER),
      ownerHash,
    });
  }
  router.get(`${scoped}/catalog`, async (req, res) => {
    res.json(
      await store(req.params, res.locals.ownerHash as string).list(
        catalogQuery(req.query),
      ),
    );
  });
  router.get(`${scoped}/cart`, async (req, res) => {
    const ownerHash = res.locals.ownerHash as string;
    res.json(await store(req.params, ownerHash).cart(ownerHash));
  });
  router.put(`${scoped}/cart/items/:skuId`, json, async (req, res) => {
    const ownerHash = res.locals.ownerHash as string;
    if (!uuid.test(req.params.skuId)) throw invalid();
    res.json(
      await store(req.params, ownerHash).changeCart(
        ownerHash,
        req.params.skuId,
        {
          mode: "set",
          quantity: payloadQuantity(req.body as unknown, 0),
        },
      ),
    );
  });
  const handleError: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    next,
  ) => {
    if (res.headersSent) return next(error);
    if (
      error instanceof LocalDemoProblem ||
      error instanceof StorefrontProblem
    ) {
      res
        .status(
          error instanceof LocalDemoProblem ? error.status : error.httpStatus,
        )
        .json({ code: error.code });
    } else if (error instanceof DemoGenerationUnavailable) {
      res.status(409).json({ code: "DEMO_GENERATION_UNAVAILABLE" });
    } else if (
      error &&
      typeof error === "object" &&
      "status" in error &&
      (error.status === 400 || error.status === 413)
    ) {
      res.status(error.status).json({ code: "INVALID_DEMO_INPUT" });
    } else {
      logger.warn(
        { code: "DEMO_SESSION_UNAVAILABLE" },
        "Local demo operation failed",
      );
      res.status(503).json({ code: "DEMO_SESSION_UNAVAILABLE" });
    }
  };
  router.use(handleError);
  return router;
}
