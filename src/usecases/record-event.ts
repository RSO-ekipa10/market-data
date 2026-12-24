import type { ProjectionEvent, StoredEvent } from "../domain/consumed.js";
import { missingTrades } from "../domain/projection.js";
import { applyToVersion } from "./apply-event.js";
import type { ProjectionMeter, RecordResult } from "./ports/metrics.js";
import type { Clock, Logger } from "./ports/runtime.js";
import type { Store, TenantData } from "./ports/store.js";

export type { RecordResult } from "./ports/metrics.js";

interface Recorded {
  result: RecordResult;
  /** As ProjectionMeter.recorded takes it. */
  missingTrades: number | null;
}

const without = (result: RecordResult): Recorded => ({ result, missingTrades: null });

export interface ConsumedMessage {
  /** The inbox name of whoever received it. */
  consumer: string;
  event: ProjectionEvent | StoredEvent;
  /** The CloudEvent as it arrived. */
  body: Record<string, unknown>;
}

/** Keeps an event of the MARKETS or TRADING stream and projects it, both or neither (ADR-032, ADR-058). */
export class RecordEvent {
  constructor(private readonly deps: { store: Store; clock: Clock; logger: Logger; meter?: ProjectionMeter }) {}

  async record(message: ConsumedMessage): Promise<RecordResult> {
    const { store, clock, logger } = this.deps;
    const { eventId, eventType, tenantId, marketId, correlationId } = message.event;
    // The streams are independent: the tenant's first market event can overtake its TenantCreated.
    const tenant = await store.ensureTenant(tenantId, clock.now());
    const { result, missingTrades } = await tenant.transaction((data) => this.keepAndApply(data, message));
    this.deps.meter?.recorded(result, missingTrades);

    const fields = { tenantId, eventId, eventType, marketId, correlationId, result };
    if (message.event.disposition === "stored" && message.event.cause === "unreadable" && result !== "duplicate") {
      logger.warn({ ...fields, reason: message.event.reason }, "An event this version cannot read was kept");
    } else {
      logger.info(fields, "A market event was handled");
    }
    return result;
  }

  private async keepAndApply(data: TenantData, { consumer, event, body }: ConsumedMessage): Promise<Recorded> {
    const { eventId, eventType, marketId } = event;
    const now = this.deps.clock.now();
    // The inbox forgets after a while; the event log never does.
    if (!(await data.inbox.markProcessed({ consumer, eventId, eventType, processedAt: now }))) return without("duplicate");
    if (!(await data.eventLog.append({ eventId, eventType, marketId, body, receivedAt: now }))) return without("duplicate");
    if (event.disposition === "stored") return without("not_projected");

    // Asked after the append, as `writeTargets` requires.
    const { active, building } = await data.versions.writeTargets();
    const written = await applyToVersion(data.writer, active, event);
    if (building !== null) await applyToVersion(data.writer, building, event);
    if (written === null) return without("unchanged");
    return { result: "applied", missingTrades: event.change.kind === "traded" ? missingTrades(written) : null };
  }
}
