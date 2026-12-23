/** Folds that open, and pairing for the split view: the pure half of the
 * diff viewer's second pass, kept free of React so it's unit-testable. */

import { type DiffLine, type DiffLineKind, parseHunkHeader } from "./diffView";

/** How many lines one click on a fold's arrow lets out. */
export const FOLD_STEP = 10;

/** Below this width (in CSS pixels) the File tab shows a unified diff even
 * when Split is chosen: two columns of code don't fit. */
export const SPLIT_MIN_WIDTH = 900;

/** A run of unchanged lines the diff leaves out. Numbered on both sides,
 * since the lines are the same on both: only their positions differ. */
export interface Gap {
  /** The hunk this gap sits above (1-based), or one past the last hunk for
   * the gap after the last change. Stable for a given diff. */
  id: number;
  oldStart: number;
  newStart: number;
  length: number;
  /** No change above it: it opens only toward the change below. */
  first: boolean;
  /** After the last change: it opens only toward the change above. */
  end: boolean;
}

/** Where a hunk's range really starts. A side git reports as empty (`-5,0`,
 * an insertion with no context) names the line *before* the change, so its
 * lines begin one further on. */
function rangeStart(start: number, len: number): number {
  return len === 0 ? start + 1 : start;
}

/** The gaps between `lines`' hunks, plus the one after the last hunk when
 * the file's length (on the new side) is known. A gap of no lines is left
 * out. */
export function diffGaps(
  lines: DiffLine[],
  fileLineCount: number | null,
): Gap[] {
  const gaps: Gap[] = [];
  let nextOld = 1;
  let nextNew = 1;
  let index = 0;
  for (const line of lines) {
    if (line.kind !== "hunk") continue;
    const h = parseHunkHeader(line.text);
    if (!h) continue;
    index++;
    const oldStart = rangeStart(h.oldStart, h.oldLen);
    const newStart = rangeStart(h.newStart, h.newLen);
    // A new file's hunk starts at old line 0 and leaves nothing out.
    const length = h.oldStart === 0 ? 0 : newStart - nextNew;
    if (length > 0) {
      gaps.push({
        id: index,
        oldStart: nextOld,
        newStart: nextNew,
        length,
        first: index === 1,
        end: false,
      });
    }
    nextOld = oldStart + h.oldLen;
    nextNew = newStart + h.newLen;
  }
  if (index > 0 && fileLineCount !== null && fileLineCount >= nextNew) {
    gaps.push({
      id: index + 1,
      oldStart: nextOld,
      newStart: nextNew,
      length: fileLineCount - nextNew + 1,
      first: false,
      end: true,
    });
  }
  return gaps;
}

/** How much of a gap has been let out: `top` lines from its start (grown
 * down from the change above), `bottom` from its end (grown up from the
 * change below). */
export interface Reveal {
  top: number;
  bottom: number;
}

export const NOTHING_REVEALED: Reveal = { top: 0, bottom: 0 };

export type RevealStep = "up" | "down" | "all";

/** Lets out another step of `gap`. "up" grows the lines above the change
 * below it; "down" the lines below the change above it; "all" opens the
 * rest. Never lets out more than the gap holds. */
export function revealMore(gap: Gap, reveal: Reveal, step: RevealStep): Reveal {
  const left = gap.length - reveal.top - reveal.bottom;
  if (left <= 0) return reveal;
  if (step === "all") return { top: reveal.top + left, bottom: reveal.bottom };
  const n = Math.min(FOLD_STEP, left);
  return step === "up"
    ? { top: reveal.top, bottom: reveal.bottom + n }
    : { top: reveal.top + n, bottom: reveal.bottom };
}

/** One line a fold has let out, numbered on both sides. */
export interface RevealedLine {
  oldNo: number;
  newNo: number;
  text: string;
}

/** What a gap draws: the lines let out above the fold, how many it still
 * hides, and the lines let out below it. `copy` is the worktree's copy of
 * the file, by line (see `workingCopyLines`). */
export function foldParts(
  gap: Gap,
  reveal: Reveal,
  copy: string[],
): { top: RevealedLine[]; hidden: number; bottom: RevealedLine[] } {
  const top = Math.min(reveal.top, gap.length);
  const bottom = Math.min(reveal.bottom, gap.length - top);
  const line = (offset: number): RevealedLine => ({
    oldNo: gap.oldStart + offset,
    newNo: gap.newStart + offset,
    text: copy[gap.newStart + offset - 1] ?? "",
  });
  const topLines: RevealedLine[] = [];
  for (let i = 0; i < top; i++) topLines.push(line(i));
  const bottomLines: RevealedLine[] = [];
  for (let i = gap.length - bottom; i < gap.length; i++) {
    bottomLines.push(line(i));
  }
  return {
    top: topLines,
    hidden: gap.length - top - bottom,
    bottom: bottomLines,
  };
}

/** A file's text as lines, the way git numbers them: a final newline ends
 * the last line rather than starting an empty one. */
export function workingCopyLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Whether `copy` is the file the diff's new side describes: every line the
 * diff shows on that side sits at the same number in the copy. A copy read
 * after the agent saved again fails this, and the folds then stay shut
 * rather than let out lines from the wrong version. */
export function matchesWorkingCopy(lines: DiffLine[], copy: string[]): boolean {
  let newNo = 0;
  let inHunk = false;
  for (const line of lines) {
    if (line.kind === "hunk") {
      const h = parseHunkHeader(line.text);
      if (!h) return false;
      newNo = rangeStart(h.newStart, h.newLen);
      inHunk = true;
      continue;
    }
    if (!inHunk || line.kind === "meta" || line.kind === "del") continue;
    if (copy[newNo - 1] !== line.text.slice(1)) return false;
    newNo++;
  }
  return inHunk;
}

/** How a row takes part in the split view: across both columns, on both
 * sides as the same line, or on one side only. */
export type SplitRole = "span" | "both" | "del" | "add";

export function splitRole(row: {
  cls: DiffLineKind;
  spans?: boolean;
}): SplitRole {
  if (row.spans) return "span";
  if (row.cls === "del") return "del";
  if (row.cls === "add") return "add";
  if (row.cls === "ctx") return "both";
  return "span";
}

/** One line of the split view, by index into the unified rows. */
export type SplitRow =
  | { span: number }
  | { left: number | null; right: number | null };

/** The unified rows laid out in two columns. A context line sits on both
 * sides; a run of deletions is set beside the additions that follow it,
 * first to first, and the shorter side of an uneven run is padded. */
export function pairForSplit(roles: SplitRole[]): SplitRow[] {
  const out: SplitRow[] = [];
  let i = 0;
  while (i < roles.length) {
    const role = roles[i];
    if (role === "span") {
      out.push({ span: i++ });
      continue;
    }
    if (role === "both") {
      out.push({ left: i, right: i });
      i++;
      continue;
    }
    const dels: number[] = [];
    const adds: number[] = [];
    while (i < roles.length && roles[i] === "del") dels.push(i++);
    while (i < roles.length && roles[i] === "add") adds.push(i++);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      out.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return out;
}
