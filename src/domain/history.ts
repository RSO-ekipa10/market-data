import { DomainError } from "./errors.js";
import type { PricePoint } from "./projection.js";
import { addMicro } from "./units.js";

// Price history for charts. Bucket boundaries are multiples of the interval counted from the Unix epoch, so they fall on
// whole minutes, hours and days in UTC.

const WIDTH_MS = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
} as const;

export type Interval = keyof typeof WIDTH_MS;
export const INTERVALS = Object.keys(WIDTH_MS) as Interval[];

/** For a store that buckets the points itself. */
export function bucketWidthMs(interval: Interval): number {
  return WIDTH_MS[interval];
}

export function bucketStart(time: Date, interval: Interval): Date {
  const width = WIDTH_MS[interval];
  return new Date(Math.floor(time.getTime() / width) * width);
}

export interface Candle {
  start: Date;
  openYesMicro: number;
  highYesMicro: number;
  lowYesMicro: number;
  closeYesMicro: number;
  volumeMicro: number;
  /** The starting price is not a trade. */
  trades: number;
}

/**
 * One candle for each bucket that has points, oldest first; a chart carries the last close over the gaps. Open and
 * close follow the trade sequence, not the clock.
 */
export function toCandles(points: readonly PricePoint[], interval: Interval): Candle[] {
  const candles = new Map<number, Candle>();
  for (const { at, sequence, yesPriceMicro: price, volumeMicro } of [...points].sort((a, b) => a.sequence - b.sequence)) {
    const start = bucketStart(at, interval);
    const soFar = candles.get(start.getTime()) ?? {
      start,
      openYesMicro: price,
      highYesMicro: price,
      lowYesMicro: price,
      closeYesMicro: price,
      volumeMicro: 0,
      trades: 0,
    };
    candles.set(start.getTime(), {
      ...soFar,
      highYesMicro: Math.max(soFar.highYesMicro, price),
      lowYesMicro: Math.min(soFar.lowYesMicro, price),
      closeYesMicro: price,
      volumeMicro: addMicro(soFar.volumeMicro, volumeMicro),
      trades: soFar.trades + (sequence === 0 ? 0 : 1),
    });
  }
  return [...candles.values()].sort((a, b) => a.start.getTime() - b.start.getTime());
}

export interface HistoryQuery {
  interval?: Interval;
  /** Default: as far back as maxBuckets allows, but not before the market opened. */
  from?: Date;
  /** Default: now. */
  to?: Date;
  openedAt: Date;
  now: Date;
  maxBuckets: number;
}

export interface HistoryWindow {
  interval: Interval;
  /** A bucket boundary; the window holds the points from here (inclusive) to `to` (exclusive). */
  from: Date;
  to: Date;
  /** At most maxBuckets, plus one when rounding the caller's `from` down added a partial bucket. */
  bucketCount: number;
}

/** Years 0000 to 9999, all that a date-time can write; an offset in a request can lead out of them. */
export function isWritableTime(ms: number): boolean {
  return Number.isInteger(ms) && ms >= -62_167_219_200_000 && ms <= 253_402_300_799_999;
}

// An invalid Date would pass every comparison below; a leap second in a request parses to one.
function timeOf(value: Date, field: "from" | "to"): number {
  const time = value.getTime();
  if (!isWritableTime(time)) throw new DomainError("invalid_range", `${field} must be a valid date-time`, field);
  return time;
}

export function historyWindow({ interval = "1h", from, to, openedAt, now, maxBuckets }: HistoryQuery): HistoryWindow {
  const width = WIDTH_MS[interval];
  const end = to ?? now;
  const endMs = timeOf(end, "to");
  // Buckets are numbered from the epoch; `after` is the first one that starts at or past the end.
  const after = Math.ceil(endMs / width);
  let first: number;
  if (from === undefined) {
    const opened = Math.floor(openedAt.getTime() / width);
    // At least one bucket, also for a market that opened at or after the end.
    first = Math.min(Math.max(opened, after - maxBuckets), after - 1);
    if (!isWritableTime(first * width)) throw new DomainError("invalid_range", "to is too early", "to");
  } else {
    const fromMs = timeOf(from, "from");
    if (fromMs >= endMs) throw new DomainError("invalid_range", "from must be before to", "from");
    // Measured before rounding, so that "the last maxBuckets intervals" is accepted at any moment.
    if (endMs - fromMs > maxBuckets * width) {
      throw new DomainError("invalid_range", `The range spans more than ${maxBuckets} buckets of ${interval}; choose a later from or a larger interval`, "from", {
        maxPoints: maxBuckets,
      });
    }
    first = Math.floor(fromMs / width);
  }
  return { interval, from: new Date(first * width), to: end, bucketCount: after - first };
}
