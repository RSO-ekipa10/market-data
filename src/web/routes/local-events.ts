import type { FastifyInstance } from "fastify";
import { readMarketMessage } from "../../domain/consumed.js";
import { TENANT_CREATED_TYPE, readTenantCreated } from "../../domain/tenant.js";
import { ValidationFailed } from "../../usecases/errors.js";
import type { ProvisionTenant } from "../../usecases/provision-tenant.js";
import type { RecordEvent } from "../../usecases/record-event.js";
import type { RequestHook } from "../auth.js";
import { schemas } from "../schemas.js";

export interface LocalEventUseCases {
  provisionTenant: Pick<ProvisionTenant, "provision">;
  recordEvent: Pick<RecordEvent, "record">;
}

/** The inbox name of what arrives here. */
const CONSUMER = "local";

const refused = (reason: string): ValidationFailed => new ValidationFailed("event", `The event is not accepted: ${reason}`);

/**
 * For a local run without a broker, where nothing is consumed: POST /local/events takes one CloudEvent and does with it
 * what the consumer of its stream would. It is outside /v1 and in no contract, since no deployment has it. Any valid
 * token may call it: the tenant comes from the event.
 */
export function registerLocalEventRoutes(app: FastifyInstance, useCases: LocalEventUseCases, authenticate: RequestHook): void {
  app.post<{ Body: Record<string, unknown> }>("/local/events", { schema: schemas.localEvent, onRequest: authenticate }, async ({ body }) => {
    if (body["type"] === TENANT_CREATED_TYPE) {
      const event = readTenantCreated(body);
      if (event.kind === "ignored") throw refused(event.reason);
      return { result: await useCases.provisionTenant.provision(event, CONSUMER) };
    }
    const event = readMarketMessage(body);
    if (event.disposition === "unattributable") throw refused(event.reason);
    return { result: await useCases.recordEvent.record({ consumer: CONSUMER, event, body }) };
  });
}
