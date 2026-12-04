import type { FastifyInstance } from "fastify";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  /** Resolves when what the service depends on answers; rejects otherwise. */
  ping(): Promise<void>;
  /** True from the moment the process got SIGTERM: readiness then answers 503 while requests in flight finish. */
  isDraining(): boolean;
}

/** Kubernetes probes. No token needed. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  // Probes run every few seconds: log only their problems.
  const options = { schema: schemas.health, logLevel: "warn" } as const;

  // Answers once the service listens.
  app.get("/health/startup", options, () => ({ status: "up" }));

  // Ready = ping answers, and the process is not shutting down: the load balancer must stop sending new requests before
  // the server closes (the drain delay of main.ts).
  app.get("/health/ready", options, async (request) => {
    if (checks.isDraining()) throw new HttpError(503, "shutting_down", "The service is shutting down");
    try {
      await checks.ping();
    } catch (error) {
      request.log.warn({ err: error }, "The ping failed");
      throw new HttpError(503, "not_ready", "The service is not ready");
    }
    return { status: "up" };
  });

  // Live = the process runs and the event loop answers. It checks no dependency (an outage must not restart the pod).
  app.get("/health/live", options, () => ({ status: "up" }));
}
