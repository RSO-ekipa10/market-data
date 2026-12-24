import { describe, expect, it } from "vitest";
import { EXIT_FAILED, UsageError } from "../src/command-line.js";
import { PARKED_PAGE_SIZE, parkedCommand, runParked } from "../src/parked-run.js";
import { createCore } from "./support/core.js";
import { ACME, RAIN, marketOpened, minute, tenantCreated } from "./support/fakes.js";

type Core = ReturnType<typeof createCore>;

async function park(core: Core, streamSequence: number, consumer: string, body: unknown): Promise<void> {
  const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  const message = { consumer, streamSequence, subject: "chance.x", payload, reason: "database gone", deliveries: 20 };
  await core.store.direct.parking.park({ ...message, parkedAt: minute(streamSequence) });
}

async function run(core: Core, args: string[] = []) {
  const lines: Record<string, any>[] = [];
  const deps = { parking: core.store.direct.parking, tenants: core.provisioning, events: core.recording, logger: core.logger };
  const code = await runParked({ ...deps, print: (line) => lines.push(JSON.parse(line) as Record<string, any>) }, parkedCommand(args));
  return { code, summary: lines.at(-1), lines: lines.slice(0, -1) };
}

const left = async (core: Core) => (await core.store.direct.parking.list(null, 1000)).map((message) => message.streamSequence);

describe("the arguments of parked", () => {
  it("name a consumer of the service, if any", () => {
    expect(parkedCommand([])).toEqual({ consumer: null, retry: false });
    expect(parkedCommand(["--consumer", "trading", "--retry"])).toEqual({ consumer: "trading", retry: true });
    expect(() => parkedCommand(["--consumer", "payments"])).toThrow(UsageError);
  });
});

describe("runParked", () => {
  it("lists every message, past the first page, and leaves them", async () => {
    const core = createCore();
    const count = PARKED_PAGE_SIZE + 3;
    for (let sequence = 1; sequence <= count; sequence += 1) await park(core, sequence, "markets", "{");
    const { code, lines, summary } = await run(core);
    expect([code, summary]).toEqual([0, { found: count }]);
    expect(lines.map((line) => line.streamSequence)).toEqual(Array.from({ length: count }, (_, index) => index + 1));
    expect(await left(core)).toHaveLength(count);
  });

  it("handles each again and removes only what went through", async () => {
    const core = createCore();
    await park(core, 1, "tenants", tenantCreated());
    await park(core, 2, "markets", marketOpened());
    await park(core, 3, "markets", "{");
    await park(core, 4, "audit", marketOpened());

    const { code, lines, summary } = await run(core, ["--retry"]);

    expect(code).toBe(EXIT_FAILED);
    expect(lines.map((line) => line.result)).toEqual(["removed", "removed", "kept", "kept"]);
    expect(lines[2]!.reason).toBe("The message is not JSON");
    expect(summary).toEqual({ found: 4, removed: 2, kept: 2 });
    expect(await left(core)).toEqual([3, 4]);
    expect(await (await core.tenant(ACME)).direct.queries.findMarket(RAIN)).toMatchObject({ status: "open" });
  });

  it("retries one consumer's messages only, and exits 0 when all went through", async () => {
    const core = createCore();
    await park(core, 1, "markets", marketOpened());
    await park(core, 2, "trading", "{");
    expect((await run(core, ["--retry", "--consumer", "markets"])).code).toBe(0);
    expect(await left(core)).toEqual([2]);
  });
});
