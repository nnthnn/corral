/** Case-insensitive substring search for the File tab's find bar (DEV-83).
 *
 * Deliberately literal, not a regex: this searches what the user sees in a
 * file or diff, and a stray `.` or `*` in a query silently turning into a
 * pattern is worse than "no regex support". Case-insensitivity is the one
 * concession — code searches almost always want it.
 */

/** How a line's text splits around the query, for rendering `<mark>`s. An
 * empty segment (at the start/end, or between adjacent matches) is dropped so
 * no empty spans are emitted. */
export type Segment = { text: string; match: boolean };

/** Every non-overlapping `[start, end)` match of `query` in `text`, in order.
 * Returns `[]` for a blank query. Stepping by the match length (not 1) is what
 * keeps `"aa"` in `"aaaa"` reporting two matches rather than three overlapping
 * ones — the highlight would otherwise draw overlapping `<mark>`s. */
export function matchRanges(
  text: string,
  query: string,
): Array<{ start: number; end: number }> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hay = text.toLowerCase();
  const ranges: Array<{ start: number; end: number }> = [];
  let from = 0;
  for (;;) {
    const at = hay.indexOf(q, from);
    if (at === -1) break;
    ranges.push({ start: at, end: at + q.length });
    from = at + q.length;
  }
  return ranges;
}

/** `text` split into alternating plain/matched segments. */
export function splitByMatches(text: string, query: string): Segment[] {
  const ranges = matchRanges(text, query);
  if (ranges.length === 0) return text === "" ? [] : [{ text, match: false }];
  const out: Segment[] = [];
  let at = 0;
  for (const { start, end } of ranges) {
    if (start > at) out.push({ text: text.slice(at, start), match: false });
    out.push({ text: text.slice(start, end), match: true });
    at = end;
  }
  if (at < text.length) out.push({ text: text.slice(at), match: false });
  return out;
}

/** `"3 of 12"`, or a neutral empty state — the find bar's counter text. */
export function matchLabel(count: number, index: number): string {
  if (count === 0) return "No results";
  return `${index + 1} of ${count}`;
}
