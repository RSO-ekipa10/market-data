import { systemClock } from "./adapters/system.js";
import { exitCodeOf } from "./command-line.js";
import { withDatabase } from "./command-store.js";
import { REPLAY_USAGE, replayCommand, runReplay } from "./replay-run.js";
import { ReplayProjections } from "./usecases/replay-projections.js";

// `npm run replay`: rebuilds the read model from the logged events while the service goes on running (README
// "Rebuilding the read model"). A run that is stopped is taken up by the next one.

process.exitCode = await exitCodeOf(REPLAY_USAGE, async () => {
  const command = replayCommand(process.argv.slice(2));
  return withDatabase({ migrate: !command.status }, (store, logger) => {
    const replay = new ReplayProjections({ store, clock: systemClock, logger });
    return runReplay({ store, replay, print: (line) => console.log(line) }, command);
  });
});
