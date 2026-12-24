import { DomainError } from "./errors.js";

// Money is exact integers in micro-units (ADR-055): 1 credit = 1 000 000 microcredits, and a price is in microcredits
// per share, from 10 000 (0.01) to 990 000 (0.99). One YES and one NO share are together worth one credit, so only the
// YES price is kept. Floating point never touches money.

export const MICROS_PER_UNIT = 1_000_000;

export const PRICE_STEP_MICRO = 10_000;
export const MIN_PRICE_MICRO = 10_000;
export const MAX_PRICE_MICRO = 990_000;

/** A safe, non-negative integer: what every volume and every sum of volumes is. */
export function isMicroQuantity(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** a + b, exact; throws when the result leaves the safe integer range. */
export function addMicro(a: number, b: number): number {
  const sum = BigInt(a) + BigInt(b);
  if (sum > BigInt(Number.MAX_SAFE_INTEGER) || sum < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new DomainError("amount_out_of_range", "A quantity left the range of exact integers");
  }
  return Number(sum);
}

/** How a market can be resolved. INVALID: the question cannot be answered, and trading refunds what was paid. */
export const OUTCOMES = ["YES", "NO", "INVALID"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export function isOutcome(value: unknown): value is Outcome {
  return OUTCOMES.some((outcome) => outcome === value);
}

/**
 * The YES price a trade ended at: any integer of the range. It need not lie on the 0.01 grid, because trading's
 * contract does not promise that.
 */
export function isTradePriceMicro(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_PRICE_MICRO && value <= MAX_PRICE_MICRO;
}

/**
 * markets' starting price (a JSON number with two decimals, 0.01 to 0.99) as a grid price. Times 100 a two-decimal
 * number lies within float error of an integer, so rounding recovers it exactly for every value markets accepts.
 */
export function decimalPriceToMicro(price: number, field = "startingPrice"): number {
  const hundredths = Math.round(price * 100);
  if (!Number.isFinite(price) || Math.abs(price * 100 - hundredths) > 1e-6) {
    throw new DomainError("invalid_price", `${field} must have at most two decimals`, field);
  }
  const micro = hundredths * PRICE_STEP_MICRO;
  if (!isTradePriceMicro(micro)) throw new DomainError("invalid_price", `${field} must be from 0.01 to 0.99`, field);
  return micro;
}
