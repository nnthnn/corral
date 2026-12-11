import { describe, expect, it } from "vitest";
import { matchLabel, matchRanges, splitByMatches } from "./find";

describe("matchRanges", () => {
  it("returns nothing for a blank query", () => {
    expect(matchRanges("hello", "")).toEqual([]);
    expect(matchRanges("hello", "   ")).toEqual([]);
  });

  it("is case-insensitive", () => {
    expect(matchRanges("Hello World", "WORLD")).toEqual([
      { start: 6, end: 11 },
    ]);
  });

  it("finds every non-overlapping occurrence", () => {
    // Two `aa`s, not three overlapping ones (start 0, 1, 2).
    expect(matchRanges("aaaa", "aa")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it("returns nothing when absent", () => {
    expect(matchRanges("abc", "z")).toEqual([]);
  });
});

describe("splitByMatches", () => {
  it("returns one plain segment when there is no match", () => {
    expect(splitByMatches("abc", "z")).toEqual([{ text: "abc", match: false }]);
  });

  it("alternates plain and matched runs, dropping empty segments", () => {
    expect(splitByMatches("foo bar foo", "foo")).toEqual([
      { text: "foo", match: true },
      { text: " bar ", match: false },
      { text: "foo", match: true },
    ]);
  });

  it("handles a match at the very start and end", () => {
    expect(splitByMatches("aba", "a")).toEqual([
      { text: "a", match: true },
      { text: "b", match: false },
      { text: "a", match: true },
    ]);
  });

  it("an empty line yields no segments", () => {
    expect(splitByMatches("", "x")).toEqual([]);
  });
});

describe("matchLabel", () => {
  it("says No results at zero", () => {
    expect(matchLabel(0, -1)).toBe("No results");
  });

  it("reports the 1-based position", () => {
    expect(matchLabel(12, 2)).toBe("3 of 12");
  });
});
