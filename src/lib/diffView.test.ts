import { describe, expect, it } from "vitest";
import {
  changedSpan,
  classifyDiffLine,
  isFileHeaderLine,
  languageForPath,
  parseHunkHeader,
  splitDiff,
  summarizeDiff,
  wrapTextRange,
} from "./diffView";

describe("classifyDiffLine", () => {
  it("classifies the diff header and meta lines", () => {
    expect(classifyDiffLine("diff --git a/x b/x")).toBe("meta");
    expect(classifyDiffLine("index abc..def 100644")).toBe("meta");
    expect(classifyDiffLine("--- a/src/main.rs")).toBe("meta");
    expect(classifyDiffLine("+++ b/src/main.rs")).toBe("meta");
    expect(classifyDiffLine("\\ No newline at end of file")).toBe("meta");
  });

  it("classifies hunk, add, del, and context lines", () => {
    expect(classifyDiffLine("@@ -1,3 +1,4 @@ fn main()")).toBe("hunk");
    expect(classifyDiffLine("+added")).toBe("add");
    expect(classifyDiffLine("-removed")).toBe("del");
    expect(classifyDiffLine(" context")).toBe("ctx");
  });

  it("treats a leading dash in a context line as context, not deletion", () => {
    // git prefixes context lines with a space, so "-foo" alone is a deletion;
    // " -foo" is a context line whose content starts with a dash.
    expect(classifyDiffLine("-foo")).toBe("del");
    expect(classifyDiffLine(" -foo")).toBe("ctx");
  });
});

describe("splitDiff", () => {
  it("splits and classifies each line", () => {
    expect(splitDiff("+a\n-b\n c")).toEqual([
      { text: "+a", kind: "add" },
      { text: "-b", kind: "del" },
      { text: " c", kind: "ctx" },
    ]);
  });

  it("reads git's final newline as ending the last line", () => {
    expect(splitDiff("@@ -1 +1 @@\n-a\n+b\n")).toEqual([
      { text: "@@ -1 +1 @@", kind: "hunk" },
      { text: "-a", kind: "del" },
      { text: "+b", kind: "add" },
    ]);
  });
});

describe("languageForPath", () => {
  it("maps common extensions", () => {
    expect(languageForPath("src/main.ts")).toBe("typescript");
    expect(languageForPath("src/main.tsx")).toBe("typescript");
    expect(languageForPath("src/main.js")).toBe("javascript");
    expect(languageForPath("src/lib.rs")).toBe("rust");
    expect(languageForPath("script.py")).toBe("python");
    expect(languageForPath("data.json")).toBe("json");
    expect(languageForPath("style.css")).toBe("css");
    expect(languageForPath("style.scss")).toBe("scss");
    expect(languageForPath("index.html")).toBe("xml");
    expect(languageForPath("README.md")).toBe("markdown");
    expect(languageForPath("ci.yml")).toBe("yaml");
    expect(languageForPath("run.sh")).toBe("bash");
  });

  it("maps basename-only files", () => {
    expect(languageForPath("Dockerfile")).toBe("dockerfile");
    expect(languageForPath("api/Dockerfile")).toBe("dockerfile");
    expect(languageForPath("Makefile")).toBe("makefile");
  });

  it("returns null for unknown or extensionless files", () => {
    expect(languageForPath("LICENSE")).toBeNull();
    expect(languageForPath("src/unknown.zzz")).toBeNull();
    expect(languageForPath("trailing-dot.")).toBeNull();
  });
});

describe("parseHunkHeader", () => {
  it("reads ranges, a missing length as 1, and the section", () => {
    expect(parseHunkHeader("@@ -42,9 +42,12 @@ export function Row({")).toEqual(
      {
        oldStart: 42,
        oldLen: 9,
        newStart: 42,
        newLen: 12,
        section: "export function Row({",
      },
    );
    expect(parseHunkHeader("@@ -3 +3 @@")).toEqual({
      oldStart: 3,
      oldLen: 1,
      newStart: 3,
      newLen: 1,
      section: "",
    });
    expect(parseHunkHeader("not a hunk")).toBeNull();
  });
});

describe("summarizeDiff", () => {
  const sum = (text: string) => summarizeDiff(splitDiff(text));
  it("counts lines and hunks of a modified file", () => {
    expect(sum("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n+c")).toEqual({
      status: "modified",
      added: 2,
      removed: 1,
      hunks: 1,
    });
  });
  it("reads new, deleted, renamed and binary files", () => {
    expect(sum("new file mode 100644\n--- /dev/null\n+++ b/x").status).toBe(
      "added",
    );
    expect(sum("deleted file mode 100644\n--- a/x\n+++ /dev/null").status).toBe(
      "deleted",
    );
    expect(sum("similarity index 90%\nrename from a\nrename to b").status).toBe(
      "renamed",
    );
    expect(sum("index 1..2\nBinary files a/x and b/x differ").status).toBe(
      "binary",
    );
  });
});

describe("isFileHeaderLine", () => {
  it("drops git's file header but keeps the no-newline marker", () => {
    const lines = splitDiff(
      "diff --git a/x b/x\nindex 1..2\nnew file mode 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n+a\n\\ No newline at end of file",
    );
    expect(
      lines.filter((l) => !isFileHeaderLine(l)).map((l) => l.text),
    ).toEqual(["@@ -1 +1 @@", "+a", "\\ No newline at end of file"]);
  });
});

describe("changedSpan", () => {
  it("trims the common prefix and suffix", () => {
    expect(changedSpan("let x = a.b;", "let x = c(a.b);")).toEqual({
      prefix: 8,
      beforeEnd: 11,
      afterEnd: 14,
    });
  });
  it("gives up when most of the line changed, or nothing did", () => {
    expect(changedSpan("alpha", "omega zulu")).toBeNull();
    expect(changedSpan("same", "same")).toBeNull();
  });
});

describe("wrapTextRange", () => {
  const W = (html: string, from: number, to: number) =>
    wrapTextRange(html, from, to, "[", "]");
  it("wraps plain text by character offset", () => {
    expect(W("let x = 1;", 4, 5)).toBe("let [x] = 1;");
  });
  it("counts a literal `&amp;` in the source as five characters", () => {
    // Source `a&amp;b` is escaped once by highlight.js: `a&amp;amp;b`.
    // Marking source offsets 2..6 (`amp;`) must land on those characters.
    expect(W("a&amp;amp;b", 2, 6)).toBe("a&amp;[amp;]b");
  });
  it("counts an entity as one character", () => {
    expect(W("a &amp;&amp; b", 2, 4)).toBe("a [&amp;&amp;] b");
  });
  it("closes and reopens around tags, keeping the whole-line tokens", () => {
    // The span starts inside a string token and runs past its end.
    expect(W('x = <s>"ab"</s>;', 6, 9)).toBe('x = <s>"a[b"]</s>[;]');
  });
  it("leaves the html alone for an empty range", () => {
    expect(W("<s>a</s>", 1, 1)).toBe("<s>a</s>");
  });
});

describe("changedSpan threshold", () => {
  it("marks a change up to the limit and gives up just past it", () => {
    // 10 characters, 6 changed: exactly 60%.
    expect(changedSpan("abXXXXXXcd", "abYYYYYYcd")).not.toBeNull();
    // 7 of 10 changed: past it.
    expect(changedSpan("aXXXXXXXcd", "aYYYYYYYcd")).toBeNull();
  });
});

describe("changedSpan and surrogate pairs", () => {
  it("never splits an emoji between its halves", () => {
    // 😀 and 😃 share their high surrogate; the mark must cover both halves.
    const span = changedSpan("say 😀 now", "say 😃 now");
    expect(span).not.toBeNull();
    expect("say 😀 now".slice(span?.prefix, span?.beforeEnd)).toBe("😀");
  });
});
