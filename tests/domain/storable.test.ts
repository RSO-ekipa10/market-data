import { describe, expect, it } from "vitest";
import { isStorable, storableText } from "../../src/domain/storable.js";

describe("storable text", () => {
  it("accepts JSON with whole surrogate pairs", () => {
    expect(isStorable({ question: "\u{1F600}", list: [1, null, true, { deeper: "" }] })).toBe(true);
  });

  it.each(["\0", "\ud800", "\udc00", "a\udc00\ud800"])("refuses %j", (text) => {
    expect(isStorable([{ a: text }])).toBe(false);
  });

  it("replaces only what cannot be stored", () => {
    expect(storableText("a\0b\ud800c\u{1F600}")).toBe("a\uFFFDb\uFFFDc\u{1F600}");
  });
});
