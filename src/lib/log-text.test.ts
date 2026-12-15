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
    // A progress bar: "progress 10" (11 columns), CR back to column 0, then
    // "100%" overwrites the start — the widest thing shown is 11 columns.
    expect(longestLineColumns("progress 10\r100%")).toBe(11);
    expect(longestLineColumns("hello world\rbye")).toBe(11);
  });

  it("strips 8-bit CSI/OSC introducers and OSC payloads containing ESC", () => {
    // C1 CSI (0x9b) and OSC (0x9d) introducers, and an OSC whose payload
    // contains an ESC — none of those bytes occupy columns.
    expect(longestLineColumns("\x9b31mred\x9b0m")).toBe(3);
    expect(longestLineColumns("\x9d8;;https://example.com\x07link")).toBe(4);
    expect(longestLineColumns("\x1b]0;a\x1bb\x1b\\x")).toBe(1);
  });

  it("treats CRLF as one line break", () => {
    expect(longestLineColumns("abc\r\ndefg\r\n")).toBe(4);
  });
});
