import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_LINE_LENGTH, MAX_PRINTED_PROBLEMS, readLines, runBackfill } from "../src/backfill-run.js";
import { EXIT_FAILED } from "../src/command-line.js";
import { createCore } from "./support/core.js";
import { ACME, RAIN, marketClosed, marketOpened, marketResolved, tenantCreated, tradeExecuted } from "./support/fakes.js";

type Core = ReturnType<typeof createCore>;

async function* from(lines: (string | null)[]): AsyncGenerator<string | null> {
  yield* await Promise.resolve(lines);
}

async function load(core: Core, lines: (string | object | null)[], apply = true) {
  const printed: Record<string, any>[] = [];
  const code = await runBackfill(
    { apply: apply ? { tenants: core.provisioning, events: core.recording } : null, print: (line) => printed.push(JSON.parse(line) as Record<string, any>) },
    from(lines.map((line) => (line === null || typeof line === "string" ? line : JSON.stringify(line)))),
  );
  return { code, summary: printed.at(-1)!, problems: printed.slice(0, -1) };
}

const rain = async (core: Core) => (await core.tenant(ACME)).direct.queries.findMarket(RAIN);

const file = [tenantCreated(), marketOpened(), tradeExecuted(1, 450_000), marketClosed(), marketResolved()];

describe("runBackfill", () => {
  it("sets up the tenant and projects its events", async () => {
    const core = createCore();
    const { code, summary } = await load(core, [...file, "", { ...marketOpened(), type: "si.chance.markets.MarketFunded.v1" }]);
    expect(code).toBe(0);
    expect(summary).toEqual({ dryRun: false, lines: 7, problems: 0, results: { provisioned: 1, applied: 4, not_projected: 1 } });
    expect(await rain(core)).toMatchObject({ status: "resolved", tradeCount: 1 });
  });

  it("changes nothing when the file is loaded again, and ends the same in any order", async () => {
    const [once, backwards] = [createCore(), createCore()];
    await load(once, file);
    await load(backwards, [...file].reverse());
    expect(await rain(backwards)).toEqual(await rain(once));

    const again = await load(once, file);
    expect(again.summary.results).toEqual({ duplicate: 5 });
    expect(await rain(once)).toEqual(await rain(backwards));
  });

  it("leaves out lines that no tenant can take and says which and why", async () => {
    const noTenant = { ...marketOpened(), tenantid: "acme" };
    const wrongTenant = tenantCreated({ tenantId: RAIN });
    const { code, summary, problems } = await load(createCore(), ["{", noTenant, wrongTenant, null, "[]"]);
    expect(code).toBe(0);
    expect(problems.map((problem) => [problem.line, problem.result])).toEqual([1, 2, 3, 4, 5].map((line) => [line, "rejected"]));
    expect(problems[2]!.reason).toContain("tenantid");
    expect(problems[3]!.reason).toBe("The line is too long");
    expect(summary.results).toEqual({ rejected: 5 });
  });

  it("leaves out an event it cannot read, so that the corrected line still counts", async () => {
    const core = createCore();
    const broken = { ...marketOpened(), data: { ...(marketOpened()["data"] as object), startingPrice: "half" } };
    for (const write of [false, true]) {
      const { problems } = await load(core, [tenantCreated(), broken], write);
      expect(problems).toEqual([expect.objectContaining({ line: 2, result: "rejected" })]);
    }
    expect((await load(core, [marketOpened()])).summary.results).toEqual({ applied: 1 });
  });

  it("refuses a change of status that reuses the version of another", async () => {
    const core = createCore();
    const { problems, summary } = await load(core, [marketOpened({ version: 3 }), marketClosed({ version: 3 }), marketOpened({ version: 3 })]);
    expect(problems).toEqual([expect.objectContaining({ line: 2, result: "rejected", reason: expect.stringContaining('"opened" and as "closed"') })]);
    expect(summary.results).toEqual({ applied: 1, unchanged: 1, rejected: 1 });
  });

  it("goes on after a line that fails and exits 1", async () => {
    const core = createCore();
    core.store.ensureTenant = () => Promise.reject(new Error("database gone"));
    const { code, problems, summary } = await load(core, [marketOpened(), tenantCreated()]);
    expect(code).toBe(EXIT_FAILED);
    expect(problems).toEqual([{ line: 1, result: "failed", reason: "database gone" }]);
    expect(summary.results).toEqual({ failed: 1, provisioned: 1 });
  });

  it("prints a limited number of problems and counts them all", async () => {
    const { problems, summary } = await load(createCore(), Array<string>(MAX_PRINTED_PROBLEMS + 5).fill("{"));
    expect(problems).toHaveLength(MAX_PRINTED_PROBLEMS);
    expect(summary.problems).toBe(MAX_PRINTED_PROBLEMS + 5);
  });

  it("writes nothing on a dry run", async () => {
    const core = createCore();
    const { summary } = await load(core, [...file, "{"], false);
    expect(summary).toEqual({ dryRun: true, lines: 6, problems: 1, results: { tenant: 1, market: 4, rejected: 1 } });
    expect(await core.store.findTenant(ACME)).toBeNull();
  });
});

describe("readLines", () => {
  let folder: string;
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "market-data-"));
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  async function linesOf(content: string): Promise<(string | null)[]> {
    const path = join(folder, "events.ndjson");
    await writeFile(path, content);
    const lines = [];
    for await (const line of readLines(path)) lines.push(line);
    return lines;
  }

  it("gives every line, with or without a last line break", async () => {
    expect(await linesOf("a\r\n\nb")).toEqual(["a\r", "", "b"]);
    expect(await linesOf("a\n")).toEqual(["a"]);
  });

  it("drops a line that is too long, wherever the chunks of the file end", async () => {
    const long = "x".repeat(MAX_LINE_LENGTH + 1);
    expect(await linesOf(`a\n${long}\nb\n${long}`)).toEqual(["a", null, "b", null]);
    expect((await linesOf("y".repeat(MAX_LINE_LENGTH)))[0]).toHaveLength(MAX_LINE_LENGTH);
  });

  it("fails for a file that cannot be opened", async () => {
    await expect(readLines(join(folder, "missing")).next()).rejects.toThrow("ENOENT");
  });
});
