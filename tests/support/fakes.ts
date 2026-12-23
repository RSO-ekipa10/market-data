import { MARKET_CLOSED_TYPE, MARKET_OPENED_TYPE, MARKET_RESOLVED_TYPE, TRADE_EXECUTED_TYPE, readMarketMessage } from "../../src/domain/consumed.js";
import type { ProjectionEvent } from "../../src/domain/consumed.js";
import { TENANT_CREATED_TYPE } from "../../src/domain/tenant.js";

// Messages as the publishers send them. `data` replaces single fields, to make a message say something else.

export const ACME = "018f3c1e-7a00-7000-8000-0000000000aa";
export const GLOBEX = "018f3c1e-7a00-7000-8000-0000000000bb";
export const RAIN = "018f3c1e-7a00-7000-8000-000000000101";
export const SNOW = "018f3c1e-7a00-7000-8000-000000000102";

export const START = new Date("2026-11-01T10:00:00.000Z");
export const minute = (minutes: number): Date => new Date(START.getTime() + minutes * 60_000);
const stamp = (minutes: number): string => minute(minutes).toISOString();

type Fields = Record<string, unknown>;

let sent = 0;
const freshId = (): string => `00000000-0000-7000-8000-${String(++sent).padStart(12, "0")}`;

function cloudEvent(type: string, subject: string, data: Fields): Fields {
  const id = freshId();
  return {
    specversion: "1.0",
    id,
    type,
    source: `/chance/${type.split(".")[2]}`,
    subject,
    time: START.toISOString(),
    datacontenttype: "application/json",
    tenantid: ACME,
    correlationid: `request-${id}`,
    causationid: `command-${id}`,
    data,
  };
}

function aboutMarket(type: string, data: Fields): Fields {
  const all = { marketId: RAIN, ...data };
  return cloudEvent(type, `market/${String(all.marketId)}`, all);
}

export const marketOpened = (data: Fields = {}): Fields =>
  aboutMarket(MARKET_OPENED_TYPE, {
    question: "Will it rain at the picnic?",
    startingPrice: 0.4,
    closeTime: stamp(2880),
    openedAt: stamp(0),
    version: 1,
    fundingAmount: 5000,
    creatorId: "admin-1",
    ...data,
  });

export const marketClosed = (data: Fields = {}): Fields =>
  aboutMarket(MARKET_CLOSED_TYPE, { closedAt: stamp(600), version: 2, closedBy: "admin-1", ...data });

export const marketResolved = (data: Fields = {}): Fields =>
  aboutMarket(MARKET_RESOLVED_TYPE, { outcome: "YES", resolvedAt: stamp(700), version: 3, resolvedBy: "admin-1", creatorId: "admin-1", ...data });

/** A YES buy; unless told otherwise, trade n happens in minute n and costs 10 credits. */
export function tradeExecuted(tradeSequence: number, yesPriceMicro: number, data: Fields = {}): Fields {
  return aboutMarket(TRADE_EXECUTED_TYPE, {
    tradeSequence,
    yesPriceMicro,
    averagePriceMicro: yesPriceMicro,
    lastPriceMicro: yesPriceMicro,
    costMicro: 10_000_000,
    sharesMicro: 20_000_000,
    side: "YES",
    userId: "trader-1",
    tradeId: freshId(),
    executedAt: stamp(tradeSequence),
    ...data,
  });
}

export const tenantCreated = (data: Fields = {}): Fields =>
  cloudEvent(TENANT_CREATED_TYPE, `tenant/${ACME}`, { tenantId: ACME, name: "Acme", slug: "acme", createdAt: stamp(0), ...data });

/** Reads a message with the production reader; fails the test when it is not projected. */
export function projected(message: Fields): ProjectionEvent {
  const read = readMarketMessage(message);
  if (read.disposition !== "projected") throw new Error(`Not projected: ${read.reason}`);
  return read;
}
