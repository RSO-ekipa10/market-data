import { describe, expect, it } from "vitest";
import type { ProjectionEvent } from "../../src/domain/consumed.js";
import { toCandles } from "../../src/domain/history.js";
import { foldEvents, pointOf } from "../../src/domain/projection.js";
import { applyToVersion } from "../../src/usecases/apply-event.js";
import type { ParkedMessage } from "../../src/usecases/ports/delivery.js";
import type { ReceivedEvent } from "../../src/usecases/ports/event-log.js";
import type { Store, TenantStore } from "../../src/usecases/ports/store.js";
import { RAIN, SNOW, marketClosed, marketOpened, marketResolved, minute, projected, tradeExecuted } from "./fakes.js";

// What every Store does, run against the memory store and against PostgreSQL. Each test takes tenants and consumer
// names of its own, so they can share one database.

let taken = 0;
const freshId = (): string => `00000000-0000-7000-9000-${String(++taken).padStart(12, "0")}`;

const unlisted = "018f3c1e-7a00-7000-8000-000000000103";

const events: ProjectionEvent[] = [
  projected(marketOpened()),
  projected(marketClosed()),
  projected(marketResolved({ outcome: "NO" })),
  projected(tradeExecuted(1, 450_000)),
  projected(tradeExecuted(2, 520_000, { executedAt: minute(1).toISOString() })),
  projected(tradeExecuted(3, 480_000, { executedAt: minute(70).toISOString() })),
  projected(marketOpened({ marketId: SNOW, startingPrice: 0.7 })),
  projected(tradeExecuted(1, 710_000, { marketId: SNOW })),
  // A market known from a trade only: it has a summary, and no list shows it.
  projected(tradeExecuted(4, 300_000, { marketId: unlisted })),
];

const expected = foldEvents(events);
const pointsOf = (marketId: string) => [...expected.points.values()].filter((point) => point.marketId === marketId);

/** A repeatable shuffle (a linear congruential generator). */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed;
  return items
    .map((item) => ({ item, key: (state = (state * 48_271) % 2_147_483_647) }))
    .sort((a, b) => a.key - b.key)
    .map(({ item }) => item);
}

const apply = (tenant: TenantStore, event: ProjectionEvent, version = 1): Promise<boolean> =>
  tenant.transaction(async ({ writer }) => (await applyToVersion(writer, version, event)) !== null);

async function applyAll(tenant: TenantStore, all: readonly ProjectionEvent[] = events, version = 1): Promise<void> {
  for (const event of all) await apply(tenant, event, version);
}

const received = (overrides: Partial<ReceivedEvent> = {}): ReceivedEvent => {
  const eventId = freshId();
  return { eventId, eventType: "si.example.Happened.v1", marketId: RAIN, body: { id: eventId, data: { list: [1, "two", null] } }, receivedAt: minute(0), ...overrides };
};

export function describeStore(create: () => Store): void {
  const tenantStore = (id = freshId()): Promise<TenantStore> => create().ensureTenant(id, minute(0));

  describe("tenants", () => {
    it("knows a tenant once it is provisioned, in a transaction only", async () => {
      const store = create();
      const id = freshId();
      expect(await store.findTenant(id)).toBeNull();
      expect(await store.findTenant("no-uuid")).toBeNull();
      await expect(store.direct.tenants.provision(id, minute(0))).rejects.toThrow("inside a transaction");
      await store.transaction(async ({ tenants }) => {
        await tenants.provision(id, minute(0));
        await tenants.provision(id, minute(1));
      });
      expect((await store.findTenant(id.toUpperCase()))?.tenantId).toBe(id);
      expect(await store.direct.tenants.listIds()).toContain(id);
    });

    it("leaves nothing of a transaction that failed", async () => {
      const store = create();
      const id = freshId();
      const failed = store.transaction(async ({ tenants }) => {
        await tenants.provision(id, minute(0));
        throw new Error("later step");
      });
      await expect(failed).rejects.toThrow("later step");
      expect(await store.findTenant(id)).toBeNull();

      const tenant = await tenantStore();
      const append = tenant.transaction(async ({ eventLog, writer }) => {
        await eventLog.append(received());
        await applyToVersion(writer, 1, events[0]!);
        throw new Error("later step");
      });
      await expect(append).rejects.toThrow("later step");
      expect(await tenant.direct.eventLog.readBetween(0, 100, 10)).toEqual([]);
      expect(await tenant.direct.queries.findMarket(RAIN)).toBeNull();
    });

    it("keeps one tenant's markets from another", async () => {
      const store = create();
      const [one, other] = [await store.ensureTenant(freshId(), minute(0)), await store.ensureTenant(freshId(), minute(0))];
      await applyAll(one);
      expect(await other.direct.queries.findMarket(RAIN)).toBeNull();
      const slices = await other.direct.queries.priceSlices(new Map([[RAIN, minute(0)]]), { interval: "1h", to: minute(1000), limit: 100 });
      expect(slices.get(RAIN)).toEqual({ previousCloseYesMicro: null, candles: [] });
      expect(await other.direct.upkeep.countRows(1)).toEqual({ summaries: 0, points: 0 });
    });
  });

  describe("applying events", () => {
    it.each([1, 2, 3, 4])("gives what the domain folds, in shuffled order %i with every event twice", async (seed) => {
      const tenant = await tenantStore();
      await applyAll(tenant, shuffled([...events, ...events], seed));
      const { queries, upkeep } = tenant.direct;
      for (const [marketId, summary] of expected.summaries) {
        expect(await queries.findMarket(marketId)).toEqual(summary);
        const range = { interval: "1h", to: minute(1000), limit: 100 } as const;
        const slices = await queries.priceSlices(new Map([[marketId, minute(-60)]]), range);
        expect(slices.get(marketId)).toEqual({ previousCloseYesMicro: null, candles: toCandles(pointsOf(marketId), "1h") });
      }
      expect(await upkeep.countRows(1)).toEqual({ summaries: expected.summaries.size, points: expected.points.size });
    });

    it("keeps a market resolved as INVALID", async () => {
      const tenant = await tenantStore();
      await applyAll(tenant, [projected(marketOpened()), projected(marketResolved({ outcome: "INVALID" }))]);
      expect((await tenant.direct.queries.findMarket(RAIN))?.resolution?.outcome).toBe("INVALID");
    });

    it("says whether an event added anything", async () => {
      const tenant = await tenantStore();
      expect([await apply(tenant, events[3]!), await apply(tenant, events[3]!)]).toEqual([true, false]);
    });

    it("loses nothing when events of a new market arrive side by side", async () => {
      const tenant = await tenantStore();
      await Promise.all(events.slice(0, 6).map((event) => apply(tenant, event)));
      expect(await tenant.direct.queries.findMarket(RAIN)).toEqual(expected.summaries.get(RAIN));
    });

    it("locks and writes in a transaction only", async () => {
      const { writer, versions } = (await tenantStore()).direct;
      await expect(writer.lockSummary(1, RAIN)).rejects.toThrow("inside a transaction");
      await expect(versions.writeTargets()).rejects.toThrow("inside a transaction");
    });
  });

  describe("the read model", () => {
    it("lists the listed markets, newest first, by status and after a market", async () => {
      const tenant = await tenantStore();
      await applyAll(tenant);
      const { queries } = tenant.direct;
      const ids = async (page: Partial<Parameters<typeof queries.listMarkets>[0]>) =>
        (await queries.listMarkets({ status: null, beforeId: null, limit: 10, ...page })).map((summary) => summary.marketId);
      expect(await ids({})).toEqual([SNOW, RAIN]);
      expect(await ids({ limit: 1 })).toEqual([SNOW]);
      expect(await ids({ beforeId: SNOW })).toEqual([RAIN]);
      expect(await ids({ status: "resolved" })).toEqual([RAIN]);
      expect(await ids({ beforeId: "x" })).toEqual([]);
      const some = await queries.findListed([RAIN.toUpperCase(), unlisted, freshId(), "x"]);
      expect(some).toEqual([expected.summaries.get(RAIN)]);
    });

    it("finds points and buckets them within a range", async () => {
      const tenant = await tenantStore();
      await applyAll(tenant);
      const { queries } = tenant.direct;
      expect([await queries.hasPoint(RAIN, 3), await queries.hasPoint(RAIN, 4), await queries.hasPoint("x", 1)]).toEqual([true, false, false]);

      const slice = async (from: Date, to = minute(1000), limit = 100) =>
        (await queries.priceSlices(new Map([[RAIN, from]]), { interval: "1m", to, limit })).get(RAIN)!;
      // From the second minute on, and without the point that lies exactly at the end.
      const inRange = pointsOf(RAIN).filter(({ at }) => at >= minute(1) && at < minute(70));
      expect((await slice(minute(1), minute(70))).candles).toEqual(toCandles(inRange, "1m"));
      expect((await slice(minute(0), minute(1000), 1)).candles).toEqual(toCandles(pointsOf(RAIN), "1m").slice(0, 1));

      const priceOf = (sequence: number) => pointsOf(RAIN).find((point) => point.sequence === sequence)!.yesPriceMicro;
      expect((await slice(minute(70))).previousCloseYesMicro).toBe(priceOf(2));
      // Two points share minute 1: the higher sequence is the later one.
      expect((await slice(minute(2))).previousCloseYesMicro).toBe(priceOf(2));
      expect((await slice(minute(0))).previousCloseYesMicro).toBeNull();
    });

    it("cuts several markets at once, each from its own start", async () => {
      const tenant = await tenantStore();
      await applyAll(tenant);
      const starts = new Map([[SNOW, minute(0)], [unlisted, minute(0)], [RAIN, minute(2)], ["x", minute(0)]]);
      const slices = await tenant.direct.queries.priceSlices(starts, { interval: "1h", to: minute(1000), limit: 100 });
      expect([...slices.keys()].sort()).toEqual([...starts.keys()].sort());
      for (const [marketId, from] of starts) {
        const points = pointsOf(marketId).filter(({ at }) => at >= from);
        expect(slices.get(marketId)!.candles).toEqual(toCandles(points, "1h"));
      }
      expect(slices.get(RAIN)!.previousCloseYesMicro).not.toBeNull();
      expect(slices.get("x")).toEqual({ previousCloseYesMicro: null, candles: [] });
    });
  });

  describe("stored events", () => {
    it("keeps an event once and reads ranges of positions", async () => {
      const { eventLog } = (await tenantStore()).direct;
      const all = [received(), received({ marketId: null }), received()];
      for (const event of all) expect(await eventLog.append(event)).toBe(true);
      expect(await eventLog.append({ ...all[0]!, eventId: all[0]!.eventId.toUpperCase() })).toBe(false);

      const read = await eventLog.readBetween(0, Number.MAX_SAFE_INTEGER, 10);
      expect(read).toEqual(all.map((event, index) => ({ ...event, position: read[index]!.position })));
      const [first, second, third] = read.map((event) => event.position);
      expect((await eventLog.readBetween(first!, second!, 10)).map((event) => event.position)).toEqual([second]);
      expect((await eventLog.readBetween(first!, third!, 1)).map((event) => event.position)).toEqual([second]);
    });

    it("refuses text that PostgreSQL cannot hold", async () => {
      const { eventLog } = (await tenantStore()).direct;
      for (const text of ["\0", "\ud800"]) await expect(eventLog.append(received({ body: { text } }))).rejects.toThrow();
    });
  });

  describe("versions", () => {
    it("builds a version beside the active one and switches to it", async () => {
      const tenant = await tenantStore();
      const { versions, upkeep, queries, eventLog } = tenant.direct;
      await applyAll(tenant);
      await eventLog.append(received());

      const started = await tenant.transaction((r) => r.versions.startBuild(minute(1)));
      expect(started).toMatchObject({ start: "started", record: { version: 2, state: "building", rebuiltThrough: 0 } });
      expect(started.record.highWaterPosition).toBeGreaterThan(0);
      expect(await tenant.transaction((r) => r.versions.writeTargets())).toEqual({ active: 1, building: 2 });

      await tenant.transaction((r) => r.versions.recordProgress(2, 1, 0));
      const resumed = await tenant.transaction((r) => r.versions.startBuild(minute(2)));
      expect(resumed).toMatchObject({ start: "resumed", record: { version: 2, rebuiltThrough: 1 } });
      await tenant.transaction((r) => r.versions.recordProgress(2, 1, 3));
      await eventLog.append(received());
      const restarted = await tenant.transaction((r) => r.versions.startBuild(minute(3)));
      expect(restarted).toMatchObject({ start: "restarted", record: { rebuiltThrough: 0, unreadableEvents: 0 } });
      expect(restarted.record.highWaterPosition).toBeGreaterThan(started.record.highWaterPosition!);

      // All but the last trade of SNOW, so that one market differs.
      await applyAll(tenant, events.filter((event) => event !== events[7]), 2);
      expect(await upkeep.differingMarkets(1, 2, 10)).toEqual([SNOW]);
      await apply(tenant, events[7]!, 2);
      expect(await upkeep.differingMarkets(1, 2, 10)).toEqual([]);
      await apply(tenant, projected(tradeExecuted(9, 200_000)), 2);
      expect(await queries.hasPoint(RAIN, 9)).toBe(false);

      expect(await tenant.transaction(async (r) => {
        await r.versions.holdWriters();
        return r.versions.promote(2, minute(4));
      })).toBe(1);
      expect(await queries.hasPoint(RAIN, 9)).toBe(true);
      expect((await versions.list()).map(({ version, state, retiredAt }) => [version, state, retiredAt])).toEqual([
        [1, "retired", minute(4)],
        [2, "active", null],
      ]);
    });

    it("advances and activates the building version only", async () => {
      const tenant = await tenantStore();
      await expect(tenant.transaction((r) => r.versions.recordProgress(1, 5, 0))).rejects.toThrow("not being built");
      await expect(tenant.transaction((r) => r.versions.promote(7, minute(0)))).rejects.toThrow("not being built");
      expect(await tenant.transaction((r) => r.versions.writeTargets())).toEqual({ active: 1, building: null });
    });

    it("deletes the rows of a retired version in batches, and of no other", async () => {
      const tenant = await tenantStore();
      await applyAll(tenant);
      const deleteRetired = (limit: number) => tenant.transaction((r) => r.upkeep.deleteRetired(1, limit));
      expect(await deleteRetired(100)).toBe(0);
      await tenant.transaction(async (r) => {
        await r.versions.startBuild(minute(1));
        await r.versions.promote(2, minute(1));
      });
      const rows = expected.summaries.size + expected.points.size;
      expect(await deleteRetired(rows - 1)).toBe(rows - 1);
      expect(await tenant.direct.upkeep.countRows(1)).toEqual({ summaries: 1, points: 0 });
      expect(await deleteRetired(100)).toBe(1);
    });
  });

  it("finds a price point of one version again as it was written", async () => {
    const tenant = await tenantStore();
    const trade = projected(tradeExecuted(1, 450_000));
    await apply(tenant, trade);
    const [found, ...none] = await tenant.transaction(async ({ writer }) => [
      await writer.findPoint(1, RAIN, 1),
      await writer.findPoint(1, RAIN, 2),
      await writer.findPoint(1, SNOW, 1),
      await writer.findPoint(2, RAIN, 1),
    ]);
    expect(found).toEqual(pointOf(trade));
    expect(none).toEqual([null, null, null]);
  });

  describe("shared tables", () => {
    it("records an event once per consumer until it is purged", async () => {
      const { inbox } = create().direct;
      const entry = { consumer: `c-${freshId()}`, eventId: freshId(), eventType: "t", processedAt: minute(0) };
      expect(await inbox.wasProcessed(entry.consumer, entry.eventId)).toBe(false);
      expect([await inbox.markProcessed(entry), await inbox.markProcessed(entry)]).toEqual([true, false]);
      expect(await inbox.wasProcessed(entry.consumer, entry.eventId)).toBe(true);
      expect(await inbox.isEmpty()).toBe(false);
      expect(await inbox.wasProcessed(`${entry.consumer}-2`, entry.eventId)).toBe(false);
      expect(await inbox.markProcessed({ ...entry, consumer: `${entry.consumer}-2` })).toBe(true);
      expect(await inbox.forgetBefore(minute(0))).toBe(0);
      expect(await inbox.forgetBefore(minute(1))).toBeGreaterThanOrEqual(2);
      expect(await inbox.markProcessed(entry)).toBe(true);
      // The other tests keep nothing here that they read again.
      await inbox.forgetBefore(minute(1_000_000));
      expect(await inbox.isEmpty()).toBe(true);
    });

    it("parks a message with its bytes and never overwrites another one", async () => {
      const { parking } = create().direct;
      const consumer = `c-${freshId()}`;
      const payload = Buffer.from([0, 255, 104]);
      const event: ParkedMessage = { consumer, streamSequence: 7, subject: "events.x", payload, reason: "boom\0", deliveries: 5, parkedAt: minute(1) };
      await parking.park(event);
      await parking.park({ ...event, reason: "again", deliveries: 6 });
      await parking.park({ ...event, streamSequence: 8, parkedAt: minute(0) });
      await expect(parking.park({ ...event, payload: Buffer.from("other") })).rejects.toThrow("Another message");

      const listed = await parking.list(consumer, 10);
      expect(listed.map((parked) => [parked.streamSequence, parked.reason, parked.deliveries])).toEqual([
        [8, "boom\uFFFD", 5],
        [7, "again", 6],
      ]);
      expect(Buffer.from(listed[1]!.payload)).toEqual(payload);
      await parking.remove(consumer, 7);
      expect(await parking.list(consumer, 10)).toHaveLength(1);
      expect(await parking.list(null, 100)).toContainEqual(expect.objectContaining({ consumer, streamSequence: 8 }));
    });

    it("lists in pages, each following the last message of the one before", async () => {
      const { parking } = create().direct;
      const consumer = `c-${freshId()}`;
      const message = { consumer, subject: "s", payload: Buffer.from("p"), reason: "r", deliveries: 1 };
      // Two share a time, so the order among them is that of their sequence.
      for (const [streamSequence, at] of [[3, 1], [1, 2], [2, 1], [4, 0]] as const) {
        await parking.park({ ...message, streamSequence, parkedAt: minute(at) });
      }
      const pages: number[][] = [];
      let page = await parking.list(consumer, 2);
      while (page.length > 0) {
        pages.push(page.map((parked) => parked.streamSequence));
        const last = page.at(-1)!;
        await parking.remove(consumer, last.streamSequence);
        page = await parking.list(consumer, 2, last);
      }
      expect(pages).toEqual([[4, 2], [3, 1]]);
    });

    it("cuts a long reason without leaving half a character, when parking and when parking again", async () => {
      const { parking } = create().direct;
      const consumer = `c-${freshId()}`;
      const message: ParkedMessage = { consumer, streamSequence: 1, subject: "s", payload: Buffer.from("p"), reason: "", deliveries: 1, parkedAt: minute(0) };
      for (const lead of ["x", "y"]) {
        // The pair of the last character straddles the 2000th code unit.
        await parking.park({ ...message, reason: `${lead.repeat(1999)}\u{1F600} and more` });
        expect((await parking.list(consumer, 1))[0]!.reason).toBe(`${lead.repeat(1999)}\uFFFD`);
      }
    });
  });
}
