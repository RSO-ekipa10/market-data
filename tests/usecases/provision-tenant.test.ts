import { describe, expect, it } from "vitest";
import { createCore } from "../support/core.js";
import { ACME, marketOpened, tenantCreated } from "../support/fakes.js";

describe("provisioning a tenant", () => {
  it("registers the tenant once, however often its event arrives", async () => {
    const core = createCore();
    const created = tenantCreated();

    expect(await core.createTenant(created)).toBe("provisioned");
    expect(await core.createTenant(created)).toBe("duplicate");

    expect(await core.store.direct.tenants.listIds()).toEqual([ACME]);
  });

  it("leaves the data alone when a market event of the tenant arrived first", async () => {
    const core = createCore();
    await core.receive(marketOpened());

    expect(await core.createTenant(tenantCreated())).toBe("provisioned");

    const tenant = await core.tenant(ACME);
    expect(await tenant.direct.queries.listMarkets({ status: null, beforeId: null, limit: 10 })).toHaveLength(1);
  });

  it("forgets the event when the schema could not be made, so that another delivery tries again", async () => {
    const core = createCore();
    const created = tenantCreated();
    const failing = new Error("disk full");
    const transaction = core.store.transaction.bind(core.store);
    core.store.transaction = (work) =>
      transaction(async (data) => {
        await work(data);
        throw failing;
      });
    await expect(core.createTenant(created)).rejects.toBe(failing);

    core.store.transaction = transaction;
    expect(await core.createTenant(created)).toBe("provisioned");
  });
});
