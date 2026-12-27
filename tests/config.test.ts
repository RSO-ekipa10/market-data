import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, LOCAL_AUTH, MAX_SHUTDOWN_DELAY_MS, loadConfig, runtimeKeysInEnv } from "../src/config.js";

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems];
    throw error;
  }
  return [];
}

const AUTH = {
  AUTH_JWKS_URL: "http://identity:8080/realms/chance/protocol/openid-connect/certs",
  AUTH_ISSUER: "https://chance.example/realms/chance",
  AUTH_AUDIENCE: "chance",
};
const PRODUCTION = { DATABASE_URL: "postgres://market_data:secret@db:5432/market_data", NATS_URL: "nats://nats:4222", ...AUTH };

describe("loadConfig", () => {
  it("runs locally with in-memory defaults and no wait on shutdown", () => {
    const config = loadConfig({ APP_ENV: "local" });
    expect(config).toMatchObject({ appEnv: "local", isLocal: true, port: 8080, logLevel: "info", shutdownDelayMs: 0, databaseUrl: null, databasePoolMax: 5, natsUrl: null });
    expect(config.auth).toEqual({ ...LOCAL_AUTH, rolesClaim: "realm_access.roles", tenantClaim: "organization" });
    expect(config.history).toEqual({ maxBuckets: 1000, enabled: true });
  });

  it("serves metrics on a port that is not the API's", () => {
    expect(loadConfig(PRODUCTION).metricsPort).toBe(9464);
    expect(loadConfig({ ...PRODUCTION, METRICS_PORT: "9100" }).metricsPort).toBe(9100);
    expect(problemsOf({ ...PRODUCTION, PORT: "9464" })).toEqual(["METRICS_PORT must differ from PORT"]);
    expect(problemsOf({ ...PRODUCTION, METRICS_PORT: "0" })).toEqual(["METRICS_PORT must be an integer from 1 to 65535"]);
  });

  it("defaults to production with a drain delay of five seconds", () => {
    expect(loadConfig(PRODUCTION)).toMatchObject({ appEnv: "production", isLocal: false, port: 8080, shutdownDelayMs: 5000 });
  });

  it("reads every setting", () => {
    const config = loadConfig({ ...PRODUCTION, APP_ENV: "dev", PORT: "9000", LOG_LEVEL: "debug", SHUTDOWN_DELAY_MS: String(MAX_SHUTDOWN_DELAY_MS), DATABASE_POOL_MAX: "20" });
    expect(config).toMatchObject({ appEnv: "dev", isLocal: false, port: 9000, logLevel: "debug", shutdownDelayMs: MAX_SHUTDOWN_DELAY_MS, databaseUrl: PRODUCTION.DATABASE_URL, databasePoolMax: 20, natsUrl: "nats://nats:4222" });
  });

  it("reads the token and history settings", () => {
    const config = loadConfig({ ...PRODUCTION, AUTH_ROLES_CLAIM: "roles", AUTH_TENANT_CLAIM: "org", HISTORY_MAX_POINTS: "10", HISTORY_ENABLED: "false" });
    expect(config.auth).toEqual({ jwksUrl: AUTH.AUTH_JWKS_URL, issuer: AUTH.AUTH_ISSUER, audience: "chance", rolesClaim: "roles", tenantClaim: "org" });
    expect(config.history).toEqual({ maxBuckets: 10, enabled: false });
  });

  it("reports a bad token or history setting", () => {
    expect(problemsOf({ ...PRODUCTION, AUTH_JWKS_URL: "identity:8080", HISTORY_MAX_POINTS: "9", HISTORY_ENABLED: "no" })).toEqual([
      "HISTORY_MAX_POINTS must be an integer from 10 to 10000",
      "HISTORY_ENABLED must be true or false",
      "AUTH_JWKS_URL must be a URL that starts with http:// or https://",
    ]);
  });

  it("reads where the runtime file is and how often to read it", () => {
    expect(loadConfig(PRODUCTION)).toMatchObject({ runtimeConfigFile: null, runtimeConfigPollMs: 10_000 });
    const env = { ...PRODUCTION, RUNTIME_CONFIG_FILE: "/etc/market-data/runtime/runtime.env", RUNTIME_CONFIG_POLL_MS: "1000" };
    expect(loadConfig(env)).toMatchObject({ runtimeConfigFile: env.RUNTIME_CONFIG_FILE, runtimeConfigPollMs: 1000 });
    expect(problemsOf({ ...PRODUCTION, RUNTIME_CONFIG_POLL_MS: "999" })).toEqual(["RUNTIME_CONFIG_POLL_MS must be an integer from 1000 to 3600000"]);
  });

  it("reads where the traces go and which version sends them", () => {
    expect(loadConfig(PRODUCTION)).toMatchObject({ tracesEndpoint: null, version: "unknown" });
    // As the image sets it when it was built without a commit.
    expect(loadConfig({ ...PRODUCTION, SERVICE_VERSION: "" }).version).toBe("unknown");
    const env = { ...PRODUCTION, OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318", SERVICE_VERSION: "c0ffee" };
    expect(loadConfig(env)).toMatchObject({ tracesEndpoint: "http://tempo:4318", version: "c0ffee" });
    expect(problemsOf({ ...PRODUCTION, OTEL_EXPORTER_OTLP_ENDPOINT: "tempo:4318" })).toEqual(["OTEL_EXPORTER_OTLP_ENDPOINT must be a URL that starts with http:// or https://"]);
  });

  it("names the runtime keys that the environment sets", () => {
    expect(runtimeKeysInEnv({ ...PRODUCTION, LOG_LEVEL: "debug", HISTORY_ENABLED: " " })).toEqual(["LOG_LEVEL"]);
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

  it.each(["DATABASE_URL", "NATS_URL", "AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE"])("requires %s outside a local run", (name) => {
    expect(problemsOf({ ...PRODUCTION, [name]: " " })).toEqual([expect.stringContaining(`${name} is required`)]);
  });

  it("rejects a NATS_URL of another protocol", () => {
    expect(problemsOf({ ...PRODUCTION, NATS_URL: "http://nats:4222" })).toEqual(["NATS_URL must be a URL that starts with nats:// or tls://"]);
  });

  it.each(["db:5432", "mysql://user:hunter2@db/x"])("rejects DATABASE_URL=%s without repeating it", (value) => {
    expect(problemsOf({ ...PRODUCTION, DATABASE_URL: value })).toEqual(["DATABASE_URL must be a URL that starts with postgres:// or postgresql://"]);
  });
});

describe("GraphQL settings", () => {
  it("keeps introspection to a local run unless told otherwise", () => {
    expect(loadConfig(PRODUCTION).graphql).toEqual({ introspection: false, maxDepth: 5, maxComplexity: 5000 });
    expect(loadConfig({ APP_ENV: "local" }).graphql.introspection).toBe(true);
    expect(loadConfig({ APP_ENV: "local", GRAPHQL_INTROSPECTION: "false" }).graphql.introspection).toBe(false);
  });

  it("reads the limits and refuses values out of range", () => {
    const env = { ...PRODUCTION, GRAPHQL_INTROSPECTION: "true", GRAPHQL_MAX_DEPTH: "10", GRAPHQL_MAX_COMPLEXITY: "10" };
    expect(loadConfig(env).graphql).toEqual({ introspection: true, maxDepth: 10, maxComplexity: 10 });
    expect(problemsOf({ ...PRODUCTION, GRAPHQL_INTROSPECTION: "1", GRAPHQL_MAX_DEPTH: "11", GRAPHQL_MAX_COMPLEXITY: "9" })).toEqual([
      "GRAPHQL_INTROSPECTION must be true or false",
      "GRAPHQL_MAX_DEPTH must be an integer from 1 to 10",
      "GRAPHQL_MAX_COMPLEXITY must be an integer from 10 to 100000",
    ]);
  });
});

describe("settings from files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "config-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a file in SECRETS_DIR wins over the environment", () => {
    writeFileSync(join(dir, "DATABASE_URL"), "postgres://from_file@db:5432/market_data\n");
    expect(loadConfig({ ...PRODUCTION, SECRETS_DIR: dir }).databaseUrl).toBe("postgres://from_file@db:5432/market_data");
  });

  it("without SECRETS_DIR the environment is read as before", () => {
    writeFileSync(join(dir, "DATABASE_URL"), "postgres://from_file@db:5432/market_data");
    expect(loadConfig(PRODUCTION).databaseUrl).toBe(PRODUCTION.DATABASE_URL);
  });

  it("names a directory that cannot be read beside the other problems", () => {
    const missing = join(dir, "nothing");
    const problems = problemsOf({ ...PRODUCTION, PORT: "0", SECRETS_DIR: missing });
    expect(problems).toEqual([
      `SECRETS_DIR: the directory ${missing} cannot be read (ENOENT)`,
      "PORT must be an integer from 1 to 65535",
    ]);
  });
});
