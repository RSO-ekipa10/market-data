import { AckPolicy, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { ConsumerMessages, JetStreamManager, JsMsg } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import type { ParkingLot } from "../../usecases/ports/delivery.js";
import type { Clock, Logger } from "../../usecases/ports/runtime.js";
import { processInTrace } from "../tracing/consumed.js";
import type { Handling } from "../tracing/consumed.js";
import { settle } from "./message-handlers.js";
import type { Verdict } from "./message-handlers.js";

/** What is read from one stream of another service. */
export interface ConsumerSpec {
  /** Names the inbox entries and parked messages, whose sequence numbers are only unique within a stream. */
  name: string;
  stream: string;
  filterSubjects: string[];
}

export const TENANTS_CONSUMER: ConsumerSpec = { name: "tenants", stream: "TENANTS", filterSubjects: ["chance.tenants.TenantCreated.*"] };

/** Every type: the event log keeps what this version does not project too. */
export const MARKETS_CONSUMER: ConsumerSpec = { name: "markets", stream: "MARKETS", filterSubjects: ["chance.markets.>"] };

export const TRADING_CONSUMER: ConsumerSpec = { name: "trading", stream: "TRADING", filterSubjects: ["chance.trading.TradeExecuted.*"] };

/** The broker keeps the position of each consumer under this name; all replicas share it and split the messages. */
const DURABLE_NAME = "market-data";
/** Events may be applied in any order, so several can be out at once. */
const MAX_ACK_PENDING = 10;
const CONNECT_TIMEOUT_MS = 5000;

export interface JetStreamConsumerOptions {
  url: string;
  spec: ConsumerSpec;
  /** Judges one message body, and tells the trace what it finds in it. */
  handle: (data: Uint8Array, handling: Handling) => Promise<Verdict>;
  parking: ParkingLot;
  /** Asked once, before the first read, when messages of the stream were acknowledged earlier. */
  onResume?: (stream: string) => Promise<void>;
  clock: Clock;
  logger: Logger;
  /** Default 20. */
  parkAfter?: number;
  /** How long the broker waits for an acknowledgement before it delivers again. Default 30 s. */
  ackWaitMs?: number;
  /** Delay before a failed message comes again. Default 5 s. */
  retryDelayMs?: number;
  /** Wait before setting up again after a failure, or while the stream does not exist. Default 5 s. */
  reconnectDelayMs?: number;
}

const apiCodeOf = (error: unknown): number | null => (error instanceof JetStreamApiError ? error.apiError().err_code : null);

/** Gone, for example deleted a moment ago: the next attempt finds or makes it. */
const MISSING: ReadonlySet<number> = new Set([JetStreamApiCodes.StreamNotFound, JetStreamApiCodes.ConsumerNotFound]);

/** The broker is there and does not take what this version asks for. With a 5xx it is only busy or still starting. */
const isRefusal = (error: unknown): boolean =>
  error instanceof JetStreamApiError && !MISSING.has(error.apiError().err_code) && error.apiError().code < 500;

/**
 * The message's `traceparent`; null without one, and when there are several. The client reads the headers only when they
 * are asked for, and throws over a name that none may have: an error here would end the loop, and the message would come
 * again for ever.
 */
function traceparentOf(message: JsMsg): string | null {
  try {
    const sent = message.headers?.values("traceparent") ?? [];
    return sent.length === 1 ? (sent[0] ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * A durable pull consumer (ADR-053), created or brought to these settings on every connect. It starts at the oldest
 * message the stream still holds, and the broker never drops one.
 *
 * The service serves without it: a broker that is down or a stream that does not exist yet (its publisher may start
 * later) is logged and tried again. Messages are pulled and handled one at a time, so none waits in the client while
 * its ack wait runs out. stop() finishes the message in hand.
 */
export class JetStreamConsumer {
  private connection: NatsConnection | null = null;
  private running: Promise<void> | null = null;
  private stopping = false;
  private messages: ConsumerMessages | null = null;
  private wake: (() => void) | null = null;
  private resumed = false;
  /** A refusal was reported, and nothing was read since. */
  private refusalReported = false;
  private outcome: "read" | "refused" | "failed" | null = null;

  constructor(private readonly options: JetStreamConsumerOptions) {}

  get name(): string {
    return this.options.spec.name;
  }

  /** Whether the first attempt to read has yet to end: until then nobody knows that the broker does not refuse it. */
  untried(): boolean {
    return this.outcome === null;
  }

  /**
   * Whether the broker has refused it since the start and it has not read once: a fault of this version, which must not
   * pass for one that reads. Once it has read, this stays false, whatever comes later.
   */
  refused(): boolean {
    return this.outcome === "refused";
  }

  /** Returns at once and never throws. */
  start(): void {
    if (this.running !== null) return;
    this.stopping = false;
    this.running = this.run();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    this.messages?.stop();
    await this.running;
    this.running = null;
    const { connection } = this;
    this.connection = null;
    if (connection !== null && !connection.isClosed()) await connection.drain().catch(() => undefined);
  }

  private async run(): Promise<void> {
    const { logger, spec } = this.options;
    const fields = { consumer: spec.name, stream: spec.stream };
    while (!this.stopping) {
      try {
        await this.consume();
      } catch (error) {
        if (isRefusal(error) && this.outcome !== "read") this.outcome = "refused";
        else this.outcome ??= "failed";
        const missing = apiCodeOf(error) === JetStreamApiCodes.StreamNotFound;
        const what = missing ? `The ${spec.stream} stream does not exist yet` : `The ${spec.stream} consumer failed`;
        if (isRefusal(error) && !this.refusalReported) {
          this.refusalReported = true;
          logger.error({ ...fields, err: error, needsPerson: true }, `The broker refuses the ${spec.stream} consumer; none of its events are read until that is repaired`);
        } else {
          logger.warn({ ...fields, err: error }, `${what}; trying again`);
        }
      }
      if (!this.stopping) await this.pause(this.options.reconnectDelayMs ?? 5000);
    }
  }

  /** Sets the consumer up, then handles messages until it is stopped or the subscription ends. */
  private async consume(): Promise<void> {
    const { url, spec, logger } = this.options;
    if (this.connection === null || this.connection.isClosed()) {
      this.connection = await connect({ servers: url, name: `market-data-${spec.name}`, timeout: CONNECT_TIMEOUT_MS, maxReconnectAttempts: -1 });
    }
    await this.ensureConsumer(await jetstreamManager(this.connection));
    const consumer = await jetstream(this.connection).consumers.get(spec.stream, DURABLE_NAME);
    // Without abort_on_missing_resource a deleted consumer or stream is waited for in silence and never made again.
    const messages = await consumer.consume({ max_messages: 1, abort_on_missing_resource: true });
    this.messages = messages;
    void this.endWhenNobodyAnswers(messages);
    // stop() may have run during the setup, when there was nothing to stop yet.
    if (this.stopping) messages.stop();
    this.outcome = "read";
    this.refusalReported = false;
    logger.info({ consumer: spec.name, stream: spec.stream }, "Consuming events");
    try {
      for await (const message of messages) {
        // The log lines and the acknowledgement are in the trace too.
        await processInTrace({ subject: message.subject, traceparent: traceparentOf(message) }, async (handling) =>
          settle(message, await this.options.handle(message.data, handling), {
            consumer: spec.name,
            parking: this.options.parking,
            clock: this.options.clock,
            logger,
            parkAfter: this.options.parkAfter ?? 20,
            retryDelayMs: this.options.retryDelayMs ?? 5000,
          }),
        );
      }
    } finally {
      this.messages = null;
    }
  }

  /**
   * A consumer that vanished while a message was handled is not there for the next request. The client then asks again at
   * once and for ever, and each answer passes for a sign of life; so the reading ends here and the loop makes it again.
   */
  private async endWhenNobodyAnswers(messages: ConsumerMessages): Promise<void> {
    for await (const { type } of messages.status()) {
      if (type === "no_responders") messages.stop(new Error("Nobody answers for the consumer; it is gone"));
    }
  }

  private async ensureConsumer(manager: JetStreamManager): Promise<void> {
    const { stream, filterSubjects } = this.options.spec;
    const settings = {
      ack_wait: nanos(this.options.ackWaitMs ?? 30_000),
      max_ack_pending: MAX_ACK_PENDING,
      max_deliver: -1,
      filter_subjects: filterSubjects,
    };
    try {
      const { ack_floor: acknowledged } = await manager.consumers.info(stream, DURABLE_NAME);
      // Not the stream's sequence, which a consumer that has read nothing has too.
      if (!this.resumed && acknowledged.consumer_seq > 0) await this.options.onResume?.(stream);
    } catch (error) {
      if (apiCodeOf(error) !== JetStreamApiCodes.ConsumerNotFound) throw error;
      await manager.consumers.add(stream, {
        ...settings,
        durable_name: DURABLE_NAME,
        ack_policy: AckPolicy.Explicit,
        deliver_policy: DeliverPolicy.All,
      });
      this.resumed = true;
      return;
    }
    this.resumed = true;
    await manager.consumers.update(stream, DURABLE_NAME, settings);
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.wake = end;
    });
  }
}
