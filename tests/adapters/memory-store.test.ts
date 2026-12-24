import { describe, expect, it } from "vitest";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { describeStore } from "../support/store-contract.js";

const store = new MemoryStore();

describe("the memory store", () => {
  describeStore(() => store);

  it("registers an unknown tenant on first use, only when told to", async () => {
    const id = "018f3c1e-7a00-7000-8000-0000000000cc";
    const lines: object[] = [];
    const logger = { info: (fields: object) => void lines.push(fields), warn: () => undefined, error: () => undefined };
    const local = new MemoryStore({ autoProvision: true, logger });
    expect((await local.findTenant(id.toUpperCase()))?.tenantId).toBe(id);
    await local.findTenant(id);
    expect(lines).toEqual([{ tenantId: id }]);
    expect(await new MemoryStore().findTenant(id)).toBeNull();
  });
});
