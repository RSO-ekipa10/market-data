import { isListed } from "../domain/projection.js";
import type { ListedMarket } from "../domain/projection.js";
import { NotFound, Updating } from "./errors.js";
import type { MarketQueries } from "./ports/read-model.js";
import type { Store } from "./ports/store.js";
import { requireTenant } from "./tenant-access.js";

export interface MarketInput {
  tenantId: string;
  marketId: string;
  /** The sequence of a trade the caller made: answer only once the read model has it. */
  afterSequence?: number;
}

/**
 * A market that can be shown, holding the trade `afterSequence` when one is named. The point is looked for before the
 * summary is read: a trade that commits in between then costs one more request, instead of an answer that claims to
 * have the trade and was read before it.
 */
export async function findMarketForRead(queries: MarketQueries, { marketId, afterSequence }: MarketInput): Promise<ListedMarket> {
  const hasTrade = afterSequence === undefined || (await queries.hasPoint(marketId, afterSequence));
  const summary = await queries.findMarket(marketId);
  if (summary === null || !isListed(summary)) throw new NotFound();
  if (!hasTrade) throw new Updating(summary.lastTrade?.sequence ?? 0);
  return summary;
}

export class GetMarket {
  constructor(private readonly store: Store) {}

  async get(input: MarketInput): Promise<ListedMarket> {
    const tenant = await requireTenant(this.store, input.tenantId);
    return findMarketForRead(tenant.direct.queries, input);
  }
}
