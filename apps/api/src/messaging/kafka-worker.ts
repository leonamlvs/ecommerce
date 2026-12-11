import { setTimeout as delay } from "node:timers/promises";
import knex from "knex";
import { Partitioners } from "kafkajs";
import { SalesReplayError } from "../sales/model";
import { rebuildSalesProjection, tailSalesProjection } from "../sales/replay";
import { createRuntimeTracing } from "../telemetry";
import {
  createKafkaRelay,
  kafkaClient,
  runKafkaConsumer,
} from "./kafka-transport";

function report(code: string) {
  console.error(JSON.stringify({ service: "ecommerce-kafka", code }));
}

async function main() {
  const mode = process.argv[2];
  const connection =
    mode === "sales" || mode === "sales-rebuild"
      ? process.env.SALES_DATABASE_URL
      : (process.env.KAFKA_DATABASE_URL ?? process.env.DATABASE_URL);
  const brokers = process.env.KAFKA_BROKERS?.split(",").map((broker) =>
    broker.trim(),
  );
  const group = process.env.KAFKA_CONSUMER_GROUP ?? "ecommerce-events-v1";
  if (
    (mode !== "relay" &&
      mode !== "consumer" &&
      mode !== "sales" &&
      mode !== "sales-rebuild") ||
    !connection ||
    !brokers?.length ||
    brokers.some((broker) => !/^[a-zA-Z0-9.-]+:[0-9]{1,5}$/.test(broker)) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(group) ||
    (mode === "consumer" && group.startsWith("ec-sales-"))
  )
    throw new Error("Invalid Kafka worker configuration");

  const tracing = createRuntimeTracing("ecommerce-kafka-" + mode, process.env);
  const db = knex({
    client: "pg",
    connection,
    pool: { min: 0, max: 6 },
    acquireConnectionTimeout: 4000,
  });
  const kafka = kafkaClient(
    brokers,
    "ecommerce-" + mode,
    process.env.KAFKA_TLS === "true",
  );
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  try {
    if (mode === "relay") {
      const producer = kafka.producer({
        allowAutoTopicCreation: false,
        createPartitioner: Partitioners.DefaultPartitioner,
      });
      try {
        await producer.connect();
        const send = createKafkaRelay(db, producer, report);
        let checkBlockedAt = 0;
        while (!stop.signal.aborted) {
          let claimed = 0;
          try {
            claimed = await send();
            if (Date.now() >= checkBlockedAt) {
              const { rows } = await db.raw<{ rows: { blocked: boolean }[] }>(
                "SELECT public.has_blocked_kafka_delivery() AS blocked",
              );
              if (rows[0]?.blocked) report("KAFKA_STREAM_BLOCKED");
              checkBlockedAt = Date.now() + 30_000;
            }
          } catch {
            report("KAFKA_RELAY_UNAVAILABLE");
          }
          if (!claimed)
            await delay(500, undefined, { signal: stop.signal }).catch(
              () => {},
            );
        }
      } finally {
        await producer.disconnect();
      }
    } else if (mode === "consumer") {
      const consumer = kafka.consumer({
        groupId: group,
        allowAutoTopicCreation: false,
      });
      consumer.on(consumer.events.CRASH, ({ payload }) => {
        report("KAFKA_CONSUMER_CRASH");
        if (!payload.restart) {
          process.exitCode = 1;
          shutdown();
        }
      });
      try {
        await consumer.connect();
        await runKafkaConsumer(db, consumer, group, report);
        if (!stop.signal.aborted)
          await new Promise<void>((resolve) =>
            stop.signal.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
      } finally {
        await consumer.disconnect();
      }
    } else if (mode === "sales") {
      await tailSalesProjection(db, kafka, report, stop.signal);
    } else {
      const result = await rebuildSalesProjection(
        db,
        kafka,
        report,
        stop.signal,
      );
      console.log(JSON.stringify(result));
    }
  } finally {
    process.removeListener("SIGTERM", shutdown);
    process.removeListener("SIGINT", shutdown);
    await Promise.all([db.destroy(), tracing.provider.shutdown()]);
  }
}

void main().catch((error: unknown) => {
  report(
    error instanceof SalesReplayError
      ? error.code
      : "KAFKA_WORKER_STARTUP_FAILED",
  );
  process.exitCode = 1;
});
