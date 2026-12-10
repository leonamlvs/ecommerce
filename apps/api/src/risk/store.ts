import { createHash, randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { enqueueOrderEvent } from "../messaging/commerce-events";
import type { ScopeColumns } from "../persistence/operation-scope";
import { withOperationScope } from "../persistence/operation-scope";
import { enqueueOutbox } from "../persistence/transactional-messaging";
import { finishReservation } from "../storefront/reservations";
import {
  PermanentRiskError,
  type Integration,
  type RiskClient,
} from "./client";
import {
  uuid,
  type Assessment,
  type AssessmentRequest,
  type Callback,
} from "./contract";

const destination = "ec.risk.submit.v1";
const maxAttempts = 12;
type Effect = "PENDING_MATCH" | "APPLIED" | "IGNORED" | "CONFLICT";
type Link = {
  tenant_id: string;
  integration_id: string;
  order_id: string;
  order_version: number;
  request_id: string;
  idempotency_key: string;
  payload: AssessmentRequest;
  assessment_id: string | null;
  snapshot_hash: string;
  decision_version: string;
  decision_hash: string | null;
  attempts: number;
  blocked: boolean;
  lease: string | null;
  deadline_at: Date;
};
type Order = {
  id: string;
  order_version: number;
  state: string;
  risk_state: string;
  hard_deadline: Date;
  reservation_expires_at: Date;
};

function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function snapshotHash(payload: AssessmentRequest) {
  return hash(
    JSON.stringify([
      payload.schemaVersion,
      payload.requestId,
      payload.externalOrderId,
      payload.orderVersion,
      payload.currency,
      payload.totalMinor,
      payload.customerRef,
      payload.payments.map((payment) => [
        payment.paymentId,
        payment.method,
        payment.amountMinor,
        payment.instrumentRef,
      ]),
      payload.context.deviceRef,
      payload.context.shippingAddressRef,
    ]),
  );
}

function integrationColumns(integration: Integration) {
  return {
    tenant_id: integration.tenantId,
    integration_id: integration.integrationId,
  };
}

export async function enqueueRisk(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  integration: Integration,
  payload: AssessmentRequest,
  traceparent?: string,
) {
  await enqueueOutbox(trx, scope, {
    messageId: payload.requestId,
    type: "risk.assessment.requested",
    schemaVersion: 1,
    aggregateId: payload.externalOrderId,
    aggregateVersion: payload.orderVersion,
    correlationId: payload.requestId,
    traceparent,
    payload,
    destinations: [destination],
  });
  await trx("risk_link").insert({
    ...scope,
    ...integrationColumns(integration),
    order_id: payload.externalOrderId,
    order_version: payload.orderVersion,
    request_id: payload.requestId,
    idempotency_key: randomUUID(),
    payload,
    snapshot_hash: snapshotHash(payload),
    next_at: trx.raw("clock_timestamp()"),
    deadline_at: trx.raw("clock_timestamp() + interval '30 seconds'"),
  });
}

function links(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  integration: Integration,
) {
  return trx("risk_link").where({
    ...scope,
    ...integrationColumns(integration),
  });
}

async function closeDelivery(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  requestId: string,
  status: "CONFIRMED" | "ABANDONED",
) {
  await trx("outbox_delivery")
    .where({ ...scope, message_id: requestId, destination, status: "PENDING" })
    .update({
      status,
      confirmed_at: status === "CONFIRMED" ? trx.fn.now() : null,
    });
}

function orders(trx: Knex.Transaction, scope: ScopeColumns, id: string) {
  return trx("orders").where({ ...scope, id });
}

async function block(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  integration: Integration,
  order: Order,
  link: Link,
  reason: string,
) {
  await links(trx, scope, integration)
    .where("request_id", link.request_id)
    .update({ blocked: true, next_at: null, lease: null });
  if (
    order.state === "PENDING" &&
    ["PENDING", "REVIEW"].includes(order.risk_state)
  )
    await orders(trx, scope, order.id).update({
      risk_state: "ERROR",
      risk_reason: reason,
    });
  await closeDelivery(trx, scope, link.request_id, "ABANDONED");
}

async function apply(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  integration: Integration,
  assessment: Assessment,
  expectedLease?: string,
): Promise<Effect> {
  if (
    !uuid.test(assessment.externalOrderId) ||
    !uuid.test(assessment.requestId)
  )
    return "IGNORED";
  const order = await orders(trx, scope, assessment.externalOrderId)
    .forUpdate()
    .first<Order>();
  if (!order) return "PENDING_MATCH";
  if (
    order.order_version !== assessment.orderVersion ||
    order.state === "CANCELLED"
  )
    return "IGNORED";
  const link = await links(trx, scope, integration)
    .where({ order_id: order.id, order_version: order.order_version })
    .forUpdate()
    .first<Link>();
  if (!link) return "PENDING_MATCH";
  if (expectedLease !== undefined && link.lease !== expectedLease)
    return "IGNORED";
  if (link.request_id !== assessment.requestId) return "CONFLICT";
  if (link.blocked) return "IGNORED";
  const ref = links(trx, scope, integration).where(
    "request_id",
    link.request_id,
  );
  let collision: unknown;
  if (!link.assessment_id && assessment.tenantId === link.tenant_id) {
    await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
      JSON.stringify([
        "risk-assessment",
        integration.tenantId,
        integration.integrationId,
        assessment.assessmentId,
      ]),
    ]);
    collision = await links(trx, scope, integration)
      .where("assessment_id", assessment.assessmentId)
      .first("request_id");
  }
  if (
    assessment.tenantId !== link.tenant_id ||
    assessment.demoSessionId !== null ||
    assessment.demoGenerationId !== null ||
    collision ||
    (link.assessment_id && link.assessment_id !== assessment.assessmentId) ||
    snapshotHash(link.payload) !== link.snapshot_hash
  ) {
    await block(trx, scope, integration, order, link, "ASSESSMENT_CONFLICT");
    return "CONFLICT";
  }
  if (!link.assessment_id)
    await ref.clone().update({ assessment_id: assessment.assessmentId });
  await closeDelivery(trx, scope, link.request_id, "CONFIRMED");

  const version = assessment.decisionVersion;
  if (!version || !assessment.reasonCodes) return "APPLIED";
  const fingerprint = hash(
    JSON.stringify([
      assessment.status,
      assessment.decision,
      [...assessment.reasonCodes].sort(),
    ]),
  );
  const previous = Number(link.decision_version);
  if (version < previous) return "IGNORED";
  if (version === previous) {
    if (fingerprint === link.decision_hash) return "IGNORED";
    await block(trx, scope, integration, order, link, "ASSESSMENT_CONFLICT");
    return "CONFLICT";
  }
  if (
    order.state !== "PENDING" ||
    !["PENDING", "REVIEW"].includes(order.risk_state) ||
    (order.risk_state === "REVIEW" && assessment.decision === "REVIEW")
  )
    return "IGNORED";
  const {
    rows: [clock],
  } = await trx.raw<{ rows: [{ live: boolean }] }>(
    "SELECT ?::timestamptz > clock_timestamp() AS live",
    [order.reservation_expires_at],
  );
  if (!clock.live) return "IGNORED";
  const next =
    assessment.decision === "APPROVE"
      ? "APPROVED"
      : assessment.decision === "DECLINE"
        ? "DECLINED"
        : assessment.decision === "REVIEW"
          ? "REVIEW"
          : "ERROR";
  const reasons = {
    APPROVED: "RISK_APPROVED",
    DECLINED: "RISK_DECLINED",
    REVIEW: "MANUAL_REVIEW",
    ERROR:
      assessment.status === "CANCELLED"
        ? "ASSESSMENT_CANCELLED"
        : "ASSESSMENT_ERROR",
  };
  if (next === "DECLINED") {
    await finishReservation(trx, scope, order.id, "RELEASE");
    const payments = trx("payment").where({ ...scope, order_id: order.id });
    if (
      await payments
        .clone()
        .where((query) =>
          query.whereNot("state", "PENDING").orWhereNot("paid_minor", 0),
        )
        .first("id")
    )
      throw new Error("Risk rejection requires payment reconciliation");
    await payments.update({ state: "CANCELLED" });
  }
  await orders(trx, scope, order.id).update({
    risk_state: next,
    risk_reason: reasons[next],
    ...(next === "REVIEW"
      ? { reservation_expires_at: order.hard_deadline }
      : {}),
    ...(next === "DECLINED"
      ? { state: "CANCELLED", cancelled_at: trx.raw("clock_timestamp()") }
      : {}),
    ...(next === "APPROVED"
      ? { payment_next_at: trx.raw("clock_timestamp()") }
      : {}),
  });
  await ref.update({
    decision_version: version,
    decision_hash: fingerprint,
    next_at: null,
    lease: null,
  });
  if (next === "DECLINED")
    await enqueueOrderEvent(trx, scope, order.id, "order.cancelled");
  if (next === "APPROVED") {
    const audit = await trx("outbox")
      .where("message_id", link.request_id)
      .first<{ traceparent: string | null }>("traceparent");
    await enqueueOutbox(trx, scope, {
      messageId: randomUUID(),
      type: "payment.process",
      schemaVersion: 1,
      aggregateId: order.id,
      aggregateVersion: order.order_version,
      correlationId: link.request_id,
      causationId: link.request_id,
      traceparent: audit?.traceparent ?? undefined,
      payload: { orderId: order.id },
      destinations: ["ec.payment.process.v1"],
    });
  }
  return "APPLIED";
}

export function createRiskStore(
  db: Knex,
  integration: Integration,
  onAlert: () => void,
) {
  function receipts(trx: Knex.Transaction, scope: ScopeColumns) {
    return trx("risk_callback_receipt").where({
      ...scope,
      ...integrationColumns(integration),
    });
  }
  return {
    receive(event: Callback, raw: Buffer) {
      return withOperationScope(db, "standalone", async (trx, scope) => {
        const ident = {
          ...scope,
          ...integrationColumns(integration),
          event_id: event.eventId,
        };
        const digest = hash(raw);
        const existing = receipts(trx, scope).where("event_id", event.eventId);
        const inserted = await trx("risk_callback_receipt")
          .insert({
            ...ident,
            payload: event,
            payload_hash: digest,
            state: "PENDING_MATCH",
          })
          .onConflict(Object.keys(ident))
          .ignore()
          .returning("event_id");
        if (!inserted.length) {
          const saved = await existing
            .clone()
            .first<{ payload_hash: string; state: Effect }>(
              "payload_hash",
              "state",
            );
          if (saved?.payload_hash === digest) return saved.state;
          await existing.update({ conflict_at: trx.raw("clock_timestamp()") });
          return "CONFLICT";
        }
        const result = await apply(trx, scope, integration, event);
        await existing.update({ state: result });
        return result;
      });
    },
    async poll(client: RiskClient) {
      const token = randomUUID();
      const candidates = await withOperationScope(
        db,
        "standalone",
        async (trx, scope) => {
          const due = await links(trx, scope, integration)
            .whereRaw("next_at <= clock_timestamp()")
            .orderBy(["next_at", "order_id"])
            .limit(4)
            .forUpdate()
            .skipLocked()
            .select<Link[]>();
          if (due.length)
            await links(trx, scope, integration)
              .whereIn(
                "request_id",
                due.map((row) => row.request_id),
              )
              .update({
                lease: token,
                next_at: trx.raw("clock_timestamp() + interval '6 seconds'"),
                attempts: trx.raw("attempts + 1"),
              });
          return due;
        },
      );
      const result = await Promise.allSettled(
        candidates.map(async (link) => {
          let response: Assessment | undefined;
          let rejected = false;
          const trace = await db("outbox")
            .where("message_id", link.request_id)
            .first<{ traceparent: string | null }>("traceparent");
          const traceparent = trace?.traceparent ?? undefined;
          if (
            link.deadline_at > new Date() &&
            link.attempts < maxAttempts &&
            snapshotHash(link.payload) === link.snapshot_hash
          ) {
            try {
              response =
                link.attempts > 0
                  ? await client.lookup(link.payload, traceparent)
                  : undefined;
              if (!response && !link.assessment_id)
                response = await client.submit(
                  link.payload,
                  link.idempotency_key,
                  traceparent,
                );
            } catch (error) {
              rejected = error instanceof PermanentRiskError;
            }
          }
          await withOperationScope(db, "standalone", async (trx, scope) => {
            if (
              response &&
              (response.requestId !== link.request_id ||
                response.externalOrderId !== link.order_id ||
                response.orderVersion !== link.order_version ||
                response.tenantId !== integration.tenantId ||
                response.demoSessionId !== null ||
                response.demoGenerationId !== null)
            ) {
              rejected = true;
              response = undefined;
            }
            if (response) {
              const status = await apply(
                trx,
                scope,
                integration,
                response,
                token,
              );
              if (status === "CONFLICT") onAlert();
            }
            const order = await orders(trx, scope, link.order_id)
              .forUpdate()
              .first<Order>();
            const current = await links(trx, scope, integration)
              .where({ request_id: link.request_id, lease: token })
              .forUpdate()
              .first<Link>();
            if (!current || !order) return;
            if (
              order.state !== "PENDING" ||
              order.order_version !== current.order_version ||
              order.risk_state !== "PENDING"
            ) {
              await links(trx, scope, integration)
                .where("request_id", link.request_id)
                .update({ lease: null, next_at: null });
              return;
            }
            const overdue = await links(trx, scope, integration)
              .where("request_id", current.request_id)
              .whereRaw("deadline_at <= clock_timestamp()")
              .first("request_id");
            if (rejected || overdue || current.attempts >= maxAttempts) {
              await block(
                trx,
                scope,
                integration,
                order,
                current,
                rejected ? "ASSESSMENT_CONFLICT" : "ASSESSMENT_UNAVAILABLE",
              );
              onAlert();
              return;
            }
            await links(trx, scope, integration)
              .where("request_id", link.request_id)
              .update({
                lease: null,
                next_at: trx.raw(
                  "LEAST(deadline_at, clock_timestamp() + ? * interval '1 millisecond')",
                  [Math.min(250 * 2 ** (current.attempts - 1), 2500)],
                ),
              });
          });
        }),
      );
      if (result.some((row) => row.status === "rejected")) onAlert();
      for (let count = 0; count < 4; count++) {
        const found = await withOperationScope(
          db,
          "standalone",
          async (trx, scope) => {
            const pending = await receipts(trx, scope)
              .where("state", "PENDING_MATCH")
              .whereRaw("next_at <= clock_timestamp()")
              .orderBy(["next_at", "event_id"])
              .forUpdate()
              .skipLocked()
              .first<{
                event_id: string;
                attempts: number;
                payload: Callback;
              }>();
            if (!pending) return false;
            const status = await apply(
              trx,
              scope,
              integration,
              pending.payload,
            );
            const state =
              status === "PENDING_MATCH" && pending.attempts >= 5
                ? "ABANDONED"
                : status;
            if (state === "ABANDONED" || state === "CONFLICT") onAlert();
            await receipts(trx, scope)
              .where("event_id", pending.event_id)
              .update({
                state,
                attempts: pending.attempts + 1,
                next_at: trx.raw(
                  "clock_timestamp() + ? * interval '1 millisecond'",
                  [250 * 2 ** pending.attempts],
                ),
              });
            return true;
          },
        );
        if (!found) break;
      }
    },
  };
}
export type RiskStore = ReturnType<typeof createRiskStore>;
