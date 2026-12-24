import { describe, expect, it } from "vitest";
import { NotFound, TenantNotReady, Updating } from "../../src/usecases/errors.js";
import { GetMarket } from "../../src/usecases/get-market.js";
import { createCore } from "../support/core.js";
import { ACME, GLOBEX, RAIN, SNOW, marketOpened, tradeExecuted } from "../support/fakes.js";

async function rain() {
  const core = createCore();
  await core.receiveAll([marketOpened(), tradeExecuted(1, 450_000), tradeExecuted(3, 520_000)]);
  return { core, markets: new GetMarket(core.store) };
}

describe("reading a market", () => {
  it("answers with the summary of the market", async () => {
    const { markets } = await rain();

    expect(await markets.get({ tenantId: ACME, marketId: RAIN })).toMatchObject({
      status: "open",
      tradeCount: 2,
      lastTrade: { sequence: 3, yesPriceMicro: 520_000 },
    });
  });

  it("answers once it has the trade the caller waits for", async () => {
    const { core, markets } = await rain();
    const waiting = { tenantId: ACME, marketId: RAIN, afterSequence: 2 };

    await expect(markets.get(waiting)).rejects.toMatchObject({ constructor: Updating, extensions: { lastTradeSequence: 3 } });
    await core.receive(tradeExecuted(2, 480_000));
    expect((await markets.get(waiting)).tradeCount).toBe(3);
  });

  it("does not find a market before its MarketOpened, another tenant's, or what is no id", async () => {
    const { core, markets } = await rain();
    await core.receive(tradeExecuted(1, 450_000, { marketId: SNOW }));
    await core.receive({ ...marketOpened({ marketId: SNOW }), tenantid: GLOBEX });

    for (const marketId of [SNOW, "rain"]) {
      await expect(markets.get({ tenantId: ACME, marketId })).rejects.toThrow(NotFound);
    }
    // Missing comes first: there is nothing to wait for.
    await expect(markets.get({ tenantId: GLOBEX, marketId: RAIN, afterSequence: 9 })).rejects.toThrow(NotFound);
  });

  it("is not ready for a tenant it has not heard of", async () => {
    await expect(new GetMarket(createCore().store).get({ tenantId: ACME, marketId: RAIN })).rejects.toThrow(TenantNotReady);
  });
});
