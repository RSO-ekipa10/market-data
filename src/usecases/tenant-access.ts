import { TenantNotReady } from "./errors.js";
import type { Store, TenantStore } from "./ports/store.js";

/** For requests: unlike the consumers, they never create a tenant. */
export async function requireTenant(store: Store, tenantId: string): Promise<TenantStore> {
  const tenant = await store.findTenant(tenantId);
  if (tenant === null) throw new TenantNotReady();
  return tenant;
}
