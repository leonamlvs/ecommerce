import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ConsoleSpanExporter } from "@opentelemetry/sdk-trace-base";
import pino from "pino";
import {
  consumePayments,
  createPaymentHandler,
} from "../messaging/payment-consumer";
import { createPaymentOutbox } from "../messaging/payment-outbox";
import {
  connectRabbit,
  createConfirmedPublisher,
  declarePaymentQueues,
  rabbitEndpoint,
} from "../messaging/rabbitmq";
import { createDatabase, loadConfig } from "../runtime";
import { createTracing } from "../telemetry";
import { createPaymentProcessor } from "./processing";
import { createCardSimulator } from "./simulator";

async function main() {
  if (
    !["standalone", "integrated"].includes(process.env.PAYMENT_MODE ?? "") ||
    process.env.PAYMENT_TRANSPORT !== "rabbitmq"
  ) {
    throw new Error("Payment worker requires the RabbitMQ payment profile");
  }
  const url = rabbitEndpoint(process.env.RABBITMQ_URL);
  const { databaseUrl } = loadConfig(process.env);
  const db = createDatabase(databaseUrl);
  const logger = pino({
    base: { service: "ecommerce-payments-worker" },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
  const tracing = createTracing(
    "ecommerce-payments-worker",
    process.env.OTEL_TRACES_EXPORTER === "console"
      ? new ConsoleSpanExporter()
      : undefined,
  );
  const processor = createPaymentProcessor(db, createCardSimulator(db));
  const receive = createPaymentHandler(db, processor.advance);
  const outbox = createPaymentOutbox(db);
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let retry = 1000;

  try {
    while (!shutdown.signal.aborted) {
      try {
        const connection = await connectRabbit(url);
        const session = new AbortController();
        const interrupt = () => session.abort();
        const signal = AbortSignal.any([shutdown.signal, session.signal]);
        connection.on("error", interrupt);
        connection.once("close", interrupt);
        let stopConsumer: (() => Promise<void>) | undefined;
        try {
          const publisher = await connection.createConfirmChannel();
          const consumer = await connection.createChannel();
          for (const channel of [publisher, consumer]) {
            channel.on("error", interrupt);
            channel.once("close", interrupt);
          }
          await declarePaymentQueues(publisher);
          stopConsumer = await consumePayments(consumer, receive, (reason) => {
            if (reason === "channel") interrupt();
            else
              logger.warn(
                {
                  code:
                    reason === "invalid"
                      ? "PAYMENT_JOB_REJECTED"
                      : "PAYMENT_JOB_RETRY",
                },
                "Payment job failed",
              );
          });
          const publish = createConfirmedPublisher(publisher);
          logger.info(
            { code: "PAYMENT_WORKER_READY" },
            "Payment worker connected",
          );
          retry = 1000;
          while (!signal.aborted) {
            const deliveries = await outbox.claim();
            const outcomes = await Promise.allSettled(
              deliveries.map(async (delivery) => {
                try {
                  await publish(delivery);
                } catch (error) {
                  await outbox.defer(delivery);
                  throw error;
                }
                await outbox.confirm(delivery);
              }),
            );
            if (outcomes.some(({ status }) => status === "rejected"))
              throw new Error("Payment relay needs recovery");
            await delay(500, undefined, { signal }).catch(() => {});
          }
        } finally {
          try {
            await stopConsumer?.().catch(() => {});
          } finally {
            await connection.close().catch(() => {});
          }
        }
      } catch {
        if (!shutdown.signal.aborted)
          logger.warn(
            { code: "PAYMENT_TRANSPORT_RETRY" },
            "Payment transport will reconnect",
          );
      }
      if (shutdown.signal.aborted) break;
      await delay(retry + randomInt(250), undefined, {
        signal: shutdown.signal,
      }).catch(() => {});
      retry = Math.min(retry * 2, 15_000);
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await db.destroy();
    await tracing.provider.shutdown();
  }
}

void main().catch(() => {
  console.error(
    JSON.stringify({ level: "error", code: "PAYMENT_WORKER_STARTUP_FAILED" }),
  );
  process.exitCode = 1;
});
