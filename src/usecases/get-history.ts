import { DomainError } from "../domain/errors.js";
import { bucketStart, bucketWidthMs, historyWindow } from "../domain/history.js";
import type { Candle, HistoryWindow, Interval } from "../domain/history.js";
import { HistoryPaused, ValidationFailed } from "./errors.js";
import { findMarketForRead } from "./get-market.js";
import type { MarketInput } from "./get-market.js";
import { decodeCursor, encodeCursor, invalidCursor, pageSize } from "./paging.js";
import type { Clock, HistoryRules } from "./ports/runtime.js";
import type { Store } from "./ports/store.js";
import { requireTenant } from "./tenant-access.js";

const PAGE = { fallback: 100, max: 500 };
const DEFAULT_INTERVAL: Interval = "1h";

export interface HistoryInput extends MarketInput {
  interval?: Interval;
  from?: Date;
  to?: Date;
  /** Candles in one page. */
  limit?: number;
  cursor?: string;
}

export interface HistoryPage {
  marketId: string;
  interval: Interval;
  from: Date;
  to: Date;
  /** The last price before this page, which a chart carries up to the first candle; null when there is none. */
  previousCloseYesMicro: number | null;
  candles: Candle[];
  nextCursor: string | null;
}

type Range = Pick<HistoryWindow, "interval" | "from" | "to">;
/** Where the next page starts, within the range of the first. */
type Position = Range & { next: Date };

/** More buckets than any setting allows, so a made-up cursor cannot ask for the whole history in one-minute steps. */
const CURSOR_MAX_BUCKETS = 10_001;

/** The times a cursor may hold: years 0000 to 9999, as in the events. */
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= -62_167_219_200_000 && value <= 253_402_300_799_999;
}

/**
 * The cursor keeps the range the first page resolved: a later page does not move with the clock, and is not measured
 * against the rules again.
 */
function positionOf(cursor: string, { interval = DEFAULT_INTERVAL, from, to }: HistoryInput): Position {
  const position = decodeCursor(cursor, (value) => {
    if (!Array.isArray(value)) return null;
    const [width, first, end, next] = value as unknown[];
    if (width !== interval || !isTime(first) || !isTime(end) || !isTime(next) || first > next || next >= end) return null;
    if (end - first > CURSOR_MAX_BUCKETS * bucketWidthMs(interval)) return null;
    return { interval, from: new Date(first), to: new Date(end), next: new Date(next) };
  });
  const sameFrom = from === undefined || bucketStart(from, interval).getTime() === position.from.getTime();
  const sameTo = to === undefined || to.getTime() === position.to.getTime();
  if (!sameFrom || !sameTo) throw invalidCursor();
  return position;
}

export class GetHistory {
  constructor(private readonly deps: { store: Store; clock: Clock; rules: () => HistoryRules }) {}

  async get(input: HistoryInput): Promise<HistoryPage> {
    const { store, clock, rules } = this.deps;
    const size = pageSize(input.limit, PAGE);
    // Read once, so that a change at run time cannot apply half to a request.
    const { enabled, maxBuckets } = rules();
    if (!enabled) throw new HistoryPaused();

    const { queries } = (await requireTenant(store, input.tenantId)).direct;
    const market = await findMarketForRead(queries, input);
    const { interval, from, to, next } =
      input.cursor === undefined
        ? firstPosition(input, market.opening.at, clock.now(), maxBuckets)
        : positionOf(input.cursor, input);

    // One candle more than the page: its start is where the next page begins.
    const candles = await queries.candles(input.marketId, { interval, from: next, to, limit: size + 1 });
    const following = candles[size];
    const previous = await queries.lastPointBefore(input.marketId, next);
    return {
      marketId: market.marketId,
      interval,
      from,
      to,
      previousCloseYesMicro: previous?.yesPriceMicro ?? null,
      candles: candles.slice(0, size),
      nextCursor: following === undefined ? null : encodeCursor([interval, from.getTime(), to.getTime(), following.start.getTime()]),
    };
  }
}

function firstPosition({ interval = DEFAULT_INTERVAL, from, to }: HistoryInput, openedAt: Date, now: Date, maxBuckets: number): Position {
  try {
    const window = historyWindow({ interval, from, to, openedAt, now, maxBuckets });
    return { interval: window.interval, from: window.from, to: window.to, next: window.from };
  } catch (error) {
    if (error instanceof DomainError && error.code === "invalid_range") {
      throw new ValidationFailed(error.field ?? "from", error.message, error.details);
    }
    throw error;
  }
}
