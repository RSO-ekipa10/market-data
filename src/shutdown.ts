import type { Logger } from "./usecases/ports/runtime.js";

/** Upper bound for closing everything once the drain delay has passed. */
export const SHUTDOWN_TIMEOUT_MS = 10_000;

/** The stages of a shutdown. The composition root passes the real ones, the tests record fakes. */
export type ShutdownSteps = {
  /** Flips readiness to 503 and lets no look through the schemas begin. The service goes on answering requests. */
  drain: () => void;
  /** Stops accepting connections and lets requests in flight finish. */
  closeServer: () => Promise<void>;
  /** Stops the event consumers; a message that is being handled completes first. */
  stopConsumers: () => Promise<void>;
  /** Stops periodic maintenance work. */
  stopMaintenance: () => Promise<void>;
  /** Stops the watcher on the runtime configuration file. */
  stopRuntimeConfig: () => Promise<void>;
  /** Disconnects from the message broker when there is one. */
  closeEvents: () => Promise<void>;
  /** Ends the last work on the schemas and the database pool, when there is one. */
  closeDatabase: () => Promise<void>;
  /** Sends the traces of all of the above, for a limited time. */
  stopTracing: () => Promise<void>;
};

export type ShutdownOptions = {
  logger: Logger;
  /** Time between readiness turning 503 and the first close, for the load balancer to notice. */
  delayMs: number;
  /** Limit for everything after the delay; once it passes, the process exits with 1. Defaults to SHUTDOWN_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Ends the process; process.exit in production. */
  exit: (code: number) => void;
};

type SignalName = "SIGTERM" | "SIGINT";

/**
 * Hooks `shutdown` to SIGTERM and SIGINT with `on`, never `once`: createShutdown ignores a repeated signal, but a
 * process without a listener dies on it immediately, before the steps finish.
 */
export function registerShutdownSignals(
  shutdown: (signal: string) => Promise<void>,
  target: { on(signal: SignalName, listener: () => void): unknown } = process,
): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    target.on(signal, () => {
      void shutdown(signal);
    });
  }
}

// Dependents are closed before what they use: the server first, the database last. The tracing
// sees them all end.
const CLOSE_ORDER = ["closeServer", "stopConsumers", "stopMaintenance", "stopRuntimeConfig", "closeEvents", "closeDatabase", "stopTracing"] as const;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Builds the handler for SIGTERM (Kubernetes) and SIGINT (a terminal). It first drains: readiness turns 503 and the
 * service keeps serving for `delayMs`, since the load balancer needs that long to stop routing here; closing sooner
 * would turn the last requests into 502s. Then the close steps run one by one. A timer armed at the drain exits with 1
 * if that all takes longer than `delayMs + timeoutMs` (it is unref'd, so it never holds the process open). A failing
 * step exits with 1 and skips the rest. Signals after the first are ignored.
 */
export function createShutdown(steps: ShutdownSteps, options: ShutdownOptions): (signal: string) => Promise<void> {
  const { logger, delayMs, exit } = options;
  const budgetMs = delayMs + (options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS);
  let running = false;

  return async (signal) => {
    if (running) return;
    running = true;

    steps.drain();
    logger.info({ signal, delayMs }, "Shutting down: the readiness probe now answers 503");

    const watchdog = setTimeout(() => {
      logger.error({}, "Shutdown took too long; exiting");
      exit(1);
    }, budgetMs);
    watchdog.unref();

    let code = 0;
    try {
      if (delayMs > 0) await sleep(delayMs);
      for (const name of CLOSE_ORDER) await steps[name]();
      logger.info({}, "Stopped");
    } catch (error) {
      logger.error({ err: error }, "Shutdown failed");
      code = 1;
    }
    clearTimeout(watchdog);
    exit(code);
  };
}

/** What a process gives the signals to, while the listeners may still be taken away again. */
export interface StartingSignalSource {
  on(signal: SignalName, listener: () => void): unknown;
  off(signal: SignalName, listener: () => void): unknown;
}

/**
 * Until there is a shutdown to run: a signal ends the process at once. Node is process 1 in the container, and the kernel
 * drops a signal that process 1 has no listener for, so a stop during a long wait for the database lasted until the SIGKILL.
 * Returns what takes the listeners away again.
 */
export function exitWhileStarting(source: StartingSignalSource, logger: Logger, exit: (code: number) => void): () => void {
  const stop = (signal: string): void => {
    logger.info({ signal }, "Stopped before the start was over");
    exit(0);
  };
  const listeners = (["SIGTERM", "SIGINT"] as const).map((signal) => ({ signal, listener: () => stop(signal) }));
  for (const { signal, listener } of listeners) source.on(signal, listener);
  return () => {
    for (const { signal, listener } of listeners) source.off(signal, listener);
  };
}
