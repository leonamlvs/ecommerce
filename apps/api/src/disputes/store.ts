import { randomUUID } from "node:crypto";
import { context, propagation } from "@opentelemetry/api";
import type { Knex } from "knex";
import {
  standaloneScope,
  withOperationScope,
} from "../persistence/operation-scope";
import { enqueueOutbox } from "../persistence/transactional-messaging";
import { PermanentRiskError, type Integration } from "../risk/client";
import { uuid } from "../risk/contract";
import type { Dispute, Feedback } from "./contract";

const destination = "fe.feedback.submit.v1";
const maxAttempts = 8;
type Delivery = {
  message_id: string;
  payload: { tenantId: string; integrationId: string; feedback: Feedback };
  traceparent: string | null;
  attempts: number;
};

export class DisputeProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
function conflict() {
  return new DisputeProblem(409, "DISPUTE_CONFLICT");
}
function orderMissing() {
  return new DisputeProblem(404, "ORDER_NOT_FOUND");
}

export function createDisputeStore(db: Knex, integration?: Integration) {
  return {
    list(orderId: string) {
      return withOperationScope(db, "standalone", async (trx, scope) => {
        if (
          !(await trx("orders")
            .where({ ...scope, id: orderId })
            .first("id"))
        )
          throw orderMissing();
        const payments = await trx("payment")
          .where({ ...scope, order_id: orderId })
          .where("paid_minor", ">", 0)
          .orderBy("id")
          .select("id", "method", "paid_minor as paidMinor");
        const revisions = await trx("synthetic_dispute as s")
          .join("synthetic_dispute_revision as r", function () {
            this.on("s.session_id", "=", "r.session_id")
              .on("s.generation", "=", "r.generation")
              .on("s.id", "=", "r.dispute_id");
          })
          .leftJoin("outbox_delivery as d", function () {
            this.on("r.feedback_message_id", "=", "d.message_id").onVal(
              "d.destination",
              destination,
            );
          })
          .where({
            "s.session_id": scope.session_id,
            "s.generation": scope.generation,
            "s.order_id": orderId,
          })
          .orderBy([
            { column: "r.observed_at", order: "desc" },
            { column: "r.revision", order: "desc" },
            "r.dispute_id",
          ])
          .limit(100)
          .select(
            "s.id as disputeId",
            "s.payment_id as paymentId",
            "r.revision",
            "r.status",
            "r.reason",
            "r.label",
            "r.amount_minor as amountMinor",
            "r.observed_at as observedAt",
            trx.raw("coalesce(d.status, 'LOCAL_ONLY') as delivery"),
          );
        return { payments, revisions };
      });
    },
    record(orderId: string, actor: string, command: Dispute) {
      return withOperationScope(db, "standalone", async (trx, scope) => {
        const order = await trx("orders")
          .where({ ...scope, id: orderId })
          .forUpdate()
          .first<{ order_version: number }>("order_version");
        if (!order) throw orderMissing();

        const payment = await trx("payment")
          .where({ ...scope, order_id: orderId, id: command.paymentId })
          .first("paid_minor", "currency");
        if (
          !payment ||
          BigInt(payment.paid_minor) < BigInt(command.amountMinor)
        )
          throw new DisputeProblem(422, "DISPUTE_PAYMENT_INVALID");

        const identity = { ...scope, id: command.disputeId };
        const disputes = trx("synthetic_dispute");
        const existing = await disputes.clone().where(identity).first();
        if (
          existing &&
          (existing.order_id !== orderId ||
            existing.payment_id !== command.paymentId)
        )
          throw conflict();
        const evidence = { ...scope, dispute_id: command.disputeId };
        const revisions = trx("synthetic_dispute_revision").where(evidence);
        const values = {
          status: command.status,
          reason: command.reason,
          amount_minor: command.amountMinor,
          label: command.label,
        };
        const previous = await revisions
          .clone()
          .where("revision", command.revision)
          .first();
        const response = {
          disputeId: command.disputeId,
          revision: command.revision,
        };
        if (previous) {
          if (
            Object.entries(values).some(
              ([key, value]) => previous[key] !== value,
            )
          )
            throw conflict();
          return response;
        }
        const latest = await revisions
          .clone()
          .orderBy("revision", "desc")
          .first("revision", "status");
        if (
          command.revision !== (latest?.revision ?? 0) + 1 ||
          (!latest && command.status !== "OPEN") ||
          (latest && command.status === "OPEN")
        )
          throw conflict();

        const link =
          !existing && integration
            ? await trx("risk_link")
                .where({
                  ...scope,
                  order_id: orderId,
                  order_version: order.order_version,
                  tenant_id: integration.tenantId,
                  integration_id: integration.integrationId,
                })
                .first("assessment_id")
            : undefined;
        if (
          !existing &&
          integration &&
          (typeof link?.assessment_id !== "string" ||
            !uuid.test(link.assessment_id))
        )
          throw new DisputeProblem(409, "DISPUTE_ASSESSMENT_MISSING");

        const dispute =
          existing ??
          (await disputes
            .insert({
              ...identity,
              order_id: orderId,
              payment_id: command.paymentId,
              assessment_id: link?.assessment_id ?? null,
              tenant_id: integration?.tenantId ?? null,
              integration_id: integration?.integrationId ?? null,
            })
            .onConflict(Object.keys(identity))
            .ignore()
            .returning("*")
            .then(([row]) => row));
        if (!dispute) throw conflict();

        const {
          rows: [time],
        } = await trx.raw<{ rows: [{ now: Date }] }>(
          "SELECT date_trunc('milliseconds', clock_timestamp()) AS now",
        );
        const messageId = dispute.assessment_id ? randomUUID() : null;
        if (messageId) {
          const headers: Record<string, string> = {};
          propagation.inject(context.active(), headers);
          const feedback: Feedback = {
            assessmentId: dispute.assessment_id,
            externalFeedbackId: command.disputeId,
            revision: command.revision,
            observedAt: time.now.toISOString(),
            paymentRef: command.paymentId,
            evidence: "SYNTHETIC_OPERATOR",
            kind: "DISPUTE",
            label: command.label,
            dispute: {
              status: command.status,
              reason: command.reason,
              amountMinor: command.amountMinor,
              currency: "BRL",
            },
          };
          await enqueueOutbox(trx, scope, {
            messageId,
            aggregateId: orderId,
            aggregateVersion: order.order_version,
            type: "dispute.feedback",
            schemaVersion: 1,
            correlationId: orderId,
            traceparent: headers.traceparent,
            payload: {
              feedback,
              tenantId: dispute.tenant_id,
              integrationId: dispute.integration_id,
            },
            destinations: [destination],
          });
        }

        await trx("synthetic_dispute_revision").insert({
          ...evidence,
          ...values,
          revision: command.revision,
          currency: payment.currency,
          observed_at: time.now,
          actor_subject: actor,
          feedback_message_id: messageId,
        });
        return response;
      });
    },
    async poll(
      send: (
        feedback: Feedback,
        key: string,
        traceparent?: string,
      ) => Promise<void>,
      report: () => void,
    ) {
      if (!integration) return;
      const lease = randomUUID();
      const claimed = await withOperationScope(
        db,
        "standalone",
        async (trx, scope) => {
          const pending = trx("outbox_delivery as d")
            .join("outbox as o", "d.message_id", "o.message_id")
            .where({
              "d.session_id": scope.session_id,
              "d.generation": scope.generation,
              "d.destination": destination,
              "d.status": "PENDING",
            })
            .whereRaw("d.available_at <= statement_timestamp()")
            .whereRaw(
              "o.payload->>'tenantId' = ? AND o.payload->>'integrationId' = ?",
              [integration.tenantId, integration.integrationId],
            );
          const expired = await pending
            .clone()
            .where("d.attempts", ">=", maxAttempts)
            .forUpdate("d")
            .skipLocked()
            .pluck("d.message_id");
          if (expired.length)
            await trx("outbox_delivery")
              .where({ ...scope, destination })
              .whereIn("message_id", expired)
              .update({ status: "ABANDONED", relay_token: null });
          const ready = await pending
            .where("d.attempts", "<", maxAttempts)
            .orderBy(["d.available_at", "d.message_id"])
            .limit(4)
            .forUpdate("d")
            .skipLocked()
            .select<Delivery[]>(
              "d.message_id",
              "d.attempts",
              "o.payload",
              "o.traceparent",
            );
          if (ready.length)
            await trx("outbox_delivery")
              .where({ ...scope, destination })
              .whereIn(
                "message_id",
                ready.map((row) => row.message_id),
              )
              .update({
                available_at: trx.raw(
                  "statement_timestamp() + interval '15 seconds'",
                ),
                relay_token: lease,
                attempts: trx.raw("attempts + 1"),
              });
          return { ready, expired: expired.length };
        },
      );
      if (claimed.expired) report();
      await Promise.all(
        claimed.ready.map(async (row) => {
          const fenced = db("outbox_delivery").where({
            ...standaloneScope,
            message_id: row.message_id,
            destination,
            relay_token: lease,
            status: "PENDING",
          });
          try {
            await send(
              row.payload.feedback,
              row.message_id,
              row.traceparent ?? undefined,
            );
          } catch (error) {
            const attempts = row.attempts + 1;
            const abandoned =
              error instanceof PermanentRiskError || attempts >= maxAttempts;
            const updated = await fenced.update({
              status: abandoned ? "ABANDONED" : "PENDING",
              relay_token: null,
              available_at: db.raw(
                "statement_timestamp() + (? * interval '1 second')",
                [Math.min(30, 2 ** attempts)],
              ),
            });
            if (updated && abandoned) report();
            return;
          }
          await fenced.update({
            status: "CONFIRMED",
            confirmed_at: db.fn.now(),
            relay_token: null,
          });
        }),
      );
    },
  };
}
export type DisputeStore = ReturnType<typeof createDisputeStore>;
