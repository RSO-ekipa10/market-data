import type { MercuriusContext } from "mercurius";
import { isUuid } from "../../domain/envelope.js";
import type { Interval } from "../../domain/history.js";
import type { ListedMarket, MarketStatus } from "../../domain/projection.js";
import { ValidationFailed } from "../../usecases/errors.js";
import { historyBody, marketBody } from "../routes/markets.js";
import type { ReadUseCases } from "../routes/markets.js";
import { scalars } from "./scalars.js";

// The queries of contracts/graphql/schema.graphql over the use cases of the REST routes. What is here only translates:
// the enums, `first` and `after` for `limit` and `cursor`, the page info, and the checks that REST makes in its schemas.

declare module "mercurius" {
  interface MercuriusContext {
    /** The tenant of the caller's token. */
    tenantId: string;
  }
}

// A GraphQL name cannot start with a digit. The contract test holds these against the domain's lists.
export const INTERVAL_NAMES: Readonly<Record<Interval, string>> = {
  "1m": "ONE_MINUTE",
  "5m": "FIVE_MINUTES",
  "15m": "FIFTEEN_MINUTES",
  "1h": "ONE_HOUR",
  "4h": "FOUR_HOURS",
  "1d": "ONE_DAY",
};
const INTERVAL_OF = new Map(Object.entries(INTERVAL_NAMES).map(([interval, name]) => [name, interval as Interval]));

interface PageArgs {
  first?: number | null;
  after?: string | null;
}

interface MarketsArgs extends PageArgs {
  status?: Uppercase<MarketStatus> | null;
  ids?: string[] | null;
}

interface MarketArgs {
  id: string;
  afterSequence?: number | null;
}

interface HistoryArgs extends PageArgs {
  marketId: string;
  interval?: string | null;
  from?: Date | null;
  to?: Date | null;
  afterSequence?: number | null;
}

/** A use case names the field at fault as REST does; the caller has to read the name of its own argument. */
export async function named<T>(names: Readonly<Record<string, string>>, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ValidationFailed)) throw error;
    const [{ field, message } = { field: "", message: error.message }] = error.fields;
    const name = names[field];
    if (name === undefined) throw error;
    throw new ValidationFailed(name, message.replace(new RegExp(`^${field}\\b`), name), error.extensions);
  }
}

const PAGE_NAMES = { limit: "first", cursor: "after" };

function marketId(field: string, value: string): string {
  if (!isUuid(value)) throw new ValidationFailed(field, `${field} must be a UUID`);
  return value.toLowerCase();
}

function sequence(value: number | null | undefined): number | undefined {
  if (value !== undefined && value !== null && value < 1) throw new ValidationFailed("afterSequence", "afterSequence must be at least 1");
  return value ?? undefined;
}

const pageInfo = (nextCursor: string | null) => ({ hasNextPage: nextCursor !== null, endCursor: nextCursor });

// `source` is what the history of a market is read for.
const marketNode = (market: ListedMarket) => ({ ...marketBody(market), status: market.status.toUpperCase(), source: market });

function historyNode(history: Parameters<typeof historyBody>[0]) {
  const { nextCursor, ...body } = historyBody(history);
  return { ...body, interval: INTERVAL_NAMES[history.interval], pageInfo: pageInfo(nextCursor) };
}

interface MarketHistoryQuery {
  obj: { source: ListedMarket };
  params: { interval?: string | null; first?: number | null };
}

/**
 * `Market.history` for every market of an answer at once: mercurius collects them and asks here, and those that take
 * the same arguments are one read. A failure is the value of its own markets' field only.
 */
function historiesOf(useCases: ReadUseCases) {
  return async (queries: MarketHistoryQuery[], { tenantId }: MercuriusContext): Promise<unknown[]> => {
    const groups = new Map<string, number[]>();
    queries.forEach(({ params }, index) => {
      const key = `${params.interval ?? ""} ${params.first ?? ""}`;
      groups.set(key, [...(groups.get(key) ?? []), index]);
    });

    const results: unknown[] = [];
    for (const indexes of groups.values()) {
      const group = indexes.map((index) => queries[index]!);
      const { interval, first } = group[0]!.params;
      try {
        const histories = await named(PAGE_NAMES, () =>
          useCases.getHistory.getSeveral({
            tenantId,
            markets: group.map(({ obj }) => obj.source),
            interval: INTERVAL_OF.get(interval ?? ""),
            limit: first ?? undefined,
          }),
        );
        histories.forEach((history, place) => (results[indexes[place]!] = historyNode(history)));
      } catch (error) {
        for (const index of indexes) results[index] = error;
      }
    }
    return results;
  };
}

export function loaders(useCases: ReadUseCases) {
  // Nothing is kept from one request to the next.
  return { Market: { history: { loader: historiesOf(useCases), opts: { cache: false } } } };
}

export function resolvers(useCases: ReadUseCases) {
  return {
    ...scalars,
    Query: {
      markets: (_root: unknown, { status, ids, first, after }: MarketsArgs, { tenantId }: MercuriusContext) =>
        named(PAGE_NAMES, async () => {
          const page = await useCases.listMarkets.list({
            tenantId,
            status: status?.toLowerCase() as MarketStatus | undefined,
            ids: ids ?? undefined,
            limit: first ?? undefined,
            cursor: after ?? undefined,
          });
          return { items: page.items.map(marketNode), pageInfo: pageInfo(page.nextCursor) };
        }),

      market: async (_root: unknown, { id, afterSequence }: MarketArgs, { tenantId }: MercuriusContext) =>
        marketNode(await useCases.getMarket.get({ tenantId, marketId: marketId("id", id), afterSequence: sequence(afterSequence) })),

      history: (_root: unknown, args: HistoryArgs, { tenantId }: MercuriusContext) =>
        named(PAGE_NAMES, async () =>
          historyNode(
            await useCases.getHistory.get({
              tenantId,
              marketId: marketId("marketId", args.marketId),
              interval: INTERVAL_OF.get(args.interval ?? ""),
              from: args.from ?? undefined,
              to: args.to ?? undefined,
              limit: args.first ?? undefined,
              cursor: args.after ?? undefined,
              afterSequence: sequence(args.afterSequence),
            }),
          ),
        ),
    },
  };
}
