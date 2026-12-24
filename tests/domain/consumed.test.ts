import { describe, expect, it } from "vitest";
import { MARKET_OPENED_TYPE, readMarketMessage } from "../../src/domain/consumed.js";
import { readTenantCreated, tenantSchemaName } from "../../src/domain/tenant.js";
import { addMicro, decimalPriceToMicro } from "../../src/domain/units.js";
import { ACME, GLOBEX, RAIN, marketClosed, marketOpened, marketResolved, minute, projected, tenantCreated, tradeExecuted } from "../support/fakes.js";

const trade = (data: Record<string, unknown> = {}) => tradeExecuted(3, 615_000, { costMicro: 2_500_000, ...data });

describe("readMarketMessage", () => {
  it("turns the four event types into exact changes, ignoring fields it does not know", () => {
    expect(projected(marketOpened({ question: "  Rain tomorrow?  ", startingPrice: 0.29, later: true }))).toMatchObject({
      marketId: RAIN,
      change: { kind: "opened", version: 1, at: minute(0), question: "Rain tomorrow?", closeTime: minute(2880), startingPriceMicro: 290_000 },
    });
    expect(projected(marketClosed()).change).toEqual({ kind: "closed", version: 2, at: minute(600) });
    expect(projected(marketResolved({ outcome: "NO" })).change).toEqual({ kind: "resolved", version: 3, at: minute(700), outcome: "NO" });
    expect(projected(marketResolved({ outcome: "INVALID" })).change).toMatchObject({ outcome: "INVALID" });
    expect(readMarketMessage(marketResolved({ outcome: "VOID" }))).toMatchObject({ disposition: "stored", reason: "data.outcome must be one of YES, NO, INVALID" });
    expect(projected(trade()).change).toEqual({ kind: "traded", sequence: 3, at: minute(3), yesPriceMicro: 615_000, volumeMicro: 2_500_000 });
  });

  it("reads a sale, published as the buy of the other side it amounts to, like any trade", () => {
    expect(projected(trade({ kind: "sale", side: "NO" })).change).toEqual(projected(trade()).change);
  });

  it("takes the tenant from the envelope, and only stores an event whose data names another", () => {
    expect(projected({ ...trade(), tenantid: ACME.toUpperCase() }).tenantId).toBe(ACME);
    expect(readMarketMessage(trade({ tenantId: GLOBEX }))).toMatchObject({ disposition: "stored", cause: "unreadable", tenantId: ACME });
  });

  it.each([
    ["a price above the range", { yesPriceMicro: 990_001 }],
    ["a fractional cost", { costMicro: 1.5 }],
    ["a cost beyond exact integers", { costMicro: 2 ** 53 }],
    ["sequence 0, which the starting price has", { tradeSequence: 0 }],
    ["a date without a time", { executedAt: "2026-11-01" }],
    ["a day February does not have", { executedAt: "2026-02-30T10:00:00Z" }],
    ["a 29 February outside a leap year", { executedAt: "2026-02-29T10:00:00+01:00" }],
    ["hour 24", { executedAt: "2026-11-01T24:00:00Z" }],
    ["month 13", { executedAt: "2026-13-01T10:00:00Z" }],
  ])("stores a trade with %s as unreadable, with its market", (_name, data) => {
    expect(readMarketMessage(trade(data))).toMatchObject({ disposition: "stored", cause: "unreadable", marketId: RAIN });
  });

  it.each([
    ["a NUL character in a field it reads", marketOpened({ question: "Rain\u0000?" })],
    ["half a surrogate pair in a field it does not read", marketClosed({ closedBy: "admin-\ud800" })],
    ["a NUL character in a key", marketClosed({ "a\u0000": 1 })],
    ["a NUL character in the envelope", { ...marketClosed(), correlationid: "\u0000" }],
    ["100 000 nested arrays", marketClosed({ extra: JSON.parse("[".repeat(100_000) + "]".repeat(100_000)) as unknown })],
  ])("does not keep a message with %s", (_name, message) => {
    expect(readMarketMessage(message)).toMatchObject({ disposition: "unattributable", eventId: (message as { id: string }).id });
  });

  it.each(["0000-01-01T00:00:00+01:00", "9999-12-31T23:00:00-05:00"])("stores a time whose year in UTC leaves 0000 to 9999: %s", (executedAt) => {
    expect(readMarketMessage(trade({ executedAt }))).toMatchObject({ disposition: "stored", cause: "unreadable" });
  });

  it("reads RFC 3339 times with offsets and lower-case letters", () => {
    expect(projected(trade({ executedAt: "2028-02-29t12:00:00.5+02:00" })).change.at.toISOString()).toBe("2028-02-29T10:00:00.500Z");
    expect(projected(trade({ executedAt: "2026-11-01t10:00:00z" })).change.at).toEqual(minute(0));
  });

  it("stores a starting price with three decimals and a question that is empty or too long", () => {
    for (const data of [{ startingPrice: 0.405 }, { startingPrice: 1 }, { question: "   " }, { question: "x".repeat(201) }]) {
      expect(readMarketMessage(marketOpened(data))).toMatchObject({ disposition: "stored", cause: "unreadable" });
    }
    // 200 emoji are 200 characters, though 400 UTF-16 units.
    expect(projected(marketOpened({ question: "\u{1F600}".repeat(200) })).change.kind).toBe("opened");
  });

  it("tells another event type of a stream from a later version of one it projects", () => {
    expect(readMarketMessage({ ...marketOpened(), type: "si.chance.markets.ShareLinkCreated.v1" })).toMatchObject({ disposition: "stored", cause: "other_type" });
    expect(readMarketMessage({ ...marketOpened(), type: MARKET_OPENED_TYPE.replace("v1", "v2") })).toMatchObject({ disposition: "stored", cause: "unreadable" });
  });

  it.each([
    ["not an object", "text"],
    ["not a CloudEvent 1.0", { ...marketClosed(), specversion: "0.3" }],
    ["without a UUID id", { ...marketClosed(), id: "1" }],
    ["without a tenant", { ...marketClosed(), tenantid: undefined }],
    ["without a type", { ...marketClosed(), type: "" }],
  ])("cannot attribute a message that is %s", (_name, body) => {
    expect(readMarketMessage(body).disposition).toBe("unattributable");
  });
});

describe("readTenantCreated", () => {
  it("reads the event and ignores what it does not act on", () => {
    const message: Record<string, unknown> = { ...tenantCreated(), tenantid: ACME.toUpperCase() };
    expect(readTenantCreated(message)).toMatchObject({ kind: "tenant_created", tenantId: ACME, eventId: message["id"] });
    expect(readTenantCreated({ ...message, type: "si.chance.tenants.TenantSuspended.v1" }).kind).toBe("ignored");
    expect(readTenantCreated(tenantCreated({ tenantId: GLOBEX })).kind).toBe("ignored");
  });
});

// Whatever valid JSON arrives, a reader has to answer: an exception would make the message come back for ever.
describe("hostile messages", () => {
  const HOSTILE = [
    "null", "true", "0", "-1", "1.5", "1e308", "-1e308", "1e400", "9007199254740993", '""', '" "', '"x"', '"__proto__"', '"constructor"', '"toString"',
    "[]", "[[1]]", "{}", '{"toString":1}', '{"valueOf":1,"toString":2}', '{"__proto__":{"a":1}}', '{"constructor":{"prototype":1}}', '{"length":1e9}',
    JSON.stringify("9".repeat(10_000)),
  ].map((text) => JSON.parse(text) as unknown);
  const PROTOTYPE_KEYS = JSON.parse('{"__proto__":{"specversion":"1.0"},"constructor":1,"toString":1,"hasOwnProperty":1}') as object;

  const messages = [marketOpened(), marketClosed(), marketResolved(), tradeExecuted(1, 500_000), tenantCreated()];

  function variants(message: Record<string, unknown>): unknown[] {
    const data = message["data"] as Record<string, unknown>;
    return HOSTILE.flatMap((value) => [
      ...Object.keys(message).map((key) => ({ ...message, [key]: value })),
      ...Object.keys(data).map((key) => ({ ...message, data: { ...data, [key]: value } })),
    ]);
  }

  it("never make a reader throw", () => {
    const bodies = [...HOSTILE, PROTOTYPE_KEYS, ...messages.flatMap(variants), ...messages.map((message) => ({ ...message, ...PROTOTYPE_KEYS }))];
    for (const body of bodies) {
      expect(["projected", "stored", "unattributable"]).toContain(readMarketMessage(body).disposition);
      expect(["tenant_created", "ignored"]).toContain(readTenantCreated(body).kind);
    }
  });
});

describe("names and amounts", () => {
  it("builds a schema name from a UUID only", () => {
    expect(tenantSchemaName(ACME.toUpperCase())).toBe(`tenant_${ACME.replaceAll("-", "")}`);
    for (const id of ['x"; DROP SCHEMA shared; --', `${ACME}"`, ""]) expect(() => tenantSchemaName(id)).toThrow("must be a UUID");
  });

  it("converts decimal prices exactly and refuses a sum that is no longer exact", () => {
    expect([0.01, 0.07, 0.57, 0.99].map((price) => decimalPriceToMicro(price))).toEqual([10_000, 70_000, 570_000, 990_000]);
    expect(() => decimalPriceToMicro(Number.NaN)).toThrow("two decimals");
    expect(() => addMicro(Number.MAX_SAFE_INTEGER, 1)).toThrow("exact integers");
  });
});
