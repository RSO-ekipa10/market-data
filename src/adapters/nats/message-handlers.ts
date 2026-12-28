import { readMarketMessage } from "../../domain/consumed.js";
import { readTenantCreated } from "../../domain/tenant.js";
import { TenantNotReady, TenantSchemaMissing } from "../../usecases/errors.js";
import type { ParkingLot } from "../../usecases/ports/delivery.js";
import type { Clock, Logger } from "../../usecases/ports/runtime.js";
import type { ProvisionTenant } from "../../usecases/provision-tenant.js";
import type { RecordEvent } from "../../usecases/record-event.js";
import { isLockTimeout } from "../postgres/migrate.js";
import { databaseUnavailable } from "../postgres/unavailable.js";
import { UNTRACED } from "../tracing/consumed.js";
import type { Handling } from "../tracing/consumed.js";

// What happens to one message, without any NATS type, so that the rules are tested on their own. The handlers answer
// "ack" only after the use case has committed. Nothing of the MARKETS and TRADING streams is acknowledged without being
// kept in the tenant's event log or parked (ADR-058).

/** Acknowledge the message, ask for it again later, or set it aside because no delivery can succeed. */
export type Verdict = { kind: "ack" } | { kind: "retry"; reason: string; busy?: boolean } | { kind: "park"; reason: string };

const ACK: Verdict = { kind: "ack" };

function parseJson(data: Uint8Array): { body: unknown } | null {
  try {
    return { body: JSON.parse(new TextDecoder().decode(data)) as unknown };
  } catch {
    return null;
  }
}

/** For the log and the parked row: what failed, never what the message said. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // A database error names its SQLSTATE in `code`, a domain error its rule.
  const { code } = error as Error & { code?: unknown };
  return `${typeof code === "string" ? code : error.name}: ${error.message}`;
}

/** What the trace says of a message that no delivery can turn into an event. */
class NotAnEvent extends Error {
  readonly code = "not_an_event";
}

/** The database was busy or away: the same event can pass later, so it is never parked for that. */
const retry = (error: unknown): Verdict => ({
  kind: "retry",
  reason: describeError(error),
  busy: databaseUnavailable(error) || isLockTimeout(error) || error instanceof TenantNotReady,
});

/**
 * The event of a tenant whose schema is gone. Only a restore helps it, so it is parked at its first failure: ten such
 * events that keep coming again would hold back everybody else's.
 */
const UNTIL_RESTORED: Verdict = { kind: "park", reason: "The tenant's schema is gone; retry this once it is restored" };

/**
 * A message of the TENANTS stream. One that cannot be used is acknowledged: it would be the same on every delivery,
 * and a tenant whose event is lost is still created by its first market event.
 */
export async function handleTenantMessage(
  data: Uint8Array,
  { consumer, tenants, logger, handling = UNTRACED }: { consumer: string; tenants: Pick<ProvisionTenant, "provision">; logger: Logger; handling?: Handling },
): Promise<Verdict> {
  const parsed = parseJson(data);
  if (parsed === null) {
    handling.failed(new NotAnEvent());
    logger.error({ consumer, bytes: data.byteLength, needsPerson: true }, "A message is not JSON; it is skipped");
    return ACK;
  }
  const event = readTenantCreated(parsed.body);
  if (event.kind === "ignored") {
    handling.failed(new NotAnEvent());
    logger.error({ consumer, eventId: event.eventId, reason: event.reason, needsPerson: true }, "A message is not a TenantCreated event; it is skipped");
    return ACK;
  }
  handling.event({ id: event.eventId, type: event.eventType });
  try {
    await tenants.provision(event, consumer);
    return ACK;
  } catch (error) {
    handling.failed(error);
    if (error instanceof TenantSchemaMissing) return UNTIL_RESTORED;
    const { tenantId, eventId, correlationId } = event;
    logger.error({ tenantId, eventId, correlationId, err: error }, "A tenant could not be provisioned; the event will come again");
    return retry(error);
  }
}

/** A message of the MARKETS or the TRADING stream. One that no tenant's log can take is parked at once. */
export async function handleMarketMessage(
  data: Uint8Array,
  { consumer, events, logger, handling = UNTRACED }: { consumer: string; events: Pick<RecordEvent, "record">; logger: Logger; handling?: Handling },
): Promise<Verdict> {
  const park = (reason: string): Verdict => {
    handling.failed(new NotAnEvent());
    return { kind: "park", reason };
  };
  const parsed = parseJson(data);
  if (parsed === null) return park("The message is not JSON");
  const event = readMarketMessage(parsed.body);
  if (event.disposition === "unattributable") return park(event.reason);
  handling.event({ id: event.eventId, type: event.eventType });
  try {
    // Only a JSON object gets this far.
    await events.record({ consumer, event, body: parsed.body as Record<string, unknown> });
    return ACK;
  } catch (error) {
    handling.failed(error);
    if (error instanceof TenantSchemaMissing) return UNTIL_RESTORED;
    const { tenantId, eventId, eventType, correlationId } = event;
    logger.error({ tenantId, eventId, eventType, correlationId, err: error }, "A market event could not be recorded; it will come again");
    return retry(error);
  }
}

/** What settling needs of a JetStream message; a `JsMsg` fits. */
export interface Delivery {
  subject: string;
  /** The stream sequence. */
  seq: number;
  data: Uint8Array;
  info: { deliveryCount: number };
  ack(): void;
  nak(millis?: number): void;
}

export interface SettleOptions {
  consumer: string;
  parking: ParkingLot;
  clock: Clock;
  logger: Logger;
  /** The delivery at which a message that keeps failing is parked, unless the database was busy or away then. */
  parkAfter: number;
  retryDelayMs: number;
}

/**
 * Carries out a verdict. A message parked is acknowledged, so that it does not hold back the ones behind it; when it
 * cannot be parked it stays with the broker and comes again.
 */
export async function settle(message: Delivery, verdict: Verdict, options: SettleOptions): Promise<void> {
  const { consumer, parking, clock, logger, parkAfter, retryDelayMs } = options;
  if (verdict.kind === "ack") return message.ack();

  const deliveries = message.info.deliveryCount;
  if (verdict.kind === "retry" && (verdict.busy || deliveries < parkAfter)) return message.nak(retryDelayMs);

  const where = { consumer, streamSequence: message.seq, subject: message.subject, deliveries };
  try {
    await parking.park({ ...where, payload: message.data, reason: verdict.reason, parkedAt: clock.now() });
  } catch (error) {
    logger.error({ ...where, err: error }, "A message could not be parked; it will come again");
    return message.nak(retryDelayMs);
  }
  logger.error({ ...where, reason: verdict.reason, needsPerson: true }, "A message was parked and acknowledged");
  message.ack();
}
