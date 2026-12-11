import type { Tracer } from "@opentelemetry/api";
import express, { type Router } from "express";
import type { Logger } from "pino";
import { serviceContext, type AuthorizeService } from "./service-auth";
import type { CheckoutStore } from "./storefront/checkout";
import { storefrontRoutes } from "./storefront/routes";
import type { StorefrontStore } from "./storefront/store";
import { requestTelemetry } from "./telemetry";

export interface AppDependencies {
  checkReadiness: () => Promise<unknown>;
  logger: Logger;
  tracer: Tracer;
  authorizeService?: AuthorizeService;
  storefront?: StorefrontStore;
  checkout?: CheckoutStore;
  paymentWebhook?: Router;
  riskWebhook?: Router;
  localDemo?: Router;
  coordinatedDemo?: Router;
  operator?: Router;
  storeAdmin?: Router;
}

export function createApp(dependencies: AppDependencies) {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestTelemetry(dependencies.tracer, dependencies.logger));
  if (dependencies.operator) app.use("/admin", dependencies.operator);
  if (dependencies.storeAdmin) app.use("/v1/admin", dependencies.storeAdmin);
  if (dependencies.localDemo)
    app.use("/internal/demo/sessions", dependencies.localDemo);
  if (dependencies.coordinatedDemo)
    app.use(
      "/internal/demo/coordinated/sessions",
      dependencies.coordinatedDemo,
    );
  if (dependencies.riskWebhook)
    app.use("/v1/webhooks/risk", dependencies.riskWebhook);
  if (dependencies.paymentWebhook)
    app.use("/v1/webhooks/payments", dependencies.paymentWebhook);
  if (dependencies.storefront) {
    app.use(
      "/v1",
      storefrontRoutes(
        dependencies.storefront,
        dependencies.logger,
        dependencies.checkout,
      ),
    );
  }

  app.get("/health/live", (_request, response) => {
    response.json({ status: "ok" });
  });

  app.get("/internal/service-context", async (request, response) => {
    const result = await serviceContext(
      dependencies.authorizeService,
      request.headers,
    );
    response.set("Cache-Control", "no-store");
    if (result.status === 401) response.set("WWW-Authenticate", "Bearer");
    response.status(result.status).json(result.body);
  });

  app.get("/health/ready", async (_request, response) => {
    try {
      await dependencies.checkReadiness();
      response.json({ status: "ready" });
    } catch {
      dependencies.logger.warn(
        { code: "POSTGRES_NOT_READY" },
        "Readiness probe failed",
      );
      response.status(503).json({ status: "unavailable" });
    }
  });

  return app;
}
