import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import { connect, headers, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import { GenericContainer, Wait } from "testcontainers";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { JetStreamConsumer, MARKETS_CONSUMER, TENANTS_CONSUMER, TRADING_CONSUMER } from "../../src/adapters/nats/jetstream-consumer.js";
import type { ConsumerSpec, JetStreamConsumerOptions } from "../../src/adapters/nats/jetstream-consumer.js";
import { handleMarketMessage, handleTenantMessage } from "../../src/adapters/nats/message-handlers.js";
import type { Verdict } from "../../src/adapters/nats/message-handlers.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import { createCore } from "../support/core.js";
import { ACME, RAIN, marketOpened, tenantCreated, tradeExecuted } from "../support/fakes.js";
import { startTraceStore } from "../support/traces.js";

// Needs a running Docker daemon: `npm run test:integration`. The streams belong to the publishers, so each test creates
// the ones it needs as they would.

const DURABLE = "market-data";
const ALL = [TENANTS_CONSUMER, MARKETS_CONSUMER, TRADING_CONSUMER];

let container: StartedTestContainer;
let url: string;
let connection: NatsConnection;
let manager: JetStreamManager;
let publisher: JetStreamClient;

beforeAll(async () => {
  container = await new GenericContainer("nats:2.15.2-alpine")
    .withCommand(["--jetstream"])
    .withExposedPorts(4222)
    .withWaitStrategy(Wait.forLogMessage(/Server is ready/))
    .start();
  url = `nats://${container.getHost()}:${String(container.getMappedPort(4222))}`;
  connection = await connect({ servers: url });
  manager = await jetstreamManager(connection);
  publisher = jetstream(connection);
});

afterAll(async () => {
  await connection?.drain().catch(() => undefined);
  await container?.stop();
});

async function waitUntil(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("The condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const createStream = (spec: ConsumerSpec): Promise<unknown> =>
  manager.streams.add({ name: spec.stream, subjects: [`chance.${spec.stream.toLowerCase()}.>`] });

const publish = (subject: string, body: string): Promise<unknown> => publisher.publish(subject, new TextEncoder().encode(body));

/** Nothing is left to deliver and everything delivered was acknowledged. */
const settled = (spec: ConsumerSpec) => async (): Promise<boolean> => {
  // Before the first start the durable does not exist yet.
  const info = await manager.consumers.info(spec.stream, DURABLE).catch(() => null);
  return info !== null && info.num_pending === 0 && info.num_ack_pending === 0;
};

const SUBJECT = `chance.trading.TradeExecuted.${ACME}`;

describe("JetStreamConsumer", () => {
  let core: ReturnType<typeof createCore>;
  let started: JetStreamConsumer[];
  let handled: string[];

  beforeEach(async () => {
    // Deleting a stream deletes its consumers, so every test begins without either.
    for await (const stream of manager.streams.list()) await manager.streams.delete(stream.config.name);
    core = createCore();
    started = [];
    handled = [];
  });

  afterEach(async () => {
    await Promise.all(started.map((consumer) => consumer.stop()));
  });

  /** Records the body and answers with `verdict`. */
  const answering =
    (verdict: (body: string) => Verdict | Promise<Verdict> = () => ({ kind: "ack" })) =>
    (data: Uint8Array): Promise<Verdict> => {
      const body = new TextDecoder().decode(data);
      handled.push(body);
      return Promise.resolve(verdict(body));
    };

  function start(spec: ConsumerSpec, options: Partial<JetStreamConsumerOptions> = {}): JetStreamConsumer {
    const consumer = new JetStreamConsumer({
      url,
      spec,
      handle: answering(),
      parking: core.store.direct.parking,
      clock: core.clock,
      logger: core.logger,
      retryDelayMs: 50,
      reconnectDelayMs: 50,
      ...options,
    });
    started.push(consumer);
    consumer.start();
    return consumer;
  }

  it.each(ALL)("declares a durable consumer on $stream and reads what was published before", async (spec) => {
    await createStream(spec);
    const subject = spec.filterSubjects[0]!.replace(/[*>]/, spec === MARKETS_CONSUMER ? `MarketOpened.${ACME}` : ACME);
    await publish(subject, "early");

    start(spec);
    await waitUntil(() => handled.length === 1);
    await waitUntil(settled(spec));

    const { config } = await manager.consumers.info(spec.stream, DURABLE);
    expect(config).toMatchObject({
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      ack_wait: nanos(30_000),
      max_ack_pending: 10,
      max_deliver: -1,
    });
    // The broker reports a single filter in either field.
    expect(config.filter_subjects ?? [config.filter_subject]).toEqual(spec.filterSubjects);
  });

  it("acknowledges a message only once it is handled, and finishes it before stop() returns", async () => {
    await createStream(TRADING_CONSUMER);
    let release = (): void => undefined;
    const held = new Promise<Verdict>((resolve) => {
      release = () => resolve({ kind: "ack" });
    });
    const consumer = start(TRADING_CONSUMER, { handle: answering(() => held) });
    await publish(SUBJECT, "slow");
    await waitUntil(() => handled.length === 1);
    expect(await manager.consumers.info("TRADING", DURABLE)).toMatchObject({ num_ack_pending: 1 });

    const stopping = consumer.stop();
    release();
    await stopping;

    await waitUntil(settled(TRADING_CONSUMER));
  });

  it("parks a message that keeps failing and goes on with the others", async () => {
    await createStream(TRADING_CONSUMER);
    start(TRADING_CONSUMER, { parkAfter: 3, handle: answering((body) => (body === "poison" ? { kind: "retry", reason: "no" } : { kind: "ack" })) });

    await publish(SUBJECT, "poison");
    await publish(SUBJECT, "next");
    await waitUntil(async () => (await core.store.direct.parking.list("trading", 10)).length === 1);
    await waitUntil(settled(TRADING_CONSUMER));

    expect(handled.filter((body) => body === "poison")).toHaveLength(3);
    expect(handled).toContain("next");
  });

  it("waits for a stream that does not exist yet", async () => {
    start(MARKETS_CONSUMER);
    await waitUntil(() => core.logger.messages("warn").includes("The MARKETS stream does not exist yet; trying again"));

    await createStream(MARKETS_CONSUMER);
    await publish(`chance.markets.MarketOpened.${ACME}`, "late");

    await waitUntil(() => handled.length === 1);
  });

  it("splits the messages between two replicas that share a durable consumer", async () => {
    await createStream(TRADING_CONSUMER);
    const taken: [string[], string[]] = [[], []];
    for (const own of taken) {
      // Slow enough that neither replica can take everything before the other has asked.
      start(TRADING_CONSUMER, {
        handle: async (data) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          own.push(new TextDecoder().decode(data));
          return { kind: "ack" };
        },
      });
    }
    await waitUntil(() => core.logger.messages("info").filter((message) => message === "Consuming events").length === 2);

    const sent = Array.from({ length: 50 }, (_, n) => `trade ${n}`);
    for (const body of sent) await publish(SUBJECT, body);
    await waitUntil(settled(TRADING_CONSUMER));

    const [first, second] = taken;
    expect([...first, ...second].sort()).toEqual([...sent].sort());
    expect(first).not.toEqual([]);
    expect(second).not.toEqual([]);
  });

  it("handles an event in the trace that its header names", async () => {
    const [traceId, publishing] = ["0af7651916cd43dd8448eb211c80319c", "b7ad6b7169203331"];
    const traces = await startTraceStore();
    const { logger } = core;
    const tracing = await startTracing({ service: "market-data", version: "test", endpoint: traces.url, tenantOf: () => null, logger });
    try {
      await createStream(TRADING_CONSUMER);
      const sent = headers();
      sent.set("traceparent", `00-${traceId}-${publishing}-01`);
      await publisher.publish(SUBJECT, new TextEncoder().encode(JSON.stringify(tradeExecuted(1, 450_000))), { headers: sent });
      const consumer = start(TRADING_CONSUMER, { handle: (data, handling) => handleMarketMessage(data, { consumer: "trading", events: core.recording, logger, handling }) });
      await waitUntil(settled(TRADING_CONSUMER));
      await consumer.stop();
      await tracing.stop();

      expect(traces.spans()).toEqual([expect.objectContaining({ name: "process si.chance.trading.TradeExecuted.v1", kind: "consumer", traceId, parentSpanId: publishing, failed: false })]);
    } finally {
      await tracing.stop();
      await traces.close();
    }
  });

  it("builds a market whose events come before the event that creates its tenant", async () => {
    for (const spec of ALL) await createStream(spec);
    await publish(SUBJECT, JSON.stringify(tradeExecuted(1, 450_000)));
    await publish(`chance.markets.MarketOpened.${ACME}`, JSON.stringify(marketOpened()));
    const { logger } = core;
    for (const spec of [TRADING_CONSUMER, MARKETS_CONSUMER]) {
      start(spec, { handle: (data, handling) => handleMarketMessage(data, { consumer: spec.name, events: core.recording, logger, handling }) });
    }
    for (const spec of [TRADING_CONSUMER, MARKETS_CONSUMER]) await waitUntil(settled(spec));

    await publish(`chance.tenants.TenantCreated.${ACME}`, JSON.stringify(tenantCreated()));
    start(TENANTS_CONSUMER, { handle: (data, handling) => handleTenantMessage(data, { consumer: "tenants", tenants: core.provisioning, logger, handling }) });
    await waitUntil(settled(TENANTS_CONSUMER));

    const { queries } = (await core.tenant(ACME)).direct;
    expect(await queries.findMarket(RAIN)).toMatchObject({ status: "open", tradeCount: 1 });
    expect(logger.messages("error")).toEqual([]);
  });
});
