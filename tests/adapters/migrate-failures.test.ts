import { describe, expect, it } from "vitest";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { RecordingLogger } from "../support/core.js";

const FIRST = "tenant_018f3c1e7a00700080000000000000aa";
const SECOND = "tenant_018f3c1e7a00700080000000000000bb";

/** A pool whose one connection has nothing applied and two tenants, and fails the tables of those in `broken`. */
function fakePool(broken: readonly string[] = []) {
  /** The tenant schemas whose record of migrations was opened, in order. */
  const reached: string[] = [];
  const query = (sql: string) => {
    const schema = /CREATE SCHEMA IF NOT EXISTS (tenant_\w+)/.exec(sql)?.[1];
    if (schema !== undefined) {
      reached.push(schema);
      if (broken.includes(schema)) return Promise.reject(new Error(`${schema} is in use`));
    }
    const registry = sql.includes("FROM shared.tenant_registry");
    return Promise.resolve({ rows: registry ? [{ schema_name: FIRST }, { schema_name: SECOND }] : [] });
  };
  const client = { query, on: () => undefined, removeListener: () => undefined, release: () => undefined };
  return { pool: { connect: () => Promise.resolve(client) } as never, reached };
}

describe("runMigrations", () => {
  it("gives every other tenant its turn when one fails, and then fails with that error", async () => {
    const { pool, reached } = fakePool([FIRST]);
    const logger = new RecordingLogger();

    await expect(runMigrations(pool, logger)).rejects.toThrow(`${FIRST} is in use`);

    expect(reached).toEqual([FIRST, SECOND]);
    expect(logger.lines.filter(({ level }) => level === "warn")).toMatchObject([{ fields: { schema: FIRST } }]);
  });

  it("ends before the next tenant once the signal is aborted", async () => {
    const { pool, reached } = fakePool();

    await runMigrations(pool, new RecordingLogger(), undefined, AbortSignal.abort());

    expect(reached).toEqual([]);
  });
});
