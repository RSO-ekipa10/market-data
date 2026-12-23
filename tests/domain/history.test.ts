import { describe, expect, it } from "vitest";
import { bucketStart, historyWindow, toCandles } from "../../src/domain/history.js";
import type { PricePoint } from "../../src/domain/projection.js";
import { RAIN, START, minute } from "../support/fakes.js";

const point = (sequence: number, minutes: number, yesPriceMicro: number, volumeMicro = 1_000_000): PricePoint => ({
  marketId: RAIN,
  sequence,
  at: minute(minutes),
  yesPriceMicro,
  volumeMicro,
});

describe("toCandles", () => {
  it("takes open and close by trade sequence, and returns only buckets with points, oldest first", () => {
    const points = [point(3, 130, 450_000), point(2, 20, 700_000, 3_000_000), point(0, 0, 400_000, 0), point(1, 10, 300_000, 2_000_000)];
    expect(toCandles(points, "1h")).toEqual([
      { start: START, openYesMicro: 400_000, highYesMicro: 700_000, lowYesMicro: 300_000, closeYesMicro: 700_000, volumeMicro: 5_000_000, trades: 2 },
      { start: minute(120), openYesMicro: 450_000, highYesMicro: 450_000, lowYesMicro: 450_000, closeYesMicro: 450_000, volumeMicro: 1_000_000, trades: 1 },
    ]);
  });

  it("aligns every interval to the epoch in UTC", () => {
    const time = new Date("2026-11-01T11:47:31.500Z");
    expect(bucketStart(time, "15m").toISOString()).toBe("2026-11-01T11:45:00.000Z");
    expect(bucketStart(time, "4h").toISOString()).toBe("2026-11-01T08:00:00.000Z");
    expect(bucketStart(time, "1d").toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });
});

describe("historyWindow", () => {
  const query = { openedAt: START, now: minute(600), maxBuckets: 10 };

  it("starts at the market's opening by default, and keeps to the newest buckets of a longer life", () => {
    expect(historyWindow(query)).toEqual({ interval: "1h", from: START, to: minute(600), bucketCount: 10 });
    expect(historyWindow({ ...query, now: minute(1230) })).toMatchObject({ from: minute(660), bucketCount: 10 });
    expect(historyWindow({ ...query, to: minute(-30) })).toMatchObject({ from: minute(-60), to: minute(-30), bucketCount: 1 });
  });

  it("accepts the last maxBuckets intervals at any moment and refuses a longer span", () => {
    expect(historyWindow({ ...query, from: minute(30), to: minute(630) })).toMatchObject({ from: START, bucketCount: 11 });
    expect(() => historyWindow({ ...query, from: minute(29), to: minute(630) })).toThrow(
      expect.objectContaining({ code: "invalid_range", field: "from", details: { maxPoints: 10 } }),
    );
  });

  it("refuses a from that is not before to, and a date that is none", () => {
    expect(() => historyWindow({ ...query, from: minute(600) })).toThrow(expect.objectContaining({ field: "from" }));
    expect(() => historyWindow({ ...query, from: new Date("x") })).toThrow(expect.objectContaining({ field: "from" }));
    expect(() => historyWindow({ ...query, to: new Date("2016-12-31T23:59:60Z") })).toThrow(expect.objectContaining({ field: "to" }));
  });
});
