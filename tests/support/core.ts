import { MemoryStore } from "../../src/adapters/memory/memory-store.js";
import { readMarketMessage } from "../../src/domain/consumed.js";
import { readTenantCreated } from "../../src/domain/tenant.js";
import type { Logger } from "../../src/usecases/ports/runtime.js";
import { ProvisionTenant } from "../../src/usecases/provision-tenant.js";
import { RecordEvent } from "../../src/usecases/record-event.js";
import type { RecordResult } from "../../src/usecases/record-event.js";
import { minute } from "./fakes.js";

export interface Line {
  level: keyof Logger;
  fields: Record<string, unknown>;
  message: string | undefined;
}

export class RecordingLogger implements Logger {
  readonly lines: Line[] = [];

  info = (fields: object, message?: string): void => this.add("info", fields, message);
  warn = (fields: object, message?: string): void => this.add("warn", fields, message);
  error = (fields: object, message?: string): void => this.add("error", fields, message);

  messages(level: keyof Logger): (string | undefined)[] {
    return this.lines.filter((line) => line.level === level).map((line) => line.message);
  }

  private add(level: keyof Logger, fields: object, message: string | undefined): void {
    this.lines.push({ level, fields: { ...fields }, message });
  }
}

/** The write side on a memory store, fed with messages as the publishers send them. */
export function createCore() {
  const store = new MemoryStore();
  const logger = new RecordingLogger();
  const clock = { now: () => minute(1000) };
  const provisioning = new ProvisionTenant({ store, clock, logger });
  const recording = new RecordEvent({ store, clock, logger });

  const receive = (body: Record<string, unknown>): Promise<RecordResult> => {
    const event = readMarketMessage(body);
    if (event.disposition === "unattributable") throw new Error(event.reason);
    return recording.record({ consumer: "test", event, body });
  };

  return {
    store,
    logger,
    clock,
    provisioning,
    recording,
    receive,
    async receiveAll(bodies: readonly Record<string, unknown>[]): Promise<void> {
      for (const body of bodies) await receive(body);
    },
    async createTenant(body: Record<string, unknown>): Promise<string> {
      const event = readTenantCreated(body);
      if (event.kind !== "tenant_created") throw new Error(event.reason);
      return provisioning.provision(event, "test");
    },
    async tenant(tenantId: string) {
      const found = await store.findTenant(tenantId);
      if (found === null) throw new Error(`No tenant ${tenantId}`);
      return found;
    },
  };
}
