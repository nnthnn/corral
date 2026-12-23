import { describe, expect, it } from "vitest";
import {
  diffGaps,
  FOLD_STEP,
  foldParts,
  type Gap,
  matchesWorkingCopy,
  NOTHING_REVEALED,
  pairForSplit,
  revealMore,
  workingCopyLines,
} from "./diffFolds";
import { splitDiff } from "./diffView";

// A 30-line file, "l1" … "l30", with line 5 and line 20 changed.
const copy = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
copy[4] = "five";
copy[19] = "twenty";
const diff = splitDiff(
  [
    "@@ -2,7 +2,7 @@",
    " l2",
    " l3",
    " l4",
    "-l5",
    "+five",
    " l6",
    " l7",
    " l8",
    "@@ -17,7 +17,7 @@ function f() {",
    " l17",
    " l18",
    " l19",
    "-l20",
    "+twenty",
    " l21",
    " l22",
    " l23",
  ].join("\n"),
);

describe("diffGaps", () => {
  it("finds the gaps before, between and after the hunks", () => {
    expect(diffGaps(diff, 30)).toEqual([
      { id: 1, oldStart: 1, newStart: 1, length: 1, first: true, end: false },
      { id: 2, oldStart: 9, newStart: 9, length: 8, first: false, end: false },
      { id: 3, oldStart: 24, newStart: 24, length: 7, first: false, end: true },
    ]);
  });

  it("leaves out the end gap when the file's length isn't known", () => {
    expect(diffGaps(diff, null).map((g) => g.id)).toEqual([1, 2]);
  });

  it("numbers each side on its own once a change shifts them", () => {
    const shifted = splitDiff(
      [
        "@@ -1,3 +1,5 @@",
        " a",
        "+b",
        "+c",
        " d",
        " e",
        "@@ -10,2 +12,2 @@",
        " j",
        " k",
      ].join("\n"),
    );
    expect(diffGaps(shifted, null)).toEqual([
      { id: 2, oldStart: 4, newStart: 6, length: 6, first: false, end: false },
    ]);
  });

  it("has nothing to fold in a new file", () => {
    expect(diffGaps(splitDiff("@@ -0,0 +1,2 @@\n+a\n+b"), 2)).toEqual([]);
  });

  it("starts an empty side one past the line git names", () => {
    // `-3,0`: inserted after old line 3, with no context (git -U0).
    const lines = splitDiff("@@ -3,0 +4,1 @@\n+x");
    expect(diffGaps(lines, null)).toEqual([
      { id: 1, oldStart: 1, newStart: 1, length: 3, first: true, end: false },
    ]);
  });
});

describe("revealMore and foldParts", () => {
  const gap: Gap = {
    id: 2,
    oldStart: 9,
    newStart: 9,
    length: 25,
    first: false,
    end: false,
  };
  const big = Array.from({ length: 40 }, (_, i) => `l${i + 1}`);

  it("lets out a step from either edge, then the rest", () => {
    let r = revealMore(gap, NOTHING_REVEALED, "down");
    expect(r).toEqual({ top: FOLD_STEP, bottom: 0 });
    r = revealMore(gap, r, "up");
    expect(r).toEqual({ top: FOLD_STEP, bottom: FOLD_STEP });
    const parts = foldParts(gap, r, big);
    expect(parts.hidden).toBe(5);
    expect(parts.top.map((l) => l.newNo)).toEqual(
      Array.from({ length: 10 }, (_, i) => 9 + i),
    );
    expect(parts.bottom[0]).toEqual({ oldNo: 24, newNo: 24, text: "l24" });
    expect(parts.bottom[parts.bottom.length - 1].newNo).toBe(33);
    r = revealMore(gap, r, "all");
    expect(foldParts(gap, r, big).hidden).toBe(0);
  });

  it("never lets out more than the gap holds", () => {
    const small = { ...gap, length: 4 };
    const r = revealMore(small, NOTHING_REVEALED, "up");
    expect(r).toEqual({ top: 0, bottom: 4 });
    expect(revealMore(small, r, "down")).toBe(r);
  });
});

describe("workingCopyLines", () => {
  it("treats a final newline as ending the last line", () => {
    expect(workingCopyLines("a\nb\n")).toEqual(["a", "b"]);
    expect(workingCopyLines("a\nb")).toEqual(["a", "b"]);
    expect(workingCopyLines("a\n\n")).toEqual(["a", ""]);
  });
});

describe("matchesWorkingCopy", () => {
  it("accepts the copy the diff was made from", () => {
    expect(matchesWorkingCopy(diff, copy)).toBe(true);
  });

  it("rejects a copy saved since", () => {
    const later = [...copy];
    later[19] = "twenty-one";
    expect(matchesWorkingCopy(diff, later)).toBe(false);
  });

  it("rejects a diff with nothing to check against", () => {
    expect(matchesWorkingCopy(splitDiff(""), copy)).toBe(false);
  });
});

describe("pairForSplit", () => {
  it("sets deletions beside the additions that replace them, padding the short side", () => {
    expect(
      pairForSplit([
        "span",
        "both",
        "del",
        "add",
        "add",
        "add",
        "both",
        "del",
        "span",
      ]),
    ).toEqual([
      { span: 0 },
      { left: 1, right: 1 },
      { left: 2, right: 3 },
      { left: null, right: 4 },
      { left: null, right: 5 },
      { left: 6, right: 6 },
      { left: 7, right: null },
      { span: 8 },
    ]);
  });
});
