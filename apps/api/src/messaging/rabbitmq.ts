import { randomUUID } from "node:crypto";
import {
  connect,
  type Channel,
  type ConfirmChannel,
  type Message,
} from "amqplib";
import { type Delivery, paymentDestinations } from "./payment-outbox";

export const paymentExchange = "ec.jobs.v1";
export const paymentQueue = "ec.payment.worker.v1";
export const paymentDlq = "ec.payment.dead.v1";
const deadExchange = "ec.jobs.dead.v1";

export function rabbitEndpoint(value?: string) {
  if (!value || !URL.canParse(value))
    throw new Error("RABBITMQ_URL must be an AMQP URL");
  const url = new URL(value);
  if (!["amqp:", "amqps:"].includes(url.protocol))
    throw new Error("RABBITMQ_URL must be an AMQP URL");
  url.searchParams.set("heartbeat", "10");
  return url.toString();
}

export function connectRabbit(url: string) {
  return connect(url, { timeout: 5000 });
}

export async function declarePaymentQueues(channel: Channel) {
  await channel.assertExchange(paymentExchange, "direct", { durable: true });
  await channel.assertExchange(deadExchange, "direct", { durable: true });
  await channel.assertQueue(paymentDlq, {
    durable: true,
    arguments: { "x-queue-type": "quorum" },
  });
  await channel.bindQueue(paymentDlq, deadExchange, paymentDlq);
  await channel.assertQueue(paymentQueue, {
    durable: true,
    arguments: {
      "x-queue-type": "quorum",
      "x-delivery-limit": 3,
      "x-overflow": "reject-publish",
      "x-dead-letter-exchange": deadExchange,
      "x-dead-letter-routing-key": paymentDlq,
      "x-dead-letter-strategy": "at-least-once",
      "x-delayed-retry-type": "failed",
      "x-delayed-retry-min": 1000,
      "x-delayed-retry-max": 3000,
    },
  });
  for (const destination of paymentDestinations) {
    await channel.bindQueue(paymentQueue, paymentExchange, destination);
  }
}

export function createConfirmedPublisher(channel: ConfirmChannel) {
  const pending = new Map<string, (error: Error) => void>();
  channel.on("return", (message: Message) => {
    const attempt = message.properties.headers?.["x-ec-publish-attempt"];
    if (typeof attempt === "string")
      pending.get(attempt)?.(new Error("RabbitMQ returned an unroutable job"));
  });
  channel.on("close", () => {
    for (const reject of pending.values())
      reject(new Error("Publisher channel closed"));
  });

  return function publish(delivery: Delivery) {
    return new Promise<void>((resolve, reject) => {
      const attempt = randomUUID();
      const finish = (error?: unknown) => {
        if (!pending.delete(attempt)) return;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(
        () => finish(new Error("RabbitMQ publisher confirmation timed out")),
        4000,
      );
      pending.set(attempt, finish);
      try {
        channel.publish(
          paymentExchange,
          delivery.destination,
          Buffer.from(JSON.stringify(delivery.envelope)),
          {
            persistent: true,
            mandatory: true,
            contentType: "application/json",
            messageId: delivery.envelope.messageId,
            correlationId: delivery.envelope.correlationId,
            headers: { "x-ec-publish-attempt": attempt },
          },
          (error) => finish(error),
        );
      } catch (error) {
        finish(error);
      }
    });
  };
}
