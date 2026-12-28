import { SecretFilesError, withSecretFiles } from "./secret-files.js";
import type { GraphqlSettings, HistoryRules } from "./usecases/ports/runtime.js";

// Startup configuration: environment variables, and for the secrets the files of SECRETS_DIR, which a local run does
// without. Every invalid setting is collected and reported together; the message names the variable, never its value.
//
// The keys in RUNTIME_KEYS can also change while the service runs (ADR-037): defaults, then the watched runtime file,
// then the environment, which wins. A bad value in the file stops nothing: the one in force stays.

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
const APP_ENV_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Longest accepted drain delay: plus the 10 s a close may take, a shutdown still ends within the chart's 30 s grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

/** What the runtime file may set. */
export const RUNTIME_KEYS = ["LOG_LEVEL", "HISTORY_MAX_POINTS", "HISTORY_ENABLED"] as const;
type RuntimeKey = (typeof RUNTIME_KEYS)[number];

export interface RuntimeSettings {
  logLevel: string;
  history: HistoryRules;
}

const DEFAULTS: RuntimeSettings = { logLevel: "info", history: { maxBuckets: 1000, enabled: true } };

/** The bounds of HISTORY_MAX_POINTS. */
const HISTORY_POINTS = { min: 10, max: 10_000 };

/** A query deeper or dearer than these is refused (src/web/graphql/limits.ts). */
export const DEFAULT_GRAPHQL_LIMITS = { maxDepth: 5, maxComplexity: 5000 };
const GRAPHQL_DEPTH = { min: 1, max: 10 };
const GRAPHQL_COMPLEXITY = { min: 10, max: 100_000 };

/** What a local run checks tokens against when nothing else is set: a Keycloak of the identity repository. */
export const LOCAL_AUTH = {
  jwksUrl: "http://localhost:8081/realms/chance/protocol/openid-connect/certs",
  issuer: "http://localhost:8081/realms/chance",
  audience: "chance",
};

/** How the users' tokens are checked. */
export interface AuthSettings {
  jwksUrl: string;
  issuer: string;
  audience: string;
  /** Dot path to the realm roles inside a token. */
  rolesClaim: string;
  /** Dot path to the organization claim. */
  tenantClaim: string;
}

export interface Config {
  /** "local" marks a run on a developer machine; anything else (default "production") is a deployment. */
  appEnv: string;
  isLocal: boolean;
  /** Port of the HTTP server, shared by the API and the health probes. */
  port: number;
  /** Where GET /metrics listens; never the API port. */
  metricsPort: number;
  /** The running version (SERVICE_VERSION), named in the traces and in the metric service_info. */
  version: string;
  /** Where the traces go (OTLP over HTTP); null sends none. */
  tracesEndpoint: string | null;
  logLevel: string;
  shutdownDelayMs: number;
  /** Null only when isLocal: data is then kept in memory. */
  databaseUrl: string | null;
  databasePoolMax: number;
  /** The broker the events are consumed from. Null only when isLocal: nothing is then consumed. */
  natsUrl: string | null;
  /** The mounted file with the runtime keys, or null when there is none to watch. */
  runtimeConfigFile: string | null;
  runtimeConfigPollMs: number;
  auth: AuthSettings;
  history: HistoryRules;
  graphql: GraphqlSettings;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join("\n- ")}`);
    this.name = "ConfigError";
  }
}

/** Reads typed settings from an environment; a bad value is recorded and its fallback returned. */
class EnvReader {
  readonly problems: string[] = [];

  constructor(private readonly env: Readonly<Record<string, string | undefined>>) {}

  /** The trimmed value, or undefined when the variable is unset or blank. */
  string(name: string): string | undefined {
    return this.env[name]?.trim() || undefined;
  }

  int(name: string, fallback: number, range: { min: number; max: number }): number {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= range.min && parsed <= range.max) return parsed;
    this.problems.push(`${name} must be an integer from ${range.min} to ${range.max}`);
    return fallback;
  }

  /** "true" or "false"; anything else is a problem, so that a typo does not pass for either. */
  boolean(name: string, fallback: boolean): boolean {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    if (raw === "true" || raw === "false") return raw === "true";
    this.problems.push(`${name} must be true or false`);
    return fallback;
  }

  /** A connection string of one of the given protocols, or null. The value holds a password, so it is never repeated. */
  url(name: string, protocols: readonly string[]): string | null {
    const raw = this.string(name);
    if (raw === undefined) return null;
    if (URL.canParse(raw) && protocols.includes(new URL(raw).protocol)) return raw;
    this.problems.push(`${name} must be a URL that starts with ${protocols.map((protocol) => `${protocol}//`).join(" or ")}`);
    return null;
  }

  oneOf<T extends string>(name: string, options: readonly T[], fallback: T): T {
    const raw = this.string(name);
    if (raw === undefined) return fallback;
    const match = options.find((option) => option === raw);
    if (match !== undefined) return match;
    this.problems.push(`${name} must be one of: ${options.join(", ")}`);
    return fallback;
  }
}

function readAuth(reader: EnvReader, isLocal: boolean): AuthSettings {
  const required = (name: string, meaning: string, local: string): string => {
    const value = reader.string(name);
    if (value !== undefined) return value;
    if (!isLocal) reader.problems.push(`${name} is required (${meaning}); only APP_ENV=local may leave it out`);
    return local;
  };
  const jwksUrl = required("AUTH_JWKS_URL", "where the identity provider publishes its signing keys", LOCAL_AUTH.jwksUrl);
  // Reports a value that is no web address.
  reader.url("AUTH_JWKS_URL", ["http:", "https:"]);
  return {
    jwksUrl,
    issuer: required("AUTH_ISSUER", "the issuer of the tokens", LOCAL_AUTH.issuer),
    audience: required("AUTH_AUDIENCE", "the audience of the tokens", LOCAL_AUTH.audience),
    rolesClaim: reader.string("AUTH_ROLES_CLAIM") ?? "realm_access.roles",
    tenantClaim: reader.string("AUTH_TENANT_CLAIM") ?? "organization",
  };
}

/** The runtime keys of an environment; one that is unset, or bad, has the value of `fallback`. */
function readRuntime(reader: EnvReader, fallback: RuntimeSettings): RuntimeSettings {
  return {
    logLevel: reader.oneOf("LOG_LEVEL", LOG_LEVELS, fallback.logLevel),
    history: {
      maxBuckets: reader.int("HISTORY_MAX_POINTS", fallback.history.maxBuckets, HISTORY_POINTS),
      enabled: reader.boolean("HISTORY_ENABLED", fallback.history.enabled),
    },
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  let settings = env;
  let unreadable: string | undefined;
  try {
    settings = withSecretFiles(env);
  } catch (error) {
    if (!(error instanceof SecretFilesError)) throw error;
    unreadable = error.message;
  }
  const reader = new EnvReader(settings);
  if (unreadable !== undefined) reader.problems.push(unreadable);

  const appEnv = reader.string("APP_ENV") ?? "production";
  if (!APP_ENV_PATTERN.test(appEnv)) reader.problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const port = reader.int("PORT", 8080, { min: 1, max: 65535 });
  const metricsPort = reader.int("METRICS_PORT", 9464, { min: 1, max: 65535 });
  if (metricsPort === port) reader.problems.push("METRICS_PORT must differ from PORT");
  const { logLevel, history } = readRuntime(reader, DEFAULTS);
  // Nothing routes traffic to a local run, so there is nobody to wait for.
  const shutdownDelayMs = reader.int("SHUTDOWN_DELAY_MS", isLocal ? 0 : 5000, { min: 0, max: MAX_SHUTDOWN_DELAY_MS });

  const databaseUrl = reader.url("DATABASE_URL", ["postgres:", "postgresql:"]);
  if (!isLocal && reader.string("DATABASE_URL") === undefined) {
    reader.problems.push("DATABASE_URL is required (the connection string of the PostgreSQL database); only APP_ENV=local may leave it out");
  }
  const databasePoolMax = reader.int("DATABASE_POOL_MAX", 5, { min: 1, max: 50 });

  const natsUrl = reader.url("NATS_URL", ["nats:", "tls:"]);
  if (!isLocal && reader.string("NATS_URL") === undefined) {
    reader.problems.push("NATS_URL is required (the NATS server with the events of the other services); only APP_ENV=local may leave it out");
  }

  const auth = readAuth(reader, isLocal);
  const graphql = {
    // A local run lets tools read the schema from the service.
    introspection: reader.boolean("GRAPHQL_INTROSPECTION", isLocal),
    maxDepth: reader.int("GRAPHQL_MAX_DEPTH", DEFAULT_GRAPHQL_LIMITS.maxDepth, GRAPHQL_DEPTH),
    maxComplexity: reader.int("GRAPHQL_MAX_COMPLEXITY", DEFAULT_GRAPHQL_LIMITS.maxComplexity, GRAPHQL_COMPLEXITY),
  };
  const runtimeConfigFile = reader.string("RUNTIME_CONFIG_FILE") ?? null;
  const runtimeConfigPollMs = reader.int("RUNTIME_CONFIG_POLL_MS", 10_000, { min: 1000, max: 3_600_000 });

  const version = reader.string("SERVICE_VERSION") ?? "unknown";
  const tracesEndpoint = reader.url("OTEL_EXPORTER_OTLP_ENDPOINT", ["http:", "https:"]);

  if (reader.problems.length > 0) throw new ConfigError(reader.problems);
  return { appEnv, isLocal, port, metricsPort, version, tracesEndpoint, logLevel, shutdownDelayMs, databaseUrl, databasePoolMax, natsUrl, runtimeConfigFile, runtimeConfigPollMs, auth, history, graphql };
}

/** The runtime keys that the environment sets. */
export function runtimeKeysInEnv(env: NodeJS.ProcessEnv): RuntimeKey[] {
  const reader = new EnvReader(env);
  return RUNTIME_KEYS.filter((key) => reader.string(key) !== undefined);
}

/**
 * The settings that the text of the runtime file gives, as KEY=value lines; blank lines and lines starting with # are
 * skipped. A missing key has its `startup` value, so that deleting a line undoes it; a bad or empty value keeps the one
 * of `inForce`; a key in `envKeys` stays as the environment set it. The problems name lines and keys, never a value.
 */
export function parseRuntimeFile(
  content: string,
  { startup, inForce, envKeys }: { startup: RuntimeSettings; inForce: RuntimeSettings; envKeys: readonly string[] },
): { settings: RuntimeSettings; problems: string[] } {
  const problems: string[] = [];
  const values = new Map<RuntimeKey, string>();
  for (const [index, line] of content.split("\n").entries()) {
    const text = line.trim();
    if (text === "" || text.startsWith("#")) continue;
    const separator = text.indexOf("=");
    const key = RUNTIME_KEYS.find((known) => known === text.slice(0, separator).trim());
    if (separator < 0 || key === undefined) problems.push(`Line ${index + 1} does not set one of ${RUNTIME_KEYS.join(", ")}`);
    else if (envKeys.includes(key)) problems.push(`${key} is set in the environment, which wins over the file`);
    else values.set(key, text.slice(separator + 1).trim());
  }

  for (const [key, value] of values) if (value === "") problems.push(`${key} is empty; delete the line to undo it`);

  const reader = new EnvReader(Object.fromEntries(values));
  // What a key falls back to: the value in force when the file names it, the one of the start when it does not.
  const from = (key: RuntimeKey): RuntimeSettings => (values.has(key) ? inForce : startup);
  const settings = readRuntime(reader, {
    logLevel: from("LOG_LEVEL").logLevel,
    history: { maxBuckets: from("HISTORY_MAX_POINTS").history.maxBuckets, enabled: from("HISTORY_ENABLED").history.enabled },
  });
  return { settings, problems: [...problems, ...reader.problems] };
}
