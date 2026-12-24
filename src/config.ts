// Startup configuration from environment variables. Every invalid setting is collected and reported together; the
// message names the variable, never its value.

const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
const APP_ENV_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** Longest accepted drain delay: plus the 10 s a close may take, a shutdown still ends within the chart's 30 s grace period. */
export const MAX_SHUTDOWN_DELAY_MS = 15_000;

export interface Config {
  /** "local" marks a run on a developer machine; anything else (default "production") is a deployment. */
  appEnv: string;
  isLocal: boolean;
  /** Port of the HTTP server, shared by the API and the health probes. */
  port: number;
  logLevel: string;
  shutdownDelayMs: number;
  /** Null only when isLocal: data is then kept in memory. */
  databaseUrl: string | null;
  databasePoolMax: number;
  /** The broker the events are consumed from. Null only when isLocal: nothing is then consumed. */
  natsUrl: string | null;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const reader = new EnvReader(env);

  const appEnv = reader.string("APP_ENV") ?? "production";
  if (!APP_ENV_PATTERN.test(appEnv)) reader.problems.push("APP_ENV must be lowercase letters, digits and dashes");
  const isLocal = appEnv === "local";

  const port = reader.int("PORT", 8080, { min: 1, max: 65535 });
  const logLevel = reader.oneOf("LOG_LEVEL", LOG_LEVELS, "info");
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

  if (reader.problems.length > 0) throw new ConfigError(reader.problems);
  return { appEnv, isLocal, port, logLevel, shutdownDelayMs, databaseUrl, databasePoolMax, natsUrl };
}
