import { isUuid, openEnvelope } from "./envelope.js";
import type { BrokenEnvelope, Envelope } from "./envelope.js";
import { DomainError } from "./errors.js";

export const TENANT_CREATED_TYPE = "si.chance.tenants.TenantCreated.v1";

/**
 * The database schema of a tenant, named the same way in every service. It goes into SQL text, so anything but a UUID
 * is refused.
 */
export function tenantSchemaName(tenantId: string): string {
  if (!isUuid(tenantId)) throw new DomainError("invalid_tenant_id", "tenantId must be a UUID", "tenantId");
  return `tenant_${tenantId.toLowerCase().replaceAll("-", "")}`;
}

/** TenantCreated is the only event of the tenants stream that matters here; everything else is just acknowledged. */
export type TenantMessage = ({ kind: "tenant_created" } & Envelope) | ({ kind: "ignored" } & BrokenEnvelope);

export function readTenantCreated(body: unknown): TenantMessage {
  const opened = openEnvelope(body);
  if ("reason" in opened) return { kind: "ignored", ...opened };
  const { envelope, tenantConflict } = opened;
  const ignored = (reason: string): TenantMessage => ({ kind: "ignored", reason, eventId: envelope.eventId });
  if (envelope.eventType !== TENANT_CREATED_TYPE) return ignored("Not a TenantCreated event");
  if (tenantConflict) return ignored("data.tenantId differs from the tenantid attribute");
  return { kind: "tenant_created", ...envelope };
}
