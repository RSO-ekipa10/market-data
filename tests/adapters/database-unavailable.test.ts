import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { withClient } from "../../src/adapters/postgres/connection.js";
import { runMigrations, upgradeTenantSchema } from "../../src/adapters/postgres/migrate.js";
import { PostgresStore, createMigrationPool, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";

const failing = (message: string, code?: unknown) => Object.assign(new Error(message), code === undefined ? {} : { code });

describe("databaseUnavailable", () => {
  it.each([
    ["a statement over its timeout", failing("canceling statement due to statement timeout", "57014")],
    ["a transaction that was idle too long", failing("terminating connection due to idle-in-transaction timeout", "25P03")],
    ["a server that says nothing at all", failing("Query read timeout")],
    ["a server that shuts down", failing("terminating connection due to administrator command", "57P01")],
    ["a server that starts", failing("the database system is starting up", "57P03")],
    ["a server without a free connection", failing("sorry, too many clients already", "53300")],
    ["a transaction that lost a deadlock", failing("deadlock detected", "40P01")],
    ["any connection exception", failing("connection failure", "08006")],
    ["nobody listening", failing("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED")],
    ["a name that does not resolve", failing("getaddrinfo ENOTFOUND postgres", "ENOTFOUND")],
    ["a full pool", failing("timeout exceeded when trying to connect")],
    ["a connection that ended in the middle of a query", failing("Connection terminated unexpectedly")],
  ])("is true for %s", (_case, error) => {
    expect(databaseUnavailable(error)).toBe(true);
  });

  it.each([
    ["a unique violation", failing("duplicate key value violates unique constraint", "23505")],
    ["a syntax error", failing("syntax error at or near", "42601")],
    ["a check violation", failing("violates check constraint", "23514")],
    ["a fault of the service", new TypeError("Cannot read properties of undefined")],
    ["a code that is a number", failing("odd", 57014)],
    ["something that is no error", "timeout exceeded when trying to connect"],
  ])("is false for %s", (_case, error) => {
    expect(databaseUnavailable(error)).toBe(false);
  });

  it("knows what the driver throws when nothing listens, and when the only connection is taken by a silent server", async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket.on("error", () => undefined)));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const { port } = silent.address() as AddressInfo;
    const pool = createPool(`postgres://user@127.0.0.1:${port}/none`, 1);
    pool.options.connectionTimeoutMillis = 50;
    const answers = await Promise.allSettled([pool.query("SELECT 1"), pool.query("SELECT 1")]);
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => silent.close(resolve));
    const refused = await createPool(`postgres://user@127.0.0.1:${port}/none`, 1).query("SELECT 1").catch((error: unknown) => error);

    for (const answer of answers) expect(databaseUnavailable((answer as PromiseRejectedResult).reason), String((answer as PromiseRejectedResult).reason)).toBe(true);
    expect(databaseUnavailable(refused), String(refused)).toBe(true);
  });
});

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** A pool whose one connection answers with no rows, fails what `failing` names, and notes what was asked and how it was released. */
function fakePool(failingSql?: string) {
  const asked: unknown[] = [];
  const released: unknown[] = [];
  const query = (statement: string | { text: string }) => {
    asked.push(statement);
    const sql = typeof statement === "string" ? statement : statement.text;
    return failingSql !== undefined && sql.includes(failingSql) ? Promise.reject(new Error("Query read timeout")) : Promise.resolve({ rows: [] });
  };
  const client = { query, on: () => undefined, removeListener: () => undefined, release: (error?: Error) => released.push(error) };
  return { pool: { connect: () => Promise.resolve(client) } as never, asked, released };
}

describe("a server that says nothing", () => {
  it("has its connection closed, not reused", async () => {
    const { pool, released } = fakePool("SELECT 1");

    await expect(withClient(pool, (client) => client.query("SELECT 1"))).rejects.toThrow("Query read timeout");

    expect(released).toEqual([expect.objectContaining({ message: "Query read timeout" })]);
  });

  it("is not asked to roll back, which would only wait as long again", async () => {
    const { pool, asked, released } = fakePool("INSERT");
    const store = new PostgresStore(pool);

    await expect(store.transaction(({ tenants }) => tenants.provision("018f3c1e-7a00-7000-8000-0000000000aa", new Date(0)))).rejects.toThrow("Query read timeout");

    expect(asked).not.toContain("ROLLBACK");
    expect(released).toEqual([expect.objectContaining({ message: "Query read timeout" })]);
  });
});

describe("a server that ends a connection in the moment it opens", () => {
  it.each([["pool", createPool], ["migration pool", createMigrationPool]] as const)("fails the statement and not the process, on the %s", async (_which, create) => {
    const message = (type: string, body: Buffer): Buffer => {
      const length = Buffer.alloc(4);
      length.writeInt32BE(body.length + 4);
      return Buffer.concat([Buffer.from(type), length, body]);
    };
    const fatal = Buffer.from("SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0");
    // One packet, so that the client reads the error before anybody could listen for it.
    const packet = Buffer.concat([message("R", Buffer.alloc(4)), message("Z", Buffer.from("I")), message("E", fatal)]);
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.end(packet));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const pool = create(`postgres://user@127.0.0.1:${(server.address() as AddressInfo).port}/none`, 1 as never);
    const uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
    try {
      const error = await withClient(pool, (client) => client.query("SELECT 1")).catch((reason: unknown) => reason);
      expect(databaseUnavailable(error), String(error)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", uncaught);
      await pool.end();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("the limits of the pools", () => {
  it("give a statement 5 s, pg a second more, and an idle transaction 10 s at least", () => {
    expect(createPool("postgres://user@db/none", 3).options).toMatchObject({ max: 3, statement_timeout: 5000, query_timeout: 6000, idle_in_transaction_session_timeout: 10_000 });
    expect(createPool("postgres://user@db/none", 2, undefined, 600_000).options).toMatchObject({ statement_timeout: 600_000, query_timeout: 601_000, idle_in_transaction_session_timeout: 1_200_000 });
  });

  it("put no limit on a migration but the one for its connection", () => {
    const { options } = createMigrationPool("postgres://user@db/none");
    expect(options).toMatchObject({ max: 1, connectionTimeoutMillis: 3000 });
    expect(options).not.toHaveProperty("statement_timeout");
    expect(options).not.toHaveProperty("query_timeout");
  });

  it("give a single tenant's migration 20 s a statement, in the server and in pg", async () => {
    const { pool, asked } = fakePool();

    await upgradeTenantSchema(pool, "018f3c1e-7a00-7000-8000-0000000000aa", quiet);

    const lock = asked.findIndex((statement) => typeof statement === "object");
    expect(asked[lock - 1]).toBe("SET LOCAL statement_timeout = 20000");
    expect(asked[lock]).toMatchObject({ text: "SELECT pg_advisory_xact_lock($1)", query_timeout: 21_000 });
    const rest = asked.slice(lock, asked.indexOf("COMMIT"));
    expect(rest.every((statement) => (statement as { query_timeout?: number }).query_timeout === 21_000)).toBe(true);
  });

  it("let a live writer wait 22 s for a replay, then give it the pool's limit back", async () => {
    const { pool, asked } = fakePool();
    const connection = await (pool as unknown as { connect: () => Promise<{ query: (statement: unknown) => Promise<unknown> }> }).connect();
    const run = connection.query;
    connection.query = (statement) => {
      const sql = typeof statement === "string" ? statement : (statement as { text: string }).text;
      const found = run(statement);
      return sql.includes("state <> 'retired'") ? found.then(() => ({ rows: [{ version: 1, state: "active" }] })) : found;
    };
    const registered = () => Promise.resolve({ rows: [{ there: true }], rowCount: 1 });
    const tenant = await new PostgresStore({ connect: () => Promise.resolve(connection), query: registered } as never).findTenant("018f3c1e-7a00-7000-8000-0000000000aa");
    asked.length = 0;

    await tenant!.transaction(({ versions }) => versions.writeTargets());

    expect(asked.slice(1, 4)).toEqual([
      "SET LOCAL statement_timeout = 22000",
      expect.objectContaining({ text: "SELECT pg_advisory_xact_lock_shared($1, hashtext($2))", query_timeout: 23_000 }),
      "SET LOCAL statement_timeout TO DEFAULT",
    ]);
  });
});

describe("the migrations on a server that goes silent", () => {
  it("do not ask it to let go of the lock, and blame no tenant", async () => {
    const tenant = "tenant_018f3c1e7a00700080000000000000aa";
    const asked: string[] = [];
    const released: unknown[] = [];
    const warnings: unknown[] = [];
    const query = (sql: string) => {
      asked.push(sql);
      if (sql.includes(`FROM ${tenant}.schema_migrations`)) return Promise.reject(new Error("Query read timeout"));
      return Promise.resolve({ rows: sql.includes("FROM shared.tenant_registry") ? [{ schema_name: tenant, there: true }] : [] });
    };
    const client = { query, on: () => undefined, removeListener: () => undefined, release: (error?: Error) => released.push(error) };

    const run = runMigrations({ connect: () => Promise.resolve(client) } as never, { ...quiet, warn: (...line) => void warnings.push(line) });

    await expect(run).rejects.toThrow("Query read timeout");
    expect(asked.filter((sql) => sql.includes("pg_advisory_unlock") || sql === "ROLLBACK")).toEqual([]);
    expect(warnings).toEqual([]);
    expect(released).toEqual([expect.objectContaining({ message: "Query read timeout" })]);
  });
});

describe("the purge of the inbox", () => {
  it("deletes in batches until one is not full", async () => {
    const counts = [5000, 5000, 3];
    const query = vi.fn(() => Promise.resolve({ rows: [], rowCount: counts.shift() }));
    const store = new PostgresStore({ query } as never);

    expect(await store.direct.inbox.forgetBefore(new Date(0))).toBe(10_003);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining("LIMIT $2"), [new Date(0), 5000]);
  });
});
