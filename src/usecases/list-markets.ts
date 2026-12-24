import { isUuid } from "../domain/envelope.js";
import { isListed } from "../domain/projection.js";
import type { ListedMarket, MarketStatus } from "../domain/projection.js";
import { ValidationFailed } from "./errors.js";
import { decodeCursor, encodeCursor, pageSize } from "./paging.js";
import type { Store } from "./ports/store.js";
import { requireTenant } from "./tenant-access.js";

const PAGE = { fallback: 20, max: 100 };

/** The most markets one request can name. */
const MAX_IDS = 100;

export interface ListMarketsInput {
  tenantId: string;
  status?: MarketStatus;
  limit?: number;
  cursor?: string;
  /** Asks for these markets instead of a page, so it excludes the three above. */
  ids?: readonly string[];
}

export interface MarketPage {
  items: ListedMarket[];
  nextCursor: string | null;
}

/** The markets of a tenant: newest first in pages, or the ones named, in the order they are named. */
export class ListMarkets {
  constructor(private readonly store: Store) {}

  list(input: ListMarketsInput): Promise<MarketPage> {
    return input.ids === undefined ? this.page(input) : this.named(input, input.ids);
  }

  private async page({ tenantId, status, limit, cursor }: ListMarketsInput): Promise<MarketPage> {
    const size = pageSize(limit, PAGE);
    const beforeId = cursor === undefined ? null : decodeCursor(cursor, (value) => (isUuid(value) ? value : null));
    const { queries } = (await requireTenant(this.store, tenantId)).direct;
    // One more than the page, to know whether another page follows.
    const found = (await queries.listMarkets({ status: status ?? null, beforeId, limit: size + 1 })).filter(isListed);
    const items = found.slice(0, size);
    const last = items.at(-1);
    return { items, nextCursor: found.length > size && last !== undefined ? encodeCursor(last.marketId) : null };
  }

  private async named({ tenantId, status, limit, cursor }: ListMarketsInput, ids: readonly string[]): Promise<MarketPage> {
    if (status !== undefined || limit !== undefined || cursor !== undefined) {
      throw new ValidationFailed("ids", "ids cannot be combined with status, limit or cursor");
    }
    const wanted = [...new Set(ids.map((id) => id.toLowerCase()))];
    if (wanted.length < 1 || wanted.length > MAX_IDS || !wanted.every(isUuid)) {
      throw new ValidationFailed("ids", `ids must be 1 to ${MAX_IDS} UUIDs`);
    }
    const { queries } = (await requireTenant(this.store, tenantId)).direct;
    const found = new Map((await queries.findListed(wanted)).filter(isListed).map((market) => [market.marketId, market]));
    return { items: wanted.flatMap((id) => found.get(id) ?? []), nextCursor: null };
  }
}
