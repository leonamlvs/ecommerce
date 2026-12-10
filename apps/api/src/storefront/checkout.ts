import { createHash, randomUUID } from "node:crypto";
import { context, propagation, trace } from "@opentelemetry/api";
import type { Knex } from "knex";
import { runIdempotent } from "../persistence/idempotency";
import {
  withOperationScope,
  type ScopeColumns,
} from "../persistence/operation-scope";
import { enqueueOutbox } from "../persistence/transactional-messaging";
import type { RiskProfile } from "../risk/client";
import { enqueueRisk } from "../risk/store";
import { finishReservation } from "./reservations";
import { cartSnapshot, guestHash, StorefrontProblem } from "./store";
import type { CheckoutRequest, OrderView } from "./types";

const minute = 60_000;
const checkoutScope = "standalone";
type ReservedLine = { sku_id: string; quantity: number };

async function lockInventory(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  ids: string[],
) {
  return trx("inventory")
    .where(scope)
    .whereIn("sku_id", ids)
    .orderBy("sku_id")
    .forUpdate()
    .pluck("sku_id");
}

async function reserveStock(
  trx: Knex.Transaction,
  scope: ScopeColumns,
  orderId: string,
  lines: ReservedLine[],
) {
  const reservations = lines.map((line) => ({
    ...scope,
    ...line,
    order_id: orderId,
  }));
  for (const line of reservations) {
    const affected = await trx("inventory")
      .where({ ...scope, sku_id: line.sku_id })
      .whereRaw("physical - reserved >= ?", [line.quantity])
      .increment("reserved", line.quantity);
    if (affected !== 1) throw new StorefrontProblem(409, "STOCK_UNAVAILABLE");
  }
  await trx("reservation").insert(
    reservations.map((line) => ({ ...line, state: "ACTIVE" })),
  );
  await trx("stock_movement").insert(
    reservations.map((line) => ({ ...line, kind: "RESERVE" })),
  );
}

export function createCheckoutStore(
  db: Knex,
  standalonePayments = false,
  transport: "database" | "rabbitmq" = "database",
  riskProfile?: Pick<RiskProfile, "tenantId" | "integrationId" | "deviceRef">,
) {
  return {
    place(
      token: string,
      key: string,
      request: CheckoutRequest,
      quote: string | null,
    ) {
      const ownerHash = guestHash(token);
      const { cartId, shippingAddressId, payment } = request;
      const canonicalHash = createHash("sha256")
        .update(
          JSON.stringify([
            cartId,
            shippingAddressId,
            payment.method,
            payment.instrumentRef,
            quote,
          ]),
        )
        .digest("hex");
      return runIdempotent(
        db,
        {
          scope: checkoutScope,
          operation: "order.create",
          actorId: ownerHash,
          key,
          canonicalHash,
          expiresAt: new Date(Date.now() + 8 * 24 * 60 * minute),
        },
        async (trx, scope) => {
          const cart = await trx("cart")
            .where({ ...scope, id: cartId, owner_hash: ownerHash })
            .forUpdate()
            .first("id");
          if (!cart) throw new StorefrontProblem(404, "CART_NOT_FOUND");

          const items = trx("cart_item").where({ ...scope, cart_id: cartId });
          const skuIds: string[] = await items.clone().pluck("sku_id");
          if (!skuIds.length) throw new StorefrontProblem(409, "CART_EMPTY");
          const locked = await lockInventory(trx, scope, skuIds);
          if (locked.length !== skuIds.length)
            throw new StorefrontProblem(409, "STOCK_UNAVAILABLE");

          const snapshot = await cartSnapshot(trx, scope, ownerHash);
          if (!snapshot.canReview)
            throw new StorefrontProblem(409, "CART_REVIEW_REQUIRED");
          if (quote !== null && quote !== snapshot.quote)
            throw new StorefrontProblem(409, "CHECKOUT_CHANGED");

          const timestamp = await trx.raw<{ rows: { now: Date }[] }>(
            "SELECT clock_timestamp() AS now",
          );
          const now = timestamp.rows[0]?.now;
          if (!now) throw new Error("Database clock unavailable");
          const orderId = randomUUID();
          trace.getActiveSpan()?.setAttribute("order.id", orderId);
          const reservationExpiresAt = new Date(now.getTime() + 30 * minute);
          const recoveryAt =
            transport === "rabbitmq" ? new Date(now.getTime() + 15_000) : now;
          const order = { ...scope, order_id: orderId };
          await trx("orders").insert({
            ...scope,
            id: orderId,
            cart_id: cartId,
            shipping_address_id: shippingAddressId,
            state: "PENDING",
            risk_state: standalonePayments ? "NOT_REQUIRED" : "PENDING",
            risk_reason: standalonePayments ? "STANDALONE_MODE" : null,
            payment_next_at: standalonePayments ? recoveryAt : null,
            currency: snapshot.currency,
            subtotal_minor: snapshot.subtotalMinor,
            shipping_minor: snapshot.shippingMinor,
            discount_minor: snapshot.discountMinor,
            total_minor: snapshot.totalMinor,
            created_at: now,
            reservation_expires_at: reservationExpiresAt,
            hard_deadline: new Date(now.getTime() + 60 * minute),
          });
          await trx("order_item").insert(
            snapshot.items.map((line) => ({
              ...order,
              sku_id: line.id,
              sku_code: line.code,
              name: line.name,
              name_en: line.nameEn,
              description: line.description,
              description_en: line.descriptionEn,
              quantity: line.quantity,
              unit_minor: line.unitMinor,
            })),
          );
          await reserveStock(
            trx,
            scope,
            orderId,
            snapshot.items.map((line) => ({
              sku_id: line.id,
              quantity: line.quantity,
            })),
          );
          const [localPayment] = await trx("payment")
            .insert({
              ...order,
              method: payment.method,
              instrument_ref: payment.instrumentRef,
              state: "PENDING",
              amount_minor: snapshot.totalMinor,
              currency: snapshot.currency,
            })
            .returning<{ id: string }[]>("id");
          const traceHeaders: Record<string, string> = {};
          propagation.inject(context.active(), traceHeaders);
          if (riskProfile) {
            if (!localPayment)
              throw new Error("Checkout payment could not be saved");
            await enqueueRisk(
              trx,
              scope,
              riskProfile,
              {
                schemaVersion: 1,
                requestId: randomUUID(),
                externalOrderId: orderId,
                orderVersion: 1,
                currency: snapshot.currency,
                totalMinor: snapshot.totalMinor,
                customerRef: "synthetic-" + ownerHash,
                payments: [
                  {
                    paymentId: localPayment.id,
                    method: payment.method,
                    amountMinor: snapshot.totalMinor,
                    instrumentRef: payment.instrumentRef,
                  },
                ],
                context: {
                  deviceRef: riskProfile.deviceRef,
                  shippingAddressRef: shippingAddressId,
                },
              },
              traceHeaders.traceparent,
            );
          } else
            await enqueueOutbox(trx, scope, {
              messageId: randomUUID(),
              type: "payment.process",
              schemaVersion: 1,
              aggregateId: orderId,
              aggregateVersion: 1,
              correlationId: orderId,
              traceparent: traceHeaders.traceparent,
              payload: { orderId },
              destinations: ["ec.payment.process.v1"],
            });
          await items.delete();
          return {
            response_status: 201,
            resource_id: orderId,
            response_body: {
              orderId,
              status: "PENDING",
              currency: snapshot.currency,
              totalMinor: snapshot.totalMinor,
              reservationExpiresAt: reservationExpiresAt.toISOString(),
            },
          };
        },
      );
    },
    read(token: string, orderId: string): Promise<OrderView | undefined> {
      return withOperationScope(db, checkoutScope, async (trx, scope) => {
        const row:
          | (Omit<OrderView, "reservationExpiresAt"> & { expires: Date })
          | undefined = await trx("orders as orders")
          .join("cart as cart", function () {
            this.on("cart.session_id", "=", "orders.session_id")
              .on("cart.generation", "=", "orders.generation")
              .on("cart.id", "=", "orders.cart_id");
          })
          .where({
            "orders.session_id": scope.session_id,
            "orders.generation": scope.generation,
            "orders.id": orderId,
            "cart.owner_hash": guestHash(token),
          })
          .first({
            orderId: "orders.id",
            status: "orders.state",
            currency: "orders.currency",
            totalMinor: "orders.total_minor",
            expires: "orders.reservation_expires_at",
          });
        if (!row) return undefined;
        const { expires, ...view } = row;
        return { ...view, reservationExpiresAt: expires.toISOString() };
      });
    },
    async expirePending() {
      let expired = 0;
      for (; expired < 20; expired++) {
        const released = await withOperationScope(
          db,
          checkoutScope,
          async (trx, scope) => {
            const order = await trx("orders")
              .where(scope)
              .andWhere(function () {
                this.where("state", "PENDING")
                  .whereRaw("reservation_expires_at <= statement_timestamp()")
                  .orWhere(function () {
                    this.where("state", "CAPTURE_PENDING").whereRaw(
                      "capture_deadline <= statement_timestamp()",
                    );
                  });
              })
              .orderBy(["reservation_expires_at", "id"])
              .forUpdate()
              .skipLocked()
              .first<{ id: string; risk_state: string }>("id", "risk_state");
            if (!order) return false;
            const identity = { ...scope, order_id: order.id };
            await finishReservation(trx, scope, order.id, "EXPIRE");
            const reconcile = ["NOT_REQUIRED", "APPROVED"].includes(
              order.risk_state,
            );
            if (!reconcile) {
              const payment = await trx("payment")
                .where({ ...identity, state: "PENDING", paid_minor: 0 })
                .update({ state: "CANCELLED" });
              if (payment !== 1)
                throw new Error("Expired payment requires reconciliation");
            }
            await trx("orders")
              .where({ ...scope, id: order.id })
              .update({
                state: reconcile ? "CANCELLATION_PENDING" : "CANCELLED",
                cancelled_at: reconcile ? null : trx.raw("clock_timestamp()"),
                payment_next_at: reconcile
                  ? trx.raw("clock_timestamp()")
                  : null,
              });
            await enqueueOutbox(trx, scope, {
              messageId: randomUUID(),
              type: "order.expired",
              schemaVersion: 1,
              aggregateId: order.id,
              aggregateVersion: 1,
              correlationId: order.id,
              payload: { orderId: order.id },
              destinations: ["ec.order.reconcile.v1"],
            });
            return true;
          },
        );
        if (!released) break;
      }
      return expired;
    },
  };
}

export type CheckoutStore = ReturnType<typeof createCheckoutStore>;
