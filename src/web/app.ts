import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { createBaseApp } from "./context.js";
import { registerHealthRoutes } from "./routes/health.js";
import type { HealthChecks } from "./routes/health.js";

export interface WebDeps {
  logger: PinoLogger;
  health: HealthChecks;
}

/** The largest request body the service accepts. */
const BODY_LIMIT = 16 * 1024;

/** The application, not started: tests call it with app.inject. */
export function buildApp(deps: WebDeps): FastifyInstance {
  const app = createBaseApp({ logger: deps.logger, bodyLimit: BODY_LIMIT });
  registerHealthRoutes(app, deps.health);
  return app;
}
