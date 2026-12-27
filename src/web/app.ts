import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import type { GraphqlSettings } from "../usecases/ports/runtime.js";
import { authenticate } from "./auth.js";
import type { AuthOptions } from "./auth.js";
import { createBaseApp } from "./context.js";
import type { AppTracing } from "./context.js";
import type { IsUnavailable } from "./problems.js";
import { registerGraphqlEndpoint } from "./graphql/endpoint.js";
import { registerHealthRoutes, type HealthChecks } from "./routes/health.js";
import { registerLocalEventRoutes, type LocalEventUseCases } from "./routes/local-events.js";
import { registerMarketRoutes, type ReadUseCases } from "./routes/markets.js";

export interface WebDeps {
  logger: PinoLogger;
  health: HealthChecks;
  /** Whether an error is the database out of reach: a 503 then, not a 500. */
  isUnavailable: IsUnavailable;
  auth: AuthOptions;
  useCases: ReadUseCases;
  graphql: GraphqlSettings;
  /** Records the request metrics; without it none are recorded. */
  metrics?: { attach(app: FastifyInstance): void };
  /** Traces the requests; optional like the metrics. */
  tracing?: AppTracing;
  /** Told the code of every error in an answer of the GraphQL endpoint. */
  onGraphqlError?: (code: string) => void;
  /** Adds POST /local/events; only a local run without a broker passes it. */
  local?: LocalEventUseCases;
}

/** Request bodies above this many bytes are refused. */
const MAX_BODY_BYTES = 16_384;

/** Assembles the application without starting it; tests drive it through app.inject. */
export function buildApp({ logger, health, isUnavailable, auth, useCases, graphql, metrics, tracing, onGraphqlError = () => {}, local }: WebDeps): FastifyInstance {
  const app = createBaseApp({ bodyLimit: MAX_BODY_BYTES, logger, isUnavailable, tracing });
  metrics?.attach(app);
  registerHealthRoutes(app, health);
  const authenticateUser = authenticate(auth);
  registerMarketRoutes(app, useCases, authenticateUser);
  registerGraphqlEndpoint(app, useCases, authenticateUser, graphql, onGraphqlError, isUnavailable);
  if (local) registerLocalEventRoutes(app, local, authenticateUser);
  return app;
}
