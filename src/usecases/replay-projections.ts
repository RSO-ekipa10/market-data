import { readMarketMessage } from "../domain/consumed.js";
import type { BuildStart } from "../domain/rebuild.js";
import { applyToVersion } from "./apply-event.js";
import type { LoggedEvent } from "./ports/event-log.js";
import type { Clock, Logger } from "./ports/runtime.js";
import type { Store, TenantData, TenantStore } from "./ports/store.js";
import type { VersionRecord } from "./ports/versions.js";
import { requireTenant } from "./tenant-access.js";

export const DEFAULT_BATCH_SIZE = 500;
export const MAX_BATCH_SIZE = 1000;
/**
 * A batch holds off the tenant's live events, and a consumer handles one message at a time for all tenants, so a batch
 * also ends once it has run this long. The last step, which compares the versions and switches, has no such limit: a
 * live event that waits too long for it fails and comes again.
 */
export const BATCH_TIME_LIMIT_MS = 1000;
const DELETE_BATCH_SIZE = 5000;
const DIFFERENCES_REPORTED = 100;

export interface ReplayRequest {
  tenantId: string;
  batchSize?: number;
  /** Leaves the rows of retired versions where they are. */
  keepOld?: boolean;
  /** Switches even though some logged events could not be read; the new version is then without them. */
  allowUnreadable?: boolean;
}

export interface ReplayReport {
  tenantId: string;
  /**
   * "held": the new version is built but not switched to, since some logged events could not be read.
   * "finished_elsewhere": another run switched to it first.
   */
  outcome: "switched" | "held" | "finished_elsewhere";
  start: BuildStart;
  version: number;
  /** The logged events this run projected. */
  applied: number;
  /** The logged events this run passed over because their type is not projected. */
  notProjected: number;
  /** The logged events the build could not read, over all its runs. */
  unreadable: number;
  /** Markets in which the old and the new version differ, the first 100. */
  differences: string[];
  /** What the new version holds; null when this run did not compare it. */
  rows: { summaries: number; points: number } | null;
  /** Rows of retired versions this run deleted. */
  removedRows: number;
}

type Comparison = Pick<ReplayReport, "unreadable" | "differences" | "rows">;

/** What one transaction of the rebuild did. */
type Turn =
  | { kind: "read"; applied: number; notProjected: number; unreadable: number }
  | ({ kind: "switched" | "held" } & Comparison)
  | { kind: "finished_elsewhere" };

/**
 * Projects a tenant's logged events into a new version of its read model while the consumers go on writing, then makes
 * that version the one that is read (ADR-032, ADR-058). It reads in batches, each committed with its progress, so a run
 * that is stopped is taken up by the next one. Events logged from the start of the build on reach the new version
 * through the consumers.
 */
export class ReplayProjections {
  constructor(private readonly deps: { store: Store; clock: Clock; logger: Logger }) {}

  async run(request: ReplayRequest): Promise<ReplayReport> {
    const { store, clock, logger } = this.deps;
    const { batchSize = DEFAULT_BATCH_SIZE, keepOld = false, allowUnreadable = false } = request;
    const tenant = await requireTenant(store, request.tenantId);
    const { tenantId } = tenant;
    // Also finishes what an interrupted run, or one that kept its old version, left behind.
    const removedBefore = keepOld ? 0 : await this.deleteRetired(tenant);

    // A transaction of its own: startBuild must not follow the hold that the later ones take.
    const { record, start } = await tenant.transaction(({ versions }) => versions.startBuild(clock.now()));
    const { version } = record;
    logger.info({ tenantId, version, start, highWaterPosition: record.highWaterPosition, rebuiltThrough: record.rebuiltThrough }, "A rebuild runs");

    const report: ReplayReport = {
      tenantId, outcome: "finished_elsewhere", start, version, applied: 0, notProjected: 0, unreadable: record.unreadableEvents,
      differences: [], rows: null, removedRows: removedBefore,
    };
    for (;;) {
      const turn = await tenant.transaction((data) => this.turn(data, version, batchSize, allowUnreadable));
      if (turn.kind === "read") {
        report.applied += turn.applied;
        report.notProjected += turn.notProjected;
        report.unreadable += turn.unreadable;
        continue;
      }
      if (turn.kind === "finished_elsewhere") break;
      const { kind, ...comparison } = turn;
      Object.assign(report, comparison, { outcome: kind });
      // After a switch to a version that differs, the old one stays until the next run, to be compared.
      if (kind === "switched" && !keepOld && comparison.differences.length === 0) report.removedRows += await this.deleteRetired(tenant);
      break;
    }
    logger[report.outcome === "held" ? "warn" : "info"]({ ...report }, "The rebuild ended");
    return report;
  }

  /** Reads the next batch of logged events or, when the build has read them all, compares and switches. */
  private async turn(data: TenantData, version: number, batchSize: number, allowUnreadable: boolean): Promise<Turn> {
    const records = await data.versions.holdWriters();
    const build = records.find((record) => record.version === version);
    if (build?.state !== "building") return { kind: "finished_elsewhere" };
    // The mark is taken from the record every time: another run may have started the build again since this one began,
    // with a later mark, and this one must read up to that before it may switch.
    const mark = build.highWaterPosition ?? 0;
    if (build.rebuiltThrough < mark) return this.readBatch(data, build, mark, batchSize);
    return this.compareAndSwitch(data, records, build, allowUnreadable);
  }

  private async readBatch(data: TenantData, build: VersionRecord, mark: number, batchSize: number): Promise<Turn> {
    const { clock } = this.deps;
    const startedAt = clock.now().getTime();
    const events = await data.eventLog.readBetween(build.rebuiltThrough, mark, batchSize);
    const read = { kind: "read" as const, applied: 0, notProjected: 0, unreadable: 0 };
    // Positions have gaps, so progress is the position of the last event read; with none left it is the mark itself.
    let through = mark;
    for (const logged of events) {
      read[await this.project(data, build.version, logged)] += 1;
      through = logged.position;
      if (clock.now().getTime() - startedAt >= BATCH_TIME_LIMIT_MS) break;
    }
    await data.versions.recordProgress(build.version, through, read.unreadable);
    return read;
  }

  private async project(data: TenantData, version: number, logged: LoggedEvent): Promise<"applied" | "notProjected" | "unreadable"> {
    const event = readMarketMessage(logged.body);
    if (event.disposition === "projected") {
      await applyToVersion(data.writer, version, event);
      return "applied";
    }
    if (event.disposition === "stored" && event.cause === "other_type") return "notProjected";
    const { eventId, position } = logged;
    this.deps.logger.warn({ eventId, position, version, reason: event.reason }, "A logged event cannot be read");
    return "unreadable";
  }

  private async compareAndSwitch(data: TenantData, records: VersionRecord[], build: VersionRecord, allowUnreadable: boolean): Promise<Turn> {
    const active = records.find((record) => record.state === "active")!;
    const comparison: Comparison = {
      unreadable: build.unreadableEvents,
      differences: await data.upkeep.differingMarkets(active.version, build.version, DIFFERENCES_REPORTED),
      rows: await data.upkeep.countRows(build.version),
    };
    if (build.unreadableEvents > 0 && !allowUnreadable) return { kind: "held", ...comparison };
    await data.versions.promote(build.version, this.deps.clock.now());
    return { kind: "switched", ...comparison };
  }

  /** A few thousand rows at a time, each batch committed on its own. */
  private async deleteRetired(tenant: TenantStore): Promise<number> {
    let deleted = 0;
    for (const { version, state } of await tenant.direct.versions.list()) {
      if (state !== "retired") continue;
      for (;;) {
        const batch = await tenant.transaction(({ upkeep }) => upkeep.deleteRetired(version, DELETE_BATCH_SIZE));
        if (batch === 0) break;
        deleted += batch;
      }
    }
    return deleted;
  }
}
