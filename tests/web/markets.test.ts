import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACME, GLOBEX, RAIN, SNOW, marketClosed, marketOpened, marketResolved, minute, tenantCreated, tradeExecuted } from "../support/fakes.js";
import { call, createHarness } from "../support/harness.js";
import type { Answer, Harness } from "../support/harness.js";
import { memberOf } from "../support/tokens.js";

const LIST = "/v1/market-data/markets";
const NOBODY = "018f3c1e-7a00-7000-8000-000000000999";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
  await h.core.receiveAll([
    marketOpened(),
    tradeExecuted(1, 500_000),
    tradeExecuted(2, 550_000),
    // Older by id than none: SNOW is the newer market.
    marketOpened({ marketId: SNOW, question: "Will it snow?" }),
    marketClosed({ marketId: SNOW }),
    marketResolved({ marketId: SNOW, outcome: "NO" }),
  ]);
});
afterAll(async () => {
  await h.close();
});

const get = (url: string, token?: string) => call(h, "GET", url, { ...(token && { token }) });
const ids = (answer: Answer) => (answer.body?.["items"] as { marketId: string }[]).map((market) => market.marketId);

function expectInvalid(answer: Answer, field: string): void {
  expect(answer.status, JSON.stringify(answer.body)).toBe(400);
  expect(answer.body).toMatchObject({ code: "validation_failed", errors: [{ field }] });
}

describe("the market list", () => {
  it("shows the newest market first with its current price", async () => {
    const answer = await get(LIST);
    expect(answer.status).toBe(200);
    expect(answer.headers["cache-control"]).toBe("private, no-store");
    expect(answer.body?.["nextCursor"]).toBeNull();
    expect(ids(answer)).toEqual([SNOW, RAIN]);
    const [snow, rain] = answer.body?.["items"] as Record<string, unknown>[];
    expect(snow).toMatchObject({ status: "resolved", outcome: "NO", currentPriceYesMicro: 0, lastPriceYesMicro: null, lastTradeSequence: 0, lastTradeAt: null });
    expect(snow).toMatchObject({ closedAt: minute(600).toISOString(), resolvedAt: minute(700).toISOString(), version: 3 });
    expect(rain).toEqual({
      marketId: RAIN,
      question: "Will it rain at the picnic?",
      status: "open",
      closeTime: minute(2880).toISOString(),
      openedAt: minute(0).toISOString(),
      closedAt: null,
      resolvedAt: null,
      outcome: null,
      startingPriceYesMicro: 400_000,
      lastPriceYesMicro: 550_000,
      currentPriceYesMicro: 550_000,
      volumeMicro: 20_000_000,
      tradeCount: 2,
      lastTradeSequence: 2,
      lastTradeAt: minute(2).toISOString(),
      version: 1,
    });
  });

  it("pages with the cursor and narrows by status", async () => {
    const first = await get(`${LIST}?limit=1`);
    expect(ids(first)).toEqual([SNOW]);
    const second = await get(`${LIST}?limit=1&cursor=${String(first.body?.["nextCursor"])}`);
    expect(ids(second)).toEqual([RAIN]);
    expect(second.body?.["nextCursor"]).toBeNull();
    expect(ids(await get(`${LIST}?status=open`))).toEqual([RAIN]);
  });

  it("answers for the named markets in their order and leaves out unknown ones", async () => {
    expect(ids(await get(`${LIST}?ids=${RAIN},${NOBODY},${SNOW}`))).toEqual([RAIN, SNOW]);
  });

  it.each([
    ["limit=0", "limit"],
    ["limit=101", "limit"],
    ["status=paused", "status"],
    ["sort=price", "sort"],
    ["cursor=nonsense", "cursor"],
    ["ids=abc", "ids"],
    [`ids=${RAIN},`, "ids"],
    [`ids=${RAIN}&limit=5`, "ids"],
  ])("answers 400 for %s", async (query, field) => {
    expectInvalid(await get(`${LIST}?${query}`), field);
  });

  it("shows a tenant only its own markets", async () => {
    const globex = await h.identity.sign({ organization: memberOf(GLOBEX, "/trader") });
    const early = await get(LIST, globex);
    expect(early.status).toBe(503);
    expect(early.headers["retry-after"]).toBe("5");
    expect(early.body).toMatchObject({ code: "tenant_not_ready" });

    await h.core.createTenant({ ...tenantCreated(), tenantid: GLOBEX, data: { tenantId: GLOBEX } });
    expect(ids(await get(LIST, globex))).toEqual([]);
    expect((await get(`${LIST}/${RAIN}`, globex)).status).toBe(404);
  });
});

describe("one market", () => {
  it("answers the market, whatever the case of the id", async () => {
    const answer = await get(`${LIST}/${RAIN.toUpperCase()}`);
    expect(answer.body).toMatchObject({ marketId: RAIN, tradeCount: 2 });
  });

  it("answers 404 for a market it does not have", async () => {
    const answer = await get(`${LIST}/${NOBODY}`);
    expect(answer.status).toBe(404);
    expect(answer.body).toMatchObject({ code: "not_found", instance: `${LIST}/${NOBODY}` });
  });

  it("answers 409 until the named trade is included", async () => {
    expect((await get(`${LIST}/${RAIN}?afterSequence=2`)).status).toBe(200);
    const early = await get(`${LIST}/${RAIN}?afterSequence=3`);
    expect(early.status).toBe(409);
    expect(early.body).toMatchObject({ code: "updating", lastTradeSequence: 2 });
  });

  it.each([
    ["not-a-uuid", "marketId"],
    [`${RAIN}?afterSequence=0`, "afterSequence"],
    [`${RAIN}?interval=1h`, "interval"],
  ])("answers 400 for %s", async (path, field) => {
    expectInvalid(await get(`${LIST}/${path}`), field);
  });
});

describe("the price history", () => {
  const history = (query = "") => get(`${LIST}/${RAIN}/history${query}`);

  it("answers buckets from the opening to now, in hours unless told otherwise", async () => {
    const answer = await history();
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      marketId: RAIN,
      interval: "1h",
      from: minute(0).toISOString(),
      to: minute(1000).toISOString(),
      previousCloseYesMicro: null,
      buckets: [
        {
          start: minute(0).toISOString(),
          openYesMicro: 400_000,
          highYesMicro: 550_000,
          lowYesMicro: 400_000,
          closeYesMicro: 550_000,
          volumeMicro: 20_000_000,
          trades: 2,
        },
      ],
      nextCursor: null,
    });
  });

  it("continues a page with the cursor and the close before it", async () => {
    const query = `?interval=1m&limit=2&from=${minute(0).toISOString()}&to=${minute(10).toISOString()}`;
    const first = await history(query);
    expect(first.body?.["buckets"]).toHaveLength(2);
    const next = await history(`?interval=1m&limit=2&cursor=${String(first.body?.["nextCursor"])}`);
    expect(next.body).toMatchObject({ previousCloseYesMicro: 500_000, to: minute(10).toISOString(), nextCursor: null });
    expect(next.body?.["buckets"]).toMatchObject([{ start: minute(2).toISOString(), closeYesMicro: 550_000 }]);
  });

  it("refuses a range that is too long and says how long it may be", async () => {
    h.rules.maxBuckets = 10;
    const answer = await history(`?interval=1m&from=${minute(0).toISOString()}&to=${minute(11).toISOString()}`);
    h.rules.maxBuckets = 1000;
    expectInvalid(answer, "from");
    expect(answer.body).toMatchObject({ maxPoints: 10 });
  });

  it.each([
    ["interval=2h", "interval"],
    ["from=yesterday", "from"],
    ["to=2026-11-01T23:59:60Z", "to"],
    ["to=9999-12-31T23:59:59-23:59", "to"],
    ["to=0000-01-01T00:00:00Z", "to"],
    ["from=0000-01-01T00:00:00%2B01:00", "from"],
    ["limit=501", "limit"],
    ["cursor=nonsense", "cursor"],
  ])("answers 400 for %s", async (query, field) => {
    expectInvalid(await history(`?${query}`), field);
  });

  it("pauses while the history is switched off, and the list goes on", async () => {
    h.rules.enabled = false;
    const paused = await history();
    const list = await get(LIST);
    h.rules.enabled = true;
    expect(paused.status).toBe(503);
    expect(paused.body).toMatchObject({ code: "history_paused" });
    expect(paused.headers["retry-after"]).toBe("30");
    expect(list.status).toBe(200);
  });
});

describe("the tenant", () => {
  it("is the token's, whatever the request says", async () => {
    const answer = await call(h, "GET", `${LIST}?tenantId=${ACME}`);
    expectInvalid(answer, "tenantId");
  });
});
