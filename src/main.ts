import type pg from "pg";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "./adapters/postgres/postgres-store.js";
import { ConfigError, loadConfig } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, registerShutdownSignals } from "./shutdown.js";
import type { Logger } from "./usecases/ports/runtime.js";
import type { Store } from "./usecases/ports/store.js";
import { buildApp } from "./web/app.js";

// Composition root: the only place that wires configuration, logger, store and web application together.

const nothingToStop = (): Promise<void> => Promise.resolve();

const MIGRATION_ATTEMPTS = 20;
const MIGRATION_PAUSE_MS = 3000;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The database may still be starting, or a table it alters may be busy, so a failed migration is repeated for a while. */
async function migrateWhenReachable(pool: pg.Pool, logger: Logger): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runMigrations(pool, logger);
      return;
    } catch (error) {
      if (attempt >= MIGRATION_ATTEMPTS) throw error;
      logger.warn({ attempt, err: error }, "The migrations did not run; trying again");
      await pause(MIGRATION_PAUSE_MS);
    }
  }
}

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

  const pool = config.databaseUrl === null ? null : createPool(config.databaseUrl, config.databasePoolMax, logger);
  let store: Store;
  if (pool === null) {
    logger.warn({}, "DATABASE_URL is not set: keeping all data in memory");
    // No TenantCreated event reaches a local run, so a tenant is registered when it is first asked for.
    store = new MemoryStore({ autoProvision: true, logger });
  } else {
    // Before the server listens: the probes get no answer until the schema is the one this version expects.
    await migrateWhenReachable(pool, logger);
    store = new PostgresStore(pool, logger);
  }

  // Set by the first shutdown step; readiness reports it.
  let draining = false;

  const app = buildApp({
    logger,
    health: { ping: () => store.ping(), isDraining: () => draining },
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
      closeDatabase: async () => {
        await pool?.end();
      },
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
}

start().catch((error: unknown) => {
  console.error("market-data failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
