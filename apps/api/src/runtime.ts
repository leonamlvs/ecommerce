import { createOperatorSession } from "./operator-session";
import { storeAdminRoutes } from "./admin/routes";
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
import { createCatalogCache } from "./storefront/catalog-cache";
import {
  createFeedbackClient,
  createRiskClient,
  loadRiskProfile,
} from "./risk/client";
import { riskCallback } from "./risk/routes";
import { createRiskStore } from "./risk/store";
import { createRuntimeTracing } from "./telemetry";
import { createDisputeStore } from "./disputes/store";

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
  const integrated = env.PAYMENT_MODE === "integrated";
  const riskProfile = integrated ? loadRiskProfile(env) : undefined;
  const paymentEnabled = standalone || integrated;
  const transport = env.PAYMENT_TRANSPORT ?? "database";
  if (
    (transport !== "database" && transport !== "rabbitmq") ||
    (transport === "rabbitmq" && !paymentEnabled)
  ) {
    throw new Error(
      "RabbitMQ payment transport requires a configured payment mode",
    );
  }
  const webhookKey = env.SYNTHETIC_WEBHOOK_SECRET;
  if (
    (env.PAYMENT_MODE !== undefined && !paymentEnabled) ||
    (paymentEnabled && (!webhookKey || !/^[a-fA-F0-9]{64}$/.test(webhookKey)))
  ) {
    throw new Error(
      "Synthetic payment mode requires a 32-byte hexadecimal webhook secret",
    );
  }
  const authorizeService = createServiceAuthorizer(env, serviceName);
  const demoEnabled = env.LOCAL_DEMO_RESET === "enabled";
  const coordinatedDemoEnabled = env.LOCAL_DEMO_COORDINATOR === "enabled";
  const authorizeDemo = demoEnabled
    ? createServiceAuthorizer(env, serviceName, "demo:reset")
    : undefined;
  const authorizeCoordinator = coordinatedDemoEnabled
    ? createServiceAuthorizer(env, serviceName, "demo:coordinate")
    : undefined;
  const demoDatabaseUrl =
    demoEnabled || coordinatedDemoEnabled
      ? new URL(config.databaseUrl)
      : undefined;
  if (
    demoDatabaseUrl &&
    ((demoEnabled && !authorizeDemo) ||
      (coordinatedDemoEnabled && !authorizeCoordinator) ||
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
  const tracing = createRuntimeTracing(serviceName, env);
  const pool = createPool(config.databaseUrl);
  const database = createDatabase(config.databaseUrl);
  const operator = createOperatorSession(
    env,
    "ecommerce-operator",
    "store-operator",
  );
  const checkout = createCheckoutStore(
    database,
    standalone,
    transport,
    riskProfile,
  );
  const payments = paymentEnabled
    ? createPaymentProcessor(database, createCardSimulator(database))
    : undefined;
  const paymentWebhook =
    paymentEnabled && webhookKey
      ? createPaymentWebhook(database, Buffer.from(webhookKey, "hex"), logger)
      : undefined;
  const risk =
    riskProfile &&
    createRiskStore(database, riskProfile, () =>
      logger.warn(
        { code: "RISK_RECONCILIATION" },
        "Risk assessment requires reconciliation",
      ),
    );
  const riskClient = riskProfile && createRiskClient(riskProfile);
  const disputes = createDisputeStore(database, riskProfile);
  const feedback = riskProfile && createFeedbackClient(riskProfile);
  const riskWebhook =
    riskProfile && risk && riskCallback(riskProfile, risk, logger);
  let riskTimer: NodeJS.Timeout | undefined;
  let riskRun: Promise<void> | undefined;
  let feedbackRun: Promise<void> | undefined;
  function reconcileRisk() {
    if (!risk || !riskClient || !feedback) return;
    riskRun ??= risk
      .poll(riskClient)
      .catch(() =>
        logger.warn(
          { code: "RISK_SWEEP_FAILED" },
          "Risk recovery sweep failed",
        ),
      )
      .finally(() => {
        riskRun = undefined;
      });
    feedbackRun ??= disputes
      .poll(feedback, () =>
        logger.warn(
          { code: "DISPUTE_FEEDBACK_ABANDONED" },
          "Dispute feedback requires reconciliation",
        ),
      )
      .catch(() =>
        logger.warn(
          { code: "DISPUTE_SWEEP_FAILED" },
          "Dispute feedback sweep failed",
        ),
      )
      .finally(() => {
        feedbackRun = undefined;
      });
  }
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
    if (coordinatedDemoEnabled) {
      await database
        .raw("SELECT public.purge_coordinated_demo_batch()")
        .catch(() => {
          logger.warn(
            { code: "DEMO_RETENTION_FAILED" },
            "Demo retention sweep will retry",
          );
        });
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

  const catalogCache = env.CATALOG_REDIS_URL
    ? createCatalogCache(env.CATALOG_REDIS_URL, env.NODE_ENV ?? "development")
    : undefined;

  return {
    config,
    logger,
    tracer: tracing.tracer,
    authorizeService,
    ...(operator
      ? {
          operator: operator.router,
          storeAdmin: storeAdminRoutes(database, operator, logger, disputes),
        }
      : {}),
    storefront: createStorefrontStore(database, "standalone", catalogCache),
    checkout,
    ...(authorizeDemo
      ? { localDemo: demoRoutes(database, authorizeDemo, logger) }
      : {}),
    ...(authorizeCoordinator
      ? {
          coordinatedDemo: demoRoutes(
            database,
            authorizeCoordinator,
            logger,
            true,
          ),
        }
      : {}),
    ...(paymentWebhook ? { paymentWebhook } : {}),
    ...(riskWebhook ? { riskWebhook } : {}),
    startExpiry() {
      if (expiryTimer) return;
      expiryTimer = setInterval(checkExpirations, 5000).unref();
      checkExpirations();
      if (risk && !riskTimer) {
        riskTimer = setInterval(reconcileRisk, 250).unref();
        reconcileRisk();
      }
    },
    checkReadiness: () => pool.query("SELECT 1"),
    async close() {
      catalogCache?.close();
      clearInterval(expiryTimer);
      clearInterval(riskTimer);
      await Promise.all([expiryRun, riskRun, feedbackRun]);
      await Promise.all([pool.end(), database.destroy()]);
      await tracing.provider.shutdown();
    },
  };
}
