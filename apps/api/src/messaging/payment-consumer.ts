import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Channel, ConsumeMessage, Message } from "amqplib";
import type { Knex } from "knex";
import { processInbox } from "../persistence/transactional-messaging";
import { createPaymentOutbox, type PaymentDestination } from "./payment-outbox";
import { paymentExchange, paymentQueue } from "./rabbitmq";

const jobTypes = {
  "ec.payment.process.v1": ["payment.process"],
  "ec.order.reconcile.v1": ["order.expired", "order.cancellation.requested"],
} satisfies Record<PaymentDestination, string[]>;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export class InvalidPaymentJob extends Error {}

export function createPaymentHandler(
  db: Knex,
  advance: (orderId: string) => Promise<void>,
) {
  const outbox = createPaymentOutbox(db);
  return async (message: Message) => {
    const { exchange, routingKey } = message.fields;
    const { messageId, contentType, correlationId } = message.properties;
    if (
      exchange !== paymentExchange ||
      !Object.hasOwn(jobTypes, routingKey) ||
      !messageId ||
      !uuid.test(messageId) ||
      contentType !== "application/json" ||
      message.content.length > 4096
    )
      throw new InvalidPaymentJob();
    const destination = routingKey as PaymentDestination;
    let body: unknown;
    try {
      body = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(message.content),
      );
    } catch {
      throw new InvalidPaymentJob();
    }
    const source = await outbox.read(messageId, destination);
    if (
      !source ||
      !jobTypes[destination].includes(source.type) ||
      source.schemaVersion !== 1 ||
      source.correlationId !== correlationId ||
      source.payload.orderId !== source.aggregateId ||
      !isDeepStrictEqual(source, body)
    )
      throw new InvalidPaymentJob();

    const receipt = await processInbox(
      db,
      {
        scope: "standalone",
        consumerId: paymentQueue,
        messageId,
        canonicalHash: createHash("sha256")
          .update(JSON.stringify(source))
          .digest("hex"),
      },
      async (trx, scope) => {
        await trx("orders")
          .where({
            ...scope,
            id: source.aggregateId,
          })
          .whereIn("risk_state", ["NOT_REQUIRED", "APPROVED"])
          .whereNotNull("payment_next_at")
          .update({ payment_next_at: trx.fn.now() });
      },
    );
    // Recovery can resume this wake-up even if the worker dies before advancing or acknowledging.
    await advance(source.aggregateId);
    return receipt;
  };
}

export async function consumePayments(
  channel: Channel,
  handle: (message: ConsumeMessage) => Promise<unknown>,
  onFailure: (reason: "invalid" | "retry" | "channel") => void,
) {
  let delivery: Promise<void> | undefined;
  await channel.prefetch(1);
  const { consumerTag } = await channel.consume(
    paymentQueue,
    (message) => {
      if (!message) {
        onFailure("channel");
        return;
      }
      delivery = (async () => {
        try {
          await handle(message);
        } catch (error) {
          const invalid = error instanceof InvalidPaymentJob;
          onFailure(invalid ? "invalid" : "retry");
          // basic.reject counts failures towards the quorum queue's delivery limit.
          channel.reject(message, !invalid);
          return;
        }
        channel.ack(message);
      })().catch(() => onFailure("channel"));
    },
    { noAck: false },
  );

  return async () => {
    try {
      await channel.cancel(consumerTag);
    } finally {
      await delivery;
    }
  };
}
