import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import { enqueuePaymentEvent } from "../messaging/commerce-events";
import type { ScopeColumns } from "../persistence/operation-scope";
import {
  isReceipt,
  type Command,
  type OperationKind,
  type PaymentFact,
} from "./simulator";

export type Payment = ScopeColumns & {
  order_id: string;
  id: string;
  method: "CARD" | "PIX";
  amount_minor: number;
  paid_minor: string;
  refunded_minor: string;
  refund_reserved_minor: string;
};
export type Attempt = ScopeColumns & {
  id: string;
  payment_id: string;
  order_id: string;
  order_version: number;
};
export type Operation = Command & { state: "UNKNOWN" | "CONFIRMED" | "FAILED" };
type Receipt = ScopeColumns & {
  payment_id: string;
  operation_id: string;
  amount_minor: number;
  refunded_minor: number;
  refund_reserved_minor: number;
};

export function netPaid(payment: Payment) {
  return BigInt(payment.paid_minor) - BigInt(payment.refunded_minor);
}

export function newRefundBudget(payment: Payment, cancelled: boolean) {
  const due = cancelled ? 0n : BigInt(payment.amount_minor);
  const remaining =
    netPaid(payment) - due - BigInt(payment.refund_reserved_minor);
  return remaining < 0n ? 0n : remaining;
}

export async function createOperation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  attemptId: string,
  kind: OperationKind,
  amount: number,
  deadline: Date | null,
  receiptId: string | null = null,
): Promise<Command> {
  const command = {
    id: randomUUID(),
    attempt_id: attemptId,
    kind,
    amount_minor: amount,
    deadline,
    related_capture_id: receiptId,
  };
  await trx("financial_operation").insert({
    ...scope,
    ...command,
    state: "UNKNOWN",
  });
  return command;
}

export async function reserveRefunds(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  payment: Payment,
  operations: Operation[],
  cancelled: boolean,
) {
  let budget = newRefundBudget(payment, cancelled);
  if (budget === 0n) return;
  const receipts = await trx<Receipt>("payment_receipt")
    .where({ ...scope, payment_id: payment.id })
    .orderBy("operation_id")
    .forUpdate();
  let first: Command | undefined;
  for (const receipt of receipts) {
    if (budget === 0n) break;
    const capacity =
      receipt.amount_minor -
      receipt.refunded_minor -
      receipt.refund_reserved_minor;
    if (
      capacity <= 0 ||
      operations.filter(
        (op) =>
          op.related_capture_id === receipt.operation_id &&
          op.state === "FAILED",
      ).length >= 3
    )
      continue;
    const collected = operations.find(
      (op) => op.id === receipt.operation_id && isReceipt(op.kind),
    );
    if (!collected || collected.state !== "CONFIRMED")
      throw new Error("Missing receipt operation");
    const reserve = Number(
      budget < BigInt(capacity) ? budget : BigInt(capacity),
    );
    await trx("payment_receipt")
      .where({ ...scope, operation_id: receipt.operation_id })
      .increment("refund_reserved_minor", reserve);
    await trx("payment")
      .where({ ...scope, id: payment.id })
      .increment("refund_reserved_minor", reserve);
    const command = await createOperation(
      trx,
      scope,
      collected.attempt_id,
      "REFUND",
      reserve,
      null,
      collected.id,
    );
    first ??= command;
    budget -= BigInt(reserve);
  }
  return first;
}

export async function applyFact(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  operation: Operation,
  attempt: Attempt,
  fact: PaymentFact,
) {
  const paymentId = attempt.payment_id;
  const money = isReceipt(operation.kind) || operation.kind === "REFUND";
  if (
    fact.operationKey !== operation.id ||
    fact.kind !== operation.kind ||
    (money &&
      fact.outcome === "CONFIRMED" &&
      (!fact.amountMinor ||
        !Number.isSafeInteger(fact.amountMinor) ||
        fact.amountMinor < 1 ||
        fact.amountMinor > 100_000_000 ||
        fact.currency !== "BRL")) ||
    (operation.kind === "REFUND" &&
      fact.outcome === "CONFIRMED" &&
      fact.amountMinor! > operation.amount_minor)
  )
    throw new Error("Simulator result conflicts with the financial intent");

  const [recorded] = await trx("financial_fact")
    .insert({
      ...scope,
      operation_id: operation.id,
      provider_ref: fact.providerOperationRef,
      fact,
    })
    .onConflict("provider_ref")
    .ignore()
    .returning("provider_ref");
  if (!recorded) {
    const identity = await trx("financial_fact")
      .where({
        ...scope,
        provider_ref: fact.providerOperationRef,
        operation_id: operation.id,
      })
      .whereRaw("fact = ?::jsonb", [JSON.stringify(fact)])
      .first("provider_ref");
    if (!identity)
      throw new Error("Financial reference conflicts with a recorded fact");
    return;
  }
  // Keep confirmed effects authoritative even when an older failure arrives later.
  if (
    operation.state === "CONFIRMED" ||
    (operation.state === "FAILED" && fact.outcome === "FAILED")
  )
    return;
  await trx("financial_operation")
    .where({ ...scope, id: operation.id })
    .update({
      state: fact.outcome,
      provider_ref: fact.providerOperationRef,
      fact,
    });

  const payment = trx("payment").where({ ...scope, id: paymentId });
  if (fact.kind === "REFUND") {
    if (!operation.related_capture_id) throw new Error("Refund has no receipt");
    const reserved = operation.state === "UNKNOWN" ? operation.amount_minor : 0;
    const refunded = fact.outcome === "CONFIRMED" ? fact.amountMinor! : 0;
    const affected = await trx("payment_receipt")
      .where({
        ...scope,
        operation_id: operation.related_capture_id,
        payment_id: paymentId,
      })
      .where("refund_reserved_minor", ">=", reserved)
      .whereRaw(
        "amount_minor - refunded_minor - refund_reserved_minor + ? >= ?",
        [reserved, refunded],
      )
      .update({
        refund_reserved_minor: trx.raw("refund_reserved_minor - ?", [reserved]),
        refunded_minor: trx.raw("refunded_minor + ?", [refunded]),
      });
    if (affected !== 1)
      throw new Error("Refund exceeds the available receipt balance");
    await payment.update({
      refund_reserved_minor: trx.raw("refund_reserved_minor - ?", [reserved]),
      refunded_minor: trx.raw("refunded_minor + ?", [refunded]),
      ...(refunded
        ? {
            state: trx.raw(
              "CASE WHEN paid_minor = refunded_minor + ? THEN 'REFUNDED' ELSE 'PARTIALLY_REFUNDED' END",
              [refunded],
            ),
          }
        : {}),
    });
  } else if (fact.outcome === "CONFIRMED") {
    if (isReceipt(fact.kind)) {
      await trx("payment_receipt").insert({
        ...scope,
        payment_id: paymentId,
        operation_id: operation.id,
        amount_minor: fact.amountMinor!,
      });
      await payment.update({
        state: "PAID",
        paid_minor: trx.raw("paid_minor + ?", [fact.amountMinor!]),
      });
    } else {
      await payment
        .where("paid_minor", 0)
        .update({ state: fact.kind === "AUTHORIZE" ? "AUTHORIZED" : "VOIDED" });
    }
  }
  if (money && fact.outcome === "CONFIRMED")
    await enqueuePaymentEvent(trx, scope, {
      type: fact.kind === "REFUND" ? "payment.refunded" : "payment.paid",
      orderId: attempt.order_id,
      orderVersion: attempt.order_version,
      paymentId,
      operationId: operation.id,
      amountMinor: fact.amountMinor!,
      currency: fact.currency!,
    });
}
