import { describe, expect, it } from "vitest";
import { TenantNotReady, ValidationFailed } from "../../src/usecases/errors.js";
import { ListMarkets } from "../../src/usecases/list-markets.js";
import type { ListMarketsInput } from "../../src/usecases/list-markets.js";
import { createCore } from "../support/core.js";
import { ACME, GLOBEX, marketClosed, marketOpened, tradeExecuted } from "../support/fakes.js";

const id = (n: number): string => `018f3c1e-7a00-7000-8000-00000000020${n}`;

/** Three listed markets, the second closed, and one that is known from a trade only. */
async function listing() {
  const core = createCore();
  await core.receiveAll([
    marketOpened({ marketId: id(1) }),
    marketOpened({ marketId: id(2) }),
    marketClosed({ marketId: id(2) }),
    marketOpened({ marketId: id(3) }),
    tradeExecuted(1, 450_000, { marketId: id(4) }),
  ]);
  const markets = new ListMarkets(core.store);
  return async (input: Omit<ListMarketsInput, "tenantId"> = {}) => {
    const page = await markets.list({ tenantId: ACME, ...input });
    return { ids: page.items.map((market) => market.marketId), nextCursor: page.nextCursor };
  };
}

describe("listing markets", () => {
  it("pages through the listed markets, newest first", async () => {
    const list = await listing();

    const first = await list({ limit: 2 });
    expect(first.ids).toEqual([id(3), id(2)]);
    expect(await list({ limit: 2, cursor: first.nextCursor! })).toEqual({ ids: [id(1)], nextCursor: null });
    expect((await list({ limit: 3 })).nextCursor).toBeNull();
  });

  it("filters by status", async () => {
    const list = await listing();

    expect((await list({ status: "closed" })).ids).toEqual([id(2)]);
    expect((await list({ status: "resolved" })).ids).toEqual([]);
  });

  it("answers the named markets in the order asked, once each, leaving out what cannot be shown", async () => {
    const list = await listing();

    const answer = await list({ ids: [id(1), id(4), id(9), id(3).toUpperCase(), id(1)] });

    expect(answer).toEqual({ ids: [id(1), id(3)], nextCursor: null });
  });

  it.each<[string, Omit<ListMarketsInput, "tenantId">]>([
    ["limit", { limit: 0 }],
    ["limit", { limit: 101 }],
    ["cursor", { cursor: "bm90IGpzb24" }],
    ["cursor", { cursor: Buffer.from('"not-an-id"').toString("base64url") }],
    ["ids", { ids: [] }],
    ["ids", { ids: ["rain"] }],
    ["ids", { ids: Array.from({ length: 101 }, (_, n) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`) }],
    ["ids", { ids: [id(1)], limit: 5 }],
    ["ids", { ids: [id(1)], status: "open" }],
  ])("refuses a bad %s", async (field, input) => {
    const list = await listing();

    await expect(list(input)).rejects.toMatchObject({ constructor: ValidationFailed, fields: [{ field }] });
  });

  it("is not ready for a tenant it has not heard of", async () => {
    await expect(new ListMarkets(createCore().store).list({ tenantId: GLOBEX })).rejects.toThrow(TenantNotReady);
  });
});
