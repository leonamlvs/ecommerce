import { createApp } from "./app";
import { createRuntime } from "./runtime";

async function main() {
  const runtime = createRuntime(process.env);
  const { config, logger } = runtime;

  try {
    const app = createApp(runtime);
    const server = app.listen(config.port, config.host);
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    logger.info({ port: config.port }, "API listening");
    runtime.startExpiry();

    const shutdown = async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      } finally {
        await runtime.close();
      }
    };

    const handleShutdown = () => {
      process.removeListener("SIGINT", handleShutdown);
      process.removeListener("SIGTERM", handleShutdown);
      void shutdown().catch(() => {
        logger.error({ code: "SHUTDOWN_FAILED" }, "Graceful shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", handleShutdown);
    process.once("SIGTERM", handleShutdown);
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

void main().catch(() => {
  console.error(JSON.stringify({ level: "error", code: "STARTUP_FAILED" }));
  process.exitCode = 1;
});
