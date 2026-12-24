import { parseArgs } from "node:util";
import type { ParseArgsConfig } from "node:util";

// What the operator's commands (README "Commands") do alike with their arguments and their exit code. A wrong command
// line has its own code, so that a script can tell a typo from a failed run.

export const EXIT_FAILED = 1;
export const EXIT_USAGE = 64;

export class UsageError extends Error {}

/** The options of a command line; an unknown option, a missing value or a stray argument is a UsageError. */
export function readOptions<O extends NonNullable<ParseArgsConfig["options"]>>(args: string[], options: O) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
  } catch (error) {
    const { code, message } = error as Error & { code?: unknown };
    if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_")) throw new UsageError(message);
    throw error;
  }
}

/** Runs a command and turns what it throws into an exit code, with the reason on stderr. */
export async function exitCodeOf(usage: string, command: () => Promise<number>, print: (line: string) => void = console.error): Promise<number> {
  try {
    return await command();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof UsageError) {
      print(`${reason}\n${usage}`);
      return EXIT_USAGE;
    }
    print(`The command failed: ${reason}`);
    return EXIT_FAILED;
  }
}
