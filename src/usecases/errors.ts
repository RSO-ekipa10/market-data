// What a read can fail with. Nothing here knows about HTTP: the web layer maps a kind to a status.

export type UseCaseErrorKind = "validation" | "not_found" | "conflict" | "unavailable";

export interface FieldError {
  field: string;
  message: string;
}

export class UseCaseError extends Error {
  constructor(
    readonly kind: UseCaseErrorKind,
    /** Stable and machine-readable, for example "tenant_not_ready". */
    readonly code: string,
    message: string,
    /** Extension members of the problem details (RFC 9457). */
    readonly extensions: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationFailed extends UseCaseError {
  readonly fields: readonly FieldError[];

  constructor(field: string, message: string, extensions?: Readonly<Record<string, unknown>>) {
    super("validation", "validation_failed", message, extensions);
    this.fields = [{ field, message }];
  }
}

/** The tenant has no such market, or its MarketOpened has not arrived yet. */
export class NotFound extends UseCaseError {
  constructor() {
    super("not_found", "not_found", "There is no such market");
  }
}

/** The trade the caller waits for is not in the read model yet. */
export class Updating extends UseCaseError {
  constructor(lastTradeSequence: number) {
    super("conflict", "updating", "The market data does not include that trade yet; ask again shortly", { lastTradeSequence });
  }
}

/** Worth another try after a while. */
export class Unavailable extends UseCaseError {
  readonly retryAfterSeconds: number;

  constructor(code: string, retryAfterSeconds: number, message: string) {
    super("unavailable", code, message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class TenantNotReady extends Unavailable {
  constructor() {
    super("tenant_not_ready", 5, "This tenant is still being set up here; please try again in a moment");
  }
}

/** A tenant whose stored data is gone. To a client it is one that is not ready; only a restore ends it. */
export class TenantSchemaMissing extends TenantNotReady {}

export class HistoryPaused extends Unavailable {
  constructor() {
    super("history_paused", 30, "Price history is paused; please try again later");
  }
}
