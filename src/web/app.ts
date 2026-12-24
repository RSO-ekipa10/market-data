import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { authenticate } from "./auth.js";
import type { AuthOptions } from "./auth.js";
import { createBaseApp } from "./context.js";
import { registerHealthRoutes, type HealthChecks } from "./routes/health.js";
import { registerLocalEventRoutes, type LocalEventUseCases } from "./routes/local-events.js";
import { registerMarketRoutes, type ReadUseCases } from "./routes/markets.js";

export interface WebDeps {
  logger: PinoLogger;
  health: HealthChecks;
  auth: AuthOptions;
  useCases: ReadUseCases;
  /** Adds POST /local/events; only a local run without a broker passes it. */
  local?: LocalEventUseCases;
}

/** Request bodies above this many bytes are refused. */
const MAX_BODY_BYTES = 16_384;

/** Assembles the application without starting it; tests drive it through app.inject. */
export function buildApp({ logger, health, auth, useCases, local }: WebDeps): FastifyInstance {
  const app = createBaseApp({ bodyLimit: MAX_BODY_BYTES, logger });
  registerHealthRoutes(app, health);
  const authenticateUser = authenticate(auth);
  registerMarketRoutes(app, useCases, authenticateUser);
  if (local) registerLocalEventRoutes(app, local, authenticateUser);
  return app;
}
