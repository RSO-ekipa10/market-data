// PostgreSQL refuses a NUL character and half of a surrogate pair, in text and in jsonb. An event holding either would
// fail on every delivery, so it has to be recognised before anything is written.

const UNSTORABLE = /[\0\p{Surrogate}]/u;

/** Far deeper than any event of the publishers; a deeper one can exhaust the stack of whatever serialises it. */
const MAX_DEPTH = 32;

/** Whether every string of a parsed JSON value, keys included, can be stored. */
export function isStorable(value: unknown): boolean {
  // A list of its own instead of recursion: the value comes from outside.
  const pending: [unknown, number][] = [[value, 0]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [item, depth] = next;
    if (typeof item === "string" && UNSTORABLE.test(item)) return false;
    if (typeof item !== "object" || item === null) continue;
    if (depth === MAX_DEPTH) return false;
    for (const [key, child] of Object.entries(item)) {
      if (UNSTORABLE.test(key)) return false;
      pending.push([child, depth + 1]);
    }
  }
  return true;
}

/** The text with U+FFFD in place of what cannot be stored, for notes about a message that failed. */
export function storableText(text: string): string {
  return text.replace(new RegExp(UNSTORABLE, "gu"), "\uFFFD");
}

const PARKED_REASON_LIMIT = 2000;

/** The reason kept with a parked message: cut, so that a long error cannot bloat a row, and storable. */
export function parkedReason(reason: string): string {
  // Cut first: a surrogate pair split by the cut is then replaced too.
  return storableText(reason.slice(0, PARKED_REASON_LIMIT));
}
