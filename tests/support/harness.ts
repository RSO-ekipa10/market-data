import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import { DEFAULT_GRAPHQL_LIMITS } from "../../src/config.js";
import { createMarketDataMetrics } from "../../src/adapters/metrics/market-data-metrics.js";
import { createMetrics } from "../../src/adapters/metrics/metrics.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { createLogger } from "../../src/logger.js";
import { GetHistory } from "../../src/usecases/get-history.js";
import { GetMarket } from "../../src/usecases/get-market.js";
import { ListMarkets } from "../../src/usecases/list-markets.js";
import type { GraphqlSettings, HistoryRules } from "../../src/usecases/ports/runtime.js";
import { buildApp } from "../../src/web/app.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import type { AuthOptions } from "../../src/web/auth.js";
import type { AppTracing } from "../../src/web/context.js";
import { ERROR_CODES } from "../../src/web/graphql/errors.js";
import { createCore } from "./core.js";
import { tenantCreated } from "./fakes.js";
import { createIdentity } from "./tokens.js";

/**
 * The application over a memory store that holds the tenant ACME, with an in-memory log, health checks that a test can
 * flip and tokens signed by a key of the run.
 */
export async function createHarness(options: { getKey?: AuthOptions["getKey"]; local?: boolean; graphql?: Partial<GraphqlSettings>; logLevel?: string; tracing?: AppTracing } = {}) {
  const core = createCore();
  await core.createTenant(tenantCreated());
  const identity = await createIdentity();
  const traderToken = await identity.sign();
  const rules: HistoryRules = { maxBuckets: 1000, enabled: true };
  const logLines: string[] = [];
  const logSink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString("utf8"));
      done();
    },
  });

  const metrics = createMetrics({ tenantOf: tenantOfRequest, version: "test" });
  const marketData = createMarketDataMetrics(metrics.registry, ERROR_CODES);
  const state: { draining: boolean; pingError: Error | null; refused: string[]; untried: string[] } = { draining: false, pingError: null, refused: [], untried: [] };
  const app = buildApp({
    logger: createLogger(options.logLevel ?? "info", logSink),
    metrics,
    tracing: options.tracing,
    onGraphqlError: marketData.graphqlError,
    health: {
      ping: () => (state.pingError ? Promise.reject(state.pingError) : Promise.resolve()),
      isDraining: () => state.draining,
      untriedConsumers: () => state.untried,
      refusedConsumers: () => state.refused,
    },
    isUnavailable: databaseUnavailable,
    auth: { ...identity.auth, ...(options.getKey && { getKey: options.getKey }) },
    graphql: { introspection: false, ...DEFAULT_GRAPHQL_LIMITS, ...options.graphql },
    ...(options.local && { local: { provisionTenant: core.provisioning, recordEvent: core.recording } }),
    useCases: {
      listMarkets: new ListMarkets(core.store),
      getMarket: new GetMarket(core.store),
      getHistory: new GetHistory({ store: core.store, clock: core.clock, rules: () => ({ ...rules }) }),
    },
  });
  await app.ready();

  return {
    app,
    registry: metrics.registry,
    logLines,
    core,
    identity,
    traderToken,
    /** Changes what may change about the history while the service runs. */
    rules,
    /** Makes the ping reject with this error from now on; null repairs it. */
    failPing: (error: Error | null): void => {
      state.pingError = error;
    },
    /** Acts as if these consumers were still at their first attempt. */
    holdConsumers: (names: string[]): void => {
      state.untried = names;
    },
    /** Acts as if the broker refused these consumers. */
    refuseConsumers: (names: string[]): void => {
      state.refused = names;
    },
    /** Acts as if SIGTERM arrived and the drain delay is running (false: back to normal). */
    setDraining: (value: boolean): void => {
      state.draining = value;
    },
    close: (): Promise<void> => app.close(),
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export interface CallOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** The bearer token; a trader of ACME unless given, none when null. */
  token?: string | null;
}

export interface Answer {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Record<string, any> | null;
}

/** Sends one request through the application, the way a client would. */
export async function call(h: Harness, method: "GET" | "POST", url: string, { body, headers, token = h.traderToken }: CallOptions = {}): Promise<Answer> {
  const response = await h.app.inject({
    method,
    url,
    headers: { ...(token !== null && { authorization: `Bearer ${token}` }), ...headers },
    ...(body !== undefined && { payload: body as object }),
  });
  const text = response.body;
  return {
    status: response.statusCode,
    headers: response.headers,
    body: text ? (JSON.parse(text) as Record<string, any>) : null,
  };
}
