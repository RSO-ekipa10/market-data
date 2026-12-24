import { isUuid, openEnvelope } from "./envelope.js";
import type { BrokenEnvelope, Envelope } from "./envelope.js";
import { DomainError } from "./errors.js";
import { isStorable } from "./storable.js";
import { MAX_PRICE_MICRO, MIN_PRICE_MICRO, OUTCOMES, decimalPriceToMicro, isMicroQuantity, isOutcome, isTradePriceMicro } from "./units.js";
import type { Outcome } from "./units.js";

// Reading the messages of the MARKETS and TRADING streams (contracts/asyncapi.yaml). A message ends in one of three
// ways (ADR-058):
// - projected: a known type with every field it needs, turned into a change of one market;
// - stored: the envelope is sound but this version has nothing to apply. It is kept, so that a later version can;
// - unattributable: it cannot be kept for a tenant, because the envelope is unsound or PostgreSQL would refuse its text.

export const MARKET_OPENED_TYPE = "si.chance.markets.MarketOpened.v1";
export const MARKET_CLOSED_TYPE = "si.chance.markets.MarketClosed.v1";
export const MARKET_RESOLVED_TYPE = "si.chance.markets.MarketResolved.v1";
export const TRADE_EXECUTED_TYPE = "si.chance.trading.TradeExecuted.v1";

/** markets' own limit on a question, in code points. */
const QUESTION_MAX_LENGTH = 200;

/** What one event says happened to its market. `at` is the publisher's time of it. */
export type MarketChange =
  | { kind: "opened"; version: number; at: Date; question: string; closeTime: Date; startingPriceMicro: number }
  | { kind: "closed"; version: number; at: Date }
  | { kind: "resolved"; version: number; at: Date; outcome: Outcome }
  /**
   * sequence: the market's trade count after this trade, 1, 2, 3 ...
   * A sale needs nothing of its own: trading publishes it as the buy of the other side that moves the price the same.
   */
  | { kind: "traded"; sequence: number; at: Date; yesPriceMicro: number; volumeMicro: number };

export type ProjectionEvent = Envelope & { disposition: "projected"; marketId: string; change: MarketChange };

export type StoredEvent = Envelope & {
  disposition: "stored";
  /** data.marketId when it is a UUID, for tracing. */
  marketId: string | null;
  /** "other_type" is normal traffic of a stream; "unreadable" deserves a warning. */
  cause: "other_type" | "unreadable";
  reason: string;
};

export type ReadResult = ProjectionEvent | StoredEvent | ({ disposition: "unattributable" } & BrokenEnvelope);

/** How one field of an event's data is accepted: `read` gives null for a value that will not do. */
interface Rule<T> {
  expects: string;
  read(value: unknown): T | null;
}

const uuid: Rule<string> = { expects: "a UUID", read: (value) => (isUuid(value) ? value.toLowerCase() : null) };

const counter: Rule<number> = {
  expects: "a positive integer",
  read: (value) => (isMicroQuantity(value) && value > 0 ? value : null),
};

// RFC 3339 also allows the "T" and the "Z" in lower case.
const DATE_TIME_PATTERN = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

const instant: Rule<Date> = {
  expects: "an RFC 3339 date-time",
  read(value) {
    const day = typeof value === "string" ? DATE_TIME_PATTERN.exec(value)?.[1] : undefined;
    if (typeof value !== "string" || day === undefined) return null;
    // Date rolls 30 February over into March: the day has to survive a round trip.
    const midnight = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(midnight.getTime()) || !midnight.toISOString().startsWith(day)) return null;
    const time = new Date(value.toUpperCase());
    // An offset can carry a four-digit year past either end; NaN, for an invalid time, fails both comparisons.
    const year = time.getUTCFullYear();
    return year >= 0 && year <= 9999 ? time : null;
  },
};

const questionText: Rule<string> = {
  expects: `text of 1 to ${QUESTION_MAX_LENGTH} characters`,
  read(value) {
    const text = typeof value === "string" ? value.trim() : "";
    // Spread counts code points, so an emoji is one character.
    return text !== "" && [...text].length <= QUESTION_MAX_LENGTH ? text : null;
  },
};

const startingPrice: Rule<number> = {
  expects: "a number",
  read: (value) => (typeof value === "number" ? decimalPriceToMicro(value, "data.startingPrice") : null),
};

const tradePrice: Rule<number> = {
  expects: `an integer from ${MIN_PRICE_MICRO} to ${MAX_PRICE_MICRO}`,
  read: (value) => (isTradePriceMicro(value) ? value : null),
};

const volume: Rule<number> = { expects: "a non-negative safe integer", read: (value) => (isMicroQuantity(value) ? value : null) };

const outcome: Rule<Outcome> = { expects: `one of ${OUTCOMES.join(", ")}`, read: (value) => (isOutcome(value) ? value : null) };

class Rejected extends Error {}

type Take = <T>(name: string, rule: Rule<T>) => T;

// A Map, so that a type such as "constructor" finds nothing.
const CHANGES: ReadonlyMap<string, (take: Take) => MarketChange> = new Map([
  [
    MARKET_OPENED_TYPE,
    (take: Take): MarketChange => ({
      kind: "opened",
      version: take("version", counter),
      at: take("openedAt", instant),
      question: take("question", questionText),
      closeTime: take("closeTime", instant),
      startingPriceMicro: take("startingPrice", startingPrice),
    }),
  ],
  [MARKET_CLOSED_TYPE, (take: Take): MarketChange => ({ kind: "closed", version: take("version", counter), at: take("closedAt", instant) })],
  [
    MARKET_RESOLVED_TYPE,
    (take: Take): MarketChange => ({ kind: "resolved", version: take("version", counter), at: take("resolvedAt", instant), outcome: take("outcome", outcome) }),
  ],
  [
    TRADE_EXECUTED_TYPE,
    (take: Take): MarketChange => ({
      kind: "traded",
      sequence: take("tradeSequence", counter),
      at: take("executedAt", instant),
      yesPriceMicro: take("yesPriceMicro", tradePrice),
      volumeMicro: take("costMicro", volume),
    }),
  ],
]);

export const PROJECTED_TYPES: readonly string[] = [...CHANGES.keys()];

/** Any version of a projected type. */
const PROJECTED_FAMILIES = new Set(PROJECTED_TYPES.map((type) => type.replace(/\.v\d+$/, "")));

export function readMarketMessage(body: unknown): ReadResult {
  const opened = openEnvelope(body);
  if ("reason" in opened) return { disposition: "unattributable", ...opened };
  const { envelope, data, hasData, tenantConflict } = opened;
  if (!isStorable(body)) {
    return { disposition: "unattributable", reason: "The message holds text that cannot be stored or is nested too deeply", eventId: envelope.eventId };
  }
  const marketId = uuid.read(data["marketId"]);
  const stored = (cause: StoredEvent["cause"], reason: string): StoredEvent => ({ ...envelope, disposition: "stored", marketId, cause, reason });

  const changeOf = CHANGES.get(envelope.eventType);
  if (changeOf === undefined) {
    const laterVersion = PROJECTED_FAMILIES.has(envelope.eventType.replace(/\.v\d+$/, ""));
    return stored(laterVersion ? "unreadable" : "other_type", "This version does not project the event type");
  }
  if (!hasData) return stored("unreadable", "The event has no data object");
  if (tenantConflict) return stored("unreadable", "data.tenantId differs from the tenantid attribute");
  if (marketId === null) return stored("unreadable", "data.marketId is missing or not a UUID");

  const take: Take = (name, rule) => {
    const value = rule.read(data[name]);
    if (value === null) throw new Rejected(`data.${name} must be ${rule.expects}`);
    return value;
  };
  try {
    return { ...envelope, disposition: "projected", marketId, change: changeOf(take) };
  } catch (error) {
    // DomainError: a starting price with a third decimal or out of range.
    if (error instanceof Rejected || error instanceof DomainError) return stored("unreadable", error.message);
    throw error;
  }
}
