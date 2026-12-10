import { createHmac, timingSafeEqual } from "node:crypto";
import { raw, Router, type ErrorRequestHandler } from "express";
import type { Logger } from "pino";
import type { RiskProfile } from "./client";
import { parseCallback } from "./contract";
import type { RiskStore } from "./store";

export function riskCallback(
  profile: RiskProfile,
  store: RiskStore,
  logger: Logger,
) {
  const router = Router();
  router.post(
    "/",
    raw({ type: "application/json", limit: "16kb", inflate: false }),
    async (request, response) => {
      response.set("Cache-Control", "no-store");
      const body = request.body;
      if (!Buffer.isBuffer(body)) {
        response.status(400).json({ code: "INVALID_CALLBACK" });
        return;
      }
      const timestamp = request.get("X-Webhook-Timestamp") ?? "";
      const key = profile.callbackKeys.find(
        (item) => item.id === request.get("X-Webhook-Key-Id"),
      );
      const signature = request.get("X-Webhook-Signature") ?? "";
      const valid =
        key &&
        /^[1-9][0-9]{0,11}$/.test(timestamp) &&
        Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) <= 300 &&
        /^[a-f0-9]{64}$/.test(signature) &&
        timingSafeEqual(
          Buffer.from(signature, "hex"),
          createHmac("sha256", key.secret)
            .update(timestamp + ".")
            .update(body)
            .digest(),
        );
      if (!valid) {
        response.status(401).json({ code: "INVALID_SIGNATURE" });
        return;
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(body),
        );
      } catch {
        response.status(400).json({ code: "INVALID_CALLBACK" });
        return;
      }
      const event = parseCallback(decoded);
      if (!event) {
        response.status(400).json({ code: "INVALID_CALLBACK" });
        return;
      }
      if (
        event.tenantId !== profile.tenantId ||
        event.demoSessionId !== null ||
        event.demoGenerationId !== null
      ) {
        response.status(403).json({ code: "FORBIDDEN_CONTEXT" });
        return;
      }
      try {
        if ((await store.receive(event, body)) === "CONFLICT") {
          logger.warn(
            { code: "RISK_CALLBACK_CONFLICT" },
            "Risk callback conflict",
          );
          response.status(409).json({ code: "CALLBACK_CONFLICT" });
          return;
        }
        response.status(204).end();
      } catch {
        logger.warn(
          { code: "RISK_CALLBACK_UNAVAILABLE" },
          "Risk callback persistence failed",
        );
        response.status(503).json({ code: "CALLBACK_UNAVAILABLE" });
      }
    },
  );
  const invalid: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }
    response
      .set("Cache-Control", "no-store")
      .status(400)
      .json({ code: "INVALID_CALLBACK" });
  };
  router.use(invalid);
  return router;
}
