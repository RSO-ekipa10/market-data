import { DomainError } from "../domain/errors.js";
import { bucketStart, bucketWidthMs, historyWindow, isWritableTime } from "../domain/history.js";
import type { Candle, HistoryWindow, Interval } from "../domain/history.js";
import type { ListedMarket } from "../domain/projection.js";
import { HistoryPaused, ValidationFailed } from "./errors.js";
import { findMarketForRead } from "./get-market.js";
import type { MarketInput } from "./get-market.js";
import { decodeCursor, encodeCursor, invalidCursor, pageSize } from "./paging.js";
import type { Clock, HistoryRules } from "./ports/runtime.js";
import type { MarketQueries, PriceSlice } from "./ports/read-model.js";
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

const isTime = (value: unknown): value is number => typeof value === "number" && isWritableTime(value);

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

export interface SeveralHistoriesInput {
  tenantId: string;
  /** Markets the caller has just read. */
  markets: readonly ListedMarket[];
  interval?: Interval;
  limit?: number;
}

export class GetHistory {
  constructor(private readonly deps: { store: Store; clock: Clock; rules: () => HistoryRules }) {}

  async get(input: HistoryInput): Promise<HistoryPage> {
    const { clock } = this.deps;
    const { size, maxBuckets } = this.allowed(input.limit);
    const { queries } = (await requireTenant(this.deps.store, input.tenantId)).direct;
    const market = await findMarketForRead(queries, input);
    const position =
      input.cursor === undefined
        ? firstPosition(input, market.opening.at, clock.now(), maxBuckets)
        : positionOf(input.cursor, input);

    const slices = await readSlices(queries, new Map([[input.marketId, position.next]]), position, size);
    return pageOf(market.marketId, position, slices.get(input.marketId), size);
  }

  /** The first page of each market's history, in the order given, from one read of the store. */
  async getSeveral({ tenantId, markets, interval, limit }: SeveralHistoriesInput): Promise<HistoryPage[]> {
    const { store, clock } = this.deps;
    const { size, maxBuckets } = this.allowed(limit);
    const { queries } = (await requireTenant(store, tenantId)).direct;
    const now = clock.now();
    const wanted = markets.map((market) => ({ market, position: firstPosition({ interval }, market.opening.at, now, maxBuckets) }));
    const [first] = wanted;
    if (first === undefined) return [];

    const starts = new Map(wanted.map(({ market, position }) => [market.marketId, position.next]));
    // The interval and the end are the same for all: none of them names a range of its own.
    const slices = await readSlices(queries, starts, first.position, size);
    return wanted.map(({ market, position }) => pageOf(market.marketId, position, slices.get(market.marketId), size));
  }

  private allowed(limit: number | undefined): { size: number; maxBuckets: number } {
    const size = pageSize(limit, PAGE);
    // Read once, so that a change at run time cannot apply half to a request.
    const { enabled, maxBuckets } = this.deps.rules();
    if (!enabled) throw new HistoryPaused();
    return { size, maxBuckets };
  }
}

/** One candle more than a page: its start is where the next page begins. */
function readSlices(queries: MarketQueries, starts: ReadonlyMap<string, Date>, { interval, to }: Position, size: number) {
  return queries.priceSlices(starts, { interval, to, limit: size + 1 });
}

function pageOf(marketId: string, { interval, from, to }: Position, slice: PriceSlice | undefined, size: number): HistoryPage {
  const candles = slice?.candles ?? [];
  const following = candles[size];
  return {
    marketId,
    interval,
    from,
    to,
    previousCloseYesMicro: slice?.previousCloseYesMicro ?? null,
    candles: candles.slice(0, size),
    nextCursor: following === undefined ? null : encodeCursor([interval, from.getTime(), to.getTime(), following.start.getTime()]),
  };
}

function firstPosition({ interval = DEFAULT_INTERVAL, from, to }: Pick<HistoryInput, "interval" | "from" | "to">, openedAt: Date, now: Date, maxBuckets: number): Position {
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
