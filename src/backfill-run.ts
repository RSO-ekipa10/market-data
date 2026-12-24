import { createReadStream } from "node:fs";
import { MARKETS_CONSUMER, TENANTS_CONSUMER, TRADING_CONSUMER } from "./adapters/nats/jetstream-consumer.js";
import { EXIT_FAILED } from "./command-line.js";
import { readMarketMessage } from "./domain/consumed.js";
import type { ProjectionEvent, StoredEvent } from "./domain/consumed.js";
import type { Envelope } from "./domain/envelope.js";
import { TENANT_CREATED_TYPE, readTenantCreated } from "./domain/tenant.js";
import type { ProvisionTenant } from "./usecases/provision-tenant.js";
import type { RecordEvent } from "./usecases/record-event.js";

// What `backfill` does with a file of CloudEvents, one to a line, apart from the process and the database. A line takes
// the way its message would have taken from the stream.

/** A longer line is refused without being kept in memory. No event of the publishers comes near it. */
export const MAX_LINE_LENGTH = 1024 * 1024;
/** Problem lines printed one by one; the counts at the end include the rest. */
export const MAX_PRINTED_PROBLEMS = 100;

/** The lines of a file, read as a stream; null for one that is too long. */
export async function* readLines(file: string): AsyncGenerator<string | null> {
  let line = "";
  let tooLong = false;
  // Opened here, so that nothing is read, and no error is raised, before the first line is asked for.
  for await (const chunk of createReadStream(file, { encoding: "utf8" })) {
    for (const [index, part] of (chunk as string).split("\n").entries()) {
      if (index > 0) {
        yield tooLong ? null : line;
        line = "";
        tooLong = false;
      }
      if (tooLong) continue;
      line += part;
      if (line.length > MAX_LINE_LENGTH) {
        line = "";
        tooLong = true;
      }
    }
  }
  if (tooLong || line !== "") yield tooLong ? null : line;
}

export type Line =
  | { kind: "tenant"; event: Envelope }
  | { kind: "market"; event: ProjectionEvent | StoredEvent; body: Record<string, unknown> }
  | { kind: "rejected"; reason: string };

export function classifyLine(text: string): Line {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "rejected", reason: "The line is not JSON" };
  }
  const tenant = readTenantCreated(body);
  if (tenant.kind === "tenant_created") return { kind: "tenant", event: tenant };
  if ((body as { type?: unknown } | null)?.type === TENANT_CREATED_TYPE) return { kind: "rejected", reason: tenant.reason };
  const event = readMarketMessage(body);
  if (event.disposition === "unattributable") return { kind: "rejected", reason: event.reason };
  // A consumer logs such an event as it came. A file can still be corrected, and once logged the event's id is taken.
  if (event.disposition === "stored" && event.cause === "unreadable") return { kind: "rejected", reason: event.reason };
  // Only a JSON object gets this far.
  return { kind: "market", event, body: body as Record<string, unknown> };
}

/**
 * A market's status only moves to a higher version, so each of its lifecycle lines has to carry the version the market
 * had at that change. An export that stamps them all with the present one would give a result that depends on the order
 * of the lines. The check remembers the kinds seen per market and version, and names the clash.
 */
export function createVersionCheck(): (event: ProjectionEvent | StoredEvent) => string | null {
  const seen = new Map<string, string>();
  return (event) => {
    if (event.disposition !== "projected" || event.change.kind === "traded") return null;
    const { kind, version } = event.change;
    const key = `${event.tenantId}/${event.marketId}/${version}`;
    const other = seen.get(key);
    if (other !== undefined && other !== kind) {
      return `Market ${event.marketId} has version ${version} both as "${other}" and as "${kind}"; each change needs its own`;
    }
    seen.set(key, kind);
    return null;
  };
}

export interface BackfillDeps {
  /** Null for a dry run, which only reads the lines. */
  apply: { tenants: Pick<ProvisionTenant, "provision">; events: Pick<RecordEvent, "record"> } | null;
  print: (line: string) => void;
}

async function applyLine(line: Exclude<Line, { kind: "rejected" }>, apply: NonNullable<BackfillDeps["apply"]>): Promise<string> {
  if (line.kind === "tenant") return apply.tenants.provision(line.event, TENANTS_CONSUMER.name);
  // The inbox name of the consumer that would have had it, so that a later delivery of it counts as a repeat.
  const consumer = line.event.eventType.startsWith("si.chance.trading.") ? TRADING_CONSUMER.name : MARKETS_CONSUMER.name;
  return apply.events.record({ consumer, event: line.event, body: line.body });
}

/**
 * Takes every line in turn. Loading a file again changes nothing, and the order of its lines does not matter. A line
 * that no tenant can take, or that cannot be read, is reported and left out; a line that fails is reported and makes the exit code 1.
 */
export async function runBackfill({ apply, print }: BackfillDeps, lines: AsyncIterable<string | null>): Promise<number> {
  const results: Record<string, number> = {};
  const checkVersion = createVersionCheck();
  let number = 0;
  let problems = 0;
  const count = (result: string): void => {
    results[result] = (results[result] ?? 0) + 1;
  };
  const report = (result: "rejected" | "failed", reason: string): void => {
    count(result);
    problems += 1;
    if (problems <= MAX_PRINTED_PROBLEMS) print(JSON.stringify({ line: number, result, reason }));
  };

  for await (const text of lines) {
    number += 1;
    if (text?.trim() === "") continue;
    const line: Line = text === null ? { kind: "rejected", reason: "The line is too long" } : classifyLine(text);
    const clash = line.kind === "market" ? checkVersion(line.event) : null;
    if (line.kind === "rejected") report("rejected", line.reason);
    else if (clash !== null) report("rejected", clash);
    else if (apply === null) count(line.kind);
    else {
      try {
        count(await applyLine(line, apply));
      } catch (error) {
        report("failed", error instanceof Error ? error.message : String(error));
      }
    }
  }
  print(JSON.stringify({ dryRun: apply === null, lines: number, problems, results }));
  return results["failed"] === undefined ? 0 : EXIT_FAILED;
}
