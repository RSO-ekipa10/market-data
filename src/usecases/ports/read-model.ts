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
}

/** What a rebuild needs to judge a version before the switch and to clear one away after it. */
export interface VersionUpkeep {
  countRows(version: number): Promise<{ summaries: number; points: number }>;
  /** The ids of markets whose summary or points differ between two versions, sorted. */
  differingMarkets(a: number, b: number, limit: number): Promise<string[]>;
  /** Removes up to `limit` rows of a retired version, points first; returns how many. Only in a transaction: callers take turns. */
  deleteRetired(version: number, limit: number): Promise<number>;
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
  /** The candles that `toCandles` makes of the points in [from, to), the oldest `limit` of them. */
  candles(marketId: string, range: { interval: Interval; from: Date; to: Date; limit: number }): Promise<Candle[]>;
  /** The latest point before a time, by time and then sequence. */
  lastPointBefore(marketId: string, before: Date): Promise<PricePoint | null>;
}
