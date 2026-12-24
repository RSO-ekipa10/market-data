import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GLOBEX, RAIN, marketOpened, tenantCreated, tradeExecuted } from "../support/fakes.js";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { memberOf } from "../support/tokens.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness({ local: true });
});
afterAll(async () => {
  await h.close();
});

const post = (body: unknown, token?: string | null) => call(h, "POST", "/local/events", { body, ...(token !== undefined && { token }) });
const inGlobex = (event: Record<string, unknown>) => ({ ...event, tenantid: GLOBEX });

describe("POST /local/events", () => {
  it("does what the consumers would, so that the API serves the result", async () => {
    const globex = await h.identity.sign({ organization: memberOf(GLOBEX, "/trader") });
    const created = inGlobex({ ...tenantCreated(), data: { tenantId: GLOBEX } });
    expect((await post(created)).body).toEqual({ result: "provisioned" });
    expect((await post(created)).body).toEqual({ result: "duplicate" });

    const trade = inGlobex(tradeExecuted(1, 520_000));
    expect((await post(inGlobex(marketOpened()))).body).toEqual({ result: "applied" });
    expect((await post(trade)).body).toEqual({ result: "applied" });
    expect((await post(trade)).body).toEqual({ result: "duplicate" });

    const market = await call(h, "GET", `/v1/market-data/markets/${RAIN}`, { token: globex });
    expect(market.body).toMatchObject({ lastPriceYesMicro: 520_000, tradeCount: 1 });
  });

  it("keeps an event it does not project", async () => {
    const answer = await post({ ...marketOpened(), type: "si.chance.markets.MarketRenamed.v1" });
    expect(answer.body).toEqual({ result: "not_projected" });
  });

  it.each([
    ["a market event without a tenant", { ...marketOpened(), tenantid: undefined }],
    ["a TenantCreated that names two tenants", { ...tenantCreated(), data: { tenantId: GLOBEX } }],
  ])("says why it refuses %s", async (_, body) => {
    const answer = await post(body);
    expect(answer.status).toBe(400);
    expect(answer.body).toMatchObject({ code: "validation_failed", errors: [{ field: "event" }] });
  });

  it("needs a token, of anyone", async () => {
    expect((await post(marketOpened(), null)).status).toBe(401);
    const admin = await h.identity.sign({ organization: null, realmRoles: ["platform-admin"] });
    expect((await post(marketOpened(), admin)).status).toBe(200);
  });

  it("does not exist unless the application is built with it", async () => {
    const deployed = await createHarness();
    const answer = await call(deployed, "POST", "/local/events", { body: marketOpened() });
    await deployed.close();
    expect(answer.status).toBe(404);
  });
});
