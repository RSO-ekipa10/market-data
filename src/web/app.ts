import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { createBaseApp } from "./context.js";
import { registerHealthRoutes, type HealthChecks } from "./routes/health.js";

export interface WebDeps {
  logger: PinoLogger;
  health: HealthChecks;
}

/** Request bodies above this many bytes are refused. */
const MAX_BODY_BYTES = 16_384;

/** Assembles the application without starting it; tests drive it through app.inject. */
export function buildApp({ logger, health }: WebDeps): FastifyInstance {
  const app = createBaseApp({ bodyLimit: MAX_BODY_BYTES, logger });
  registerHealthRoutes(app, health);
  return app;
}
