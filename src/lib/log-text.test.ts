import { describe, expect, it } from "vitest";
import { longestLineColumns } from "./log-text";

describe("longestLineColumns", () => {
  it("is zero for empty text", () => {
    expect(longestLineColumns("")).toBe(0);
  });

  it("finds the longest line, ignoring line breaks", () => {
    expect(longestLineColumns("abc\ndefghij\nkl\n")).toBe(7);
  });

  it("expands tabs to the next stop (tabSize 8)", () => {
    expect(longestLineColumns("\t")).toBe(8);
    expect(longestLineColumns("abc\t")).toBe(8);
    expect(longestLineColumns("abcdefgh\t")).toBe(16);
  });

  it("counts wide characters as two columns", () => {
    expect(longestLineColumns("日本語")).toBe(6);
    expect(longestLineColumns("a日")).toBe(3);
  });

  it("does not count ANSI escape sequences", () => {
    expect(longestLineColumns("\x1b[31mred\x1b[0m")).toBe(3);
    expect(
      longestLineColumns("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"),
    ).toBe(4);
  });

  it("treats a bare carriage return as restarting the line", () => {
    // A progress bar: 10 chars, CR, then 3 chars — the widest thing shown is
    // still 10 columns.
    expect(longestLineColumns("progress 10\r100%")).toBe(11);
    expect(longestLineColumns("hello world\rbye")).toBe(11);
  });

  it("treats CRLF as one line break", () => {
    expect(longestLineColumns("abc\r\ndefg\r\n")).toBe(4);
  });
});
