import { MARKETS_CONSUMER, TENANTS_CONSUMER, TRADING_CONSUMER } from "./adapters/nats/jetstream-consumer.js";
import { handleMarketMessage, handleTenantMessage } from "./adapters/nats/message-handlers.js";
import type { Verdict } from "./adapters/nats/message-handlers.js";
import { EXIT_FAILED, UsageError, readOptions } from "./command-line.js";
import type { ParkedMessage, ParkingLot } from "./usecases/ports/delivery.js";
import type { Logger } from "./usecases/ports/runtime.js";
import type { ProvisionTenant } from "./usecases/provision-tenant.js";
import type { RecordEvent } from "./usecases/record-event.js";

// What `parked` does with the parked messages, apart from the process and the database. A retry gives a message to the
// handler of the consumer that parked it, and removes it only when the handler would have acknowledged it.

const CONSUMERS = [TENANTS_CONSUMER, MARKETS_CONSUMER, TRADING_CONSUMER].map((spec) => spec.name);

export const PARKED_USAGE = `Usage: parked [--consumer <${CONSUMERS.join("|")}>] [--retry]`;

/** Messages read at a time: their payloads are held in memory. */
export const PARKED_PAGE_SIZE = 50;

export interface ParkedCommand {
  /** Null for every consumer. */
  consumer: string | null;
  retry: boolean;
}

export function parkedCommand(args: string[]): ParkedCommand {
  const { consumer, retry } = readOptions(args, { consumer: { type: "string" }, retry: { type: "boolean" } });
  if (consumer !== undefined && !CONSUMERS.includes(consumer)) throw new UsageError(`--consumer must be one of: ${CONSUMERS.join(", ")}`);
  return { consumer: consumer ?? null, retry: retry ?? false };
}

export interface ParkedDeps {
  parking: ParkingLot;
  tenants: Pick<ProvisionTenant, "provision">;
  events: Pick<RecordEvent, "record">;
  logger: Logger;
  print: (line: string) => void;
}

function handle({ consumer, payload }: ParkedMessage, { tenants, events, logger }: ParkedDeps): Promise<Verdict> {
  if (consumer === TENANTS_CONSUMER.name) return handleTenantMessage(payload, { consumer, tenants, logger });
  if (CONSUMERS.includes(consumer)) return handleMarketMessage(payload, { consumer, events, logger });
  return Promise.resolve({ kind: "park", reason: "No consumer of this version has that name" });
}

/** Lists every parked message, or retries each, oldest first. Returns 1 when a retried one has to stay. */
export async function runParked(deps: ParkedDeps, { consumer, retry }: ParkedCommand): Promise<number> {
  const { parking, print } = deps;
  let found = 0;
  let removed = 0;
  let page = await parking.list(consumer, PARKED_PAGE_SIZE);
  while (page.length > 0) {
    for (const message of page) {
      found += 1;
      const { streamSequence, subject, deliveries, parkedAt, reason } = message;
      const line = { consumer: message.consumer, streamSequence, subject, deliveries, parkedAt, reason };
      if (!retry) {
        print(JSON.stringify(line));
        continue;
      }
      const verdict = await handle(message, deps);
      if (verdict.kind === "ack") {
        await parking.remove(message.consumer, streamSequence);
        removed += 1;
        print(JSON.stringify({ ...line, result: "removed" }));
      } else {
        print(JSON.stringify({ ...line, reason: verdict.reason, result: "kept" }));
      }
    }
    page = await parking.list(consumer, PARKED_PAGE_SIZE, page.at(-1));
  }
  print(JSON.stringify(retry ? { found, removed, kept: found - removed } : { found }));
  return retry && removed < found ? EXIT_FAILED : 0;
}
