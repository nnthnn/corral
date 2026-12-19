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

/** `"3 of 12"`, or a neutral empty state — the find bar's counter text. A
 * negative `index` (nothing active yet) reports the first match rather than
 * `0 of N`, so a caller that forgets to clamp still reads sanely. */
export function matchLabel(count: number, index: number): string {
  if (count === 0) return "No results";
  const at = index < 0 ? 1 : index + 1;
  return `${at} of ${count}`;
}

// ----- Escape ownership -----
// A surface that handles Escape itself (the File tab's find bar, the Settings
// font picker's option list) and the app-wide Escape handler
// (`useGlobalShortcuts`) are both listening for the same key, and React's
// synthetic `onKeyDown` runs at the React root *after* a native `document`
// listener has already fired — so `stopPropagation()` inside the surface
// cannot stop the app handler from closing the tab/settings behind it.
// Instead the surface claims Escape while it is open, and `handleEscape`
// checks that.
let escapeOwner: symbol | null = null;

/** Claim Escape for a surface that handles it itself (the find bar, the font
 * picker's open list). Returns a function that releases it — a single token,
 * not a boolean, so a second claim can't be released early by the first owner
 * closing. */
export function claimFindEscape(): () => void {
  const token = Symbol("escape-owner");
  escapeOwner = token;
  return () => {
    if (escapeOwner === token) escapeOwner = null;
  };
}

/** Whether an open surface (the find bar, the font picker's list) is
 * currently handling Escape itself. */
export function findOwnsEscape(): boolean {
  return escapeOwner !== null;
}

/** The user's current selection, trimmed to a single line, when it's plausible
 * as a find term: Cmd/Ctrl+F over a word searches for that word (what every
 * editor does). Returns `""` for no selection, a multi-line selection, or one
 * longer than a find term could reasonably be — so the bar opens empty
 * instead of filled with a paragraph or the whole file. */
export function selectionQuery(): string {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  const text = sel?.toString().trim() ?? "";
  if (!text || text.includes("\n") || text.length > 200) return "";
  // Only a selection inside the page's text; the input the user is typing in
  // isn't a search term.
  return text;
}
