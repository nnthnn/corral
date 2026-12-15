/** Estimating how wide a terminal log's text is, in columns. Used by
 * `NaturalLog` to decide how wide to make the xterm box for the Run/Setup
 * logs (see `log-scroll.ts`). */

/** Whether `ch` is a C0 control byte the width loop should ignore. Line
 * breaks and tab are kept: the width loop gives CR and LF their own meaning
 * and advances to the next tab stop on `\t`. */
function isIgnoredControl(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code === 0x0a || code === 0x0d || code === 0x09) return false;
  return code < 0x20 || code === 0x7f;
}

/** The ESC byte (0x1b) — starts the 7-bit control-sequence forms. */
const ESC = "\x1b";

/** Strip terminal control sequences from `text`, returning the printable
 * text: CSI sequences (both 7-bit `ESC [` and 8-bit `0x9b`), OSC strings
 * (7-bit `ESC ]` / 8-bit `0x9d`, terminated by BEL or ST — and an OSC payload
 * may itself contain an ESC that isn't the terminator), other two-byte
 * escapes, and invisible C0 controls. Built as a scanner rather than one
 * regex: the regex equivalent had to be built from a string to avoid literal
 * control bytes in source and still miscounted an ESC inside an OSC payload
 * or the 8-bit introducers. */
function stripControlSequences(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (ch === ESC || code === 0x9b || code === 0x9d) {
      if (code === 0x9b || (ch === ESC && text[i + 1] === "[")) {
        // CSI: parameter bytes 0x30–0x3f, intermediates 0x20–0x2f, then a
        // final byte 0x40–0x7e.
        i += code === 0x9b ? 1 : 2;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) {
            i += 1;
            break;
          }
          if (c < 0x20 || c > 0x3f) {
            // Not a CSI after all; don't swallow text.
            break;
          }
          i += 1;
        }
        continue;
      }
      if (code === 0x9d || (ch === ESC && text[i + 1] === "]")) {
        // OSC: terminated by BEL or ST (ESC \). An ESC inside the payload
        // that isn't followed by `\` is part of the payload.
        i += code === 0x9d ? 1 : 2;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && text[i + 1] === "\\") {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === ESC) {
        // Other ESC sequence: ESC followed by a single byte (or nothing).
        i += 2;
        continue;
      }
    }
    if (isIgnoredControl(ch)) {
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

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
  // Control sequences are stripped first; the loop below gives CR its
  // terminal meaning (back to column 0, restarting the count for a progress
  // bar's redraw) and tab its stop-advancing meaning.
  const plain = stripControlSequences(text);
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
