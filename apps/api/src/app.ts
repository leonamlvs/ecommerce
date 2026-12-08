import type { Tracer } from "@opentelemetry/api";
import express from "express";
import type { Logger } from "pino";
import { requestTelemetry } from "./telemetry";

export interface AppDependencies {
  checkReadiness: () => Promise<unknown>;
  logger: Logger;
  tracer: Tracer;
}

export function createApp(dependencies: AppDependencies) {
  const app = express();
  app.disable("x-powered-by");
  app.use(requestTelemetry(dependencies.tracer, dependencies.logger));

  app.get("/health/live", (_request, response) => {
    response.json({ status: "ok" });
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
