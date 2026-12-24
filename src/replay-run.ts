import { EXIT_FAILED, UsageError, readOptions } from "./command-line.js";
import type { Store, TenantStore } from "./usecases/ports/store.js";
import { MAX_BATCH_SIZE } from "./usecases/replay-projections.js";
import type { ReplayProjections } from "./usecases/replay-projections.js";

// What `replay` does with its arguments and with each tenant, apart from the process and the database.

export const REPLAY_USAGE = `Usage: replay [--tenant <tenantId>] [--batch-size <1-${MAX_BATCH_SIZE}>] [--keep-old] [--allow-unreadable] [--status]`;

/** No tenant failed, but at least one was not switched because of events it could not read. */
export const EXIT_HELD = 2;

export interface ReplayCommand {
  /** Null for every registered tenant. */
  tenantId: string | null;
  batchSize?: number;
  keepOld: boolean;
  allowUnreadable: boolean;
  /** Only report the versions; change nothing. */
  status: boolean;
}

export function replayCommand(args: string[]): ReplayCommand {
  const values = readOptions(args, {
    tenant: { type: "string" },
    "batch-size": { type: "string" },
    "keep-old": { type: "boolean" },
    "allow-unreadable": { type: "boolean" },
    status: { type: "boolean" },
  });
  const { tenant, "batch-size": size } = values;
  // An empty value is most likely an unset variable; it must not mean every tenant.
  if (tenant === "") throw new UsageError("--tenant needs a tenant id");
  const batchSize = size === undefined ? undefined : Number(size);
  if (batchSize !== undefined && !(Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= MAX_BATCH_SIZE)) {
    throw new UsageError(`--batch-size must be an integer from 1 to ${MAX_BATCH_SIZE}`);
  }
  return {
    tenantId: tenant ?? null,
    batchSize,
    keepOld: values["keep-old"] ?? false,
    allowUnreadable: values["allow-unreadable"] ?? false,
    status: values.status ?? false,
  };
}

async function statusOf({ tenantId, direct }: TenantStore): Promise<object> {
  const versions = [];
  for (const record of await direct.versions.list()) versions.push({ ...record, ...(await direct.upkeep.countRows(record.version)) });
  return { tenantId, versions };
}

export interface ReplayDeps {
  store: Store;
  replay: Pick<ReplayProjections, "run">;
  /** Takes one JSON line per tenant. */
  print: (line: string) => void;
}

/** One tenant after another; one that fails is reported and the others still run. Returns the exit code. */
export async function runReplay({ store, replay, print }: ReplayDeps, command: ReplayCommand): Promise<number> {
  const { tenantId: only, status, ...options } = command;
  let failed = false;
  let held = false;
  for (const tenantId of only === null ? await store.direct.tenants.listIds() : [only]) {
    try {
      const tenant = await store.findTenant(tenantId);
      if (tenant === null) throw new Error("No such tenant is registered here");
      const report = status ? await statusOf(tenant) : await replay.run({ tenantId, ...options });
      held ||= "outcome" in report && report.outcome === "held";
      print(JSON.stringify(report));
    } catch (error) {
      failed = true;
      print(JSON.stringify({ tenantId, outcome: "failed", error: error instanceof Error ? error.message : String(error) }));
    }
  }
  if (failed) return EXIT_FAILED;
  return held ? EXIT_HELD : 0;
}
