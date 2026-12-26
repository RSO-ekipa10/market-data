import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { tenantSchemaName } from "../../domain/tenant.js";
import type { Logger } from "../../usecases/ports/runtime.js";
import { withClient } from "./connection.js";

/**
 * Advisory lock of everything that changes schemas: a startup migration holds it for its whole run and a transaction
 * that provisions a tenant holds it until it ends.
 */
export const MIGRATION_LOCK_KEY = 747_001;

/**
 * The longest a migration waits for a table lock. An ALTER TABLE that waits makes every later query of the table wait
 * behind it; giving up lets them through, and the next attempt tries again.
 */
const MIGRATION_LOCK_TIMEOUT_MS = 2000;

/** Whether a statement gave up waiting for a lock: PostgreSQL's lock_not_available. */
export function isLockTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "55P03";
}

const MIGRATION_FILE = /^(\d{3,})_[a-z0-9_]+\.sql$/;

export type MigrationFolders = {
  /** Files for the schema `shared`; they name their tables `shared.<table>`. */
  shared: URL;
  /** Files for a tenant schema. It is the whole search path while they run, so they qualify nothing. */
  tenant: URL;
};

/** Next to src/ in a checkout and next to dist/ in the image. */
export const MIGRATIONS_DIRS: MigrationFolders = {
  shared: new URL("../../../migrations/shared/", import.meta.url),
  tenant: new URL("../../../migrations/tenant/", import.meta.url),
};

/** A pool, or a connection that may already be inside a transaction. */
type Db = Pick<pg.PoolClient, "query">;

type MigrationFile = { version: string; sql: string; checksum: string };

type MigrationReport = {
  /** Files this run applied to `shared`. */
  shared: string[];
  /** Files this run applied, by tenant schema; schemas that were up to date are left out. */
  tenants: Record<string, string[]>;
};

/** File names ordered by their number, so `1000_x.sql` follows `999_x.sql` (a text sort would not). */
export function migrationOrder(names: readonly string[]): string[] {
  const numberOf = (name: string): bigint => BigInt(name.slice(0, name.indexOf("_")));
  return [...names].sort((a, b) => {
    const [x, y] = [numberOf(a), numberOf(b)];
    if (x !== y) return x < y ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** The migration files of a folder, in the order they run. */
async function readMigrationFiles(folder: URL): Promise<MigrationFile[]> {
  const names = migrationOrder((await readdir(folder)).filter((name) => MIGRATION_FILE.test(name)));
  return Promise.all(
    names.map(async (version) => {
      const sql = await readFile(new URL(version, folder), "utf8");
      return { version, sql, checksum: createHash("sha256").update(sql).digest("hex") };
    }),
  );
}

/** The checksum of every applied file by its name, as the schema's own table has it. */
async function recordedChecksums(db: Db, schema: string): Promise<Map<string, string>> {
  const found = await db.query<{ version: string; checksum: string }>(`SELECT version, checksum FROM ${schema}.schema_migrations`);
  return new Map(found.rows.map((row) => [row.version, row.checksum]));
}

/**
 * Brings one schema up to date inside the caller's open transaction: creates it with its own migration table, then runs
 * the files that table does not list, in order. A file whose checksum differs from the recorded one stops the run,
 * because an applied file is never edited; the change belongs in a new one. Returns the versions applied.
 */
async function migrateSchema(db: Db, schema: string, kind: "shared" | "tenant", files: readonly MigrationFile[], logger: Logger): Promise<string[]> {
  // `schema` is "shared" or the output of tenantSchemaName, so it needs no quoting.
  const history = `${schema}.schema_migrations`;
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await db.query(`CREATE TABLE IF NOT EXISTS ${history} (
    version    text        PRIMARY KEY,
    checksum   text        NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
  const recorded = await recordedChecksums(db, schema);

  const applied: string[] = [];
  for (const file of files) {
    const known = recorded.get(file.version);
    if (known === file.checksum) continue;
    if (known !== undefined) throw new Error(`Migration ${file.version} of schema ${schema} was changed after it was applied`);

    await db.query(`SET LOCAL lock_timeout = ${MIGRATION_LOCK_TIMEOUT_MS}`);
    if (kind === "tenant") {
      // The setting lasts until the transaction ends; the caller's later statements get their own path back, not a
      // path left over from here. After a failure the transaction is dead anyway.
      const before = (await db.query<{ path: string }>("SELECT current_setting('search_path') AS path")).rows[0]?.path ?? "";
      await db.query("SELECT set_config('search_path', $1, true)", [schema]);
      await db.query(file.sql);
      await db.query("SELECT set_config('search_path', $1, true)", [before]);
    } else {
      await db.query(file.sql);
    }
    // The caller's transaction may go on after this; its own waits are not the migration's.
    await db.query("SET LOCAL lock_timeout TO DEFAULT");
    await db.query(`INSERT INTO ${history} (version, checksum) VALUES ($1, $2)`, [file.version, file.checksum]);
    logger.info({ migration: file.version, schema }, "Applied a migration");
    applied.push(file.version);
  }
  return applied;
}

/** BEGIN, `work`, COMMIT on one connection. A connection whose rollback fails is handed to `discard`. */
async function inOwnTransaction<T>(db: Db, discard: (reason: Error) => void, work: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await work();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(discard);
    throw error;
  }
}

/**
 * At start and a few times after it (schema-recheck.ts): migrates `shared`, then every schema in shared.tenant_registry,
 * holding the migration lock throughout. Instances that start together take turns, and those after the first find
 * nothing left to do. Each schema is one transaction, so a failing file leaves that schema as it was. What fails for one
 * tenant fails the run, but only after all others have had their turn. An aborted `signal` ends it after the tenant it
 * is at.
 */
export async function runMigrations(
  pool: pg.Pool,
  logger: Logger,
  folders: MigrationFolders = MIGRATIONS_DIRS,
  signal?: AbortSignal,
): Promise<MigrationReport> {
  const sharedFiles = await readMigrationFiles(folders.shared);
  const tenantFiles = await readMigrationFiles(folders.tenant);
  const report: MigrationReport = { shared: [], tenants: {} };
  await withClient(pool, async (client, discard) => {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      report.shared = await inOwnTransaction(client, discard, () => migrateSchema(client, "shared", "shared", sharedFiles, logger));
      const registered = await client.query<{ schema_name: string }>("SELECT schema_name FROM shared.tenant_registry ORDER BY schema_name");
      const failures: unknown[] = [];
      for (const { schema_name: schema } of registered.rows) {
        if (signal?.aborted) break;
        try {
          const done = await inOwnTransaction(client, discard, () => migrateSchema(client, schema, "tenant", tenantFiles, logger));
          if (done.length > 0) report.tenants[schema] = done;
        } catch (error) {
          logger.warn({ err: error, schema }, "A tenant's schema could not be migrated");
          failures.push(error);
          // Fails as well when it was not the tenant but the connection.
          await client.query("SELECT 1");
        }
      }
      if (failures.length > 0) throw failures[0];
    } finally {
      // A session lock outlives the work; a connection that cannot drop it is destroyed instead of pooled.
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(discard);
    }
  });
  return report;
}

/**
 * Brings the schema of an already registered tenant up to date and returns the versions applied. A schema that has every
 * file is only read. Otherwise a transaction of its own waits for any migration or provisioning in progress: during a
 * rollout that may take long, which first requests to tenants that need nothing must not.
 */
export async function upgradeTenantSchema(pool: pg.Pool, tenantId: string, logger: Logger, folders: MigrationFolders = MIGRATIONS_DIRS): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const files = await readMigrationFiles(folders.tenant);
  return withClient(pool, async (client, discard) => {
    const recorded = await recordedChecksums(client, schema);
    if (files.every((file) => recorded.get(file.version) === file.checksum)) return [];
    return inOwnTransaction(client, discard, async () => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
      return migrateSchema(client, schema, "tenant", files, logger);
    });
  });
}

/**
 * Creates the tenant's schema at the latest version and registers the tenant; repeating it applies only what is missing.
 * It joins the caller's open transaction, which is how a TenantCreated event stores its inbox entry, the schema and the
 * registration together: the lock lasts until that transaction ends, and a rollback takes the new schema with it.
 * Returns the versions applied.
 */
export async function provisionTenantSchema(db: Db, tenantId: string, now: Date, logger: Logger, folders: MigrationFolders = MIGRATIONS_DIRS): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const files = await readMigrationFiles(folders.tenant);
  await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
  const applied = await migrateSchema(db, schema, "tenant", files, logger);
  await db.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO NOTHING", [
    tenantId.toLowerCase(),
    schema,
    now,
  ]);
  return applied;
}
