import { randomUUID } from "node:crypto";
import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Context,
} from "@opentelemetry/api";
import type { Knex } from "knex";
import {
  type ScopeColumns,
  withOperationScope,
} from "../persistence/operation-scope";
import { enqueueOutbox } from "../persistence/transactional-messaging";
import {
  finishReservation,
  lockActiveReservation,
} from "../storefront/reservations";
import type { OrderView } from "../storefront/types";
import type {
  CardSimulator,
  Command,
  OperationKind,
  PaymentFact,
} from "./simulator";

type Order = {
  id: string;
  state: OrderView["status"];
  total_minor: number;
  order_version: number;
  reservation_expires_at: Date;
  capture_deadline: Date | null;
  hard_deadline: Date;
};
type Payment = {
  id: string;
  amount_minor: number;
  paid_minor: string;
  refunded_minor: string;
  refund_reserved_minor: string;
};
type Operation = Command & { state: "UNKNOWN" | "CONFIRMED" | "FAILED" };

async function databaseNow(trx: Knex.Transaction) {
  const result = await trx.raw<{ rows: [{ now: Date }] }>(
    "SELECT clock_timestamp() AS now",
  );
  return result.rows[0].now;
}

function orderRow(trx: Knex.Transaction, scope: ScopeColumns, orderId: string) {
  return trx("orders")
    .where({
      ...scope,
      id: orderId,
    })
    .whereIn("risk_state", ["NOT_REQUIRED", "APPROVED"]);
}

function paymentRow(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  orderId: string,
) {
  return trx("payment").where({ ...scope, order_id: orderId });
}

function deadline(order: Order) {
  return order.capture_deadline ?? order.reservation_expires_at;
}

async function scheduleCancellation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  order: Order,
  kind: "EXPIRE" | "RELEASE",
) {
  await finishReservation(trx, scope, order.id, kind);
  await orderRow(trx, scope, order.id).update({
    state: "CANCELLATION_PENDING",
  });
}

async function finishCancellation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  id: string,
) {
  await paymentRow(trx, scope, id)
    .where({ paid_minor: 0, state: "PENDING" })
    .update({ state: "CANCELLED" });
  await orderRow(trx, scope, id).update({
    state: "CANCELLED",
    payment_next_at: null,
    cancelled_at: trx.raw("clock_timestamp()"),
  });
}

async function createOperation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  payment: Payment,
  attemptId: string,
  kind: OperationKind,
  before: Date | null,
  capture?: Operation,
): Promise<Command> {
  const command = {
    id: randomUUID(),
    attempt_id: attemptId,
    kind,
    amount_minor: capture?.amount_minor ?? payment.amount_minor,
    deadline: before,
  };
  await trx("financial_operation").insert({
    ...scope,
    ...command,
    related_capture_id: capture?.id ?? null,
    state: "UNKNOWN",
  });
  return command;
}

async function plan(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  orderId: string,
) {
  const order = await orderRow(trx, scope, orderId).forUpdate().first<Order>();
  if (!order || order.state === "CONFIRMED" || order.state === "CANCELLED")
    return;
  let now = await databaseNow(trx);
  if (order.state !== "CANCELLATION_PENDING" && now >= deadline(order)) {
    await scheduleCancellation(trx, scope, order, "EXPIRE");
    order.state = "CANCELLATION_PENDING";
  }
  const payment = await paymentRow(trx, scope, order.id).first<Payment>();
  if (!payment) throw new Error("Order payment is missing");
  const attempt = await trx("payment_attempt")
    .where({ ...scope, payment_id: payment.id })
    .first<{ id: string }>("id");
  if (!attempt) {
    if (order.state === "CANCELLATION_PENDING")
      return finishCancellation(trx, scope, orderId);
    const attemptId = randomUUID();
    await trx("payment_attempt").insert({
      ...scope,
      id: attemptId,
      payment_id: payment.id,
      order_id: order.id,
    });
    return createOperation(
      trx,
      scope,
      payment,
      attemptId,
      "AUTHORIZE",
      order.reservation_expires_at,
    );
  }
  const operations = await trx("financial_operation")
    .where({ ...scope, attempt_id: attempt.id })
    .select<Operation[]>();
  const unknown = operations.find(({ state }) => state === "UNKNOWN");
  if (unknown) return unknown;
  const authorization = operations.find(
    ({ kind, state }) => kind === "AUTHORIZE" && state === "CONFIRMED",
  );
  const capture = operations.find(
    ({ kind, state }) => kind === "CAPTURE" && state === "CONFIRMED",
  );
  if (order.state === "CANCELLATION_PENDING") {
    const compensation = operations.find(
      ({ kind }) => kind === "VOID" || kind === "REFUND",
    );
    if (compensation?.state === "FAILED")
      throw new Error("Payment requires manual reconciliation");
    if (compensation || !authorization)
      return finishCancellation(trx, scope, order.id);
    if (capture) {
      const affected = await paymentRow(trx, scope, order.id)
        .whereRaw("paid_minor - refunded_minor - refund_reserved_minor >= ?", [
          capture.amount_minor,
        ])
        .increment("refund_reserved_minor", capture.amount_minor);
      if (affected !== 1)
        throw new Error("Refund would exceed the captured amount");
      return createOperation(
        trx,
        scope,
        payment,
        attempt.id,
        "REFUND",
        null,
        capture,
      );
    }
    return createOperation(trx, scope, payment, attempt.id, "VOID", null);
  }
  if (!authorization || order.state === "CAPTURE_PENDING") {
    await scheduleCancellation(trx, scope, order, "RELEASE");
    return;
  }
  await lockActiveReservation(trx, scope, order.id);
  now = await databaseNow(trx);
  if (now >= order.reservation_expires_at) {
    await scheduleCancellation(trx, scope, order, "EXPIRE");
    return;
  }
  const captureDeadline = new Date(
    Math.min(now.getTime() + 120_000, order.hard_deadline.getTime()),
  );
  await orderRow(trx, scope, order.id).update({
    state: "CAPTURE_PENDING",
    capture_deadline: captureDeadline,
    reservation_expires_at: new Date(
      Math.max(
        order.reservation_expires_at.getTime(),
        captureDeadline.getTime(),
      ),
    ),
  });
  return createOperation(
    trx,
    scope,
    payment,
    attempt.id,
    "CAPTURE",
    captureDeadline,
  );
}

async function apply(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  id: string,
  command: Command,
  fact: PaymentFact,
) {
  const order = await orderRow(trx, scope, id).forUpdate().first<Order>();
  if (!order) throw new Error("Payment order is missing");
  const operation = trx("financial_operation").where({
    ...scope,
    id: command.id,
    state: "UNKNOWN",
  });
  if (!(await operation.clone().first("id"))) return;
  if (
    fact.operationKey !== command.id ||
    fact.kind !== command.kind ||
    (fact.outcome === "CONFIRMED" &&
      (fact.kind === "CAPTURE" || fact.kind === "REFUND") &&
      (fact.amountMinor !== command.amount_minor || fact.currency !== "BRL"))
  ) {
    throw new Error("Simulator result conflicts with the financial intent");
  }
  let captureTime: Date | undefined;
  if (
    fact.kind === "CAPTURE" &&
    fact.outcome === "CONFIRMED" &&
    order.state === "CAPTURE_PENDING"
  ) {
    await lockActiveReservation(trx, scope, id);
    const now = await databaseNow(trx);
    if (now >= deadline(order) || now >= order.reservation_expires_at) {
      await scheduleCancellation(trx, scope, order, "EXPIRE");
    } else {
      captureTime = now;
    }
  }
  await operation.update({
    state: fact.outcome,
    provider_ref: fact.providerOperationRef,
    fact,
  });
  await trx("payment_webhook")
    .where({ ...scope, operation_key: fact.operationKey })
    .whereNull("reconciled_at")
    .update({ reconciled_at: trx.raw("clock_timestamp()") });

  if (fact.outcome !== "CONFIRMED") return;
  const payment = paymentRow(trx, scope, id);
  if (fact.kind === "AUTHORIZE") {
    await payment.update({ state: "AUTHORIZED" });
  } else if (fact.kind === "VOID") {
    await payment.update({ state: "VOIDED" });
  } else if (fact.kind === "REFUND") {
    const affected = await payment
      .where("refund_reserved_minor", ">=", command.amount_minor)
      .update({
        state: "REFUNDED",
        refund_reserved_minor: trx.raw("refund_reserved_minor - ?", [
          command.amount_minor,
        ]),
        refunded_minor: trx.raw("refunded_minor + ?", [command.amount_minor]),
      });
    if (affected !== 1)
      throw new Error("Confirmed refund has no matching reservation");
  } else {
    const updated = await payment
      .update({
        state: "PAID",
        paid_minor: trx.raw("paid_minor + ?", [command.amount_minor]),
      })
      .returning<Payment[]>("paid_minor");
    if (
      captureTime &&
      command.amount_minor === order.total_minor &&
      Number(updated[0]?.paid_minor) === order.total_minor
    ) {
      await finishReservation(trx, scope, id, "CONSUME");
      await orderRow(trx, scope, id).update({
        state: "CONFIRMED",
        confirmed_at: captureTime,
        payment_next_at: null,
      });
      const headers: Record<string, string> = {};
      propagation.inject(context.active(), headers);
      await enqueueOutbox(trx, scope, {
        messageId: randomUUID(),
        type: "order.confirmed",
        schemaVersion: 1,
        aggregateId: id,
        aggregateVersion: order.order_version,
        correlationId: id,
        traceparent: headers.traceparent,
        payload: { orderId: id },
        destinations: ["ec.order.confirmed.v1"],
      });
    }
  }
}

export function createPaymentProcessor(db: Knex, simulator: CardSimulator) {
  const tracer = trace.getTracer("ecommerce.payments");
  async function advance(orderId: string) {
    let parent: Context | undefined;
    for (let step = 0; step < 4; step++) {
      const intent = await withOperationScope(
        db,
        "standalone",
        async (trx, scope) => {
          const command = await plan(trx, scope, orderId);
          return command && { command, scope };
        },
      );
      if (!intent) return;
      const { scope, command } = intent;
      if (!parent) {
        const source = await db("outbox")
          .where({ ...scope, aggregate_id: orderId, type: "payment.process" })
          .first<{ traceparent: string | null }>("traceparent");
        parent = source?.traceparent
          ? propagation.extract(ROOT_CONTEXT, {
              traceparent: source.traceparent,
            })
          : ROOT_CONTEXT;
      }
      await tracer.startActiveSpan(
        "payment.synthetic",
        {
          attributes: {
            "order.id": orderId,
            "payment.operation": command.kind,
          },
        },
        parent,
        async (span) => {
          try {
            const stored = await simulator.lookup(scope, command.id);
            const fact = stored ?? (await simulator.execute(scope, command));
            span.setAttribute("payment.recovered", Boolean(stored));
            span.setAttribute("payment.outcome", fact.outcome);
            await withOperationScope(db, "standalone", (trx) =>
              apply(trx, scope, orderId, command, fact),
            );
          } catch (error) {
            span.setStatus({ code: SpanStatusCode.ERROR });
            throw error;
          } finally {
            span.end();
          }
        },
      );
    }
  }
  return {
    advance,
    async poll() {
      const ids = await withOperationScope(
        db,
        "standalone",
        async (trx, scope) => {
          const due = await trx("orders")
            .where(scope)
            .whereIn("risk_state", ["NOT_REQUIRED", "APPROVED"])
            .whereRaw("payment_next_at <= statement_timestamp()")
            .orderBy(["payment_next_at", "id"])
            .limit(4)
            .forUpdate()
            .skipLocked()
            .pluck<string[]>("id");
          if (due.length) {
            await trx("orders")
              .where(scope)
              .whereIn("id", due)
              .update({
                payment_next_at: trx.raw(
                  "statement_timestamp() + interval '5 seconds'",
                ),
              });
          }
          return due;
        },
      );
      const results = await Promise.allSettled(ids.map(advance));
      return results.filter(({ status }) => status === "rejected").length;
    },
  };
}
