import { ConsoleSpanExporter } from "@opentelemetry/sdk-trace-base";
import knex from "knex";
import { Pool } from "pg";
import pino from "pino";
import { demoRoutes } from "./demo/routes";
import { createPaymentProcessor } from "./payments/processing";
import { createCardSimulator } from "./payments/simulator";
import { createPaymentWebhook } from "./payments/webhook";
import { createServiceAuthorizer } from "./service-auth";
import { createCheckoutStore } from "./storefront/checkout";
import { createStorefrontStore } from "./storefront/store";
import { createTracing } from "./telemetry";

export const serviceName = "ecommerce-api";

export function loadConfig(env: NodeJS.ProcessEnv) {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl || !URL.canParse(databaseUrl)) {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL");
  }

  const protocol = new URL(databaseUrl).protocol;
  if (protocol !== "postgresql:" && protocol !== "postgres:") {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL");
  }

  const port = Number(env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  return { databaseUrl, port, host: env.HOST ?? "127.0.0.1" };
}

export function createPool(databaseUrl: string) {
  return new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 1500,
    query_timeout: 1500,
    statement_timeout: 1500,
  });
}

export function createDatabase(databaseUrl: string) {
  return knex({
    client: "pg",
    connection: { connectionString: databaseUrl, statement_timeout: 5000 },
    pool: { min: 0, max: 8 },
    acquireConnectionTimeout: 5000,
  });
}

export function createRuntime(env: NodeJS.ProcessEnv) {
  const config = loadConfig(env);
  const standalone = env.PAYMENT_MODE === "standalone";
  const transport = env.PAYMENT_TRANSPORT ?? "database";
  if (
    (transport !== "database" && transport !== "rabbitmq") ||
    (transport === "rabbitmq" && !standalone)
  ) {
    throw new Error("RabbitMQ payment transport requires standalone mode");
  }
  const webhookKey = env.SYNTHETIC_WEBHOOK_SECRET;
  if (
    (env.PAYMENT_MODE !== undefined && !standalone) ||
    (standalone && (!webhookKey || !/^[a-fA-F0-9]{64}$/.test(webhookKey)))
  ) {
    throw new Error(
      "Standalone payment mode requires a 32-byte hexadecimal webhook secret",
    );
  }
  const authorizeService = createServiceAuthorizer(env, serviceName);
  const demoEnabled = env.LOCAL_DEMO_RESET === "enabled";
  const authorizeDemo = demoEnabled
    ? createServiceAuthorizer(env, serviceName, "demo:reset")
    : undefined;
  const demoDatabaseUrl = demoEnabled ? new URL(config.databaseUrl) : undefined;
  if (
    demoEnabled &&
    (!authorizeDemo ||
      env.NODE_ENV === "production" ||
      !["127.0.0.1", "::1"].includes(config.host) ||
      !["127.0.0.1", "localhost", "[::1]"].includes(
        demoDatabaseUrl?.hostname ?? "",
      ) ||
      demoDatabaseUrl?.searchParams.has("host"))
  )
    throw new Error(
      "The local demo requires loopback API and database endpoints and OIDC",
    );
  const logger = pino({
    base: {
      service: serviceName,
      environment: env.NODE_ENV ?? "development",
      version: "0.0.0",
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
  const exporter =
    env.OTEL_TRACES_EXPORTER === "console"
      ? new ConsoleSpanExporter()
      : undefined;
  const tracing = createTracing(serviceName, exporter);
  const pool = createPool(config.databaseUrl);
  const database = createDatabase(config.databaseUrl);
  const checkout = createCheckoutStore(database, standalone, transport);
  const payments = standalone
    ? createPaymentProcessor(database, createCardSimulator(database))
    : undefined;
  const paymentWebhook =
    standalone && webhookKey
      ? createPaymentWebhook(database, Buffer.from(webhookKey, "hex"), logger)
      : undefined;
  let expiryTimer: NodeJS.Timeout | undefined;
  let expiryRun: Promise<unknown> | undefined;
  async function processCheckout() {
    await checkout.expirePending().catch(() => {
      logger.warn(
        { code: "RESERVATION_EXPIRY_FAILED" },
        "Reservation expiry failed",
      );
    });
    if (payments) {
      try {
        const failed = await payments.poll();
        if (failed)
          logger.warn(
            { code: "PAYMENT_RECONCILIATION_PENDING", count: failed },
            "Payment reconciliation will retry",
          );
      } catch {
        logger.warn(
          { code: "PAYMENT_SWEEP_FAILED" },
          "Payment recovery sweep failed",
        );
      }
    }
  }
  function checkExpirations() {
    expiryRun ??= processCheckout().finally(() => {
      expiryRun = undefined;
    });
  }
  pool.on("error", () => {
    logger.warn(
      { code: "POSTGRES_IDLE_CONNECTION_ERROR" },
      "PostgreSQL connection failed",
    );
  });

  return {
    config,
    logger,
    tracer: tracing.tracer,
    authorizeService,
    storefront: createStorefrontStore(database),
    checkout,
    ...(authorizeDemo
      ? { localDemo: demoRoutes(database, authorizeDemo, logger) }
      : {}),
    ...(paymentWebhook ? { paymentWebhook } : {}),
    startExpiry() {
      if (expiryTimer) return;
      expiryTimer = setInterval(checkExpirations, 5000).unref();
      checkExpirations();
    },
    checkReadiness: () => pool.query("SELECT 1"),
    async close() {
      clearInterval(expiryTimer);
      await expiryRun;
      await Promise.all([pool.end(), database.destroy()]);
      await tracing.provider.shutdown();
    },
  };
}
