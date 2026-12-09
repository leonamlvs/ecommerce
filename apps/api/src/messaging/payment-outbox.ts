import { randomInt, randomUUID } from "node:crypto";
import type { Knex } from "knex";
import {
  standaloneScope,
  withOperationScope,
} from "../persistence/operation-scope";

export const paymentDestinations = [
  "ec.payment.process.v1",
  "ec.order.reconcile.v1",
] as const;
export type PaymentDestination = (typeof paymentDestinations)[number];
export type PaymentEnvelope = {
  messageId: string;
  type: string;
  schemaVersion: number;
  occurredAt: string;
  producer: "ecommerce";
  correlationId: string;
  causationId?: string;
  traceparent?: string;
  aggregateId: string;
  aggregateVersion: number;
  payload: Record<string, unknown>;
};

type OutboxRow = {
  message_id: string;
  type: string;
  schema_version: number;
  occurred_at: Date;
  correlation_id: string;
  causation_id: string | null;
  traceparent: string | null;
  aggregate_id: string;
  aggregate_version: string;
  payload: Record<string, unknown>;
  destination: PaymentDestination;
  attempts: number;
};

function outboxRows(db: Knex) {
  return db("outbox_delivery as delivery")
    .join("outbox as message", "message.message_id", "delivery.message_id")
    .where({
      "delivery.session_id": standaloneScope.session_id,
      "delivery.generation": standaloneScope.generation,
    })
    .whereIn("delivery.destination", paymentDestinations)
    .select<OutboxRow[]>(
      "message.*",
      "delivery.destination",
      "delivery.attempts",
    );
}

function envelope(row: OutboxRow): PaymentEnvelope {
  return {
    messageId: row.message_id,
    type: row.type,
    schemaVersion: row.schema_version,
    occurredAt: row.occurred_at.toISOString(),
    producer: "ecommerce",
    correlationId: row.correlation_id,
    ...(row.causation_id ? { causationId: row.causation_id } : {}),
    ...(row.traceparent ? { traceparent: row.traceparent } : {}),
    aggregateId: row.aggregate_id,
    aggregateVersion: Number(row.aggregate_version),
    payload: row.payload,
  };
}

export type Delivery = {
  destination: PaymentDestination;
  envelope: PaymentEnvelope;
  lease: string;
  attempt: number;
};

export function createPaymentOutbox(db: Knex) {
  function fenced(delivery: Delivery) {
    return db("outbox_delivery").where({
      ...standaloneScope,
      message_id: delivery.envelope.messageId,
      destination: delivery.destination,
      status: "PENDING",
      relay_token: delivery.lease,
    });
  }

  return {
    async read(id: string, destination: PaymentDestination) {
      const [row] = await outboxRows(db)
        .where({
          "delivery.message_id": id,
          "delivery.destination": destination,
        })
        .limit(1);
      return row && envelope(row);
    },
    claim() {
      return withOperationScope(db, "standalone", async (trx, scope) => {
        const rows = await outboxRows(trx)
          .where("delivery.status", "PENDING")
          .whereRaw("delivery.available_at <= statement_timestamp()")
          .orderBy(["delivery.available_at", "delivery.message_id"])
          .limit(4)
          .forUpdate("delivery")
          .skipLocked();
        if (!rows.length) return [];
        const lease = randomUUID();
        await trx("outbox_delivery")
          .where(scope)
          .whereIn(
            ["message_id", "destination"],
            rows.map(({ message_id, destination }) => [
              message_id,
              destination,
            ]),
          )
          .update({
            available_at: trx.raw(
              "statement_timestamp() + interval '10 seconds'",
            ),
            relay_token: lease,
            attempts: trx.raw("attempts + 1"),
          });
        return rows.map((row) => ({
          destination: row.destination,
          envelope: envelope(row),
          lease,
          attempt: row.attempts + 1,
        }));
      });
    },
    async confirm(delivery: Delivery) {
      return fenced(delivery).update({
        status: "CONFIRMED",
        confirmed_at: db.fn.now(),
        relay_token: null,
      });
    },
    async defer(delivery: Delivery) {
      const backoff =
        Math.min(30_000, 1000 * 2 ** Math.min(delivery.attempt - 1, 5)) +
        randomInt(250);
      await fenced(delivery).update({
        relay_token: null,
        available_at: db.raw(
          "statement_timestamp() + (? * interval '1 millisecond')",
          [backoff],
        ),
      });
    },
  };
}
