import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHUTDOWN_TIMEOUT_MS, createShutdown, exitWhileStarting, registerShutdownSignals } from "../src/shutdown.js";
import type { ShutdownSteps } from "../src/shutdown.js";
import type { Logger } from "../src/usecases/ports/runtime.js";

const quietLogger: Logger = { info() {}, warn() {}, error() {} };

const CLOSE_STEPS = ["closeServer", "stopConsumers", "stopMaintenance", "stopRuntimeConfig", "closeEvents", "closeDatabase", "stopTracing"] as const;

/** Steps that append their name to `journal` when they run; `replace` swaps individual steps. */
function journalledSteps(replace: Partial<ShutdownSteps> = {}) {
  const journal: string[] = [];
  const closers = Object.fromEntries(
    CLOSE_STEPS.map((name) => [
      name,
      () => {
        journal.push(name);
        return Promise.resolve();
      },
    ]),
  ) as Omit<ShutdownSteps, "drain">;
  const steps: ShutdownSteps = {
    ...closers,
    drain: () => void journal.push("drain"),
    ...replace,
  };
  return { journal, steps };
}

describe("createShutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flips readiness at once, closes in order after the delay and exits with 0", async () => {
    const { journal, steps } = journalledSteps();
    const exit = vi.fn();

    const finished = createShutdown(steps, { logger: quietLogger, delayMs: 5000, exit })("SIGTERM");
    expect(journal).toEqual(["drain"]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(journal).toEqual(["drain"]);
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await finished;
    expect(journal).toEqual(["drain", ...CLOSE_STEPS]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("skips the delay when it is 0", async () => {
    const { journal, steps } = journalledSteps();
    const exit = vi.fn();
    await createShutdown(steps, { logger: quietLogger, delayMs: 0, exit })("SIGINT");
    expect(journal).toEqual(["drain", ...CLOSE_STEPS]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("does nothing for a signal that arrives while a shutdown is running", async () => {
    const { journal, steps } = journalledSteps();
    const exit = vi.fn();
    const shutdown = createShutdown(steps, { logger: quietLogger, delayMs: 0, exit });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(journal.filter((entry) => entry === "drain")).toHaveLength(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("exits with 1 without running later steps when one step rejects", async () => {
    const { journal, steps } = journalledSteps({ stopMaintenance: () => Promise.reject(new Error("stuck")) });
    const exit = vi.fn();

    await createShutdown(steps, { logger: quietLogger, delayMs: 0, exit })("SIGTERM");

    expect(journal).toEqual(["drain", "closeServer", "stopConsumers"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("gives up with exit code 1 once delay plus timeout have passed", async () => {
    const { steps } = journalledSteps({ closeServer: () => new Promise<void>(() => undefined) });
    const exit = vi.fn();
    void createShutdown(steps, { logger: quietLogger, delayMs: 1000, exit })("SIGTERM");

    await vi.advanceTimersByTimeAsync(1000 + SHUTDOWN_TIMEOUT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("honours a custom timeout", async () => {
    const { steps } = journalledSteps({ closeDatabase: () => new Promise<void>(() => undefined) });
    const exit = vi.fn();
    void createShutdown(steps, { logger: quietLogger, delayMs: 0, timeoutMs: 250, exit })("SIGTERM");

    await vi.advanceTimersByTimeAsync(249);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("registerShutdownSignals", () => {
  it("keeps listening after the first signal, so a repeat never reaches Node's default handling", () => {
    const emitter = new EventEmitter();
    const shutdown = vi.fn(() => Promise.resolve());
    registerShutdownSignals(shutdown, emitter);

    emitter.emit("SIGTERM");
    expect([emitter.listenerCount("SIGTERM"), emitter.listenerCount("SIGINT")]).toEqual([1, 1]);

    emitter.emit("SIGTERM");
    emitter.emit("SIGINT");
    expect(shutdown.mock.calls).toEqual([["SIGTERM"], ["SIGTERM"], ["SIGINT"]]);
  });
});

describe("exitWhileStarting", () => {
  it.each(["SIGTERM", "SIGINT"])("ends the process at once on %s", (signal) => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    exitWhileStarting(signals, quietLogger, exit);

    signals.emit(signal);

    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("leaves the signals to the shutdown once the service has started", () => {
    const signals = new EventEmitter();
    const exit = vi.fn();
    const shutdown = vi.fn(() => Promise.resolve());

    const started = exitWhileStarting(signals, quietLogger, exit);
    registerShutdownSignals(shutdown, signals);
    started();
    signals.emit("SIGTERM");

    expect(exit).not.toHaveBeenCalled();
    expect(shutdown.mock.calls).toEqual([["SIGTERM"]]);
    expect([signals.listenerCount("SIGTERM"), signals.listenerCount("SIGINT")]).toEqual([1, 1]);
  });
});
