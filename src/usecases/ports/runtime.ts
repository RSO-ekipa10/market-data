// What the service takes from the process it runs in. Every port in this folder is implemented by an adapter (ADR-001).

/** The logging surface the service code depends on; pino's logger satisfies it. */
export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}

export interface Clock {
  now(): Date;
}
