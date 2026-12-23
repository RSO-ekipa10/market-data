// Rule violations of the domain. Each carries a stable code; whoever catches one decides what it means for a caller.

export type DomainErrorCode =
  // Input that breaks a rule of its own.
  | "invalid_tenant_id"
  | "invalid_price"
  | "invalid_range"
  // A bug or corrupt data: a number left the range of exact integers, or data met that cannot belong together.
  | "amount_out_of_range"
  | "invariant_violated";

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  /** The request field at fault, when there is one. */
  readonly field: string | undefined;
  /** Machine-readable facts for the caller, for example the widest range a history request may span. */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: DomainErrorCode, message: string, field?: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.field = field;
    this.details = details;
  }
}
