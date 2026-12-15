/** Estimating how wide a terminal log's text is, in columns. Used by
 * `NaturalLog` to decide how wide to make the xterm box for the Run/Setup
 * logs (see `log-scroll.ts`). */

/** Control sequences that take no columns: OSC strings (BEL or ST terminated),
 * CSI sequences, two-byte escapes, and C0 control bytes. Built from a string
 * rather than a regex literal: the pattern has to name C0 control bytes by
 * escape, which the linter rightly rejects as literals in source. */
const ANSI = new RegExp(
  "\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\x1b\\[[0-?]*[ -/]*[@-~]|\\x1b[@-Z\\\\-_]|[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]",
  "g",
);

/** East Asian wide / fullwidth code points (what xterm's Unicode11 widths
 * count as two columns). Deliberately a little generous: over-counting costs
 * at most one column of horizontal slack; under-counting would make the
 * widest line wrap. */
function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

/** The number of columns the widest line in `text` occupies. Tabs advance to
 * the next `tabSize` stop (xterm's default is 8); ANSI sequences take no
 * columns. A carriage return that isn't part of a line break restarts the
 * column count for that line (a progress bar redrawing its line). */
export function longestLineColumns(text: string, tabSize = 8): number {
  if (!text) return 0;
  // Only a CR at the *end* of a line is part of a line break (CRLF / bare
  // CR line endings). A CR followed by text is the terminal moving its
  // cursor back to column 0, which the loop below restarts the column count
  // for.
  const plain = text
    .replace(ANSI, "")
    .replace(/\r+$/, "")
    .replace(/\r\n/g, "\n");
  let longest = 0;
  let col = 0;
  for (const ch of plain) {
    if (ch === "\n") {
      if (col > longest) longest = col;
      col = 0;
    } else if (ch === "\r") {
      if (col > longest) longest = col;
      col = 0;
    } else if (ch === "\t") {
      col = (Math.floor(col / tabSize) + 1) * tabSize;
    } else {
      const code = ch.codePointAt(0) ?? 0;
      col += isWide(code) ? 2 : 1;
    }
  }
  return Math.max(longest, col);
}
