import type { BuildStart } from "../../domain/rebuild.js";

// The versions of a tenant's read model (ADR-032, ADR-058). One is active and answers the reads. A rebuild fills a
// second one beside it, which then takes its place.

export interface VersionRecord {
  version: number;
  state: "building" | "active" | "retired";
  createdAt: Date;
  activatedAt: Date | null;
  retiredAt: Date | null;
  /** The highest logged position when the build started; null for the first version, which was never built. */
  highWaterPosition: number | null;
  /** The position of the last logged event the build has read. */
  rebuiltThrough: number;
  /** Logged events the build could not read. */
  unreadableEvents: number;
}

export interface WriteTargets {
  active: number;
  building: number | null;
}

/** Every method but `list` needs a transaction, which keeps the locks it takes until it ends. */
export interface VersionRegistry {
  /** Every version, oldest first. */
  list(): Promise<VersionRecord[]>;
  /**
   * The versions a live event goes into. Call it after `EventLog.append`: the event is then either below the high-water
   * mark of a build that starts now, or it sees the building version. Live writers do not wait for one another.
   */
  writeTargets(): Promise<WriteTargets>;
  /**
   * Waits for the tenant's live writers, holds off new ones and returns every version. A batch of a rebuild and the
   * switch begin with it. It must not come before `startBuild` in the same transaction: `startBuild` waits for writers
   * that have appended, and such a writer may be waiting for this hold.
   */
  holdWriters(): Promise<VersionRecord[]>;
  /**
   * The building version, created when there is none. One that met unreadable events is set back to the beginning with
   * a new high-water mark, since the reader may have been fixed since; its rows stay, as applying an event twice changes
   * nothing. Waits for live writers that have appended and for a running batch.
   */
  startBuild(now: Date): Promise<{ record: VersionRecord; start: BuildStart }>;
  /** Moves the building version's progress to `through` and counts the batch's unreadable events. */
  recordProgress(version: number, through: number, unreadable: number): Promise<void>;
  /** The building version becomes the active one; returns the version it retired. */
  promote(version: number, now: Date): Promise<number>;
}
