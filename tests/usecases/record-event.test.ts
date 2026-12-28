import { describe, expect, it } from "vitest";
import { foldEvents } from "../../src/domain/projection.js";
import { RecordEvent } from "../../src/usecases/record-event.js";
import { createCore } from "../support/core.js";
import { ACME, GLOBEX, RAIN, SNOW, marketClosed, marketOpened, marketResolved, minute, projected, tradeExecuted } from "../support/fakes.js";

const events = [
  marketOpened(),
  tradeExecuted(1, 450_000),
  tradeExecuted(2, 520_000),
  marketClosed(),
  marketResolved({ outcome: "NO" }),
  marketOpened({ marketId: SNOW, startingPrice: 0.7 }),
  tradeExecuted(1, 710_000, { marketId: SNOW }),
];

/** Every point and summary of the tenant, as the queries show them. */
async function stateOf(core: ReturnType<typeof createCore>, tenantId = ACME) {
  const { queries } = (await core.tenant(tenantId)).direct;
  const range = { interval: "1m", to: minute(1000), limit: 100 } as const;
  const slices = await queries.priceSlices(new Map([RAIN, SNOW].map((id) => [id, minute(-60)])), range);
  return Promise.all([RAIN, SNOW].map(async (id) => ({ summary: await queries.findMarket(id), candles: slices.get(id)!.candles })));
}

describe("recording an event", () => {
  it("projects events in any order, with repeats, into the same result", async () => {
    const inOrder = createCore();
    await inOrder.receiveAll(events);
    const jumbled = createCore();
    await jumbled.receiveAll([...events].reverse());
    await jumbled.receiveAll(events);

    const expected = foldEvents(events.map(projected));
    const state = await stateOf(jumbled);
    expect(state).toEqual(await stateOf(inOrder));
    expect(state.map(({ summary }) => summary)).toEqual([expected.summaries.get(RAIN), expected.summaries.get(SNOW)]);
  });

  it("does not set a tenant up again for an event it has recorded before", async () => {
    const core = createCore();
    const trade = tradeExecuted(1, 450_000);
    // The tenant of a recorded event is gone only when the organization was removed; the inbox outlives it.
    const { eventId, eventType } = projected(trade);
    await core.store.direct.inbox.markProcessed({ consumer: "test", eventId, eventType, processedAt: minute(0) });

    expect(await core.receive(trade)).toBe("duplicate");
    expect(await core.store.findTenant(ACME)).toBeNull();
  });

  it("answers duplicate for a repeated delivery, also once the inbox forgot it", async () => {
    const core = createCore();
    const trade = tradeExecuted(1, 450_000);

    expect(await core.receive(trade)).toBe("applied");
    expect(await core.receive(trade)).toBe("duplicate");
    await core.store.direct.inbox.forgetBefore(minute(100_000));
    expect(await core.receive(trade)).toBe("duplicate");

    const [rain] = await stateOf(core);
    expect(rain?.summary?.tradeCount).toBe(1);
  });

  it("takes an event that only the inbox knows: its tenant was restored from before it", async () => {
    const core = createCore();
    await core.receive(marketOpened());
    const lost = tradeExecuted(1, 450_000);
    const { eventId, eventType } = projected(lost);
    await core.store.direct.inbox.markProcessed({ consumer: "test", eventId, eventType, processedAt: minute(0) });
    const told: unknown[] = [];
    const meter = { recorded: (...counted: unknown[]) => void told.push(counted) };
    const recording = new RecordEvent({ store: core.store, clock: core.clock, logger: core.logger, meter });
    const receive = (body: Record<string, unknown>) => recording.record({ consumer: "test", event: projected(body), body });

    expect(await receive(lost)).toBe("applied");
    const state = await stateOf(core);
    expect(state[0]?.summary).toMatchObject({ tradeCount: 1, lastTrade: { yesPriceMicro: 450_000 } });

    expect(await receive(lost)).toBe("duplicate");
    expect(await stateOf(core)).toEqual(state);
    expect(told).toEqual([["applied", 0], ["duplicate", null]]);
  });

  it("says unchanged for a second event about a trade it has", async () => {
    const core = createCore();
    await core.receive(tradeExecuted(1, 450_000));

    expect(await core.receive(tradeExecuted(1, 450_000))).toBe("unchanged");
    expect(core.logger.messages("error")).toEqual([]);
  });

  it.each([
    ["price", tradeExecuted(1, 900_000)],
    ["volume", tradeExecuted(1, 450_000, { costMicro: 1 })],
    ["time", tradeExecuted(1, 450_000, { executedAt: minute(500).toISOString() })],
  ])("asks for a person, once, when a trade has the number of another one with a different %s", async (_what, other) => {
    const core = createCore();
    await core.receive(tradeExecuted(1, 450_000));
    const state = await stateOf(core);

    expect(await core.receive(other)).toBe("unchanged");
    expect(await core.receive(other)).toBe("duplicate");

    expect(await stateOf(core)).toEqual(state);
    expect(core.logger.lines.filter(({ level }) => level === "error")).toMatchObject([{ fields: { eventId: other["id"], marketId: RAIN, needsPerson: true } }]);
  });

  it("keeps what it cannot project and asks for a person only for what it cannot read", async () => {
    const core = createCore();
    const other = { ...marketOpened(), type: "si.chance.markets.MarketCreated.v1" };
    const broken = tradeExecuted(1, 450_000, { costMicro: "ten" });

    expect(await core.receive(other)).toBe("not_projected");
    expect(core.logger.messages("error")).toEqual([]);
    expect(await core.receive(broken)).toBe("not_projected");
    expect(await core.receive(broken)).toBe("duplicate");
    expect(core.logger.lines.filter(({ level }) => level === "error")).toMatchObject([
      { fields: { eventId: broken["id"], needsPerson: true }, message: "An event this version cannot read was kept" },
    ]);

    const { eventLog, queries } = (await core.tenant(ACME)).direct;
    expect((await eventLog.readBetween(0, 100, 10)).map(({ body }) => body)).toEqual([other, broken]);
    expect(await queries.findMarket(RAIN)).toBeNull();
  });

  it("writes into the version being built as well as the active one", async () => {
    const core = createCore();
    await core.receive(marketOpened());
    const tenant = await core.tenant(ACME);
    const { record } = await tenant.transaction(({ versions }) => versions.startBuild(minute(0)));

    await core.receive(tradeExecuted(1, 450_000));

    expect(await tenant.direct.upkeep.countRows(1)).toEqual({ summaries: 1, points: 2 });
    expect(await tenant.direct.upkeep.countRows(record.version)).toEqual({ summaries: 1, points: 1 });
  });

  it("keeps nothing of an event whose projection failed", async () => {
    const core = createCore();
    const trade = tradeExecuted(1, 450_000, { costMicro: Number.MAX_SAFE_INTEGER });
    await core.receive(tradeExecuted(2, 450_000));

    await expect(core.receive(trade)).rejects.toThrow("exact integers");

    const { eventLog } = (await core.tenant(ACME)).direct;
    expect(await eventLog.readBetween(0, 100, 10)).toHaveLength(1);
    // The inbox entry went with it, so the next delivery is tried again rather than taken for a repeat.
    await expect(core.receive(trade)).rejects.toThrow("exact integers");
  });

  it("keeps each tenant's markets to itself", async () => {
    const core = createCore();
    await core.receive(marketOpened());
    await core.receive({ ...marketOpened({ marketId: SNOW }), tenantid: GLOBEX });

    const [rain, snow] = await stateOf(core, GLOBEX);
    expect(rain?.summary).toBeNull();
    expect(snow?.summary?.marketId).toBe(SNOW);
  });
});
