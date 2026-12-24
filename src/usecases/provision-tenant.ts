import type { Envelope } from "../domain/envelope.js";
import type { Clock, Logger } from "./ports/runtime.js";
import type { Store } from "./ports/store.js";

export type ProvisionResult = "provisioned" | "duplicate";

/**
 * Gives the tenant of a TenantCreated event its schema, in the transaction that marks the event as processed. The
 * schema may exist already, when the tenant's first market event arrived before this one.
 */
export class ProvisionTenant {
  constructor(private readonly deps: { store: Store; clock: Clock; logger: Logger }) {}

  async provision(event: Envelope, consumer: string): Promise<ProvisionResult> {
    const { store, clock, logger } = this.deps;
    const { eventId, eventType, tenantId, correlationId } = event;
    const now = clock.now();
    const result = await store.transaction(async ({ inbox, tenants }): Promise<ProvisionResult> => {
      if (!(await inbox.markProcessed({ consumer, eventId, eventType, processedAt: now }))) return "duplicate";
      await tenants.provision(tenantId, now);
      return "provisioned";
    });
    logger.info({ tenantId, eventId, correlationId, result }, "TenantCreated handled");
    return result;
  }
}
