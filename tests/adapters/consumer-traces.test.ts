import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JetStreamConsumer, MARKETS_CONSUMER } from "../../src/adapters/nats/jetstream-consumer.js";
import { handleMarketMessage } from "../../src/adapters/nats/message-handlers.js";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { createLogger } from "../../src/logger.js";
import { RecordEvent } from "../../src/usecases/record-event.js";
import { RecordingLogger, createCore } from "../support/core.js";
import { FakeNats } from "../support/fake-nats.js";
import { ACME, marketOpened } from "../support/fakes.js";
import { ownPorts } from "../support/ports.js";
import { startTraceStore } from "../support/traces.js";

// The consumer of MARKETS as src/main.ts wires it, from the message of a stand-in broker to the trace store.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const PUBLISHER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${PUBLISHER}-01`;
const SUBJECT = `chance.markets.MarketOpened.${ACME}`;
const TYPE = "si.chance.markets.MarketOpened.v1";

// A busy machine decides how long these take; only a test that hangs gets this far.
vi.setConfig({ testTimeout: 40_000 });

describe("the traces of consumed events", () => {
  let own: Awaited<ReturnType<typeof ownPorts>>;
  let broker: FakeNats;
  let store: Awaited<ReturnType<typeof startTraceStore>>;
  let tracing: Tracing;
  let consumer: JetStreamConsumer;
  let core: ReturnType<typeof createCore>;
  let lines: Record<string, unknown>[];

  beforeEach(async () => {
    own = await ownPorts();
    broker = new FakeNats(own.ports[0] as number);
    broker.addStream("MARKETS");
    store = await startTraceStore();
    tracing = await startTracing({ service: "market-data", version: "test", endpoint: store.url, tenantOf: () => null, logger: new RecordingLogger() });
    core = createCore();
    lines = [];
    const sink = new Writable({ write: (chunk: Buffer, _encoding, done) => (lines.push(JSON.parse(chunk.toString("utf8")) as Record<string, unknown>), done()) });
    const logger = createLogger("info", sink);
    const events = new RecordEvent({ store: core.store, clock: core.clock, logger });
    consumer = new JetStreamConsumer({
      url: await broker.up(),
      spec: MARKETS_CONSUMER,
      handle: (data, handling) => handleMarketMessage(data, { consumer: "markets", events, logger, handling }),
      parking: core.store.direct.parking,
      clock: core.clock,
      logger,
      reconnectDelayMs: 5,
    });
  });
  afterEach(async () => {
    await consumer.stop();
    await tracing.stop();
    await Promise.all([broker.down(), store.close(), own.release()]);
  });

  /** Starts the consumer, waits until the broker has heard about that many deliveries, and sends the traces. */
  async function judged(count: number): Promise<string[]> {
    consumer.start();
    await vi.waitFor(() => expect(broker.verdicts).toHaveLength(count), { timeout: 15_000, interval: 5 });
    await consumer.stop();
    await tracing.stop();
    return broker.verdicts.map(({ kind }) => kind);
  }

  it("go on with the trace of the message's header, up to the acknowledgement, with each log line in it", async () => {
    const opened = marketOpened({ question: "private-question" });
    broker.publish("MARKETS", SUBJECT, opened, { traceparent: TRACEPARENT });
    broker.publish("MARKETS", SUBJECT, "private-text", { traceparent: TRACEPARENT });

    expect(await judged(2)).toEqual(["+ACK", "+ACK"]);

    const [handled, parked] = store.spans();
    expect(handled).toMatchObject({ name: `process ${TYPE}`, kind: "consumer", traceId: TRACE, parentSpanId: PUBLISHER, failed: false });
    expect(handled?.attributes).toMatchObject({ "messaging.destination.name": SUBJECT, "messaging.message.id": opened["id"] });
    expect(parked).toMatchObject({ name: "process", traceId: TRACE, parentSpanId: PUBLISHER, failed: true, attributes: { "error.type": "not_an_event" } });
    expect(lines.filter(({ msg }) => msg !== "Consuming events").map(({ msg, trace_id, span_id }) => [msg, trace_id, span_id])).toEqual([
      ["A market event was handled", TRACE, handled?.spanId],
      ["A message was parked and acknowledged", TRACE, parked?.spanId],
    ]);
    expect(store.raw()).not.toContain("private");
  });

  it("have a failed span for a delivery that is given back, and another one for the next", async () => {
    const ensureTenant = core.store.ensureTenant.bind(core.store);
    let failures = 1;
    core.store.ensureTenant = (...args) => (failures-- > 0 ? Promise.reject(Object.assign(new Error("private-address"), { code: "57P01" })) : ensureTenant(...args));
    broker.publish("MARKETS", SUBJECT, marketOpened(), { traceparent: TRACEPARENT });

    expect(await judged(2)).toEqual(["-NAK", "+ACK"]);

    expect(store.spans().map(({ name, traceId, failed, attributes }) => [name, traceId, failed, attributes["error.type"]])).toEqual([
      [`process ${TYPE}`, TRACE, true, "57P01"],
      [`process ${TYPE}`, TRACE, false, undefined],
    ]);
    expect(store.raw()).not.toContain("private");
  });

  it("start anew for a header that is missing, no trace, sent twice or cannot be read, and the event is handled all the same", async () => {
    const twice = { traceparent: `${TRACEPARENT}\r\ntraceparent: 00-${"1".repeat(32)}-${PUBLISHER}-01` };
    const sent: Record<string, string>[] = [{}, { traceparent: "00-private-1-01" }, twice, { "Trace Id": "1", traceparent: TRACEPARENT }];
    for (const headers of sent) {
      broker.publish("MARKETS", SUBJECT, marketOpened(), headers);
    }

    expect(await judged(4)).toEqual(["+ACK", "+ACK", "+ACK", "+ACK"]);

    const spans = store.spans();
    expect(spans.map(({ name, parentSpanId, failed }) => [name, parentSpanId, failed])).toEqual(Array(4).fill([`process ${TYPE}`, null, false]));
    const traces = new Set(spans.map(({ traceId }) => traceId));
    expect(traces.size).toBe(4);
    for (const named of [TRACE, "1".repeat(32)]) expect(traces).not.toContain(named);
    expect(lines.filter(({ level }) => Number(level) >= 40)).toEqual([]);
    expect(store.raw()).not.toContain("private");
  });
});
