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
import { isReceipt } from "./simulator";
import { beginCancellation, finishCancellation } from "./cancellation";
import {
  applyFact,
  createOperation,
  netPaid,
  reserveRefunds,
  type Attempt,
  type Operation,
  type Payment,
} from "./ledger";

type Order = {
  id: string;
  state: OrderView["status"];
  risk_state: string;
  order_version: number;
  reservation_expires_at: Date;
  capture_deadline: Date | null;
  hard_deadline: Date;
};
type Intent = { command: Command; lookupOnly?: boolean };

async function databaseNow(trx: Knex.Transaction) {
  const result = await trx.raw<{ rows: [{ now: Date }] }>(
    "SELECT clock_timestamp() AS now",
  );
  return result.rows[0].now;
}

function orderRow(trx: Knex.Transaction, scope: ScopeColumns, orderId: string) {
  return trx("orders").where({ ...scope, id: orderId });
}

async function confirm(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  order: Order,
  now: Date,
) {
  await finishReservation(trx, scope, order.id, "CONSUME");
  await orderRow(trx, scope, order.id).update({
    state: "CONFIRMED",
    confirmed_at: now,
    payment_next_at: null,
  });
  const headers: Record<string, string> = {};
  propagation.inject(context.active(), headers);
  await enqueueOutbox(trx, scope, {
    messageId: randomUUID(),
    type: "order.confirmed",
    schemaVersion: 1,
    aggregateId: order.id,
    aggregateVersion: order.order_version,
    correlationId: order.id,
    traceparent: headers.traceparent,
    payload: { orderId: order.id },
    destinations: ["ec.order.confirmed.v1"],
  });
}

function financialDeadline(order: Order) {
  return order.capture_deadline ?? order.reservation_expires_at;
}

async function beginCapture(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  order: Order,
  now: Date,
) {
  if (order.capture_deadline) return order.capture_deadline;
  const before = new Date(
    Math.min(now.getTime() + 120_000, order.hard_deadline.getTime()),
  );
  await orderRow(trx, scope, order.id).update({
    state: "CAPTURE_PENDING",
    capture_deadline: before,
    reservation_expires_at: new Date(
      Math.max(order.reservation_expires_at.getTime(), before.getTime()),
    ),
  });
  return before;
}

async function nextComponent(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  order: Order,
  payment: Payment,
  attempts: Attempt[],
  operations: Operation[],
  now: Date,
  mixed: boolean,
) {
  const current = attempts
    .filter((attempt) => attempt.order_version === order.order_version)
    .at(-1);
  const action = (kind: OperationKind) =>
    operations.find((op) => op.attempt_id === current?.id && op.kind === kind);
  const authorization = action("AUTHORIZE");
  const received = action(payment.method === "PIX" ? "SETTLE" : "CAPTURE");
  if (received?.state === "CONFIRMED" || netPaid(payment) > 0n) return;
  const voided = action("VOID");
  if (voided?.state === "FAILED") return;
  if (
    payment.method === "CARD" &&
    authorization?.state === "CONFIRMED" &&
    !voided
  ) {
    if (received?.state === "FAILED")
      return createOperation(
        trx,
        scope,
        authorization.attempt_id,
        "VOID",
        payment.amount_minor,
        null,
      );
    const before = await beginCapture(trx, scope, order, now);
    return createOperation(
      trx,
      scope,
      authorization.attempt_id,
      "CAPTURE",
      payment.amount_minor,
      before,
    );
  }
  // A definitive failure permits one new attempt under the same risk snapshot and remaining deadline.
  if (attempts.length >= 2) return;
  const attemptId = randomUUID();
  await trx("payment_attempt").insert({
    ...scope,
    id: attemptId,
    payment_id: payment.id,
    order_id: order.id,
    order_version: order.order_version,
  });
  let before = financialDeadline(order);
  if (payment.method === "PIX" && !mixed)
    before = await beginCapture(trx, scope, order, now);
  return createOperation(
    trx,
    scope,
    attemptId,
    payment.method === "PIX" ? "SETTLE" : "AUTHORIZE",
    payment.amount_minor,
    before,
  );
}

async function plan(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  id: string,
): Promise<Intent | "continue" | undefined> {
  const order = await orderRow(trx, scope, id).forUpdate().first<Order>();
  if (!order) return;
  const now = await databaseNow(trx);
  const active = order.state === "PENDING" || order.state === "CAPTURE_PENDING";
  const eligible = ["APPROVED", "NOT_REQUIRED"].includes(order.risk_state);
  if (active && now >= financialDeadline(order)) {
    await beginCancellation(trx, scope, id, "EXPIRE");
    order.state = "CANCELLATION_PENDING";
  } else if (active) {
    if (!eligible) return;
    await lockActiveReservation(trx, scope, id);
  }

  const cancelled = ["CANCELLATION_PENDING", "CANCELLED"].includes(order.state);
  const payments = await trx<Payment>("payment")
    .where({ ...scope, order_id: id })
    .orderBy("id")
    .forUpdate();
  if (!payments.length) throw new Error("Order payment is missing");
  const attempts = await trx<Attempt>("payment_attempt")
    .where({ ...scope, order_id: id })
    .orderBy(["created_at", "id"]);
  const operations = await trx<Operation>("financial_operation")
    .where(scope)
    .whereIn(
      "attempt_id",
      attempts.map((a) => a.id),
    )
    .orderBy(["created_at", "id"]);

  // Consult conflicting or late delivery after a terminal local observation before opening another charge.
  const staleReceipt = await trx("payment_webhook")
    .where(scope)
    .whereNull("reconciled_at")
    .whereIn(
      "operation_key",
      operations.filter((op) => op.state !== "UNKNOWN").map((op) => op.id),
    )
    .orderBy("received_at")
    .first<{ operation_key: string }>("operation_key");
  const stale = operations.find((op) => op.id === staleReceipt?.operation_key);
  if (stale) return { command: stale, lookupOnly: true };

  for (const payment of payments) {
    const keys = new Set(
      attempts.filter((a) => a.payment_id === payment.id).map((a) => a.id),
    );
    const reserved = await reserveRefunds(
      trx,
      scope,
      payment,
      operations.filter((op) => keys.has(op.attempt_id)),
      cancelled,
    );
    if (reserved) return { command: reserved };
  }

  const unknown = operations.find((op) => op.state === "UNKNOWN");
  if (unknown) {
    const attempt = attempts.find((a) => a.id === unknown.attempt_id);
    const payment = payments.find((part) => part.id === attempt?.payment_id);
    const stopCharge =
      unknown.deadline &&
      (cancelled ||
        !eligible ||
        attempt?.order_version !== order.order_version ||
        (payment !== undefined && netPaid(payment) > 0n));
    // Look up an existing effect first. The simulator closes an unstarted charge under its own lock.
    return {
      command: stopCharge ? { ...unknown, deadline: new Date(0) } : unknown,
    };
  }

  const uncompensated = cancelled
    ? payments.some((payment) => netPaid(payment) > 0n)
    : payments.some(
        (payment) => netPaid(payment) > BigInt(payment.amount_minor),
      );
  if (uncompensated) throw new Error("Payment refund requires reconciliation");

  if (cancelled) {
    for (const operation of operations) {
      if (operation.kind !== "AUTHORIZE" || operation.state !== "CONFIRMED")
        continue;
      const related = operations.filter(
        (op) => op.attempt_id === operation.attempt_id,
      );
      if (
        related.some(
          (op) =>
            (op.kind === "CAPTURE" || op.kind === "VOID") &&
            op.state === "CONFIRMED",
        )
      )
        continue;
      if (related.some((op) => op.kind === "VOID"))
        throw new Error("Payment void requires reconciliation");
      return {
        command: await createOperation(
          trx,
          scope,
          operation.attempt_id,
          "VOID",
          operation.amount_minor,
          null,
        ),
      };
    }
    if (order.state === "CANCELLATION_PENDING")
      await finishCancellation(trx, scope, id);
    else await orderRow(trx, scope, id).update({ payment_next_at: null });
    return;
  }

  if (order.state === "CONFIRMED") {
    await orderRow(trx, scope, id).update({ payment_next_at: null });
    return;
  }

  const cutoff = await databaseNow(trx);
  if (cutoff >= financialDeadline(order)) {
    await beginCancellation(trx, scope, id, "EXPIRE");
    return "continue";
  }
  const staleMoney = operations.some(
    (op) =>
      isReceipt(op.kind) &&
      op.state === "CONFIRMED" &&
      attempts.find((attempt) => attempt.id === op.attempt_id)
        ?.order_version !== order.order_version,
  );
  if (
    !staleMoney &&
    payments.every(
      (payment) => netPaid(payment) === BigInt(payment.amount_minor),
    )
  ) {
    await confirm(trx, scope, order, cutoff);
    return;
  }

  if (!staleMoney) {
    const payment =
      payments.find(
        (part) =>
          part.method === "PIX" && netPaid(part) !== BigInt(part.amount_minor),
      ) ?? payments.find((part) => netPaid(part) !== BigInt(part.amount_minor));
    if (payment) {
      const command = await nextComponent(
        trx,
        scope,
        order,
        payment,
        attempts.filter((a) => a.payment_id === payment.id),
        operations,
        cutoff,
        payments.length > 1,
      );
      if (command) return { command };
    }
  }
  await beginCancellation(trx, scope, id, "RELEASE");
  return "continue";
}

async function apply(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  id: string,
  command: Command,
  fact: PaymentFact,
) {
  if (!(await orderRow(trx, scope, id).forUpdate().first("id")))
    throw new Error("Payment order is missing");
  const operation = await trx<Operation>("financial_operation")
    .where({ ...scope, id: command.id })
    .first();
  const attempt = await trx<Attempt>("payment_attempt")
    .where({ ...scope, id: command.attempt_id, order_id: id })
    .first();
  if (!operation || !attempt || operation.attempt_id !== attempt.id)
    throw new Error("Payment operation is missing");
  await trx("payment")
    .where({ ...scope, id: attempt.payment_id })
    .forUpdate()
    .first("id");
  await applyFact(trx, scope, operation, attempt.payment_id, fact);
  await trx("payment_webhook")
    .where({ ...scope, operation_key: fact.operationKey })
    .whereNull("reconciled_at")
    .update({ reconciled_at: trx.raw("clock_timestamp()") });
}

export function createPaymentProcessor(db: Knex, simulator: CardSimulator) {
  const tracer = trace.getTracer("ecommerce.payments");
  async function advance(orderId: string) {
    let parent: Context | undefined;
    for (let step = 0; step < 12; step++) {
      const intent = await withOperationScope(
        db,
        "standalone",
        async (trx, scope) => {
          const work = await plan(trx, scope, orderId);
          return work === "continue" ? work : work && { ...work, scope };
        },
      );
      if (intent === "continue") continue;
      if (!intent) return;
      const { scope, command, lookupOnly } = intent;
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
            if (!stored && lookupOnly)
              throw new Error(
                "Late payment observation awaits provider reconciliation",
              );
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
            .where((query) =>
              query
                .whereIn("risk_state", ["NOT_REQUIRED", "APPROVED"])
                .orWhereIn("state", [
                  "CANCELLATION_PENDING",
                  "CANCELLED",
                  "CONFIRMED",
                ]),
            )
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
