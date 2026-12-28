import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import type pg from "pg";
import { tenantSchemaName } from "../../domain/tenant.js";
import { TenantSchemaMissing } from "../../usecases/errors.js";
import type { Logger } from "../../usecases/ports/runtime.js";
import { whileLocked, withClient } from "./connection.js";
import { MissingSchemas } from "./missing-schemas.js";
import { connectionSilent } from "./unavailable.js";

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

/**
 * The limit of one statement while a single tenant is provisioned or brought up to date, the wait for the migration lock
 * included: an instance that starts holds the lock while it goes through every tenant. Longer than the pool's, and under
 * the 30 s after which the broker delivers an unacknowledged event a second time.
 */
export const TENANT_STATEMENT_TIMEOUT_MS = 20_000;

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

/** Whether a schema is there, as an SQL expression over its name: its migration table is made in the same transaction. */
const schemaIsThere = (name: string): string => `to_regclass(${name} || '.schema_migrations') IS NOT NULL`;

/** "missing" is a registered tenant whose schema was dropped or not restored. */
export async function tenantState(db: Db, tenantId: string): Promise<"unknown" | "ready" | "missing"> {
  const found = await db.query<{ there: boolean }>(`SELECT ${schemaIsThere("schema_name")} AS there FROM shared.tenant_registry WHERE tenant_id = $1`, [tenantId]);
  const [row] = found.rows;
  if (row === undefined) return "unknown";
  return row.there ? "ready" : "missing";
}

/** The schema with its own migration table, unless it is there. For `shared` and a new tenant only. */
async function createSchema(db: Db, schema: string): Promise<void> {
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
  await db.query(`CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (
    version    text        PRIMARY KEY,
    checksum   text        NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
}

/**
 * Brings one schema up to date inside the caller's open transaction: runs the files its migration table does not list,
 * in order. A file whose checksum differs from the recorded one stops the run, because an applied file is never edited;
 * the change belongs in a new one. Returns the versions applied.
 */
async function migrateSchema(db: Db, schema: string, kind: "shared" | "tenant", files: readonly MigrationFile[], logger: Logger): Promise<string[]> {
  // `schema` is "shared" or the output of tenantSchemaName, so it needs no quoting.
  const history = `${schema}.schema_migrations`;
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
    // A silent server would let the rollback wait as well; closing the connection rolls back too.
    if (!connectionSilent(error)) await db.query("ROLLBACK").catch(discard);
    throw error;
  }
}

/**
 * At start and a few times after it (schema-recheck.ts): migrates `shared`, then every schema in shared.tenant_registry,
 * holding the migration lock throughout. Instances that start together take turns, and those after the first find
 * nothing left to do. Each schema is one transaction, so a failing file leaves that schema as it was. What fails for one
 * tenant fails the run, but only after all others have had their turn. A registered tenant whose schema is gone is left
 * alone and reported to `missing`: a new schema would look like a tenant without any markets. An aborted `signal` ends
 * the run after the tenant it is at.
 */
export async function runMigrations(
  pool: pg.Pool,
  logger: Logger,
  folders: MigrationFolders = MIGRATIONS_DIRS,
  signal?: AbortSignal,
  missing = new MissingSchemas(logger),
): Promise<MigrationReport> {
  const sharedFiles = await readMigrationFiles(folders.shared);
  const tenantFiles = await readMigrationFiles(folders.tenant);
  const report: MigrationReport = { shared: [], tenants: {} };
  await withClient(pool, async (client, discard) => {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    const migrateAll = async (): Promise<void> => {
      report.shared = await inOwnTransaction(client, discard, async () => {
        await createSchema(client, "shared");
        return migrateSchema(client, "shared", "shared", sharedFiles, logger);
      });
      const registered = await client.query<{ schema_name: string; there: boolean }>(
        `SELECT schema_name, ${schemaIsThere("schema_name")} AS there FROM shared.tenant_registry ORDER BY schema_name`,
      );
      const failures: unknown[] = [];
      for (const { schema_name: schema, there } of registered.rows) {
        if (signal?.aborted) break;
        if (!there) {
          missing.found(schema);
          continue;
        }
        try {
          const done = await inOwnTransaction(client, discard, () => migrateSchema(client, schema, "tenant", tenantFiles, logger));
          if (done.length > 0) report.tenants[schema] = done;
        } catch (error) {
          // A server that went silent is no fault of this tenant, and nothing more can be asked of it.
          if (connectionSilent(error)) throw error;
          logger.warn({ err: error, schema }, "A tenant's schema could not be migrated");
          failures.push(error);
          // Fails as well when it was not the tenant but the connection.
          await client.query("SELECT 1");
        }
      }
      if (failures.length > 0) throw failures[0];
    };
    await whileLocked(migrateAll, () => client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]), discard);
  });
  return report;
}

/**
 * Gives the open transaction the limit TENANT_STATEMENT_TIMEOUT_MS for each statement, and returns the connection to use
 * for them: pg's own limit is the pool's, whatever the session says. pg's types do not know that a query may bring one.
 */
async function withTenantLimit(connection: Db): Promise<Db> {
  await connection.query(`SET LOCAL statement_timeout = ${TENANT_STATEMENT_TIMEOUT_MS}`);
  const query = (text: string, values: unknown[] = []) => {
    const limited = { text, values, query_timeout: TENANT_STATEMENT_TIMEOUT_MS + 1000 };
    return connection.query(limited);
  };
  return { query: query as Db["query"] };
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
      const db = await withTenantLimit(client);
      await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
      return migrateSchema(db, schema, "tenant", files, logger);
    });
  });
}

/**
 * Creates the tenant's schema at the latest version and registers the tenant; repeating it applies only what is missing.
 * It joins the caller's open transaction, which is how a TenantCreated event stores its inbox entry, the schema and the
 * registration together: the lock lasts until that transaction ends, and a rollback takes the new schema with it. It
 * refuses a registered tenant whose schema is gone. Returns the versions applied.
 */
export async function provisionTenantSchema(connection: Db, tenantId: string, now: Date, logger: Logger, folders: MigrationFolders = MIGRATIONS_DIRS): Promise<string[]> {
  const schema = tenantSchemaName(tenantId);
  const files = await readMigrationFiles(folders.tenant);
  const db = await withTenantLimit(connection);
  await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
  if ((await tenantState(db, tenantId)) === "missing") throw new TenantSchemaMissing();
  await createSchema(db, schema);
  const applied = await migrateSchema(db, schema, "tenant", files, logger);
  await db.query("INSERT INTO shared.tenant_registry (tenant_id, schema_name, created_at) VALUES ($1, $2, $3) ON CONFLICT (tenant_id) DO NOTHING", [
    tenantId.toLowerCase(),
    schema,
    now,
  ]);
  return applied;
}
