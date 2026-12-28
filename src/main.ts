import { InboxPurge } from "./adapters/maintenance.js";
import { MemoryStore } from "./adapters/memory/memory-store.js";
import { createMarketDataMetrics } from "./adapters/metrics/market-data-metrics.js";
import { createMetrics, startMetricsServer } from "./adapters/metrics/metrics.js";
import { JetStreamConsumer, MARKETS_CONSUMER, TENANTS_CONSUMER, TRADING_CONSUMER } from "./adapters/nats/jetstream-consumer.js";
import type { JetStreamConsumerOptions } from "./adapters/nats/jetstream-consumer.js";
import { handleMarketMessage, handleTenantMessage } from "./adapters/nats/message-handlers.js";
import { MIGRATIONS_DIRS, runMigrations } from "./adapters/postgres/migrate.js";
import { MissingSchemas } from "./adapters/postgres/missing-schemas.js";
import { PostgresStore, createMigrationPool, createPool } from "./adapters/postgres/postgres-store.js";
import { SchemaRecheck } from "./adapters/postgres/schema-recheck.js";
import { databaseUnavailable } from "./adapters/postgres/unavailable.js";
import { RuntimeConfig } from "./adapters/runtime-config.js";
import { systemClock } from "./adapters/system.js";
import { traceDatabase } from "./adapters/tracing/database.js";
import { startTracing } from "./adapters/tracing/tracing.js";
import { ConfigError, loadConfig, runtimeKeysInEnv } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import { createShutdown, exitWhileStarting, registerShutdownSignals } from "./shutdown.js";
import type { ProjectionMeter } from "./usecases/ports/metrics.js";
import type { Logger } from "./usecases/ports/runtime.js";
import type { Store } from "./usecases/ports/store.js";
import { GetHistory } from "./usecases/get-history.js";
import { GetMarket } from "./usecases/get-market.js";
import { ListMarkets } from "./usecases/list-markets.js";
import { MissedEvents } from "./usecases/missed-events.js";
import { ProvisionTenant } from "./usecases/provision-tenant.js";
import { RecordEvent } from "./usecases/record-event.js";
import { buildApp } from "./web/app.js";
import { tenantOfRequest } from "./web/auth.js";
import { ERROR_CODES } from "./web/graphql/errors.js";
import { refusedWhilePaused } from "./web/problems.js";
import { signingKeys } from "./web/signing-keys.js";

// Composition root: the only place that wires configuration, logger, store, consumers and web application together.

const nothingToStop = (): Promise<void> => Promise.resolve();

const MIGRATION_ATTEMPTS = 20;
const MIGRATION_PAUSE_MS = 3000;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The database may still be starting, or a table it alters may be busy, so a failed migration is repeated for a while. */
async function migrateWhenReachable(databaseUrl: string, logger: Logger, missing: MissingSchemas): Promise<void> {
  const pool = createMigrationPool(databaseUrl, logger);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runMigrations(pool, logger, MIGRATIONS_DIRS, undefined, missing);
      await pool.end();
      return;
    } catch (error) {
      if (attempt >= MIGRATION_ATTEMPTS) throw error;
      logger.warn({ attempt, err: error }, "The migrations did not run; trying again");
      await pause(MIGRATION_PAUSE_MS);
    }
  }
}

/** One consumer for each stream; none without a broker, which only APP_ENV=local may leave out. */
function buildConsumers(url: string | null, store: Store, meter: ProjectionMeter, logger: Logger): JetStreamConsumer[] {
  if (url === null) {
    logger.warn({}, "NATS_URL is not set: no events are consumed (APP_ENV=local)");
    return [];
  }
  const deps = { store, clock: systemClock, logger };
  const tenants = new ProvisionTenant(deps);
  const events = new RecordEvent({ ...deps, meter });
  const missed = new MissedEvents({ data: store.direct, logger });
  const onResume = (stream: string): Promise<void> => missed.check(stream);
  const consumer = (spec: typeof TENANTS_CONSUMER, handle: JetStreamConsumerOptions["handle"]): JetStreamConsumer =>
    new JetStreamConsumer({ url, spec, handle, parking: store.direct.parking, onResume, clock: systemClock, logger });

  return [
    consumer(TENANTS_CONSUMER, (data, handling) => handleTenantMessage(data, { consumer: TENANTS_CONSUMER.name, tenants, logger, handling })),
    ...[MARKETS_CONSUMER, TRADING_CONSUMER].map((spec) =>
      consumer(spec, (data, handling) => handleMarketMessage(data, { consumer: spec.name, events, logger, handling })),
    ),
  ];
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
  const started = exitWhileStarting(process, logger, (code) => process.exit(code));
  logger.info({ appEnv: config.appEnv }, "Starting market-data");
  const tracing = await startTracing({
    service: "market-data",
    version: config.version,
    endpoint: config.tracesEndpoint,
    tenantOf: tenantOfRequest,
    refusedOnPurpose: refusedWhilePaused,
    logger,
  });

  const runtime = new RuntimeConfig({
    file: config.runtimeConfigFile,
    pollMs: config.runtimeConfigPollMs,
    startup: { logLevel: config.logLevel, history: config.history },
    envKeys: runtimeKeysInEnv(process.env),
    apply: ({ logLevel }) => {
      logger.level = logLevel;
    },
    logger,
  });
  await runtime.start();

  const pool = config.databaseUrl === null ? null : createPool(config.databaseUrl, config.databasePoolMax, logger);
  if (pool !== null) traceDatabase(pool);
  let store: Store;
  let recheck: SchemaRecheck | null = null;
  if (pool === null || config.databaseUrl === null) {
    logger.warn({}, "DATABASE_URL is not set: keeping all data in memory");
    // No TenantCreated event reaches a local run, so a tenant is registered when it is first asked for.
    store = new MemoryStore({ autoProvision: true, logger });
  } else {
    const missing = new MissingSchemas(logger);
    // Before the server listens: the probes get no answer until the schema is the one this version expects.
    await migrateWhenReachable(config.databaseUrl, logger, missing);
    // On the ordinary pool: its limits end a look that hangs.
    recheck = new SchemaRecheck((signal) => runMigrations(pool, logger, MIGRATIONS_DIRS, signal, missing), logger);
    recheck.start();
    store = new PostgresStore(pool, logger, MIGRATIONS_DIRS, missing);
  }

  // Set by the first shutdown step; readiness reports it.
  let draining = false;

  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined });
  const marketData = createMarketDataMetrics(metrics.registry, ERROR_CODES);

  // Without a broker nothing is consumed, so a local run takes its events over HTTP.
  const deps = { store, clock: systemClock, logger };
  const local = config.isLocal && config.natsUrl === null ? { provisionTenant: new ProvisionTenant(deps), recordEvent: new RecordEvent({ ...deps, meter: marketData.projection }) } : undefined;
  if (local) logger.warn({}, "POST /local/events takes events in place of the broker (APP_ENV=local)");

  // Started once the server listens; readiness asks them.
  const consumers = buildConsumers(config.natsUrl, store, marketData.projection, logger);

  const { jwksUrl, issuer, audience, rolesClaim, tenantClaim } = config.auth;
  const app = buildApp({
    logger,
    metrics,
    tracing,
    onGraphqlError: marketData.graphqlError,
    health: {
      ping: () => store.ping(),
      isDraining: () => draining,
      untriedConsumers: () => consumers.filter((consumer) => consumer.untried()).map((consumer) => consumer.name),
      refusedConsumers: () => consumers.filter((consumer) => consumer.refused()).map((consumer) => consumer.name),
    },
    isUnavailable: databaseUnavailable,
    auth: {
      issuer,
      audience,
      rolesClaim,
      tenantClaim,
      getKey: signingKeys(new URL(jwksUrl), {
        onStale: (error) => logger.warn({ err: error }, "The signing keys cannot be fetched again; the last ones stand in"),
      }),
    },
    local,
    graphql: config.graphql,
    useCases: {
      listMarkets: new ListMarkets(store),
      getMarket: new GetMarket(store),
      getHistory: new GetHistory({ store, clock: systemClock, rules: () => runtime.settings.history }),
    },
  });
  const metricsServer = await startMetricsServer(metrics.registry, { port: config.metricsPort });
  logger.info({ port: metricsServer.port }, "Serving GET /metrics");
  await app.listen({ host: "0.0.0.0", port: config.port });
  logger.info({ port: config.port }, "Listening");

  for (const consumer of consumers) consumer.start();
  const inboxPurge = new InboxPurge({ inbox: store.direct.inbox, clock: systemClock, logger });
  inboxPurge.start();

  // The order and timing of a shutdown are defined in shutdown.ts.
  const shutdown = createShutdown(
    {
      drain: () => {
        draining = true;
        recheck?.cancel();
      },
      // The metrics go after the API, so that the requests being finished can still be scraped.
      closeServer: async () => {
        await app.close();
        await metricsServer.close();
      },
      stopConsumers: async () => {
        await Promise.all(consumers.map((consumer) => consumer.stop()));
      },
      stopMaintenance: () => inboxPurge.stop(),
      stopRuntimeConfig: () => runtime.stop(),
      closeEvents: nothingToStop,
      closeDatabase: async () => {
        await recheck?.stop();
        await pool?.end();
      },
      stopTracing: () => tracing.stop(),
    },
    { logger, delayMs: config.shutdownDelayMs, exit: (code) => process.exit(code) },
  );
  registerShutdownSignals(shutdown);
  started();
}

start().catch((error: unknown) => {
  console.error("market-data failed to start:", error instanceof Error ? error.message : error);
  process.exit(1);
});
