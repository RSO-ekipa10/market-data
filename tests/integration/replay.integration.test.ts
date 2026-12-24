import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { readMarketMessage } from "../../src/domain/consumed.js";
import { foldEvents } from "../../src/domain/projection.js";
import { RecordEvent } from "../../src/usecases/record-event.js";
import { ReplayProjections } from "../../src/usecases/replay-projections.js";
import { RAIN, SNOW, marketOpened, projected, tradeExecuted } from "../support/fakes.js";

// Needs a running Docker daemon: `npm run test:integration`. Not part of `npm test`.

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const clock = { now: () => new Date() };

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").start();
  pool = createPool(container.getConnectionUri(), 10, logger);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

/** A tenant of its own, the messages recorded for it and the way to record more. */
function market(last: number) {
  const tenantId = `00000000-0000-7000-8000-00000000000${last}`;
  const recording = new RecordEvent({ store, clock, logger });
  const sent: Record<string, unknown>[] = [];
  const send = async (body: Record<string, unknown>): Promise<void> => {
    const message = { ...body, tenantid: tenantId };
    const event = readMarketMessage(message);
    if (event.disposition !== "projected") throw new Error("Not projected");
    sent.push(message);
    await recording.record({ consumer: "test", event, body: message });
  };
  return { tenantId, sent, send };
}

const trades = (from: number, to: number, marketId: string) =>
  Array.from({ length: to - from + 1 }, (_, index) => tradeExecuted(from + index, 400_000 + index * 1000, { marketId }));

async function expectWhole(tenantId: string, sent: readonly Record<string, unknown>[]): Promise<void> {
  const tenant = (await store.findTenant(tenantId))!;
  const expected = foldEvents(sent.map(projected));
  for (const marketId of [RAIN, SNOW]) expect(await tenant.direct.queries.findMarket(marketId)).toEqual(expected.summaries.get(marketId));
  const states = (await tenant.direct.versions.list()).map((record) => record.state);
  expect(states.filter((state) => state === "active")).toHaveLength(1);
  expect(states).not.toContain("building");
}

describe("rebuilding on PostgreSQL while events arrive", () => {
  it.each([
    ["one rebuild", 1, 1],
    ["two rebuilds at once", 2, 2],
  ])("loses and doubles nothing: %s", async (_name, runs, tenantNumber) => {
    const { tenantId, sent, send } = market(tenantNumber);
    for (const marketId of [RAIN, SNOW]) await send(marketOpened({ marketId }));
    for (const body of trades(1, 60, RAIN)) await send(body);

    const rebuild = () => new ReplayProjections({ store, clock, logger }).run({ tenantId, batchSize: 5 });
    const live = async (marketId: string, from: number) => {
      for (const body of trades(from, from + 39, marketId)) await send(body);
    };
    const [reports] = await Promise.all([Promise.all(Array.from({ length: runs }, rebuild)), live(RAIN, 61), live(SNOW, 1)]);

    // A run that starts after the other has switched builds a version of its own.
    for (const report of reports) expect(["switched", "finished_elsewhere"]).toContain(report.outcome);
    expect(reports.flatMap((report) => report.differences)).toEqual([]);
    await expectWhole(tenantId, sent);
  });

  it("lets two runs delete the same retired version", async () => {
    const { tenantId, send } = market(3);
    await send(marketOpened());
    for (const body of trades(1, 60, RAIN)) await send(body);
    const tenant = (await store.findTenant(tenantId))!;
    await tenant.transaction(async ({ versions }) => {
      await versions.startBuild(clock.now());
      await versions.promote(2, clock.now());
    });
    const before = await tenant.direct.upkeep.countRows(1);

    const deleteAll = async (): Promise<number> => {
      for (let deleted = 0; ; ) {
        const batch = await tenant.transaction(({ upkeep }) => upkeep.deleteRetired(1, 25));
        if (batch === 0) return deleted;
        deleted += batch;
      }
    };
    const [one, other] = await Promise.all([deleteAll(), deleteAll()]);

    expect(one + other).toBe(before.points + before.summaries);
    expect(await tenant.direct.upkeep.countRows(1)).toEqual({ points: 0, summaries: 0 });
  });
});
