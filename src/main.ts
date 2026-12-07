import { ConfigError, loadConfig } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import { buildApp } from "./web/app.js";

// Composition root: the only place that wires configuration, logger and web application together.

const nothingToStop = (): Promise<void> => Promise.resolve();

/** A configuration problem is reported on stderr and ends the process; anything else is a bug and propagates. */
function configOrExit(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    return process.exit(1);
  }
}

async function start(): Promise<void> {
  const config = configOrExit();
  const logger = createLogger(config.logLevel);
  logger.info({ appEnv: config.appEnv }, "Starting market-data");

  // Set by the first shutdown step; readiness reports it.
  let draining = false;

  const app = buildApp({
    logger,
    // No dependency to ping yet, so readiness only reflects the shutdown.
    health: { ping: nothingToStop, isDraining: () => draining },
  });
  await app.listen({ host: "0.0.0.0", port: config.port });
  logger.info({ port: config.port }, "Listening");

  // The order and timing of a shutdown are defined in shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
      },
      closeServer: () => app.close(),
      stopConsumers: nothingToStop,
      stopMaintenance: nothingToStop,
      stopRuntimeConfig: nothingToStop,
      closeEvents: nothingToStop,
      closeDatabase: nothingToStop,
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

start().catch((error: unknown) => {
  console.error("market-data failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
