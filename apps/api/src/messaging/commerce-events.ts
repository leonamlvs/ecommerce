import { randomUUID } from "node:crypto";
import { context, propagation } from "@opentelemetry/api";
import type { Knex } from "knex";
import type { ScopeColumns } from "../persistence/operation-scope";
import { enqueueOutbox } from "../persistence/transactional-messaging";

function traceparent() {
  const headers: Record<string, string> = {};
  propagation.inject(context.active(), headers);
  return headers.traceparent;
}

export async function enqueueOrderEvent(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  orderId: string,
  type: "order.created" | "order.confirmed" | "order.cancelled",
) {
  const order = await trx("orders")
    .where({ ...scope, id: orderId })
    .first<{ total_minor: number; currency: string; order_version: number }>(
      "total_minor",
      "currency",
      "order_version",
    );
  if (!order) throw new Error("Order event requires its persisted order");
  await enqueueOutbox(trx, scope, {
    messageId: randomUUID(),
    type,
    schemaVersion: 1,
    streamId: "ec.orders",
    aggregateId: orderId,
    aggregateVersion: order.order_version,
    correlationId: orderId,
    traceparent: traceparent(),
    payload: {
      orderId,
      totalMinor: order.total_minor,
      currency: order.currency,
    },
    destinations:
      type === "order.confirmed"
        ? ["ec.orders.v1", "ec.order.confirmed.v1"]
        : ["ec.orders.v1"],
  });
}

export function enqueuePaymentEvent(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  event: {
    orderId: string;
    orderVersion: number;
    paymentId: string;
    operationId: string;
    currency: string;
    amountMinor: number;
    type: "payment.paid" | "payment.refunded";
  },
) {
  const {
    orderId,
    orderVersion,
    paymentId,
    operationId,
    amountMinor,
    currency,
    type,
  } = event;
  return enqueueOutbox(trx, scope, {
    messageId: randomUUID(),
    type,
    schemaVersion: 1,
    streamId: "ec.payments",
    aggregateId: orderId,
    aggregateVersion: orderVersion,
    correlationId: orderId,
    causationId: operationId,
    traceparent: traceparent(),
    payload: { orderId, paymentId, operationId, amountMinor, currency },
    destinations: ["ec.payments.v1"],
  });
}
