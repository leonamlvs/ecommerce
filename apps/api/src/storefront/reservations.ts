import type { Knex } from "knex";
import type { ScopeColumns } from "../persistence/operation-scope";

export async function lockActiveReservation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  orderId: string,
) {
  const lines = await trx("reservation")
    .where({ ...scope, order_id: orderId, state: "ACTIVE" })
    .select<{ sku_id: string; quantity: number }[]>("sku_id", "quantity")
    .orderBy("sku_id")
    .forUpdate();
  if (!lines.length) throw new Error("Order has no active reservations");
  await trx("inventory")
    .where(scope)
    .whereIn(
      "sku_id",
      lines.map(({ sku_id }) => sku_id),
    )
    .orderBy("sku_id")
    .forUpdate()
    .pluck("sku_id");
  return lines;
}

export async function finishReservation(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  orderId: string,
  kind: "CONSUME" | "EXPIRE" | "RELEASE",
) {
  const identity = { ...scope, order_id: orderId };
  const lines = await lockActiveReservation(trx, scope, orderId);
  for (const { sku_id, quantity } of lines) {
    const stock = trx("inventory")
      .where({ ...scope, sku_id })
      .where("reserved", ">=", quantity);
    const physical =
      kind === "CONSUME"
        ? trx.raw("physical - ?", [quantity])
        : trx.ref("physical");
    const affected = await stock.update({
      reserved: trx.raw("reserved - ?", [quantity]),
      physical,
    });
    if (affected !== 1) throw new Error("Reserved inventory is inconsistent");
  }
  const state = { CONSUME: "CONSUMED", EXPIRE: "EXPIRED", RELEASE: "RELEASED" }[
    kind
  ];
  await trx("reservation")
    .where({ ...identity, state: "ACTIVE" })
    .update({ state });
  await trx("stock_movement").insert(
    lines.map((line) => ({ ...identity, ...line, kind })),
  );
}
