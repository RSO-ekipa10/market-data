import { systemClock } from "./adapters/system.js";
import { exitCodeOf } from "./command-line.js";
import { withDatabase } from "./command-store.js";
import { PARKED_USAGE, parkedCommand, runParked } from "./parked-run.js";
import { ProvisionTenant } from "./usecases/provision-tenant.js";
import { RecordEvent } from "./usecases/record-event.js";

// `npm run parked`: lists the messages the consumers set aside and, with --retry, handles them again (README
// "Commands").

process.exitCode = await exitCodeOf(PARKED_USAGE, async () => {
  const command = parkedCommand(process.argv.slice(2));
  return withDatabase({ migrate: false }, (store, logger) => {
    const deps = { store, clock: systemClock, logger };
    return runParked(
      {
        parking: store.direct.parking, tenants: new ProvisionTenant(deps), events: new RecordEvent(deps), logger,
        print: (line) => console.log(line),
      },
      command,
    );
  });
});
