import type { FastifyInstance } from "fastify";
import type { Candle, Interval } from "../../domain/history.js";
import { currentPriceYesMicro } from "../../domain/projection.js";
import type { ListedMarket, MarketStatus } from "../../domain/projection.js";
import type { GetHistory, HistoryPage } from "../../usecases/get-history.js";
import type { GetMarket } from "../../usecases/get-market.js";
import type { ListMarkets } from "../../usecases/list-markets.js";
import { readingTenant, requireReader } from "../auth.js";
import type { RequestHook } from "../auth.js";
import { schemas } from "../schemas.js";

export interface ReadUseCases {
  listMarkets: Pick<ListMarkets, "list">;
  getMarket: Pick<GetMarket, "get">;
  getHistory: Pick<GetHistory, "get" | "getSeveral">;
}

const isoOrNull = (time: Date | null | undefined): string | null => time?.toISOString() ?? null;

/** `Market` of contracts/openapi.yaml. */
export function marketBody(market: ListedMarket) {
  const { opening, lastTrade, resolution } = market;
  return {
    marketId: market.marketId,
    question: opening.question,
    status: market.status,
    closeTime: opening.closeTime.toISOString(),
    openedAt: opening.at.toISOString(),
    closedAt: isoOrNull(market.closedAt),
    resolvedAt: isoOrNull(resolution?.at),
    outcome: resolution?.outcome ?? null,
    startingPriceYesMicro: opening.startingPriceMicro,
    lastPriceYesMicro: lastTrade?.yesPriceMicro ?? null,
    currentPriceYesMicro: currentPriceYesMicro(market),
    volumeMicro: market.volumeMicro,
    tradeCount: market.tradeCount,
    lastTradeSequence: lastTrade?.sequence ?? 0,
    lastTradeAt: isoOrNull(lastTrade?.at),
    version: market.version,
  };
}

const bucketBody = ({ start, ...candle }: Candle) => ({ start: start.toISOString(), ...candle });

/** `History` of contracts/openapi.yaml. */
export function historyBody({ candles, from, to, ...page }: HistoryPage) {
  return { ...page, from: from.toISOString(), to: to.toISOString(), buckets: candles.map(bucketBody) };
}

interface ListQuery {
  status?: MarketStatus;
  limit?: number;
  cursor?: string;
  /** Comma-separated. */
  ids?: string;
}

interface OneMarket {
  Params: { marketId: string };
}

interface HistoryQuery {
  interval?: Interval;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
  afterSequence?: number;
}

// A leap second passes the date-time format but gives an invalid Date, which the history refuses by its field.
const asTime = (text: string | undefined): Date | undefined => (text === undefined ? undefined : new Date(text));

/** The reads of a tenant's markets. A missing token is a 401, then a missing right a 403, then comes validation. */
export function registerMarketRoutes(app: FastifyInstance, useCases: ReadUseCases, authenticate: RequestHook): void {
  const guarded = { onRequest: authenticate, preValidation: requireReader };

  app.get<{ Querystring: ListQuery }>("/v1/market-data/markets", { schema: schemas.listMarkets, ...guarded }, async (request) => {
    const { ids, ...query } = request.query;
    const page = await useCases.listMarkets.list({ ...query, ids: ids?.split(","), tenantId: readingTenant(request) });
    return { items: page.items.map(marketBody), nextCursor: page.nextCursor };
  });

  app.get<OneMarket & { Querystring: { afterSequence?: number } }>(
    "/v1/market-data/markets/:marketId",
    { schema: schemas.getMarket, ...guarded },
    async (request) => {
      const market = await useCases.getMarket.get({
        tenantId: readingTenant(request),
        marketId: request.params.marketId.toLowerCase(),
        afterSequence: request.query.afterSequence,
      });
      return marketBody(market);
    },
  );

  app.get<OneMarket & { Querystring: HistoryQuery }>(
    "/v1/market-data/markets/:marketId/history",
    { schema: schemas.getHistory, ...guarded },
    async (request) => {
      const { from, to, ...query } = request.query;
      const history = await useCases.getHistory.get({
        ...query,
        from: asTime(from),
        to: asTime(to),
        tenantId: readingTenant(request),
        marketId: request.params.marketId.toLowerCase(),
      });
      return historyBody(history);
    },
  );
}
