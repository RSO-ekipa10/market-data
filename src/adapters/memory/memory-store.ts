import { isDeepStrictEqual } from "node:util";
import { isUuid } from "../../domain/envelope.js";
import { toCandles } from "../../domain/history.js";
import { emptySummary, isListed } from "../../domain/projection.js";
import type { MarketSummary, PricePoint } from "../../domain/projection.js";
import { buildStartFor } from "../../domain/rebuild.js";
import { isStorable, parkedReason } from "../../domain/storable.js";
import { tenantSchemaName } from "../../domain/tenant.js";
import type { Inbox, InboxEntry, ParkedMessage, ParkedPosition, ParkingLot } from "../../usecases/ports/delivery.js";
import type { EventLog, LoggedEvent } from "../../usecases/ports/event-log.js";
import type { MarketQueries, PriceSlice, ProjectionWriter, VersionUpkeep } from "../../usecases/ports/read-model.js";
import type { Logger } from "../../usecases/ports/runtime.js";
import type { ServiceData, Store, TenantData, TenantDirectory, TenantStore } from "../../usecases/ports/store.js";
import type { VersionRecord, VersionRegistry } from "../../usecases/ports/versions.js";

interface Version {
  summaries: Map<string, MarketSummary>;
  /** By market id and sequence. */
  points: Map<string, PricePoint>;
}

interface TenantRows {
  events: LoggedEvent[];
  records: VersionRecord[];
  versions: Map<number, Version>;
}

interface World {
  tenants: Map<string, TenantRows>;
  inbox: Map<string, InboxEntry>;
  parked: Map<string, ParkedMessage>;
}

/** Where an operation reads and writes: the store itself, in turn with others, or the copy of one transaction. */
interface Access {
  inTransaction: boolean;
  run: <T>(operation: (world: World) => T) => Promise<T>;
}

function newTenant(): TenantRows {
  const first: VersionRecord = {
    version: 1,
    state: "active",
    highWaterPosition: null,
    rebuiltThrough: 0,
    unreadableEvents: 0,
    createdAt: new Date(),
    activatedAt: new Date(),
    retiredAt: null,
  };
  return { events: [], records: [first], versions: new Map() };
}

function versionOf(tenant: TenantRows, version: number): Version {
  let found = tenant.versions.get(version);
  if (found === undefined) {
    found = { summaries: new Map(), points: new Map() };
    tenant.versions.set(version, found);
  }
  return found;
}

function register(world: World, tenantId: string): void {
  const id = tenantId.toLowerCase();
  if (!world.tenants.has(id)) world.tenants.set(id, newTenant());
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byParking = (a: ParkedPosition, b: ParkedPosition): number =>
  a.parkedAt.getTime() - b.parkedAt.getTime() || compare(a.consumer, b.consumer) || a.streamSequence - b.streamSequence;
const pointKey = ({ marketId, sequence }: PricePoint): string => `${marketId}/${sequence}`;
const byTime = (a: PricePoint, b: PricePoint): number => a.at.getTime() - b.at.getTime() || a.sequence - b.sequence;

function serviceData({ inTransaction, run }: Access): ServiceData {
  const tenants: TenantDirectory = {
    provision: (tenantId) =>
      run((world) => {
        if (!inTransaction) throw new Error("A tenant is provisioned inside a transaction only");
        tenantSchemaName(tenantId);
        register(world, tenantId);
      }),
    listIds: () => run((world) => [...world.tenants.keys()].sort()),
  };

  const inbox: Inbox = {
    wasProcessed: (consumer, eventId) => run((world) => world.inbox.has(`${consumer}/${eventId.toLowerCase()}`)),
    markProcessed: (entry) =>
      run((world) => {
        const key = `${entry.consumer}/${entry.eventId.toLowerCase()}`;
        if (world.inbox.has(key)) return false;
        world.inbox.set(key, structuredClone(entry));
        return true;
      }),
    isEmpty: () => run((world) => world.inbox.size === 0),
    forgetBefore: (time) =>
      run((world) => {
        const old = [...world.inbox].filter(([, entry]) => entry.processedAt < time);
        for (const [key] of old) world.inbox.delete(key);
        return old.length;
      }),
  };

  const parking: ParkingLot = {
    park: (message) =>
      run((world) => {
        const key = `${message.consumer}/${message.streamSequence}`;
        const parked = world.parked.get(key);
        if (parked !== undefined && !Buffer.from(parked.payload).equals(message.payload)) {
          throw new Error(`Another message is parked as ${key}`);
        }
        const { deliveries, parkedAt } = message;
        const reason = parkedReason(message.reason);
        world.parked.set(key, { ...(parked ?? structuredClone(message)), reason, deliveries, parkedAt });
      }),
    list: (consumer, limit, after) =>
      run((world) =>
        structuredClone(
          [...world.parked.values()]
            .filter((message) => consumer === null || message.consumer === consumer)
            .filter((message) => after === undefined || byParking(message, after) > 0)
            .sort(byParking)
            .slice(0, limit),
        ),
      ),
    remove: (consumer, streamSequence) =>
      run((world) => {
        world.parked.delete(`${consumer}/${streamSequence}`);
      }),
  };

  return { tenants, inbox, parking };
}

function tenantData(tenantId: string, access: Access): TenantData {
  const run = <T>(operation: (tenant: TenantRows) => T): Promise<T> => access.run((world) => operation(world.tenants.get(tenantId)!));
  /** As `run`, for what PostgreSQL can only do while a transaction holds its lock. */
  const locked = <T>(operation: (tenant: TenantRows) => T): Promise<T> =>
    run((tenant) => {
      if (!access.inTransaction) throw new Error("This runs inside a transaction only");
      return operation(tenant);
    });

  const eventLog: EventLog = {
    append: (event) =>
      run((tenant) => {
        if (!isStorable(event.body)) throw new Error("The event holds text that cannot be stored");
        const eventId = event.eventId.toLowerCase();
        if (tenant.events.some((logged) => logged.eventId === eventId)) return false;
        tenant.events.push({ ...structuredClone(event), eventId, position: (tenant.events.at(-1)?.position ?? 0) + 1 });
        return true;
      }),
    readBetween: (after, through, limit) =>
      run((tenant) => structuredClone(tenant.events.filter(({ position }) => position > after && position <= through).slice(0, limit))),
  };

  const active = (tenant: TenantRows): VersionRecord => tenant.records.find((record) => record.state === "active")!;
  const building = (tenant: TenantRows): VersionRecord | undefined => tenant.records.find((record) => record.state === "building");
  const beingBuilt = (tenant: TenantRows, version: number): VersionRecord => {
    const found = building(tenant);
    if (found?.version !== version) throw new Error(`Version ${version} is not being built`);
    return found;
  };

  const versions: VersionRegistry = {
    list: () => run((tenant) => structuredClone(tenant.records)),
    writeTargets: () => locked((tenant) => ({ active: active(tenant).version, building: building(tenant)?.version ?? null })),
    holdWriters: () => locked((tenant) => structuredClone(tenant.records)),
    startBuild: (now) =>
      locked((tenant) => {
        const highWaterPosition = tenant.events.at(-1)?.position ?? 0;
        const fromTheBeginning = { highWaterPosition, rebuiltThrough: 0, unreadableEvents: 0 };
        let record = building(tenant);
        const start = buildStartFor(record);
        if (record === undefined) {
          const version = tenant.records.at(-1)!.version + 1;
          record = { version, state: "building", createdAt: now, activatedAt: null, retiredAt: null, ...fromTheBeginning };
          tenant.records.push(record);
        } else if (start === "restarted") {
          Object.assign(record, fromTheBeginning);
        }
        return structuredClone({ record, start });
      }),
    recordProgress: (version, through, unreadable) =>
      locked((tenant) => {
        const record = beingBuilt(tenant, version);
        record.rebuiltThrough = through;
        record.unreadableEvents += unreadable;
      }),
    promote: (version, now) =>
      locked((tenant) => {
        const next = beingBuilt(tenant, version);
        const old = active(tenant);
        Object.assign(old, { state: "retired", retiredAt: now });
        Object.assign(next, { state: "active", activatedAt: now });
        return old.version;
      }),
  };

  const writer: ProjectionWriter = {
    lockSummary: (version, marketId) =>
      locked((tenant) => {
        const { summaries } = versionOf(tenant, version);
        const id = marketId.toLowerCase();
        const summary = summaries.get(id) ?? emptySummary(id);
        summaries.set(id, summary);
        return structuredClone(summary);
      }),
    saveSummary: (version, summary) =>
      run((tenant) => {
        versionOf(tenant, version).summaries.set(summary.marketId, structuredClone(summary));
      }),
    insertPoint: (version, point) =>
      run((tenant) => {
        const { summaries, points } = versionOf(tenant, version);
        if (!summaries.has(point.marketId)) throw new Error(`Market ${point.marketId} has no summary`);
        if (points.has(pointKey(point))) return false;
        points.set(pointKey(point), structuredClone(point));
        return true;
      }),
    findPoint: (version, marketId, sequence) =>
      run((tenant) => structuredClone(versionOf(tenant, version).points.get(`${marketId.toLowerCase()}/${sequence}`) ?? null)),
  };

  const upkeep: VersionUpkeep = {
    countRows: (version) =>
      run((tenant) => {
        const { summaries, points } = versionOf(tenant, version);
        return { summaries: summaries.size, points: points.size };
      }),
    differingMarkets: (a, b, limit) =>
      run((tenant) => {
        const [first, second] = [versionOf(tenant, a), versionOf(tenant, b)];
        const differing = new Set<string>();
        for (const id of new Set([...first.summaries.keys(), ...second.summaries.keys()])) {
          if (!isDeepStrictEqual(first.summaries.get(id), second.summaries.get(id))) differing.add(id);
        }
        for (const key of new Set([...first.points.keys(), ...second.points.keys()])) {
          const [one, other] = [first.points.get(key), second.points.get(key)];
          if (!isDeepStrictEqual(one, other)) differing.add((one ?? other)!.marketId);
        }
        return [...differing].sort().slice(0, limit);
      }),
    deleteRetired: (version, limit) =>
      run((tenant) => {
        if (tenant.records.find((record) => record.version === version)?.state !== "retired") return 0;
        const { summaries, points } = versionOf(tenant, version);
        let deleted = 0;
        for (const rows of [points, summaries]) {
          for (const key of [...rows.keys()].slice(0, limit - deleted)) {
            rows.delete(key);
            deleted += 1;
          }
        }
        return deleted;
      }),
  };

  /** A read of the active version. */
  const read = <T>(operation: (version: Version) => T): Promise<T> =>
    run((tenant) => structuredClone(operation(versionOf(tenant, active(tenant).version))));
  const pointsOf = ({ points }: Version, marketId: string): PricePoint[] =>
    [...points.values()].filter((point) => point.marketId === marketId.toLowerCase());

  const queries: MarketQueries = {
    findMarket: (marketId) => read(({ summaries }) => summaries.get(marketId.toLowerCase()) ?? null),
    listMarkets: ({ status, beforeId, limit }) =>
      read(({ summaries }) =>
        beforeId !== null && !isUuid(beforeId)
          ? []
          : [...summaries.values()]
              .filter((summary) => isListed(summary) && (status === null || summary.status === status))
              .filter((summary) => beforeId === null || summary.marketId < beforeId.toLowerCase())
              .sort((a, b) => compare(b.marketId, a.marketId))
              .slice(0, limit),
      ),
    findListed: (marketIds) =>
      read(({ summaries }) => {
        const wanted = new Set(marketIds.map((id) => id.toLowerCase()));
        return [...summaries.values()].filter((summary) => wanted.has(summary.marketId) && isListed(summary));
      }),
    hasPoint: (marketId, sequence) => read((version) => pointsOf(version, marketId).some((point) => point.sequence === sequence)),
    priceSlices: (starts, { interval, to, limit }) =>
      read((version) => {
        const slice = (marketId: string, from: Date): PriceSlice => {
          const points = pointsOf(version, marketId);
          return {
            previousCloseYesMicro: points.filter(({ at }) => at < from).sort(byTime).at(-1)?.yesPriceMicro ?? null,
            candles: toCandles(
              points.filter(({ at }) => at >= from && at < to),
              interval,
            ).slice(0, limit),
          };
        };
        return new Map([...starts].map(([marketId, from]) => [marketId, slice(marketId, from)]));
      }),
  };

  return { ...serviceData(access), eventLog, versions, writer, upkeep, queries };
}

/**
 * A store in memory, for tests and for local runs without a database. A transaction works on a copy of the data that
 * replaces the data when it ends well. Transactions run one after another, and a call outside them waits for the one
 * that is running, so inside a transaction only the data it was given may be used.
 *
 * With `autoProvision` a tenant is registered when first asked for, since no TenantCreated reaches a local run.
 */
export class MemoryStore implements Store {
  private world: World = { tenants: new Map(), inbox: new Map(), parked: new Map() };
  private queue: Promise<unknown> = Promise.resolve();

  private readonly access: Access = {
    inTransaction: false,
    run: (operation) => this.enqueue(() => operation(this.world)),
  };

  readonly direct: ServiceData = serviceData(this.access);

  constructor(private readonly options: { autoProvision?: boolean; logger?: Logger } = {}) {}

  transaction<T>(work: (data: ServiceData) => Promise<T>): Promise<T> {
    return this.inTransaction((access) => work(serviceData(access)));
  }

  async findTenant(tenantId: string): Promise<TenantStore | null> {
    if (!isUuid(tenantId)) return null;
    const id = tenantId.toLowerCase();
    if (!(await this.access.run((world) => world.tenants.has(id)))) {
      if (this.options.autoProvision !== true) return null;
      this.options.logger?.info({ tenantId: id }, "Tenant provisioned on first use");
      return this.ensureTenant(id);
    }
    return this.storeOf(id);
  }

  async ensureTenant(tenantId: string): Promise<TenantStore> {
    await this.transaction(({ tenants }) => tenants.provision(tenantId, new Date()));
    return this.storeOf(tenantId.toLowerCase());
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  private storeOf(tenantId: string): TenantStore {
    return {
      tenantId,
      direct: tenantData(tenantId, this.access),
      transaction: (work) => this.inTransaction((access) => work(tenantData(tenantId, access))),
    };
  }

  private inTransaction<T>(work: (access: Access) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const draft = structuredClone(this.world);
      // The queue is this transaction's until it ends, so its operations run at once.
      const result = await work({ inTransaction: true, run: (operation) => new Promise((resolve) => resolve(operation(draft))) });
      this.world = draft;
      return result;
    });
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const turn = this.queue.then(operation);
    this.queue = turn.catch(() => undefined);
    return turn;
  }
}
