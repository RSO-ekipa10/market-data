import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import type { StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_DIRS, MIGRATION_LOCK_KEY, runMigrations } from "../../src/adapters/postgres/migrate.js";
import type { MigrationFolders } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { traceDatabase } from "../../src/adapters/tracing/database.js";
import { inSpan } from "../../src/adapters/tracing/span.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import { tenantSchemaName } from "../../src/domain/tenant.js";
import { applyToVersion } from "../../src/usecases/apply-event.js";
import { handleMarketMessage, handleTenantMessage } from "../../src/adapters/nats/message-handlers.js";
import { TenantNotReady, TenantSchemaMissing } from "../../src/usecases/errors.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RecordEvent } from "../../src/usecases/record-event.js";
import { RecordingLogger } from "../support/core.js";
import { ACME, RAIN, marketOpened, minute, projected, tenantCreated, tradeExecuted } from "../support/fakes.js";
import { describeStore } from "../support/store-contract.js";
import { startTraceStore } from "../support/traces.js";

// Needs a running Docker daemon: `npm run test:integration`. Not part of `npm test`.

const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const TENANT = "00000000-0000-7000-8000-000000000001";
const SCHEMA = tenantSchemaName(TENANT);

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let store: PostgresStore;
let scratch: string;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:18").start();
  pool = createPool(container.getConnectionUri(), 10, logger);
  await runMigrations(pool, logger);
  store = new PostgresStore(pool, logger);
  scratch = await mkdtemp(join(tmpdir(), "market-data-"));
});

afterAll(async () => {
  await pool?.end();
  await container?.stop();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

/** The real tenant migrations, with one file added or replaced. */
async function withExtraMigration(name: string, sql: string): Promise<MigrationFolders> {
  const folder = await mkdtemp(join(scratch, "tenant-"));
  const real = fileURLToPath(MIGRATIONS_DIRS.tenant);
  for (const file of await readdir(real)) await copyFile(join(real, file), join(folder, file));
  await writeFile(join(folder, name), sql);
  return { shared: MIGRATIONS_DIRS.shared, tenant: pathToFileURL(`${folder}/`) };
}

let databases = 0;

/** A pool on a new, empty database of the same server. */
async function emptyDatabase(): Promise<pg.Pool> {
  const name = `empty_${++databases}`;
  await pool.query(`CREATE DATABASE ${name}`);
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${name}`;
  return createPool(url.toString(), 4, logger);
}

const tenantId = (last: number): string => `00000000-0000-7000-8000-00000000000${last}`;

function signal(): { fired: Promise<void>; fire: () => void } {
  let fire = (): void => undefined;
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fired, fire };
}

describe("the PostgreSQL store", () => {
  describeStore(() => store);

  it("lets a running batch commit before a new start sets the version back", async () => {
    const tenant = await store.ensureTenant(tenantId(3), minute(0));
    await tenant.transaction(({ versions }) => versions.startBuild(minute(1)));
    const held = signal();
    const release = signal();
    const batch = tenant.transaction(async ({ versions }) => {
      await versions.holdWriters();
      held.fire();
      await release.fired;
      await versions.recordProgress(2, 5, 1);
    });
    await held.fired;
    const restart = tenant.transaction(({ versions }) => versions.startBuild(minute(2)));
    try {
      await vi.waitFor(async () => {
        const waiting = await pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        expect(waiting.rowCount).toBe(1);
      });
    } finally {
      release.fire();
    }
    await batch;
    expect(await restart).toMatchObject({ start: "restarted", record: { rebuiltThrough: 0, unreadableEvents: 0 } });
  });

  it("forgets a removed tenant, and no repeat of its events brings it back", async () => {
    const empty = await emptyDatabase();
    try {
      await runMigrations(empty, logger);
      const warm = new PostgresStore(empty, logger);
      const events = new RecordEvent({ store: warm, clock: { now: () => minute(0) }, logger });
      const body = marketOpened();
      const message = { consumer: "markets", event: projected(body), body };
      expect(await events.record(message)).toBe("applied");
      expect(await warm.findTenant(ACME)).not.toBeNull();

      // As an operator removes one: its schema and its rows in the shared tables that name it, in one transaction.
      await empty.query(`DROP SCHEMA ${tenantSchemaName(ACME)} CASCADE; DELETE FROM shared.tenant_registry WHERE tenant_id = '${ACME}'`);

      expect(await warm.findTenant(ACME)).toBeNull();
      expect(await events.record(message)).toBe("duplicate");
      expect((await empty.query("SELECT to_regnamespace($1) AS schema", [tenantSchemaName(ACME)])).rows).toEqual([{ schema: null }]);
      expect((await empty.query("SELECT 1 FROM shared.tenant_registry")).rowCount).toBe(0);
    } finally {
      await empty.end();
    }
  });

  it("serves a tenant that needs no migration while the migration lock is taken", async () => {
    await store.ensureTenant(tenantId(4), minute(0));
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      expect(await new PostgresStore(pool, logger).findTenant(tenantId(4))).not.toBeNull();
    } finally {
      await holder.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      holder.release();
    }
  });
});

describe("a tenant whose schema is gone", () => {
  const schema = tenantSchemaName(ACME);
  let database: pg.Pool;
  let log: RecordingLogger;
  let own: PostgresStore;
  let events: RecordEvent;

  beforeEach(async () => {
    database = await emptyDatabase();
    log = new RecordingLogger();
    await runMigrations(database, log);
    own = new PostgresStore(database, log);
    events = new RecordEvent({ store: own, clock: { now: () => minute(0) }, logger: log });
  });
  afterEach(() => database.end());

  const receive = (body: Record<string, unknown>) => events.record({ consumer: "test", event: projected(body), body });
  const bytes = (body: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(body));
  const askedFor = () => log.lines.filter(({ fields }) => fields["needsPerson"] === true);
  const there = async () => (await database.query("SELECT to_regnamespace($1) IS NOT NULL AS there", [schema])).rows;

  async function inContainer(command: string): Promise<void> {
    const { exitCode, output } = await container.exec(["sh", "-c", command]);
    if (exitCode !== 0) throw new Error(output);
  }
  const login = (): string => `-U ${container.getUsername()} -d empty_${databases}`;
  const dump = () => inContainer(`pg_dump ${login()} -n ${schema} > /tmp/tenant.sql`);
  const restore = () => inContainer(`psql -q -v ON_ERROR_STOP=1 ${login()} < /tmp/tenant.sql`);

  it("gets no empty schema from a start, a request or an event, and is served again once it is restored", async () => {
    await receive(marketOpened());
    await dump();
    await database.query(`DROP SCHEMA ${schema} CASCADE`);

    await expect(own.findTenant(ACME)).rejects.toMatchObject({ kind: "unavailable", code: "tenant_not_ready" });
    await expect(own.ensureTenant(ACME, minute(0))).rejects.toBeInstanceOf(TenantSchemaMissing);
    const trade = bytes(tradeExecuted(1, 450_000));
    expect(await handleMarketMessage(trade, { consumer: "test", events, logger: log })).toMatchObject({ kind: "park" });
    const tenants = new ProvisionTenant({ store: own, clock: { now: () => minute(0) }, logger: log });
    expect(await handleTenantMessage(bytes(tenantCreated()), { consumer: "tenants", tenants, logger: log })).toMatchObject({ kind: "park" });
    expect(askedFor()).toMatchObject([{ level: "error", fields: { schema } }]);
    expect(await runMigrations(database, new RecordingLogger())).toEqual({ shared: [], tenants: {} });
    expect(await there()).toEqual([{ there: false }]);

    await restore();

    expect(await handleMarketMessage(trade, { consumer: "test", events, logger: log })).toEqual({ kind: "ack" });
    expect(await (await own.findTenant(ACME))!.direct.queries.findMarket(RAIN)).toMatchObject({ status: "open", tradeCount: 1 });
  });

  it("gets back what came since the dump when its events are read again", async () => {
    const opened = marketOpened();
    const trades = [450_000, 520_000, 610_000].map((price, index) => tradeExecuted(index + 1, price));
    await receive(opened);
    await receive(trades[0]!);
    await dump();
    await receive(trades[1]!);
    await receive(trades[2]!);
    const before = await (await own.findTenant(ACME))!.direct.queries.findMarket(RAIN);
    await database.query(`DROP SCHEMA ${schema} CASCADE`);
    await restore();

    const results = [];
    for (const body of [opened, ...trades, ...trades]) results.push(await receive(body));

    expect(results).toEqual(["duplicate", "duplicate", "applied", "applied", "duplicate", "duplicate", "duplicate"]);
    expect(await (await own.findTenant(ACME))!.direct.queries.findMarket(RAIN)).toEqual(before);
  });
});

describe("the schema", () => {
  it("is left alone by a second start", async () => {
    await store.ensureTenant(TENANT, minute(0));
    expect(await runMigrations(pool, logger)).toEqual({ shared: [], tenants: {} });
  });

  it("is applied by one of two starts at once", async () => {
    const empty = await emptyDatabase();
    try {
      const reports = await Promise.all([runMigrations(empty, logger), runMigrations(empty, logger)]);
      expect(reports.map((report) => report.shared).sort((a, b) => b.length - a.length)).toEqual([["001_init.sql"], []]);
    } finally {
      await empty.end();
    }
  });

  it("is left as it was by a file that fails halfway", async () => {
    const empty = await emptyDatabase();
    try {
      await runMigrations(empty, logger);
      await new PostgresStore(empty, logger).ensureTenant(TENANT, minute(0));
      const folders = await withExtraMigration("003_half.sql", "CREATE TABLE half (id int);\nSELECT 1 / 0;");
      await expect(runMigrations(empty, logger, folders)).rejects.toThrow("division by zero");
      expect((await empty.query(`SELECT to_regclass('${SCHEMA}.half') AS t`)).rows).toEqual([{ t: null }]);
      expect((await empty.query(`SELECT version FROM ${SCHEMA}.schema_migrations ORDER BY version`)).rows).toEqual([{ version: "001_init.sql" }, { version: "002_invalid_outcome.sql" }]);
    } finally {
      await empty.end();
    }
  });

  it("refuses a file that was changed after it was applied", async () => {
    await store.ensureTenant(TENANT, minute(0));
    const folders = await withExtraMigration("001_init.sql", "-- edited");
    await expect(runMigrations(pool, logger, folders)).rejects.toThrow("was changed after it was applied");
  });

  it("rejects rows that the domain never produces", async () => {
    await store.ensureTenant(tenantId(5), minute(0));
    const schema = tenantSchemaName(tenantId(5));
    const checkpoints = `INSERT INTO ${schema}.projection_checkpoints (version, state, created_at, activated_at) VALUES`;
    const summaries = `${schema}.market_summaries`;
    const points = `INSERT INTO ${schema}.price_points VALUES`;
    await pool.query(`${checkpoints} (2, 'building', now(), NULL)`);
    await pool.query(`INSERT INTO ${summaries} (projection_version, market_id, market_version, trade_count, volume_micro)
      VALUES (1, '${RAIN}', 0, 0, 0)`);

    const refused: [string, object][] = [
      [`${checkpoints} (3, 'active', now(), now())`, { constraint: "projection_checkpoints_one_active" }],
      [`${checkpoints} (3, 'building', now(), NULL)`, { constraint: "projection_checkpoints_one_building" }],
      [`UPDATE ${summaries} SET status = 'open'`, { code: "23514" }],
      [`UPDATE ${summaries} SET status = 'resolved', market_version = 1`, { code: "23514" }],
      [`UPDATE ${summaries} SET status = 'resolved', market_version = 1, outcome = 'MAYBE', resolved_at = now()`, { constraint: "market_summaries_outcome_values" }],
      [`UPDATE ${summaries} SET question = 'Rain?'`, { code: "23514" }],
      [`UPDATE ${summaries} SET trade_count = 1`, { code: "23514" }],
      [`${points} (1, '${RAIN}', 0, now(), 500000, 1)`, { code: "23514" }],
      [`${points} (1, '${tenantId(9)}', 1, now(), 500000, 1)`, { code: "23503" }],
    ];
    for (const [statement, error] of refused) await expect(pool.query(statement), statement).rejects.toMatchObject(error);
  });

  it("refuses to change or remove a stored event", async () => {
    const tenant = await store.ensureTenant(TENANT, minute(0));
    await tenant.direct.eventLog.append({
      eventId: "00000000-0000-7000-8000-0000000000e1",
      eventType: "t",
      marketId: null,
      body: {},
      receivedAt: minute(0),
    });
    for (const statement of [`UPDATE ${SCHEMA}.consumed_events SET event_type = 'x'`, `DELETE FROM ${SCHEMA}.consumed_events`, `TRUNCATE ${SCHEMA}.consumed_events`]) {
      await expect(pool.query(statement)).rejects.toThrow("append-only");
    }
  });

  it("gives up on a table lock instead of queueing everyone behind the migration", async () => {
    await store.ensureTenant(TENANT, minute(0));
    const folders = await withExtraMigration("003_note.sql", "ALTER TABLE market_summaries ADD COLUMN note text;");
    const reader = await pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query(`SELECT 1 FROM ${SCHEMA}.market_summaries`);
      await expect(runMigrations(pool, logger, folders)).rejects.toThrow("lock timeout");
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
    const report = await runMigrations(pool, logger, folders);
    expect(report.tenants[SCHEMA]).toEqual(["003_note.sql"]);
  });

  it("answers that a tenant is not ready while its upgrade cannot get a table lock, and upgrades it later", async () => {
    const id = "00000000-0000-7000-8000-000000000003";
    await store.ensureTenant(id, minute(0));
    const folders = await withExtraMigration("005_label.sql", "ALTER TABLE market_summaries ADD COLUMN label text;");
    const newer = new PostgresStore(pool, logger, folders);
    const reader = await pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query(`SELECT 1 FROM ${tenantSchemaName(id)}.market_summaries`);
      await expect(newer.findTenant(id)).rejects.toBeInstanceOf(TenantNotReady);
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
    expect(await newer.findTenant(id)).not.toBeNull();
  });

  it("brings a tenant that an older version provisioned up to date on first use", async () => {
    const id = "00000000-0000-7000-8000-000000000002";
    await store.ensureTenant(id, minute(0));
    const folders = await withExtraMigration("004_other.sql", "CREATE TABLE other (id int);");
    const newer = new PostgresStore(pool, logger, folders);
    const tenant = await newer.findTenant(id);
    await tenant!.transaction(({ writer }) => applyToVersion(writer, 1, projected(marketOpened())));
    expect((await pool.query(`SELECT to_regclass('${tenantSchemaName(id)}.other') AS t`)).rows[0]).toEqual({ t: `${tenantSchemaName(id)}.other` });
    expect(await tenant!.direct.queries.findMarket(RAIN)).not.toBeNull();
  });
});

describe("the traces of the PostgreSQL store", () => {
  it("name each statement and the wait for a connection, without a value or the tenant's schema", async () => {
    const id = tenantId(9);
    const traced = createPool(container.getConnectionUri(), 2, logger);
    traceDatabase(traced);
    const traces = await startTraceStore();
    const tracing = await startTracing({ service: "market-data", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
    try {
      const own = new PostgresStore(traced, logger);
      await inSpan("work", {}, async () => {
        const tenant = await own.ensureTenant(id, minute(0));
        await tenant.transaction((data) => data.inbox.markProcessed({ consumer: "private-consumer", eventId: id, eventType: "a.v1", processedAt: minute(0) }));
        await tenant.direct.queries.findMarket(RAIN);
      });
      await tracing.stop();

      const names = traces.spans().map(({ name }) => name);
      expect(names).toEqual(expect.arrayContaining(["SELECT shared.tenant_registry", "pool.connect", "BEGIN", "INSERT shared.inbox", "COMMIT", "SELECT market_summaries", "work"]));
      expect(new Set(traces.spans().map(({ traceId }) => traceId)).size).toBe(1);
      for (const secret of ["private", RAIN, id, tenantSchemaName(id)]) expect(traces.raw()).not.toContain(secret);
    } finally {
      await traced.end();
      await tracing.stop();
      await traces.close();
    }
  });
});
