import { ConsoleSpanExporter } from "@opentelemetry/sdk-trace-base";
import knex from "knex";
import { Pool } from "pg";
import pino from "pino";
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

export function createRuntime(env: NodeJS.ProcessEnv) {
  const config = loadConfig(env);
  const authorizeService = createServiceAuthorizer(env, serviceName);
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
  const database = knex({
    client: "pg",
    connection: {
      connectionString: config.databaseUrl,
      statement_timeout: 5000,
    },
    pool: { min: 0, max: 8 },
    acquireConnectionTimeout: 5000,
  });
  const checkout = createCheckoutStore(database);
  let expiryTimer: NodeJS.Timeout | undefined;
  let expiryRun: Promise<unknown> | undefined;
  function checkExpirations() {
    expiryRun ??= checkout
      .expirePending()
      .catch(() => {
        logger.warn(
          { code: "RESERVATION_EXPIRY_FAILED" },
          "Reservation expiry failed",
        );
      })
      .finally(() => {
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
