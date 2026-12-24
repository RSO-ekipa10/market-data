import { describe, expect, it } from "vitest";
import { systemClock } from "../../src/adapters/system.js";

describe("the system clock", () => {
  it("gives the current time", () => {
    const before = Date.now();
    const now = systemClock.now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});
