import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INBOX_RETENTION_MS, InboxPurge } from "../../src/adapters/maintenance.js";
import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { RecordingLogger } from "../support/core.js";
import { START } from "../support/fakes.js";

const HOUR = 60 * 60_000;

describe("the inbox purge", () => {
  beforeEach(() => vi.useFakeTimers({ now: START }));
  afterEach(() => vi.useRealTimers());

  function setUp() {
    const { inbox } = new MemoryStore().direct;
    const logger = new RecordingLogger();
    const purge = new InboxPurge({ inbox, clock: { now: () => new Date() }, logger });
    const entry = (eventId: string, age: number) => ({ consumer: "markets", eventId, eventType: "a.v1", processedAt: new Date(Date.now() - age) });
    /** Whether the entry is still there, found by trying to add it again. */
    const known = async (eventId: string): Promise<boolean> => !(await inbox.markProcessed(entry(eventId, 0)));
    return { inbox, logger, purge, entry, known };
  }

  it("removes what no redelivery can still name, at start and every hour after", async () => {
    const { inbox, purge, entry, known } = setUp();
    await inbox.markProcessed(entry("expired", INBOX_RETENTION_MS + 1));
    await inbox.markProcessed(entry("expiring", INBOX_RETENTION_MS - HOUR / 2));

    purge.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(await known("expired")).toBe(false);

    await vi.advanceTimersByTimeAsync(HOUR);
    expect(await known("expiring")).toBe(false);
    await purge.stop();
  });

  it("goes on after a failure, and not after stop", async () => {
    const { inbox, logger, purge } = setUp();
    const forget = vi.spyOn(inbox, "forgetBefore").mockRejectedValueOnce(new Error("database down"));

    purge.start();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(logger.messages("warn")).toEqual(["The inbox purge failed; it runs again in an hour"]);
    expect(forget).toHaveBeenCalledTimes(2);

    await purge.stop();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(forget).toHaveBeenCalledTimes(2);
  });
});
