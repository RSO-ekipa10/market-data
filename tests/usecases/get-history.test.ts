import { describe, expect, it } from "vitest";
import { HistoryPaused, ValidationFailed } from "../../src/usecases/errors.js";
import { GetHistory } from "../../src/usecases/get-history.js";
import type { HistoryInput } from "../../src/usecases/get-history.js";
import type { HistoryRules } from "../../src/usecases/ports/runtime.js";
import { createCore } from "../support/core.js";
import { ACME, RAIN, marketOpened, minute, tradeExecuted } from "../support/fakes.js";

/** A market opened at minute 0 with trades in the minutes 1, 2 and 5; it is minute 10. */
async function history(rules: Partial<HistoryRules> = {}) {
  const core = createCore();
  await core.receiveAll([marketOpened(), tradeExecuted(1, 450_000), tradeExecuted(2, 520_000), tradeExecuted(5, 480_000)]);
  let now = minute(10);
  const useCase = new GetHistory({ store: core.store, clock: { now: () => now }, rules: () => ({ maxBuckets: 1000, enabled: true, ...rules }) });
  return {
    get: (input: Partial<HistoryInput> = {}) => useCase.get({ tenantId: ACME, marketId: RAIN, interval: "1m", ...input }),
    wait: (minutes: number) => (now = minute(10 + minutes)),
  };
}

const starts = (candles: readonly { start: Date }[]) => candles.map((candle) => candle.start);

describe("reading the price history", () => {
  it("starts where the market opened and ends now", async () => {
    const { get } = await history();

    const page = await get();

    expect(page).toMatchObject({ from: minute(0), to: minute(10), previousCloseYesMicro: null, nextCursor: null });
    expect(starts(page.candles)).toEqual([minute(0), minute(1), minute(2), minute(5)]);
  });

  it("keeps the range of the first page on later ones, though time passes", async () => {
    const { get, wait } = await history();

    const first = await get({ limit: 3 });
    wait(60);
    const second = await get({ limit: 3, cursor: first.nextCursor! });

    expect(second).toMatchObject({ from: minute(0), to: minute(10), previousCloseYesMicro: 520_000, nextCursor: null });
    expect(starts(second.candles)).toEqual([minute(5)]);
    expect((await get({ cursor: first.nextCursor!, from: minute(0), to: minute(10) })).candles).toEqual(second.candles);
  });

  it("carries the last price into a range that begins later", async () => {
    const { get } = await history();

    const page = await get({ from: minute(3), to: minute(6) });

    expect(page.previousCloseYesMicro).toBe(520_000);
    expect(starts(page.candles)).toEqual([minute(5)]);
  });

  it("refuses a range wider than the rules allow, and says how wide it may be", async () => {
    const { get } = await history({ maxBuckets: 5 });

    await expect(get({ from: minute(0) })).rejects.toMatchObject({ constructor: ValidationFailed, extensions: { maxPoints: 5 } });
  });

  it.each<[string, Partial<HistoryInput>]>([
    ["another interval", { interval: "5m" }],
    ["another from", { from: minute(1) }],
    ["another to", { to: minute(9) }],
  ])("refuses a cursor sent with %s", async (_what, change) => {
    const { get } = await history();
    const { nextCursor } = await get({ limit: 1 });

    await expect(get({ ...change, cursor: nextCursor! })).rejects.toMatchObject({ fields: [{ field: "cursor" }] });
  });

  const at = (minutes: number): number => minute(minutes).getTime();
  it.each([
    "not a cursor",
    { interval: "1m" },
    ["1m", at(0), at(10)],
    ["1m", at(0), at(10), at(10)],
    ["1m", at(5), at(10), at(0)],
    ["1m", -8e15, at(10), at(0)],
    ["1m", at(0), 8e15, at(0)],
    ["1m", at(0), at(10), "0"],
    ["1m", at(0), at(10_002), at(0)],
  ])("refuses the made-up cursor %j", async (value) => {
    const { get } = await history();

    await expect(get({ cursor: Buffer.from(JSON.stringify(value)).toString("base64url") })).rejects.toMatchObject({ fields: [{ field: "cursor" }] });
  });

  it("answers nothing while it is paused", async () => {
    const { get } = await history({ enabled: false });

    await expect(get()).rejects.toThrow(HistoryPaused);
  });
});
