import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler, type Request } from "express";
import type { Knex } from "knex";
import type { Logger } from "pino";
import { withOperationScope } from "../persistence/operation-scope";
import type { OperationKind, PaymentFact } from "./simulator";

const keyId = "synthetic-v1";
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const kinds = new Set<unknown>(["AUTHORIZE", "CAPTURE", "VOID", "REFUND"]);

function authenticated(req: Request, secret: Buffer, body: Buffer) {
  const timestamp = req.get("X-Webhook-Timestamp") ?? "";
  const signature = req.get("X-Webhook-Signature") ?? "";
  if (
    req.get("X-Webhook-Key-Id") !== keyId ||
    !/^[1-9][0-9]{0,11}$/.test(timestamp) ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300
  )
    return false;
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

function parseFact(body: Buffer): PaymentFact | undefined {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const {
    schemaVersion,
    eventId,
    operationKey,
    providerOperationRef,
    kind,
    outcome,
    occurredAt,
    amountMinor,
    currency,
  } = data as Record<string, unknown>;
  const money =
    outcome === "CONFIRMED" && (kind === "CAPTURE" || kind === "REFUND");
  if (
    schemaVersion !== 1 ||
    typeof eventId !== "string" ||
    !identifier.test(eventId) ||
    typeof operationKey !== "string" ||
    !identifier.test(operationKey) ||
    typeof providerOperationRef !== "string" ||
    !identifier.test(providerOperationRef) ||
    !kinds.has(kind) ||
    (outcome !== "CONFIRMED" && outcome !== "FAILED") ||
    typeof occurredAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(occurredAt) ||
    !Number.isFinite(Date.parse(occurredAt)) ||
    Object.keys(data).length !== (money ? 9 : 7)
  )
    return;
  const fact = {
    schemaVersion,
    eventId,
    operationKey,
    providerOperationRef,
    kind: kind as OperationKind,
    outcome,
    occurredAt,
  } as const;
  if (!money) {
    return amountMinor === undefined && currency === undefined
      ? fact
      : undefined;
  }
  if (
    typeof amountMinor !== "number" ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor < 1 ||
    currency !== "BRL"
  )
    return;
  return { ...fact, amountMinor, currency };
}

export function createPaymentWebhook(db: Knex, secret: Buffer, logger: Logger) {
  const router = express.Router();
  router.post(
    "/:provider",
    express.raw({ type: "application/json", limit: "8kb", inflate: false }),
    async (req, res) => {
      if (req.params.provider !== "synthetic") {
        res.status(403).json({ code: "FORBIDDEN_CONTEXT" });
        return;
      }
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body)) {
        res.status(400).json({ code: "INVALID_PAYMENT_EVENT" });
        return;
      }
      if (!authenticated(req, secret, body)) {
        res.status(401).json({ code: "INVALID_SIGNATURE" });
        return;
      }
      const fact = parseFact(body);
      if (!fact) {
        res.status(400).json({ code: "INVALID_PAYMENT_EVENT" });
        return;
      }
      const hash = createHash("sha256")
        .update(JSON.stringify(fact))
        .digest("hex");
      const conflict = await withOperationScope(
        db,
        "standalone",
        async (trx, scope) => {
          const identity = {
            ...scope,
            provider: "synthetic",
            event_id: fact.eventId,
          };
          await trx.raw(
            "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))",
            [
              JSON.stringify([
                "synthetic-webhook",
                scope.session_id,
                scope.generation,
                fact.eventId,
              ]),
            ],
          );
          const previous = await trx("payment_webhook")
            .where(identity)
            .select<{ payload_hash: string; conflicting: boolean }[]>(
              "payload_hash",
              "conflicting",
            );
          const existing = previous.find(
            ({ payload_hash }) => payload_hash === hash,
          );
          if (existing) return existing.conflicting;
          let reconciledAt = null;
          if (uuid.test(fact.operationKey)) {
            const attempt = await trx("financial_operation as operation")
              .join("payment_attempt as attempt", function () {
                this.on("attempt.session_id", "=", "operation.session_id")
                  .on("attempt.generation", "=", "operation.generation")
                  .on("attempt.id", "=", "operation.attempt_id");
              })
              .where({
                "operation.session_id": scope.session_id,
                "operation.generation": scope.generation,
                "operation.id": fact.operationKey,
              })
              .first<{ order_id: string }>("attempt.order_id");
            if (attempt) {
              const order = trx("orders")
                .where({
                  ...scope,
                  id: attempt.order_id,
                })
                .whereIn("risk_state", ["NOT_REQUIRED", "APPROVED"]);
              await order.clone().forUpdate().first("id");
              const operation = await trx("financial_operation")
                .where({ ...scope, id: fact.operationKey })
                .first<{ state: string }>("state");
              if (operation?.state === "UNKNOWN") {
                await order
                  .whereNotNull("payment_next_at")
                  .update({ payment_next_at: trx.raw("clock_timestamp()") });
              } else if (operation) {
                reconciledAt = trx.raw("clock_timestamp()");
              }
            }
          }
          const conflicting = previous.length > 0;
          await trx("payment_webhook").insert({
            ...identity,
            payload_hash: hash,
            operation_key: fact.operationKey,
            payload: fact,
            conflicting,
            reconciled_at: reconciledAt,
          });
          return conflicting;
        },
      );
      if (conflict) res.status(409).json({ code: "PAYMENT_EVENT_CONFLICT" });
      else res.status(204).end();
    },
  );
  const handleError: ErrorRequestHandler = (
    error: unknown,
    _req,
    res,
    next,
  ) => {
    if (res.headersSent) return next(error);
    if (
      error &&
      typeof error === "object" &&
      "status" in error &&
      (error.status === 400 || error.status === 413 || error.status === 415)
    ) {
      res.status(400).json({ code: "INVALID_PAYMENT_EVENT" });
      return;
    }
    logger.warn(
      { code: "PAYMENT_RECEIVER_UNAVAILABLE" },
      "Payment webhook persistence failed",
    );
    res.status(503).json({ code: "PAYMENT_RECEIVER_UNAVAILABLE" });
  };
  router.use(handleError);
  return router;
}
