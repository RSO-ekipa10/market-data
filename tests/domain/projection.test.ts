import { describe, expect, it } from "vitest";
import type { ProjectionEvent } from "../../src/domain/consumed.js";
import { currentPriceYesMicro, emptySummary, foldEvents, isListed, updateSummary } from "../../src/domain/projection.js";
import { RAIN, SNOW, START, marketClosed, marketOpened, marketResolved, minute, projected, tradeExecuted } from "../support/fakes.js";

const opened = projected(marketOpened());
const closed = projected(marketClosed());
const resolved = projected(marketResolved());
const trade = (sequence: number, yesPriceMicro: number, costMicro = 1_000_000): ProjectionEvent =>
  projected(tradeExecuted(sequence, yesPriceMicro, { costMicro }));

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, index) => permutations(items.filter((_, i) => i !== index)).map((rest) => [item, ...rest]));
}

/** A repeatable shuffle (a linear congruential generator), so that a failure can be run again. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed;
  const keyed = items.map((item) => {
    state = (state * 48_271) % 2_147_483_647;
    return { item, key: state };
  });
  return keyed.sort((a, b) => a.key - b.key).map(({ item }) => item);
}

const summaryOf = (...events: ProjectionEvent[]) => foldEvents(events).summaries.get(RAIN)!;

describe("the projection", () => {
  it("follows a market from the starting price through trades to its resolution", () => {
    expect(summaryOf(opened)).toMatchObject({ version: 1, status: "open", tradeCount: 0, lastTrade: null });
    expect(currentPriceYesMicro(summaryOf(opened))).toBe(400_000);
    expect(currentPriceYesMicro(summaryOf(opened, trade(1, 520_000)))).toBe(520_000);
    expect(summaryOf(opened, closed)).toMatchObject({ version: 2, status: "closed", closedAt: minute(600) });
    expect(currentPriceYesMicro(summaryOf(opened, closed, resolved))).toBe(1_000_000);
    expect(currentPriceYesMicro(summaryOf(opened, closed, projected(marketResolved({ outcome: "NO" }))))).toBe(0);
    const cancelled = projected(marketResolved({ outcome: "INVALID" }));
    expect(currentPriceYesMicro(summaryOf(opened, closed, cancelled))).toBe(400_000);
    expect(currentPriceYesMicro(summaryOf(opened, trade(1, 450_000), closed, cancelled))).toBe(450_000);
    expect([...foldEvents([opened]).points.values()]).toEqual([{ marketId: RAIN, sequence: 0, at: START, yesPriceMicro: 400_000, volumeMicro: 0 }]);
  });

  it("ends the same for every order of the same events, repeats included", () => {
    const events = [opened, closed, resolved, trade(1, 450_000), trade(2, 520_000, 2_500_000), trade(2, 520_000, 2_500_000)];
    const expected = foldEvents(events);
    for (const order of permutations(events)) expect(foldEvents(order)).toEqual(expected);
    expect(expected.summaries.get(RAIN)).toMatchObject({
      version: 3,
      status: "resolved",
      resolution: { outcome: "YES", at: minute(700) },
      closedAt: minute(600),
      tradeCount: 2,
      lastTrade: { sequence: 2, yesPriceMicro: 520_000, at: minute(2) },
      volumeMicro: 3_500_000,
    });
    expect(expected.points.size).toBe(3);
  });

  it("ends the same for shuffled deliveries of two markets with many repeats", () => {
    const snow = [marketOpened, marketClosed].map((message) => projected(message({ marketId: SNOW })));
    const events = [opened, closed, resolved, ...snow, ...Array.from({ length: 20 }, (_, i) => trade(i + 1, 100_000 + i * 10_000))];
    const expected = foldEvents(events);
    for (let seed = 1; seed <= 200; seed += 1) {
      expect(foldEvents(shuffled([...events, ...events.filter((_, i) => i % 3 === seed % 3)], seed))).toEqual(expected);
    }
  });

  it("drops the outcome when a newer status replaces the resolution, in either order", () => {
    // markets does not reopen a resolved market; a summary with both would still break the database's constraints.
    const later = projected(marketClosed({ version: 4 }));
    for (const events of [[opened, resolved, later], [opened, later, resolved]]) {
      expect(summaryOf(...events)).toMatchObject({ status: "closed", version: 4, resolution: null });
    }
  });

  it("converges when events never arrive: a gap in the trades and a missing MarketClosed", () => {
    expect(summaryOf(opened, resolved, trade(4, 610_000))).toMatchObject({ status: "resolved", closedAt: null, tradeCount: 1, lastTrade: { sequence: 4 } });
  });

  it("does not list a market until its MarketOpened arrived", () => {
    expect(isListed(summaryOf(trade(1, 470_000)))).toBe(false);
    expect(isListed(summaryOf(closed))).toBe(false);
    expect(isListed(summaryOf(trade(1, 470_000), closed, opened))).toBe(true);
    expect(summaryOf(closed, opened).status).toBe("closed");
  });

  it("returns the same summary for an event that adds nothing, and refuses another market's", () => {
    const summary = summaryOf(opened, closed);
    expect(updateSummary(summary, opened, false)).toBe(summary);
    expect(updateSummary(summary, trade(1, 500_000), false)).toBe(summary);
    expect(() => updateSummary(emptySummary(SNOW), opened, true)).toThrow("met the summary of");
  });
});
