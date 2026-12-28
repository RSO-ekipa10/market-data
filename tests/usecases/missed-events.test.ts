import { describe, expect, it } from "vitest";
import { MissedEvents } from "../../src/usecases/missed-events.js";
import { createCore } from "../support/core.js";
import { ACME, minute, tenantCreated } from "../support/fakes.js";

describe("the check for missed events", () => {
  it("asks for a person once when nothing is stored, however many consumers ask", async () => {
    const { store, logger } = createCore();
    const missed = new MissedEvents({ data: store.direct, logger });

    await Promise.all([missed.check("TENANTS"), missed.check("MARKETS")]);
    await missed.check("TRADING");

    expect(logger.lines).toMatchObject([{ level: "error", fields: { needsPerson: true } }]);
  });

  it("says nothing about a database that has a tenant, a processed event or a parked message", async () => {
    const withTenant = createCore();
    await withTenant.createTenant(tenantCreated());
    // The inbox forgets after a while.
    await withTenant.store.direct.inbox.forgetBefore(minute(100_000));
    const withEvent = createCore();
    await withEvent.store.direct.inbox.markProcessed({ consumer: "markets", eventId: ACME, eventType: "t", processedAt: minute(0) });

    const withParked = createCore();
    await withParked.store.direct.parking.park({
      consumer: "markets", streamSequence: 1, subject: "chance.x", payload: Buffer.from("{"), reason: "not JSON", deliveries: 1, parkedAt: minute(0),
    });

    for (const { store, logger } of [withTenant, withEvent, withParked]) {
      logger.lines.length = 0;
      await new MissedEvents({ data: store.direct, logger }).check("MARKETS");
      expect(logger.lines).toEqual([]);
    }
  });
});
