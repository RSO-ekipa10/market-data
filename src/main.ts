import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { buildApp } from "./web/app.js";

// Composition root: configuration, logger, web application. Nothing else wires things together.

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting market-data");

  // True from the first SIGTERM on; the readiness probe reads it.
  let shuttingDown = false;

  const app = buildApp({
    logger,
    // Nothing to check yet; readiness only follows the shutdown.
    health: { ping: () => Promise.resolve(), isDraining: () => shuttingDown },
  });
  await app.listen({ host: "0.0.0.0", port: config.port });
  logger.info({ port: config.port }, "Listening");

  // Graceful shutdown (SIGTERM from Kubernetes, SIGINT from a terminal): src/shutdown.ts has the order and the timing.
  const shutdown = createShutdown(
    {
      drain: () => {
        shuttingDown = true;
      },
      closeServer: async () => {
        await app.close();
      },
      // Nothing else to stop yet.
      stopConsumers: () => Promise.resolve(),
      stopMaintenance: () => Promise.resolve(),
      stopRuntimeConfig: () => Promise.resolve(),
      closeEvents: () => Promise.resolve(),
      closeDatabase: () => Promise.resolve(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

main().catch((error: unknown) => {
  console.error("market-data failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
