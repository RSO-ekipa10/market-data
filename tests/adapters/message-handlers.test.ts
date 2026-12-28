import { describe, expect, it } from "vitest";
import { handleMarketMessage, handleTenantMessage, settle } from "../../src/adapters/nats/message-handlers.js";
import type { Delivery, Verdict } from "../../src/adapters/nats/message-handlers.js";
import { TenantNotReady, TenantSchemaMissing } from "../../src/usecases/errors.js";
import { createCore } from "../support/core.js";
import { ACME, RAIN, marketOpened, minute, tenantCreated } from "../support/fakes.js";

const bytes = (body: unknown): Uint8Array => new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));

function handlers() {
  const core = createCore();
  const { logger } = core;
  /** What the trace was told. */
  const told: unknown[] = [];
  const handling = {
    event: (event: { id: string; type: string }) => void told.push(event),
    failed: (error: unknown) => void told.push((error as { code?: string }).code ?? (error as Error).name),
  };
  return {
    told,
    core,
    tenants: (body: unknown) => handleTenantMessage(bytes(body), { consumer: "tenants", tenants: core.provisioning, logger, handling }),
    markets: (body: unknown) => handleMarketMessage(bytes(body), { consumer: "markets", events: core.recording, logger, handling }),
  };
}

describe("a message of the TENANTS stream", () => {
  it("provisions the tenant and is acknowledged, also the second time", async () => {
    const { core, tenants, told } = handlers();
    const created = tenantCreated();

    expect(await tenants(created)).toEqual({ kind: "ack" });
    expect(await tenants(created)).toEqual({ kind: "ack" });
    expect(await core.store.direct.tenants.listIds()).toEqual([ACME]);
    const event = { id: created["id"], type: "si.chance.tenants.TenantCreated.v1" };
    expect(told).toEqual([event, event]);
  });

  it.each([["not JSON", "{"], ["another event", marketOpened()], ["not an object", "[]"]])("is skipped when it is %s", async (_what, body) => {
    const { core, tenants, told } = handlers();

    expect(await tenants(body)).toEqual({ kind: "ack" });
    expect(await core.store.direct.tenants.listIds()).toEqual([]);
    expect(core.logger.lines).toMatchObject([{ level: "error", fields: { needsPerson: true } }]);
    expect(told).toEqual(["not_an_event"]);
  });

  it("is asked for again when the tenant cannot be provisioned", async () => {
    const { core, tenants, told } = handlers();
    core.store.transaction = () => Promise.reject(Object.assign(new Error("too many connections"), { code: "53300" }));

    expect(await tenants(tenantCreated())).toEqual({ kind: "retry", reason: "53300: too many connections", busy: true });
    expect(told).toEqual([expect.objectContaining({ type: "si.chance.tenants.TenantCreated.v1" }), "53300"]);
  });
});

describe("a message of the MARKETS or TRADING stream", () => {
  it("is recorded and acknowledged, also for a tenant not heard of yet", async () => {
    const { core, markets } = handlers();

    expect(await markets(marketOpened())).toEqual({ kind: "ack" });

    const { queries } = (await core.tenant(ACME)).direct;
    expect(await queries.findMarket(RAIN)).toMatchObject({ status: "open" });
  });

  it.each([
    ["not JSON", "{", "The message is not JSON"],
    ["not an object", "7", "The message is not a JSON object"],
    ["without a tenant", { ...marketOpened(), tenantid: undefined }, "The tenantid attribute is missing or not a UUID"],
    ["holding a NUL", marketOpened({ question: "a\u0000b" }), "The message holds text that cannot be stored or is nested too deeply"],
  ])("is parked when it is %s", async (_what, body, reason) => {
    const { core, markets, told } = handlers();

    expect(await markets(body)).toEqual({ kind: "park", reason });
    expect(told).toEqual(["not_an_event"]);
    expect(await core.store.direct.tenants.listIds()).toEqual([]);
  });

  it("is asked for again when it cannot be recorded", async () => {
    const { core, markets, told } = handlers();
    core.store.ensureTenant = () => Promise.reject(new Error("database down"));

    expect(await markets(marketOpened())).toEqual({ kind: "retry", reason: "Error: database down", busy: false });
    expect(core.logger.messages("error")).toHaveLength(1);
    expect(told).toEqual([expect.objectContaining({ type: "si.chance.markets.MarketOpened.v1" }), "Error"]);
  });
});

describe("settling a message", () => {
  function delivery(deliveryCount: number) {
    const answers: string[] = [];
    const message: Delivery = {
      subject: "chance.markets.MarketOpened.x",
      seq: 41,
      data: bytes("{"),
      info: { deliveryCount },
      ack: () => void answers.push("ack"),
      nak: (millis) => void answers.push(`nak ${millis}`),
    };
    return { message, answers };
  }

  async function run(deliveryCount: number, verdict: Verdict, breakParking = false) {
    const { store, logger } = createCore();
    const { parking } = store.direct;
    const { message, answers } = delivery(deliveryCount);
    const broken = { ...parking, park: () => Promise.reject(new Error("database down")) };
    await settle(message, verdict, {
      consumer: "markets",
      parking: breakParking ? broken : parking,
      clock: { now: () => minute(0) },
      logger,
      parkAfter: 20,
      retryDelayMs: 5000,
    });
    const askedFor = logger.lines.filter(({ level, fields }) => level === "error" && fields["needsPerson"] === true).length;
    return { answers, parked: await parking.list(null, 10), askedFor };
  }

  const failed: Verdict = { kind: "retry", reason: "database down" };

  it("acknowledges what was handled", async () => {
    expect(await run(1, { kind: "ack" })).toEqual({ answers: ["ack"], parked: [], askedFor: 0 });
  });

  it("asks for a failed message again up to the twentieth delivery, which parks it", async () => {
    expect(await run(19, failed)).toEqual({ answers: ["nak 5000"], parked: [], askedFor: 0 });

    const { answers, parked, askedFor } = await run(20, failed);
    expect(answers).toEqual(["ack"]);
    expect(askedFor).toBe(1);
    expect(parked).toEqual([
      { consumer: "markets", streamSequence: 41, subject: "chance.markets.MarketOpened.x", payload: bytes("{"), reason: "database down", deliveries: 20, parkedAt: minute(0) },
    ]);
  });

  it("never parks for a busy database, however often it was delivered", async () => {
    expect(await run(500, { kind: "retry", reason: "57014", busy: true })).toEqual({ answers: ["nak 5000"], parked: [], askedFor: 0 });
  });

  it.each([
    ["the database is away", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), true],
    ["a statement ran out of time", Object.assign(new Error("canceling statement"), { code: "57014" }), true],
    ["a table lock was not had", Object.assign(new Error("lock not available"), { code: "55P03" }), true],
    ["the tenant's schema is not ready", new TenantNotReady(), true],
    ["the event breaks a constraint", Object.assign(new Error("violates check constraint"), { code: "23514" }), false],
  ])("says whether a failed delivery counts, when %s", async (_case, error, busy) => {
    const verdict = await handleMarketMessage(bytes(JSON.stringify(marketOpened())), {
      consumer: "markets",
      events: { record: () => Promise.reject(error) },
      logger: createCore().logger,
    });
    expect(verdict).toMatchObject({ kind: "retry", busy });
  });

  it("parks at its first delivery the event of a tenant whose schema is gone", async () => {
    const gone = () => Promise.reject(new TenantSchemaMissing());
    const { logger } = createCore();
    const verdicts = [
      await handleMarketMessage(bytes(marketOpened()), { consumer: "markets", events: { record: gone }, logger }),
      await handleTenantMessage(bytes(tenantCreated()), { consumer: "tenants", tenants: { provision: gone }, logger }),
    ];

    for (const verdict of verdicts) {
      const { answers, parked } = await run(1, verdict);
      expect(answers).toEqual(["ack"]);
      expect(parked).toMatchObject([{ reason: "The tenant's schema is gone; retry this once it is restored", deliveries: 1 }]);
    }
  });

  it("parks at once what no delivery can store", async () => {
    const { answers, parked } = await run(1, { kind: "park", reason: "The message is not JSON" });

    expect(answers).toEqual(["ack"]);
    expect(parked).toHaveLength(1);
  });

  it("keeps the message with the broker when it cannot be parked", async () => {
    expect(await run(20, failed, true)).toEqual({ answers: ["nak 5000"], parked: [], askedFor: 0 });
  });
});
