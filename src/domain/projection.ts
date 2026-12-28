import type { ProjectionEvent } from "./consumed.js";
import { DomainError } from "./errors.js";
import { MICROS_PER_UNIT, addMicro } from "./units.js";
import type { Outcome } from "./units.js";

// The read model (ADR-021): a summary per market and a series of price points. Any order of the same events, with any
// repeats, ends in the same result:
// - markets numbers the changes of a market's status. The fold assumes that each transition (opening, closing,
//   resolving) has its own, higher version, which markets guarantees. Only a higher version moves the status; an older
//   event still supplies what is missing.
// - A trade is one point per market and sequence. Only a new point counts, and only the highest sequence gives the last
//   price.

export const MARKET_STATUSES = ["open", "closed", "resolved"] as const;
export type MarketStatus = (typeof MARKET_STATUSES)[number];

export interface MarketSummary {
  marketId: string;
  /** 0 and a null status until a lifecycle event has arrived. */
  version: number;
  status: MarketStatus | null;
  /** What MarketOpened brings; null when the market is so far known only from later events. */
  opening: { question: string; closeTime: Date; startingPriceMicro: number; at: Date } | null;
  closedAt: Date | null;
  /** Set exactly when the status is "resolved". */
  resolution: { outcome: Outcome; at: Date } | null;
  /** The trade with the highest sequence seen. */
  lastTrade: { sequence: number; yesPriceMicro: number; at: Date } | null;
  /** Trades seen: lower than the last sequence while some are missing. */
  tradeCount: number;
  volumeMicro: number;
}

export interface PricePoint {
  marketId: string;
  /** 0 for the starting price, else the trade's sequence. */
  sequence: number;
  at: Date;
  yesPriceMicro: number;
  volumeMicro: number;
}

export function emptySummary(marketId: string): MarketSummary {
  return { marketId, version: 0, status: null, opening: null, closedAt: null, resolution: null, lastTrade: null, tradeCount: 0, volumeMicro: 0 };
}

/** The point an event adds to its market's series, unless the series already has one with that sequence. */
export function pointOf({ marketId, change }: ProjectionEvent): PricePoint | null {
  if (change.kind === "opened") return { marketId, sequence: 0, at: change.at, yesPriceMicro: change.startingPriceMicro, volumeMicro: 0 };
  if (change.kind !== "traded") return null;
  const { sequence, at, yesPriceMicro, volumeMicro } = change;
  return { marketId, sequence, at, yesPriceMicro, volumeMicro };
}

/** Whether two points with the same sequence are of the same trade. */
export function samePoint(a: PricePoint, b: PricePoint): boolean {
  return a.at.getTime() === b.at.getTime() && a.yesPriceMicro === b.yesPriceMicro && a.volumeMicro === b.volumeMicro;
}

/**
 * The summary after an event; the very same object when the event changes nothing. `isNewPoint` says whether the
 * event's point was not in the series yet.
 */
export function updateSummary(summary: MarketSummary, event: ProjectionEvent, isNewPoint: boolean): MarketSummary {
  const { marketId, change } = event;
  if (summary.marketId !== marketId) {
    throw new DomainError("invariant_violated", `An event of market ${marketId} met the summary of ${summary.marketId}`);
  }
  if (change.kind === "traded") {
    if (!isNewPoint) return summary;
    const { sequence, yesPriceMicro, at, volumeMicro } = change;
    const latest = sequence > (summary.lastTrade?.sequence ?? 0);
    return {
      ...summary,
      tradeCount: summary.tradeCount + 1,
      volumeMicro: addMicro(summary.volumeMicro, volumeMicro),
      lastTrade: latest ? { sequence, yesPriceMicro, at } : summary.lastTrade,
    };
  }

  const newer = change.version > summary.version;
  // An outcome belongs to the status it came with, so a newer status drops it, whichever of the two arrived first.
  const moved = (status: MarketStatus): MarketSummary => ({ ...summary, status, version: change.version, resolution: null });
  switch (change.kind) {
    case "opened": {
      const { question, closeTime, startingPriceMicro, at } = change;
      const opening = { question, closeTime, startingPriceMicro, at };
      if (newer) return { ...moved("open"), opening };
      return summary.opening === null ? { ...summary, opening } : summary;
    }
    case "closed":
      if (newer) return { ...moved("closed"), closedAt: change.at };
      return summary.closedAt === null ? { ...summary, closedAt: change.at } : summary;
    case "resolved":
      // The outcome belongs to the status, so an outdated resolution has nothing to add.
      return newer ? { ...moved("resolved"), resolution: { outcome: change.outcome, at: change.at } } : summary;
  }
}

/** How many trades below the highest sequence seen have not arrived; sequences count from 1. */
export function missingTrades({ lastTrade, tradeCount }: MarketSummary): number {
  return (lastTrade?.sequence ?? 0) - tradeCount;
}

/** A summary with enough in it to be shown. */
export type ListedMarket = MarketSummary & { status: MarketStatus; opening: NonNullable<MarketSummary["opening"]> };

/** Without a status and the opening facts there is nothing to show in a list. */
export function isListed(summary: MarketSummary): summary is ListedMarket {
  return summary.status !== null && summary.opening !== null;
}

/**
 * The YES price to show: the final one of a market resolved YES or NO, else the last trade's, else the starting price.
 * An INVALID market paid no share, so it has no final price.
 */
export function currentPriceYesMicro({ resolution, lastTrade, opening }: MarketSummary): number | null {
  if (resolution?.outcome === "YES") return MICROS_PER_UNIT;
  if (resolution?.outcome === "NO") return 0;
  return lastTrade?.yesPriceMicro ?? opening?.startingPriceMicro ?? null;
}

export interface Projection {
  /** By market id. */
  summaries: Map<string, MarketSummary>;
  /** By market id and sequence. */
  points: Map<string, PricePoint>;
}

export function foldEvents(events: Iterable<ProjectionEvent>): Projection {
  const summaries = new Map<string, MarketSummary>();
  const points = new Map<string, PricePoint>();
  for (const event of events) {
    const point = pointOf(event);
    const key = point === null ? null : `${point.marketId}/${point.sequence}`;
    const isNewPoint = key !== null && !points.has(key);
    if (point !== null && isNewPoint) points.set(key, point);
    summaries.set(event.marketId, updateSummary(summaries.get(event.marketId) ?? emptySummary(event.marketId), event, isNewPoint));
  }
  return { summaries, points };
}
