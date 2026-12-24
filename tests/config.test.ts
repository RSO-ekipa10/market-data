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

const PRODUCTION = { DATABASE_URL: "postgres://market_data:secret@db:5432/market_data", NATS_URL: "nats://nats:4222" };

describe("loadConfig", () => {
  it("runs locally with in-memory defaults and no wait on shutdown", () => {
    const config = loadConfig({ APP_ENV: "local" });
    expect(config).toMatchObject({ appEnv: "local", isLocal: true, port: 8080, logLevel: "info", shutdownDelayMs: 0, databaseUrl: null, databasePoolMax: 5, natsUrl: null });
  });

  it("defaults to production with a drain delay of five seconds", () => {
    expect(loadConfig(PRODUCTION)).toMatchObject({ appEnv: "production", isLocal: false, port: 8080, shutdownDelayMs: 5000 });
  });

  it("reads every setting", () => {
    const config = loadConfig({ ...PRODUCTION, APP_ENV: "dev", PORT: "9000", LOG_LEVEL: "debug", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS), DATABASE_POOL_MAX: "20" });
    expect(config).toMatchObject({ appEnv: "dev", isLocal: false, port: 9000, logLevel: "debug", shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS, databaseUrl: PRODUCTION.DATABASE_URL, databasePoolMax: 20, natsUrl: "nats://nats:4222" });
  });

  it("treats blank values as not set", () => {
    expect(loadConfig({ ...PRODUCTION, PORT: "  ", LOG_LEVEL: "" })).toMatchObject({ port: 8080, logLevel: "info" });
  });

  it("reports every problem at once and never a value", () => {
    const problems = problemsOf({ ...PRODUCTION, APP_ENV: "Prod", PORT: "0", LOG_LEVEL: "loud", SHUTDOWN_DELAY_MS: "15001" });
    expect(problems).toEqual([
      "APP_ENV must be lowercase letters, digits and dashes",
      "PORT must be an integer from 1 to 65535",
      "LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent",
      "SHUTDOWN_DELAY_MS must be an integer from 0 to 15000",
    ]);
    expect(() => loadConfig({ ...PRODUCTION, LOG_LEVEL: "loud" })).toThrow("Invalid configuration:\n- LOG_LEVEL must be one of");
  });

  it.each(["abc", "1.5", "65536", "-1"])("rejects PORT=%s", (value) => {
    expect(problemsOf({ ...PRODUCTION, PORT: value })).toEqual(["PORT must be an integer from 1 to 65535"]);
  });

  it.each(["DATABASE_URL", "NATS_URL"])("requires %s outside a local run", (name) => {
    expect(problemsOf({ ...PRODUCTION, [name]: " " })).toEqual([expect.stringContaining(`${name} is required`)]);
  });

  it("rejects a NATS_URL of another protocol", () => {
    expect(problemsOf({ ...PRODUCTION, NATS_URL: "http://nats:4222" })).toEqual(["NATS_URL must be a URL that starts with nats:// or tls://"]);
  });

  it.each(["db:5432", "mysql://user:hunter2@db/x"])("rejects DATABASE_URL=%s without repeating it", (value) => {
    expect(problemsOf({ ...PRODUCTION, DATABASE_URL: value })).toEqual(["DATABASE_URL must be a URL that starts with postgres:// or postgresql://"]);
  });
});
