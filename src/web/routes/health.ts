import type { FastifyInstance } from "fastify";
import { HttpError } from "../problems.js";
import { schemas } from "../schemas.js";

export interface HealthChecks {
  /** Resolves while the service's dependencies respond; rejects when one does not. */
  ping(): Promise<void>;
  /** True once the process received SIGTERM: readiness then reports 503 while requests in flight complete. */
  isDraining(): boolean;
  /** The event consumers that are still at their first attempt. */
  untriedConsumers(): string[];
  /** The event consumers that the broker has refused since the start (see JetStreamConsumer). */
  refusedConsumers(): string[];
}

const UP = { status: "up" } as const;

/** Kubernetes probes; no token required. */
export function registerHealthRoutes(app: FastifyInstance, checks: HealthChecks): void {
  // Probes fire every few seconds, so only their warnings and errors are logged.
  const probe = { schema: schemas.health, logLevel: "warn" } as const;

  app.get("/health/startup", probe, () => UP);

  // Liveness looks at nothing but the process: a dependency outage must not get the pod restarted.
  app.get("/health/live", probe, () => UP);

  // Not ready while draining, so the load balancer drops the pod before the server closes (the drain delay in
  // shutdown.ts), and not ready while the ping fails or a consumer's first attempt has not ended. A broker that is away
  // changes nothing after that attempt, one that refuses this version's consumers does: such a version would answer with data that never changes, so its release has to fail.
  app.get("/health/ready", probe, async (request) => {
    if (checks.isDraining()) throw new HttpError(503, "shutting_down", "The service is shutting down");
    const untried = checks.untriedConsumers();
    if (untried.length > 0) throw new HttpError(503, "not_ready", `The consumers ${untried.join(", ")} have not been tried yet`);
    const refused = checks.refusedConsumers();
    if (refused.length > 0) throw new HttpError(503, "not_ready", `The broker refuses the consumers ${refused.join(", ")}`);
    // try/catch rather than .catch(): a ping that throws before returning a promise is a 503 too, not a 500.
    try {
      await checks.ping();
    } catch (error) {
      request.log.warn({ err: error }, "The ping failed");
      throw new HttpError(503, "not_ready", "The service is not ready");
    }
    return UP;
  });
}
