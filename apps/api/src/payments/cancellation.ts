import type { Knex } from "knex";
import { enqueueOrderEvent } from "../messaging/commerce-events";
import type { ScopeColumns } from "../persistence/operation-scope";
import { finishReservation } from "../storefront/reservations";

export async function beginCancellation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  orderId: string,
  kind: "EXPIRE" | "RELEASE" | "RESTORE",
) {
  if (kind === "RESTORE") {
    const lines = await trx("reservation")
      .where({ ...scope, order_id: orderId, state: "CONSUMED" })
      .select<{ sku_id: string; quantity: number }[]>("sku_id", "quantity")
      .orderBy("sku_id")
      .forUpdate();
    if (!lines.length)
      throw new Error("Confirmed order has no consumed reservation");
    for (const line of lines) {
      const affected = await trx("inventory")
        .where({ ...scope, sku_id: line.sku_id })
        .increment("physical", line.quantity);
      if (affected !== 1) throw new Error("Restored inventory is missing");
    }
    await trx("stock_movement").insert(
      lines.map((line) => ({ ...scope, ...line, order_id: orderId, kind })),
    );
  } else {
    await finishReservation(trx, scope, orderId, kind);
  }
  await trx("orders")
    .where({ ...scope, id: orderId })
    .update({
      state: "CANCELLATION_PENDING",
      payment_next_at: trx.raw("clock_timestamp()"),
    });
}

export async function finishCancellation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  id: string,
) {
  await trx("payment")
    .where({ ...scope, order_id: id, state: "PENDING", paid_minor: 0 })
    .update({ state: "CANCELLED" });
  const closed = await trx("orders")
    .where({ ...scope, id, state: "CANCELLATION_PENDING" })
    .update({
      state: "CANCELLED",
      payment_next_at: null,
      cancelled_at: trx.raw("clock_timestamp()"),
    });
  if (closed) await enqueueOrderEvent(trx, scope, id, "order.cancelled");
}
