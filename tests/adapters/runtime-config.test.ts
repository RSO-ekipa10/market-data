import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeConfig } from "../../src/adapters/runtime-config.js";
import type { RuntimeSettings } from "../../src/config.js";
import { RecordingLogger } from "../support/core.js";

const STARTUP: RuntimeSettings = { logLevel: "info", history: { maxBuckets: 1000, enabled: true } };

let folder: string;
let file: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "runtime-"));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});
beforeEach(async () => {
  file = join(folder, "runtime.env");
  await rm(file, { force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

function watch(overrides: { file?: string | null; envKeys?: string[] } = {}) {
  const logger = new RecordingLogger();
  const applied: RuntimeSettings[] = [];
  const config = new RuntimeConfig({ file, pollMs: 1000, startup: STARTUP, envKeys: [], logger, apply: (settings) => applied.push(settings), ...overrides });
  return { config, logger, applied };
}

const write = (...lines: string[]) => writeFile(file, lines.join("\n"));

describe("RuntimeConfig", () => {
  it("starts with what the file says and follows its changes", async () => {
    await write("# comment", "HISTORY_ENABLED=false", "LOG_LEVEL = debug");
    const { config, applied } = watch();
    await config.start();
    expect(config.settings).toEqual({ logLevel: "debug", history: { maxBuckets: 1000, enabled: false } });

    await write("HISTORY_MAX_POINTS=50");
    await config.reload();
    // A deleted line goes back to the value of the start.
    expect(config.settings).toEqual({ logLevel: "info", history: { maxBuckets: 50, enabled: true } });
    expect(applied).toHaveLength(2);
    await config.stop();
  });

  it("does not apply the same content twice", async () => {
    await write("LOG_LEVEL=debug");
    const { config, applied } = watch();
    await config.reload();
    await config.reload();
    expect(applied).toHaveLength(1);
  });

  it.each(["HISTORY_ENABLED=no", "HISTORY_ENABLED=", "HISTORY_ENABLED=FALSE"])("keeps a pause in force when the line becomes %s", async (line) => {
    await write("HISTORY_ENABLED=false");
    const { config, logger } = watch();
    await config.reload();
    await write(line);
    await config.reload();
    expect(config.settings.history.enabled).toBe(false);
    expect(logger.messages("warn")).toHaveLength(1);
  });

  it("applies the good lines of a file that also has bad ones", async () => {
    await write("HISTORY_MAX_POINTS=5", "LOG_LEVEL=warn", "PORT=1", "nonsense");
    const { config, logger } = watch();
    await config.reload();
    expect(config.settings).toEqual({ logLevel: "warn", history: { maxBuckets: 1000, enabled: true } });
    expect(logger.messages("warn")).toHaveLength(3);
    expect(JSON.stringify(logger.lines)).not.toContain("nonsense");
  });

  it("leaves a key that the environment sets alone", async () => {
    await write("LOG_LEVEL=debug", "HISTORY_ENABLED=false");
    const { config } = watch({ envKeys: ["LOG_LEVEL"] });
    await config.reload();
    expect(config.settings).toEqual({ logLevel: "info", history: { maxBuckets: 1000, enabled: false } });
  });

  it("keeps the settings while the file cannot be read, and says so once", async () => {
    await write("LOG_LEVEL=debug");
    const { config, logger } = watch();
    await config.reload();
    await rm(file);
    await config.reload();
    await config.reload();
    expect(config.settings.logLevel).toBe("debug");
    expect(logger.messages("warn")).toEqual(["The runtime configuration file cannot be read"]);
  });

  it("reads again every poll until it is stopped", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await write("LOG_LEVEL=debug");
    const { config } = watch();
    await config.start();

    await write("LOG_LEVEL=error");
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(config.settings.logLevel).toBe("error"));

    await config.stop();
    await write("LOG_LEVEL=trace");
    await vi.advanceTimersByTimeAsync(5000);
    expect(config.settings.logLevel).toBe("error");
  });

  it("keeps the settings of the start without a file", async () => {
    const { config, applied } = watch({ file: null });
    await config.start();
    await config.stop();
    expect(config.settings).toEqual(STARTUP);
    expect(applied).toEqual([]);
  });
});
