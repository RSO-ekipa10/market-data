import { runMigrations } from "./adapters/postgres/migrate.js";
import { PostgresStore, createPool } from "./adapters/postgres/postgres-store.js";
import { UsageError } from "./command-line.js";
import { createLogger } from "./logger.js";
import { withSecretFiles } from "./secret-files.js";
import type { Logger } from "./usecases/ports/runtime.js";
import type { Store } from "./usecases/ports/store.js";

/**
 * Gives a command the store of DATABASE_URL and closes it afterwards. The log goes to stderr, which leaves stdout to
 * what the command reports. With `migrate` the schemas are brought up to date first, as the service does at its start.
 */
export async function withDatabase<T>({ migrate }: { migrate: boolean }, work: (store: Store, logger: Logger) => Promise<T>): Promise<T> {
  // In the cluster the address is a file of the mounted Secret, not a variable.
  const url = withSecretFiles(process.env)["DATABASE_URL"]?.trim();
  if (!url) throw new UsageError("DATABASE_URL is not set");
  const logger = createLogger("warn", process.stderr);
  const pool = createPool(url, 2, logger);
  try {
    if (migrate) await runMigrations(pool, logger);
    return await work(new PostgresStore(pool, logger), logger);
  } finally {
    await pool.end();
  }
}
