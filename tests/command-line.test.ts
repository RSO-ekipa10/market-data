import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { EXIT_FAILED, EXIT_USAGE, UsageError, exitCodeOf, readOptions } from "../src/command-line.js";
import { withDatabase } from "../src/command-store.js";

const dist = (command: string): string => fileURLToPath(new URL(`../dist/${command}.js`, import.meta.url));

async function outcome(command: () => Promise<number>) {
  const printed: string[] = [];
  const code = await exitCodeOf("Usage: demo", command, (line) => printed.push(line));
  return [code, ...printed];
}

describe("a command", () => {
  it("answers a wrong command line with the reason, the usage line and 64", async () => {
    const read = () => Promise.resolve(readOptions(["--nope"], {})).then(() => 0);
    const [code, printed] = await outcome(read);
    expect(code).toBe(EXIT_USAGE);
    expect(printed).toMatch(/--nope[^]*\nUsage: demo$/);
    expect(() => readOptions(["stray"], {})).toThrow(UsageError);
  });

  it("answers any other error with 1", async () => {
    expect(await outcome(() => Promise.reject(new Error("no database")))).toEqual([EXIT_FAILED, "The command failed: no database"]);
  });
});

describe("the database of a command", () => {
  it("is found in the files of SECRETS_DIR", async () => {
    const dir = mkdtempSync(join(tmpdir(), "command-"));
    writeFileSync(join(dir, "DATABASE_URL"), "postgres://market_data@127.0.0.1:1/market_data\n");
    vi.stubEnv("SECRETS_DIR", dir);
    vi.stubEnv("DATABASE_URL", "");
    try {
      // No query, so nothing connects.
      await expect(withDatabase({ migrate: false }, () => Promise.resolve("ran"))).resolves.toBe("ran");
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!["replay", "backfill", "parked"].every((command) => existsSync(dist(command))))("the built commands (after npm run build)", () => {
  const start = (command: string, args: string[]) =>
    spawnSync(process.execPath, [dist(command), ...args], { encoding: "utf8", env: { ...process.env, DATABASE_URL: "" } });

  it.each([
    ["replay", "--nope"],
    ["backfill"],
    ["parked", "--consumer", "nobody"],
  ])("%s %s exits 64 with its usage line", (command, ...args) => {
    const { status, stderr } = start(command, args);
    expect([status, stderr.includes(`Usage: ${command}`)]).toEqual([EXIT_USAGE, true]);
  });

  it("asks for DATABASE_URL", () => {
    const { status, stderr } = start("replay", []);
    expect([status, stderr.split("\n")[0]]).toEqual([EXIT_USAGE, "DATABASE_URL is not set"]);
  });
});
