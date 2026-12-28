import type { ProjectionEvent, StoredEvent } from "../domain/consumed.js";
import { missingTrades, pointOf, samePoint } from "../domain/projection.js";
import { applyToVersion } from "./apply-event.js";
import type { ProjectionMeter, RecordResult } from "./ports/metrics.js";
import type { Clock, Logger } from "./ports/runtime.js";
import type { Store, TenantData, TenantStore } from "./ports/store.js";

export type { RecordResult } from "./ports/metrics.js";

interface Recorded {
  result: RecordResult;
  /** As ProjectionMeter.recorded takes it. */
  missingTrades: number | null;
  /** The event is a trade whose number another trade has. */
  numberTaken?: boolean;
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
    const { logger } = this.deps;
    const { eventId, eventType, tenantId, marketId, correlationId } = message.event;
    const tenant = await this.tenantOf(message);
    const { result, missingTrades, numberTaken } = tenant === null ? without("duplicate") : await tenant.transaction((data) => this.keepAndApply(data, message));
    this.deps.meter?.recorded(result, missingTrades);

    const fields = { tenantId, eventId, eventType, marketId, correlationId, result };
    if (numberTaken) {
      logger.error({ ...fields, needsPerson: true }, "A trade came with the number of another one and is not in the read model; trading was probably restored from an older backup than this service");
    } else if (message.event.disposition === "stored" && message.event.cause === "unreadable" && result !== "duplicate") {
      logger.error({ ...fields, reason: message.event.reason, needsPerson: true }, "An event this version cannot read was kept");
    } else {
      logger.info(fields, "A market event was handled");
    }
    return result;
  }

  /** The tenant of the event, registered first when needed; null when a repeated event must not register it. */
  private async tenantOf({ consumer, event: { tenantId, eventId } }: ConsumedMessage): Promise<TenantStore | null> {
    const { store, clock } = this.deps;
    const known = await store.findTenant(tenantId);
    if (known !== null) return known;
    // Recorded before, and the tenant is gone: the organization was removed.
    if (await store.direct.inbox.wasProcessed(consumer, eventId)) return null;
    // The streams are independent: the tenant's first market event can overtake its TenantCreated.
    return store.ensureTenant(tenantId, clock.now());
  }

  private async keepAndApply(data: TenantData, { consumer, event, body }: ConsumedMessage): Promise<Recorded> {
    const { eventId, eventType, marketId } = event;
    const now = this.deps.clock.now();
    // For `tenantOf` only. Whether the event is new is up to the event log: it never forgets, and it is restored together
    // with the tenant, while the inbox still names what came after the dump.
    await data.inbox.markProcessed({ consumer, eventId, eventType, processedAt: now });
    if (!(await data.eventLog.append({ eventId, eventType, marketId, body, receivedAt: now }))) return without("duplicate");
    if (event.disposition === "stored") return without("not_projected");

    // Asked after the append, as `writeTargets` requires.
    const { active, building } = await data.versions.writeTargets();
    const written = await applyToVersion(data.writer, active, event);
    if (building !== null) await applyToVersion(data.writer, building, event);
    if (written === null) return { ...without("unchanged"), numberTaken: await this.isNumberTaken(data, active, event) };
    return { result: "applied", missingTrades: event.change.kind === "traded" ? missingTrades(written) : null };
  }

  /** For a trade that added nothing: trading gives numbers out again after it went back to an older backup alone. */
  private async isNumberTaken({ writer }: TenantData, version: number, event: ProjectionEvent): Promise<boolean> {
    const point = event.change.kind === "traded" ? pointOf(event) : null;
    if (point === null) return false;
    const there = await writer.findPoint(version, point.marketId, point.sequence);
    return there !== null && !samePoint(there, point);
  }
}
