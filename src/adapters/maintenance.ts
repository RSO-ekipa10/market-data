import type { Inbox } from "../usecases/ports/delivery.js";
import type { Clock, Logger } from "../usecases/ports/runtime.js";
import { inSpan } from "./tracing/span.js";

/**
 * The publishers keep a message for 30 days, so none can be delivered again after that; one day more covers clocks
 * that differ and a consumer that was down. Raise it if a publisher keeps its stream longer. The event log is never
 * purged.
 */
export const INBOX_RETENTION_MS = 31 * 24 * 60 * 60_000;

const HOUR_MS = 60 * 60_000;

/** Purges old inbox entries, once at start and then every hour, each time in a trace of its own. Every replica does it: a second purge finds nothing. */
export class InboxPurge {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly deps: { inbox: Inbox; clock: Clock; logger: Logger }) {}

  start(): void {
    if (this.timer !== null) return;
    const purge = (): void => {
      // One after another, should a purge ever take longer than the hour.
      this.running = this.running.then(() => inSpan("inbox-purge", {}, () => this.purge())).catch(() => undefined);
    };
    this.timer = setInterval(purge, HOUR_MS);
    this.timer.unref();
    purge();
  }

  /** Waits for the purge in progress. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  /** Rejects after a failure is logged, for the trace to know. */
  private async purge(): Promise<void> {
    const { inbox, clock, logger } = this.deps;
    try {
      const deleted = await inbox.forgetBefore(new Date(clock.now().getTime() - INBOX_RETENTION_MS));
      if (deleted > 0) logger.info({ deleted }, "Purged old inbox entries");
    } catch (error) {
      logger.warn({ err: error }, "The inbox purge failed; it runs again in an hour");
      throw error;
    }
  }
}
