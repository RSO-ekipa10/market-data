import { describe, expect, it } from "vitest";
import { EXIT_FAILED, UsageError } from "../src/command-line.js";
import { EXIT_HELD, replayCommand, runReplay } from "../src/replay-run.js";
import { ReplayProjections } from "../src/usecases/replay-projections.js";
import { createCore } from "./support/core.js";
import { ACME, GLOBEX, marketOpened, tenantCreated, tradeExecuted } from "./support/fakes.js";

async function run(args: string[], extra: Record<string, unknown>[] = []) {
  const core = createCore();
  await core.createTenant(tenantCreated());
  await core.receiveAll([marketOpened(), { ...marketOpened(), tenantid: GLOBEX }, ...extra]);
  const lines: Record<string, any>[] = [];
  const replay = new ReplayProjections(core);
  const code = await runReplay(
    { store: core.store, replay: { run: (request) => replay.run(request) }, print: (line) => lines.push(JSON.parse(line) as Record<string, any>) },
    replayCommand(args),
  );
  return { core, code, lines };
}

const unreadable = tradeExecuted(1, 500_000, { yesPriceMicro: "half" });

describe("the arguments of replay", () => {
  it("cover every tenant and a full rebuild unless said otherwise", () => {
    expect(replayCommand([])).toEqual({ tenantId: null, batchSize: undefined, keepOld: false, allowUnreadable: false, status: false });
    expect(replayCommand(["--tenant", ACME, "--batch-size=1000", "--keep-old", "--allow-unreadable", "--status"])).toEqual({
      tenantId: ACME, batchSize: 1000, keepOld: true, allowUnreadable: true, status: true,
    });
  });

  it.each([["--batch-size", "0"], ["--batch-size", "1001"], ["--batch-size", "ten"], ["--tenant="], ["--tenant"], ["--dry-run"], ["now"]])(
    "refuse %s %s",
    (...args) => {
      expect(() => replayCommand(args.filter((arg) => arg !== undefined))).toThrow(UsageError);
    },
  );
});

describe("runReplay", () => {
  it("rebuilds every registered tenant and reports each on a line", async () => {
    const { code, lines } = await run([]);
    expect(code).toBe(0);
    expect(lines.map((line) => [line.tenantId, line.outcome])).toEqual([
      [ACME, "switched"],
      [GLOBEX, "switched"],
    ]);
  });

  it("exits 2 when a tenant is held, and switches it when allowed to", async () => {
    const held = await run([], [unreadable]);
    expect([held.code, ...held.lines.map((line) => line.outcome)]).toEqual([EXIT_HELD, "held", "switched"]);
    expect((await run(["--allow-unreadable"], [unreadable])).code).toBe(0);
  });

  it("reports a tenant that is not registered as failed", async () => {
    const stranger = "018f3c1e-7a00-7000-8000-0000000000cc";
    const { code, lines } = await run(["--tenant", stranger]);
    expect([code, lines]).toEqual([EXIT_FAILED, [{ tenantId: stranger, outcome: "failed", error: "No such tenant is registered here" }]]);
  });

  it("only reports the versions with --status", async () => {
    const { core, code, lines } = await run(["--status", "--tenant", ACME]);
    expect(code).toBe(0);
    expect(lines).toEqual([{ tenantId: ACME, versions: [expect.objectContaining({ version: 1, state: "active", summaries: 1, points: 1 })] }]);
    expect(await (await core.tenant(ACME)).direct.versions.list()).toHaveLength(1);
  });
});
