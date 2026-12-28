import type { Inbox, ParkingLot } from "./delivery.js";
import type { EventLog } from "./event-log.js";
import type { MarketQueries, ProjectionWriter, VersionUpkeep } from "./read-model.js";
import type { VersionRegistry } from "./versions.js";

// Where the ports of this folder are reached. Everything about a tenant lives in a schema of its own, so no query carries a
// tenant id. Two stores implement this, PostgreSQL and memory, and pass the same tests.

export interface TenantDirectory {
  /** Creates the tenant's schema if missing and registers the tenant. Inside a transaction only. */
  provision(tenantId: string, now: Date): Promise<void>;
  /** Sorted. */
  listIds(): Promise<string[]>;
}

/** What no single tenant owns. */
export interface ServiceData {
  tenants: TenantDirectory;
  inbox: Inbox;
  parking: ParkingLot;
}

/** One tenant's data, and the shared data within reach of the same transaction. */
export interface TenantData extends ServiceData {
  eventLog: EventLog;
  versions: VersionRegistry;
  writer: ProjectionWriter;
  upkeep: VersionUpkeep;
  queries: MarketQueries;
}

export interface TenantStore {
  readonly tenantId: string;
  /** Outside a transaction: each call stands on its own. */
  readonly direct: TenantData;
  /** What the callback does through the data it is given commits together or not at all. */
  transaction<T>(work: (data: TenantData) => Promise<T>): Promise<T>;
}

export interface Store {
  readonly direct: ServiceData;
  transaction<T>(work: (data: ServiceData) => Promise<T>): Promise<T>;
  /** Null for a tenant that is not registered. Throws TenantSchemaMissing for one whose stored data is gone. */
  findTenant(tenantId: string): Promise<TenantStore | null>;
  /**
   * The same, registering the tenant first when needed. For ids named by the publishers' events only, never by a
   * request: the events of a tenant can arrive before its TenantCreated.
   */
  ensureTenant(tenantId: string, now: Date): Promise<TenantStore>;
  ping(): Promise<void>;
}
