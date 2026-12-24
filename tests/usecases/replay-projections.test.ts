import { describe, expect, it } from "vitest";
import type { Store } from "../../src/usecases/ports/store.js";
import { TenantNotReady } from "../../src/usecases/errors.js";
import { BATCH_TIME_LIMIT_MS, ReplayProjections } from "../../src/usecases/replay-projections.js";
import { createCore } from "../support/core.js";
import { ACME, RAIN, SNOW, marketClosed, marketOpened, minute, tenantCreated, tradeExecuted } from "../support/fakes.js";

type Core = ReturnType<typeof createCore>;

/** Called before the n-th transaction of a rebuild: 1 starts the build, each later one is a batch or the switch. */
type Before = (turn: number) => unknown;

/** The core's store, with a say before every transaction of a rebuild. */
function watched(core: Core, before: Before): Store {
  let turns = 0;
  return {
    ...core.store,
    direct: core.store.direct,
    ping: () => core.store.ping(),
    transaction: (work) => core.store.transaction(work),
    ensureTenant: (tenantId) => core.store.ensureTenant(tenantId),
    findTenant: async (tenantId) => {
      const tenant = await core.store.findTenant(tenantId);
      return (
        tenant && {
          tenantId: tenant.tenantId,
          direct: tenant.direct,
          transaction: async (work) => {
            await before(++turns);
            return tenant.transaction(work);
          },
        }
      );
    },
  };
}

const replayOf = (core: Core, before: Before = () => undefined): ReplayProjections =>
  new ReplayProjections({ store: watched(core, before), clock: core.clock, logger: core.logger });

const history = [
  marketOpened(),
  tradeExecuted(1, 450_000),
  tradeExecuted(2, 520_000),
  marketOpened({ marketId: SNOW }),
  tradeExecuted(1, 610_000, { marketId: SNOW }),
  marketClosed(),
];
/** A trade whose price no reader of this version accepts. */
const unreadable = () => tradeExecuted(7, 500_000, { yesPriceMicro: "half" });

async function seeded(bodies: Record<string, unknown>[] = history): Promise<Core> {
  const core = createCore();
  await core.createTenant(tenantCreated());
  await core.receiveAll(bodies);
  return core;
}

async function stateOf(core: Core) {
  const { versions, upkeep, queries } = (await core.tenant(ACME)).direct;
  const records = await versions.list();
  return {
    versions: records.map(({ version, state }) => `${version} ${state}`),
    rows: await Promise.all(records.map(({ version }) => upkeep.countRows(version))),
    markets: await queries.listMarkets({ status: null, beforeId: null, limit: 10 }),
  };
}

describe("rebuilding a tenant's read model", () => {
  it("fills a new version from the log, switches to it and deletes the old rows", async () => {
    const other = { ...marketOpened(), type: "si.chance.markets.MarketFunded.v1" };
    const core = await seeded([...history, other]);
    const before = await stateOf(core);

    const report = await replayOf(core).run({ tenantId: ACME });

    expect(report).toEqual({
      tenantId: ACME, outcome: "switched", start: "started", version: 2, applied: 6, notProjected: 1, unreadable: 0,
      differences: [], rows: { summaries: 2, points: 5 }, removedRows: 7,
    });
    expect(await stateOf(core)).toEqual({
      versions: ["1 retired", "2 active"],
      rows: [{ summaries: 0, points: 0 }, { summaries: 2, points: 5 }],
      markets: before.markets,
    });
  });

  it("keeps the old rows when asked, until the next run", async () => {
    const core = await seeded();
    const kept = await replayOf(core).run({ tenantId: ACME, keepOld: true });
    expect([kept.outcome, kept.removedRows]).toEqual(["switched", 0]);
    expect((await stateOf(core)).rows[0]).toEqual({ summaries: 2, points: 5 });

    const next = await replayOf(core).run({ tenantId: ACME });
    expect(next.removedRows).toBe(14);
    expect((await stateOf(core)).rows).toEqual([{ summaries: 0, points: 0 }, { summaries: 0, points: 0 }, { summaries: 2, points: 5 }]);
  });

  it("switches a tenant without events to an empty version, and refuses a tenant that is not set up", async () => {
    const core = await seeded([]);
    expect((await replayOf(core).run({ tenantId: ACME })).outcome).toBe("switched");
    await expect(replayOf(core).run({ tenantId: SNOW })).rejects.toThrow(TenantNotReady);
  });

  it("commits each batch with the position it has read, and answers from the old version until the switch", async () => {
    const core = await seeded();
    const progress: string[] = [];
    await replayOf(core, async () => {
      const records = await (await core.tenant(ACME)).direct.versions.list();
      progress.push(records.map((record) => `${record.state}:${record.rebuiltThrough}`).join(" "));
    }).run({ tenantId: ACME, batchSize: 4, keepOld: true });
    expect(progress).toEqual(["active:0", "active:0 building:0", "active:0 building:4", "active:0 building:6"]);
  });

  it("ends a batch that has run too long", async () => {
    const core = await seeded();
    let now = 0;
    core.clock.now = () => new Date((now += BATCH_TIME_LIMIT_MS / 2));
    let turns = 0;
    const report = await replayOf(core, (turn) => (turns = turn)).run({ tenantId: ACME, keepOld: true });
    // The start, three batches of two events each and the switch.
    expect([turns, report.applied]).toEqual([5, 6]);
  });

  it("takes up a stopped run where it was", async () => {
    const core = await seeded();
    const stopped = replayOf(core, (turn) => {
      if (turn === 3) throw new Error("stopped");
    });
    await expect(stopped.run({ tenantId: ACME, batchSize: 4 })).rejects.toThrow("stopped");

    const report = await replayOf(core).run({ tenantId: ACME, batchSize: 4 });
    expect([report.start, report.version, report.applied, report.differences]).toEqual(["resumed", 2, 2, []]);
  });

  it("loses no event that arrives while it runs", async () => {
    const core = await seeded();
    const late = [tradeExecuted(3, 700_000), tradeExecuted(2, 300_000, { marketId: SNOW })];
    const report = await replayOf(core, async (turn) => {
      const body = late[turn - 3];
      if (body !== undefined) await core.receive(body);
    }).run({ tenantId: ACME, batchSize: 3 });

    expect([report.outcome, report.differences, report.rows]).toEqual(["switched", [], { summaries: 2, points: 7 }]);
    const { queries } = (await core.tenant(ACME)).direct;
    expect([await queries.hasPoint(RAIN, 3), await queries.hasPoint(SNOW, 2)]).toEqual([true, true]);
  });

  it("stops when another run has switched to the version", async () => {
    const core = await seeded();
    let second: Promise<unknown> | undefined;
    const report = await replayOf(core, async (turn) => {
      if (turn === 3) await (second = replayOf(core).run({ tenantId: ACME }));
    }).run({ tenantId: ACME, batchSize: 2 });

    expect(await second).toMatchObject({ outcome: "switched", start: "resumed", version: 2 });
    expect([report.outcome, report.applied, report.rows]).toEqual(["finished_elsewhere", 2, null]);
    expect((await stateOf(core)).versions).toEqual(["1 retired", "2 active"]);
  });

  it("shows the markets that differ and keeps the old version for them", async () => {
    const core = await seeded();
    // As a version before this one would have left it: logged, but not projected.
    const body = tradeExecuted(2, 300_000, { marketId: SNOW });
    const { eventLog } = (await core.tenant(ACME)).direct;
    await eventLog.append({ eventId: String(body["id"]), eventType: String(body["type"]), marketId: SNOW, body, receivedAt: minute(0) });

    const report = await replayOf(core).run({ tenantId: ACME });
    expect([report.outcome, report.differences, report.removedRows]).toEqual(["switched", [SNOW], 0]);
    expect((await stateOf(core)).rows[0]).toEqual({ summaries: 2, points: 5 });
  });
});

describe("a rebuild that meets an event it cannot read", () => {
  it("does not switch, and reads everything again on the next run", async () => {
    const core = await seeded([...history, unreadable()]);
    const held = await replayOf(core).run({ tenantId: ACME });
    expect([held.outcome, held.unreadable, held.removedRows]).toEqual(["held", 1, 0]);
    expect((await stateOf(core)).versions).toEqual(["1 active", "2 building"]);

    const again = await replayOf(core).run({ tenantId: ACME });
    expect([again.outcome, again.start, again.applied, again.unreadable]).toEqual(["held", "restarted", 6, 1]);
  });

  it("switches without it when allowed to", async () => {
    const core = await seeded([...history, unreadable()]);
    const report = await replayOf(core).run({ tenantId: ACME, allowUnreadable: true });
    expect([report.outcome, report.unreadable, report.differences]).toEqual(["switched", 1, []]);
  });

  // Turn 4 is a batch in the middle of the build, turn 6 the switch.
  it.each([4, 6])("reads up to the new mark when the build is started again before its turn %i", async (at) => {
    const core = await seeded([unreadable(), ...history]);
    const report = await replayOf(core, async (turn) => {
      if (turn !== at) return;
      // Above the old mark, so only a reader that follows the new one counts it.
      await core.receive(unreadable());
      const tenant = await core.tenant(ACME);
      const restarted = await tenant.transaction(({ versions }) => versions.startBuild(minute(1)));
      expect(restarted.start).toBe("restarted");
    }).run({ tenantId: ACME, batchSize: 2 });

    expect([report.outcome, report.unreadable]).toEqual(["held", 2]);
    const records = await (await core.tenant(ACME)).direct.versions.list();
    expect(records[1]).toMatchObject({ state: "building", rebuiltThrough: 8, unreadableEvents: 2 });
  });
});
