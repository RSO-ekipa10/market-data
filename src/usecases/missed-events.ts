import type { Logger } from "./ports/runtime.js";
import type { ServiceData } from "./ports/store.js";

/**
 * Whether the database was lost while the broker still remembers how far it was read: whatever was acknowledged before
 * does not come again by itself, and nothing else would tell. An older copy of the database cannot be told from a
 * current one here.
 */
export class MissedEvents {
  private reported = false;

  constructor(private readonly deps: { data: Pick<ServiceData, "tenants" | "inbox" | "parking">; logger: Logger }) {}

  /** For a consumer that goes on from a position the broker kept, before it reads. */
  async check(stream: string): Promise<void> {
    const { data, logger } = this.deps;
    if (this.reported || !(await data.inbox.isEmpty()) || (await data.tenants.listIds()).length > 0) return;
    // A message that was parked is acknowledged too.
    if ((await data.parking.list(null, 1)).length > 0) return;
    // Another consumer may have asked at the same time.
    if (this.reported) return;
    this.reported = true;
    logger.error({ stream, needsPerson: true }, "The database is empty, but events were acknowledged before: they do not come again by themselves; see \"After a restore\" in the README");
  }
}
