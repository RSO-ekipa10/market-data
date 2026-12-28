import { describe, expect, it } from "vitest";
import { runMigrations } from "../../src/adapters/postgres/migrate.js";
import { MissingSchemas } from "../../src/adapters/postgres/missing-schemas.js";
import { RecordingLogger } from "../support/core.js";

const FIRST = "tenant_018f3c1e7a00700080000000000000aa";
const SECOND = "tenant_018f3c1e7a00700080000000000000bb";

/** A pool whose one connection has nothing applied and two tenants; it fails the migrations of `broken`, and `gone` have no schema. */
function fakePool({ broken = [], gone = [] }: { broken?: readonly string[]; gone?: readonly string[] } = {}) {
  /** The tenant schemas whose record of migrations was opened, in order. */
  const reached: string[] = [];
  const asked: string[] = [];
  const query = (sql: string) => {
    asked.push(sql);
    const schema = /FROM (tenant_\w+)\.schema_migrations/.exec(sql)?.[1];
    if (schema !== undefined) {
      reached.push(schema);
      if (broken.includes(schema)) return Promise.reject(new Error(`${schema} is in use`));
    }
    const registry = sql.includes("FROM shared.tenant_registry");
    return Promise.resolve({ rows: registry ? [FIRST, SECOND].map((name) => ({ schema_name: name, there: !gone.includes(name) })) : [] });
  };
  const client = { query, on: () => undefined, removeListener: () => undefined, release: () => undefined };
  return { pool: { connect: () => Promise.resolve(client) } as never, reached, asked };
}

describe("runMigrations", () => {
  it("gives every other tenant its turn when one fails, and then fails with that error", async () => {
    const { pool, reached } = fakePool({ broken: [FIRST] });
    const logger = new RecordingLogger();

    await expect(runMigrations(pool, logger)).rejects.toThrow(`${FIRST} is in use`);

    expect(reached).toEqual([FIRST, SECOND]);
    expect(logger.lines.filter(({ level }) => level === "warn")).toMatchObject([{ fields: { schema: FIRST } }]);
  });

  it("leaves a registered tenant without a schema alone, and asks for a person once, however often it looks", async () => {
    const { pool, reached, asked } = fakePool({ gone: [FIRST] });
    const logger = new RecordingLogger();
    const missing = new MissingSchemas(logger);

    await runMigrations(pool, logger, undefined, undefined, missing);
    await runMigrations(pool, logger, undefined, undefined, missing);

    expect(reached).toEqual([SECOND, SECOND]);
    expect(asked.filter((sql) => sql.includes("CREATE SCHEMA"))).toEqual(Array(2).fill("CREATE SCHEMA IF NOT EXISTS shared"));
    const lost = () => logger.lines.filter(({ level }) => level === "error");
    expect(lost()).toMatchObject([{ fields: { schema: FIRST, needsPerson: true } }]);

    missing.restored(FIRST);
    missing.found(FIRST);
    expect(lost()).toHaveLength(2);
  });

  it("ends before the next tenant once the signal is aborted", async () => {
    const { pool, reached } = fakePool();

    await runMigrations(pool, new RecordingLogger(), undefined, AbortSignal.abort());

    expect(reached).toEqual([]);
  });
});
