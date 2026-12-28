import type { Candle, Interval } from "../../domain/history.js";
import type { MarketStatus, MarketSummary, PricePoint } from "../../domain/projection.js";

// The read model: a summary per market and its price points, stored once per version. Writes and upkeep name the
// version; queries never do.

export interface ProjectionWriter {
  /** The market's summary, made empty when there is none, locked until the transaction ends. */
  lockSummary(version: number, marketId: string): Promise<MarketSummary>;
  /** Replaces a summary that `lockSummary` returned. */
  saveSummary(version: number, summary: MarketSummary): Promise<void>;
  /** False when the market has a point with that sequence already. The market's summary has to exist. */
  insertPoint(version: number, point: PricePoint): Promise<boolean>;
  findPoint(version: number, marketId: string, sequence: number): Promise<PricePoint | null>;
}

/** What a rebuild needs to judge a version before the switch and to clear one away after it. */
export interface VersionUpkeep {
  countRows(version: number): Promise<{ summaries: number; points: number }>;
  /** The ids of markets whose summary or points differ between two versions, sorted. */
  differingMarkets(a: number, b: number, limit: number): Promise<string[]>;
  /** Removes up to `limit` rows of a retired version, points first; returns how many. Only in a transaction: callers take turns. */
  deleteRetired(version: number, limit: number): Promise<number>;
}

/** What one market's page of the price history is made of. */
export interface PriceSlice {
  /** The price of the latest point before the slice, by time and then sequence; null when there is none. */
  previousCloseYesMicro: number | null;
  candles: Candle[];
}

/** Each query is answered from the version that is active at that moment, never from two. */
export interface MarketQueries {
  /** Listed or not. */
  findMarket(marketId: string): Promise<MarketSummary | null>;
  /** Listed markets, newest first, below `beforeId` when given. */
  listMarkets(page: { status: MarketStatus | null; beforeId: string | null; limit: number }): Promise<MarketSummary[]>;
  /** The listed markets among these ids, in any order. */
  findListed(marketIds: readonly string[]): Promise<MarketSummary[]>;
  hasPoint(marketId: string, sequence: number): Promise<boolean>;
  /**
   * A slice for each market of `starts`: the candles that `toCandles` makes of its points from its own start up to
   * `to`, the oldest `limit` of them. One read, however many markets.
   */
  priceSlices(starts: ReadonlyMap<string, Date>, range: { interval: Interval; to: Date; limit: number }): Promise<Map<string, PriceSlice>>;
}
