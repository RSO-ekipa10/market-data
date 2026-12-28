import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { JetStreamConsumer, MARKETS_CONSUMER } from "../../src/adapters/nats/jetstream-consumer.js";
import { RecordingLogger } from "../support/core.js";
import { FakeNats } from "../support/fake-nats.js";
import { marketOpened } from "../support/fakes.js";
import { ownPorts } from "../support/ports.js";

// Which failures count as the broker refusing a consumer, against a stand-in for the broker; tests/integration has a
// real one.

// How long these take is up to a busy machine; only a test that hangs gets this far.
const PATIENT = { timeout: 15_000, interval: 5 };
vi.setConfig({ testTimeout: 40_000 });

const REFUSED = { code: 400, err_code: 10_148, description: "consumer already exists" };

describe("the consumer", () => {
  let own: Awaited<ReturnType<typeof ownPorts>>;
  let broker: FakeNats;
  let logger: RecordingLogger;
  let consumer: JetStreamConsumer;
  let handled: number;
  let resumed: string[];

  beforeAll(async () => {
    own = await ownPorts();
  });
  afterAll(() => own.release());
  beforeEach(() => {
    broker = new FakeNats(own.ports[0] as number);
    broker.addStream("MARKETS");
    logger = new RecordingLogger();
    handled = 0;
    resumed = [];
  });
  afterEach(async () => {
    await consumer.stop();
    await broker.down();
  });

  function consume(url: string): void {
    consumer = new JetStreamConsumer({
      url,
      spec: MARKETS_CONSUMER,
      handle: () => Promise.resolve({ kind: "ack" as const }).finally(() => handled++),
      parking: { park: () => Promise.resolve(), list: () => Promise.resolve([]), remove: () => Promise.resolve() },
      onResume: (stream) => Promise.resolve(void resumed.push(stream)),
      clock: { now: () => new Date() },
      logger,
      reconnectDelayMs: 5,
    });
    consumer.start();
  }
  const publish = () => broker.publish("MARKETS", "chance.markets.MarketOpened.x", marketOpened());
  const eventually = (expectations: () => void) => vi.waitFor(expectations, PATIENT);
  const warnings = () => logger.lines.filter(({ level }) => level === "warn");
  const moreWarnings = async () => {
    const before = warnings().length;
    await eventually(() => expect(warnings().length).toBeGreaterThan(before + 2));
  };

  it("is untried until the first attempt has ended, also one that found no broker", async () => {
    broker = new FakeNats(own.ports[0] as number);
    consume(broker.url);
    expect(consumer.untried()).toBe(true);

    await eventually(() => expect(consumer.untried()).toBe(false));
    expect(consumer.refused()).toBe(false);
  });

  it("is tried once the broker has taken it", async () => {
    consume(await broker.up());
    publish();
    await eventually(() => expect(handled).toBe(1));
    expect(consumer.untried()).toBe(false);
  });

  it("tells of a position the broker kept, once, and not of its own", async () => {
    consume(await broker.up());
    publish();
    await eventually(() => expect(broker.verdicts).toHaveLength(1));
    // Refused as a client, it gives up its connection and sets the consumer up anew.
    await broker.down();
    broker.refusing = true;
    await broker.up();
    await moreWarnings();
    broker.refusing = false;
    publish();
    await eventually(() => expect(broker.verdicts).toHaveLength(2));
    expect(resumed).toEqual([]);
    await consumer.stop();

    consume(broker.url);
    publish();
    await eventually(() => expect(handled).toBe(3));
    expect(resumed).toEqual(["MARKETS"]);
  });

  it("is refused until the broker takes it", async () => {
    broker.creationError = REFUSED;
    consume(await broker.up());
    await eventually(() => expect(consumer.refused()).toBe(true));

    broker.creationError = null;
    publish();
    await eventually(() => expect(handled).toBe(1));
    expect(consumer.refused()).toBe(false);
  });

  it("asks for a person once for each time the broker refuses it, also after it has read", async () => {
    const asked = () => logger.lines.filter(({ level, fields }) => level === "error" && fields["needsPerson"] === true).length;
    broker.creationError = REFUSED;
    consume(await broker.up());
    await moreWarnings();
    expect(asked()).toBe(1);

    broker.creationError = null;
    publish();
    await eventually(() => expect(handled).toBe(1));
    await broker.down();
    broker.creationError = REFUSED;
    broker.refusing = true;
    await broker.up();
    await moreWarnings();
    broker.refusing = false;
    await eventually(() => expect(asked()).toBe(2));
    await moreWarnings();
    expect(asked()).toBe(2);
  });

  it("does not take a consumer that was just deleted for one that is refused", async () => {
    broker.creationError = { code: 404, err_code: 10_014, description: "consumer not found" };
    consume(await broker.up());
    await moreWarnings();
    expect(consumer.refused()).toBe(false);
    expect(logger.messages("error")).toEqual([]);
  });

  it("is not refused when the broker is away or busy, or the stream is missing", async () => {
    broker = new FakeNats(own.ports[0] as number);
    consume(broker.url);
    await moreWarnings();
    expect(consumer.refused()).toBe(false);

    // There, without the stream.
    await broker.up();
    await eventually(() => expect(warnings().some(({ message }) => message?.includes("does not exist yet"))).toBe(true));
    expect(consumer.refused()).toBe(false);

    broker.creationError = { code: 503, err_code: 10_008, description: "JetStream system temporarily unavailable" };
    broker.addStream("MARKETS");
    await eventually(() => expect(warnings().some(({ message }) => message?.includes("consumer failed"))).toBe(true));
    await moreWarnings();
    expect(consumer.refused()).toBe(false);
  });

  it("is not refused any more once it has read", async () => {
    consume(await broker.up());
    publish();
    await eventually(() => expect(handled).toBe(1));

    // Refused as a client, it gives up its connection and sets the consumer up anew.
    await broker.down();
    broker.refusing = true;
    broker.creationError = REFUSED;
    await broker.up();
    await moreWarnings();
    let asked = 0;
    broker.onRequest = (subject) => void (asked += subject.includes("CREATE.MARKETS") ? 1 : 0);
    broker.refusing = false;
    await eventually(() => expect(asked).toBeGreaterThan(2));
    expect(consumer.refused()).toBe(false);
  });
});
