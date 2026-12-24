import { systemClock } from "./adapters/system.js";
import { readLines, runBackfill } from "./backfill-run.js";
import { UsageError, exitCodeOf, readOptions } from "./command-line.js";
import { withDatabase } from "./command-store.js";
import { ProvisionTenant } from "./usecases/provision-tenant.js";
import { RecordEvent } from "./usecases/record-event.js";

// `npm run backfill`: loads CloudEvents that the streams no longer hold, from a file (README "State older than the
// streams"). Stopped half way, it can simply be run again.

const USAGE = "Usage: backfill --file <events.ndjson> [--dry-run]";
const print = (line: string): void => console.log(line);

process.exitCode = await exitCodeOf(USAGE, async () => {
  const { file, "dry-run": dryRun } = readOptions(process.argv.slice(2), { file: { type: "string" }, "dry-run": { type: "boolean" } });
  if (!file) throw new UsageError("--file is required");
  if (dryRun) return runBackfill({ apply: null, print }, readLines(file));
  return withDatabase({ migrate: true }, (store, logger) => {
    const deps = { store, clock: systemClock, logger };
    return runBackfill({ apply: { tenants: new ProvisionTenant(deps), events: new RecordEvent(deps) }, print }, readLines(file));
  });
});
