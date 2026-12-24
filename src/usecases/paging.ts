import { ValidationFailed } from "./errors.js";

// Cursors are opaque to clients: JSON in base64url. A client can make one up, so whatever comes out is checked.

export function pageSize(limit: number | undefined, { fallback, max }: { fallback: number; max: number }): number {
  const size = limit ?? fallback;
  if (!Number.isInteger(size) || size < 1 || size > max) throw new ValidationFailed("limit", `limit must be an integer from 1 to ${max}`);
  return size;
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function invalidCursor(): ValidationFailed {
  return new ValidationFailed("cursor", "The cursor is not valid");
}

/** The value inside a cursor, when `accept` recognises it. */
export function decodeCursor<T>(cursor: string, accept: (value: unknown) => T | null): T {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  const accepted = accept(value);
  if (accepted === null) throw invalidCursor();
  return accepted;
}
