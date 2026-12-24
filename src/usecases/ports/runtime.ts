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

/** The bounds of the GraphQL endpoint, set at start. */
export interface GraphqlSettings {
  /** Whether `__schema` and `__type` are answered. */
  introspection: boolean;
  /** Levels of nested fields. */
  maxDepth: number;
  maxComplexity: number;
}

/** What may change about the price history while the service runs (ADR-037). */
export interface HistoryRules {
  /** The widest range one history request may span. */
  maxBuckets: number;
  enabled: boolean;
}
