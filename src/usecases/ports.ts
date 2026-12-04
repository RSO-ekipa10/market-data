// Ports: what the rest of the service needs from the outside, implemented by adapters (ADR-001).

/** The logging surface the service code depends on; pino's logger satisfies it. */
export interface Logger {
  info(fields: object, message?: string): void;
  warn(fields: object, message?: string): void;
  error(fields: object, message?: string): void;
}
