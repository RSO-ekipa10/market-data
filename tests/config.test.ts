import { describe, expect, it } from "vitest";
import { ConfigError, MAX_SHUTDOWN_DELAY_MS, loadConfig } from "../src/config.js";

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
}

describe("loadConfig", () => {
  it("runs locally with in-memory defaults and no wait on shutdown", () => {
    const config = loadConfig({ APP_ENV: "local" });
    expect(config).toMatchObject({ appEnv: "local", isLocal: true, port: 8080, logLevel: "info", shutdownDelayMs: 0 });
  });

  it("defaults to production with a drain delay of five seconds", () => {
    expect(loadConfig({})).toMatchObject({ appEnv: "production", isLocal: false, port: 8080, shutdownDelayMs: 5000 });
  });

  it("reads every setting", () => {
    const config = loadConfig({ APP_ENV: "dev", PORT: "9000", LOG_LEVEL: "debug", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS) });
    expect(config).toMatchObject({ appEnv: "dev", isLocal: false, port: 9000, logLevel: "debug", shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS });
  });

  it("treats blank values as not set", () => {
    expect(loadConfig({ PORT: "  ", LOG_LEVEL: "" })).toMatchObject({ port: 8080, logLevel: "info" });
  });

  it("reports every problem at once and never a value", () => {
    const problems = problemsOf({ APP_ENV: "Prod", PORT: "0", LOG_LEVEL: "loud", SHUTDOWN_DELAY_MS: "15001" });
    expect(problems).toEqual([
      "APP_ENV must be lowercase letters, digits and dashes",
      "PORT must be an integer from 1 to 65535",
      "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent",
      "SHUTDOWN_DELAY_MS must be an integer from 0 to 15000",
    ]);
    expect(() => loadConfig({ LOG_LEVEL: "loud" })).toThrow("Invalid configuration:\n- LOG_LEVEL must be one of");
  });

  it.each(["abc", "1.5", "65536", "-1"])("rejects PORT=%s", (value) => {
    expect(problemsOf({ PORT: value })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });
});
