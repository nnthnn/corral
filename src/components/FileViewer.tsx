import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  CircleX,
  Columns2,
  FileImage,
  FoldVertical,
  MessageSquare,
  Minus,
  Plus,
  Rows2,
  UnfoldVertical,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { openDiff } from "../lib/diff";
import {
  diffGaps,
  FOLD_STEP,
  foldParts,
  type Gap,
  matchesWorkingCopy,
  NOTHING_REVEALED,
  pairForSplit,
  type Reveal,
  type RevealedLine,
  type RevealStep,
  revealMore,
  SPLIT_MIN_WIDTH,
  splitRole,
  workingCopyLines,
} from "../lib/diffFolds";
import { zoomDiffFont } from "../lib/diffFont";
import {
  changedSpan,
  type DiffFileStatus,
  type DiffLineKind,
  type HunkHeader,
  isFileHeaderLine,
  languageForPath,
  parseHunkHeader,
  splitDiff,
  summarizeDiff,
  wrapTextRange,
} from "../lib/diffView";
import { openFile } from "../lib/files";
import { selectionQuery, splitByMatches } from "../lib/find";
import { highlightCode } from "../lib/highlight";
import {
  addReviewFindingToChat,
  dismissReviewFinding,
  visibleFindings,
} from "../lib/review";
import { toggleSetting } from "../lib/settings";
import { invoke } from "../lib/tauri";
import { showError } from "../lib/toasts";
import { useStore } from "../store";
import type { ReviewFinding, Worktree } from "../types";
import { shortcutLabel, wtId } from "../utils";
import { Button } from "./Button";
import {
  FilePreview,
  previewShowsText,
  renderKindFor,
  ViewToggle,
} from "./FilePreview";
import { FindBar } from "./FindBar";
import { Tooltip } from "./Tooltip";

/** Above this many raw diff lines, per-line syntax highlighting is skipped
 * (lines still get their add/del/ctx coloring) so opening a huge diff doesn't
 * spend hundreds of ms tokenizing. */
const MAX_HIGHLIGHT_LINES = 3000;

const STATUS_LABEL: Record<Exclude<DiffFileStatus, "binary">, string> = {
  modified: "Modified",
  added: "New file",
  deleted: "Deleted",
  renamed: "Renamed",
};

/** Whether a `keydown`'s target is an input-like element that should keep the
 * keystroke to itself (e.g. the sidebar filter) rather than drive file nav. */
function isEditableTarget(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  if (
    t instanceof HTMLInputElement ||
    t instanceof HTMLTextAreaElement ||
    t instanceof HTMLSelectElement
  ) {
    return true;
  }
  return t.isContentEditable;
}

/** One rendered diff row. Meta/hunk rows have no line number on either side;
 * additions only a new-side one, deletions only an old-side one — what the
 * click-to-copy `path:line` gutter shows. */
type Row = {
  kind: "plain" | "code";
  cls: DiffLineKind;
  text: string;
  prefix: string;
  html: string;
  oldNo?: number;
  newNo?: number;
  /** A hunk row: its position among the file's changes, and its header. */
  hunk?: { index: number; header: HunkHeader };
  /** A fold row: the unchanged lines it stands for, how many of them it
   * still hides, and whether it can let them out (see `FoldRow`). */
  fold?: { gap: Gap; hidden: number; open: boolean };
  /** A line a fold has let out, drawn apart from git's own context. */
  shown?: boolean;
};

const NO_REVEALS: ReadonlyMap<number, Reveal> = new Map();

/** A finding together with the id it was given (see `findingIds`), so the
 * render sites and dismissal handler share one stable identity. */
type Identified = { finding: ReviewFinding; id: string };

/** Identified findings for the open file, bucketed by the new-side line they
 * point at — plus a `0` bucket for file-level findings and any line the diff
 * doesn't render (unchanged context outside the hunks), so a comment never
 * vanishes just because the diff didn't show its line. */
function findingsForFile(
  identified: Identified[],
  path: string,
): Map<number, Identified[]> {
  const byLine = new Map<number, Identified[]>();
  for (const item of identified) {
    if (item.finding.path !== path) continue;
    const bucket = byLine.get(item.finding.line) ?? [];
    bucket.push(item);
    byLine.set(item.finding.line, bucket);
  }
  return byLine;
}

/** Total findings across every line bucket — what the file-level badge counts
 * (a file with two comments on one line shows "2", not "1"). */
function totalFindings(byLine: Map<number, Identified[]>): number {
  let n = 0;
  for (const bucket of byLine.values()) n += bucket.length;
  return n;
}

/** One inline annotation row shown under a flagged diff line, with the
 * per-comment actions ("Add to chat", dismiss). */
function FindingRow({
  id,
  finding,
  wt,
  flash,
  onDismiss,
}: {
  id: string;
  finding: ReviewFinding;
  wt: Worktree | null;
  flash: boolean;
  onDismiss: () => void;
}) {
  const { tone, label } = severityTone(finding.severity);
  return (
    <span
      className={clsx("diff-finding", tone, flash && "flash")}
      data-finding-id={id}
    >
      <span className="diff-finding-tail">
        <span className="diff-finding-tag">{label}</span>
        <span className="diff-finding-title">{finding.title}</span>
        <span className="diff-finding-actions">
          <Button
            variant="ghost"
            className="px-1.5 py-0.5 text-label"
            disabled={!wt}
            onClick={() => wt && addReviewFindingToChat(wt, finding)}
          >
            Add to chat
          </Button>
          <Tooltip label="Dismiss this comment">
            <Button
              variant="ghost"
              square
              className="size-5 text-muted"
              aria-label="Dismiss comment"
              onClick={onDismiss}
            >
              <X size={12} />
            </Button>
          </Tooltip>
        </span>
      </span>
      {finding.body.trim() !== "" && (
        <span className="diff-finding-body">{finding.body}</span>
      )}
    </span>
  );
}

/** Maps a finding's severity to the row's tone + a short uppercase label.
 * Unknown/empty values fall back to a neutral note rather than a confident
 * "blocking" or a blank tag. */
function severityTone(severity: string): {
  tone: "blocking" | "fix" | "question" | "note";
  label: string;
} {
  switch (severity) {
    case "blocking":
      return { tone: "blocking", label: "Blocking" };
    case "should-fix":
      return { tone: "fix", label: "Should fix" };
    case "question":
      return { tone: "question", label: "Question" };
    default:
      return { tone: "note", label: "Note" };
  }
}

/** The center File tab: one tab, two bodies. A file opened from the Changes
 * list that has text changes gets the unified diff; a file clicked in the
 * Files tree always gets the preview, even when it is modified — that click
 * asked for the contents, not the changes. Everything else too (images,
 * brand-new untracked files) gets the preview, so `j`/`k` walks the Changes
 * list end to end without the tab changing identity. Which body a path gets is
 * decided up front by the opener — `openFileView` in `lib/diff.ts` for the
 * Changes list, `openFile(…, "preview")` in `lib/files.ts` for the tree. */
export function FileViewer() {
  const fileTab = useStore((s) => s.fileTab);
  const diffContent = useStore((s) => s.diffContent);
  const diffError = useStore((s) => s.diffError);
  const fileContent = useStore((s) => s.fileContent);
  const diffFontSize = useStore((s) => s.settings.diff_font_size);
  const [hideUnchanged, setHideUnchanged] = useState(false);
  // Which path was flipped to Source, recorded bidirectionally across the
  // toggle in this tab's header (the preview body itself no longer has one).
  // Keyed by path rather than a boolean so opening a different file starts
  // back in Preview with no reset effect to get wrong.
  const [sourceFor, setSourceFor] = useState<string | null>(null);
  const path = fileTab?.path ?? "";
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = path.slice(slash + 1);
  // Findings the agent published for this worktree, bucketed for the open
  // file. Subscribed as the map (stable between writes) and queried here, so
  // an unrelated store write doesn't re-derive this on every render.
  const wtIdSel = useStore((s) => s.selectedId);
  const wt = useStore(
    (s) => s.worktrees.find((w) => wtId(w) === s.selectedId) ?? null,
  );
  const reviewFindings = useStore((s) => s.reviewFindings);
  const dismissedFindings = useStore((s) => s.dismissedFindings);
  const findingsByLine = useMemo(() => {
    const visible = visibleFindings(
      wtIdSel ? reviewFindings.get(wtIdSel) : undefined,
      wtIdSel ? dismissedFindings.get(wtIdSel) : undefined,
      path,
    );
    return findingsForFile(visible, path);
  }, [reviewFindings, dismissedFindings, wtIdSel, path]);
  const fileFindingCount = totalFindings(findingsByLine);
  // Jump-to-comment. The comment rows carry `data-finding-id` (below); prev/
  // next scroll the first match into view and flash it. Targets are ordered
  // by diff position so a jump moves down the file, not by array order.
  const bodyRef = useRef<HTMLPreElement | null>(null);
  const [cursor, setCursor] = useState(-1);
  const jumpTargets = useMemo(() => {
    const order: string[] = [];
    let newNo = 0;
    for (const line of splitDiff(diffContent ?? "")) {
      if (line.kind === "hunk") {
        const header = parseHunkHeader(line.text);
        if (header) newNo = header.newStart;
        continue;
      }
      if (line.kind === "meta" || line.kind === "del") continue;
      // Comments sit on the worktree's numbering, as the rows' `newNo`
      // does: a deletion has no new-side line in the worktree, so a finding
      // it carries is left to the "not shown" bucket below, not tied to
      // whichever line happens to hold its old number now.
      const lineNo = newNo++;
      for (const item of findingsByLine.get(lineNo) ?? []) {
        order.push(item.id);
      }
    }
    // Findings the diff doesn't render (file-level) lead the file; include
    // them so every visible comment is reachable.
    for (const item of findingsByLine.get(0) ?? []) order.push(item.id);
    return order;
  }, [diffContent, findingsByLine]);

  function jumpTo(delta: -1 | 1) {
    const targets = jumpTargets;
    if (targets.length === 0) return;
    const next =
      cursor === -1
        ? delta === 1
          ? 0
          : targets.length - 1
        : (cursor + delta + targets.length) % targets.length;
    setCursor(next);
    const id = targets[next];
    requestAnimationFrame(() => {
      const el = bodyRef.current?.querySelector(
        `[data-finding-id="${CSS.escape(id)}"]`,
      );
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
      setFlashId(id);
    });
  }
  // Briefly highlight the comment a jump landed on, so "next" is visible even
  // when it lands directly under the one you were reading.
  const [flashId, setFlashId] = useState<string | null>(null);
  useEffect(() => {
    if (!flashId) return;
    const t = window.setTimeout(() => setFlashId(null), 1200);
    return () => window.clearTimeout(t);
  }, [flashId]);
  // SVG and markdown have a rendered and a source view; everything else is
  // one or the other. A source-flipped preview still counts as the preview
  // body — `FilePreview` renders the highlighted text itself.
  const renderKind = renderKindFor(path);
  const showSource = renderKind !== null && sourceFor === path;
  // A preview body always lands `fileContent` (even an error lands text or a
  // message); a diff body lands `diffContent`. The openers clear the other
  // side's fields first, so exactly one is non-null per open.
  const preview = fileContent !== null;
  // The badge and the jump controls describe *inline* comments, which only a
  // diff body draws. A preview (markdown, an SVG, an image, a plain file) has
  // no comment rows, so it can't offer "💬 N" with jump buttons — they'd
  // promise jumps that go nowhere. But a file opened from the *tree* (which
  // always previews) or by `browser.preview` can still be one the reviewer
  // commented on, and hiding the count there would make those comments
  // findable only by locating the same file in the Changes list. So a preview
  // keeps the count and swaps the jump controls for "Show diff" (see below).
  const previewHasFindings = preview && fileFindingCount > 0;
  const shownFindingCount =
    preview && !previewHasFindings ? 0 : fileFindingCount;

  const language = useMemo(() => languageForPath(path), [path]);

  // git's file header lines (`diff --git`, `index`, `---`/`+++`, mode and
  // rename lines) are summarized in the header above instead of drawn, and
  // so aren't searched by Find either: it searches what's on screen. A hunk
  // row keeps its raw `@@ … @@ section` text, so Find still reaches the
  // function name its band shows.
  const diffLines = useMemo(
    () =>
      diffContent === null
        ? null
        : splitDiff(diffContent).filter((l) => !isFileHeaderLine(l)),
    [diffContent],
  );
  const summary = useMemo(
    () => (diffContent === null ? null : summarizeDiff(splitDiff(diffContent))),
    [diffContent],
  );
  // ----- Folds that open -----
  // The worktree's copy of the file, read beside the diff: the lines a fold
  // hides are the same on both sides, so this copy is all it takes to let
  // them out, and its length places the fold after the last change. Kept
  // only while it matches the diff's new side (`matchesWorkingCopy`); a
  // copy that doesn't, or a file that can't be read as text, leaves the
  // folds as counts.
  // Tagged with the file and diff it was read for: a copy only ever opens
  // the folds of that file's diff.
  const [copy, setCopy] = useState<{
    key: string;
    diff: string;
    lines: string[];
  } | null>(null);
  const project = wt?.project;
  const feature = wt?.feature;
  const copyKey = `${project}/${feature}:${path}`;
  const copyWanted =
    !preview &&
    diffLines !== null &&
    summary !== null &&
    (summary.status === "modified" || summary.status === "renamed");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `diffLines` is derived from `diffContent`, which is listed; a new diff is what re-reads the copy.
  useEffect(() => {
    if (!copyWanted || !project || !feature || diffContent === null) return;
    let cancelled = false;
    void (async () => {
      try {
        const content = await invoke("read_worktree_file", {
          project,
          feature,
          path,
        });
        if (cancelled || content?.kind !== "text" || !diffLines) return;
        const lines = workingCopyLines(content.text);
        if (matchesWorkingCopy(diffLines, lines)) {
          setCopy({ key: copyKey, diff: diffContent, lines });
        }
      } catch {
        // Nothing to report: the folds stay counts, as they were.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [copyWanted, project, feature, path, diffContent]);
  const copyLines =
    copy && copy.key === copyKey && copy.diff === diffContent
      ? copy.lines
      : null;
  const gaps = useMemo(
    () => (diffLines ? diffGaps(diffLines, copyLines?.length ?? null) : []),
    [diffLines, copyLines],
  );
  // How far each fold has been opened, by gap, for the open file. Kept
  // across a reload of the same file (the agent saving it), so reading
  // around a change doesn't snap shut; `foldParts` clamps a gap that shrank.
  const [reveals, setReveals] = useState<{
    path: string;
    byGap: ReadonlyMap<number, Reveal>;
  }>({ path: "", byGap: NO_REVEALS });
  const revealsHere = reveals.path === path ? reveals.byGap : NO_REVEALS;
  function openFold(gap: Gap, step: RevealStep) {
    setReveals((r) => {
      const byGap = new Map(r.path === path ? r.byGap : NO_REVEALS);
      byGap.set(
        gap.id,
        revealMore(gap, byGap.get(gap.id) ?? NOTHING_REVEALED, step),
      );
      return { path, byGap };
    });
  }

  // Past MAX_HIGHLIGHT_LINES colours are off unless asked for; reset per file.
  const [forceHighlight, setForceHighlight] = useState<string | null>(null);
  const largeDiff =
    diffLines !== null && diffLines.length > MAX_HIGHLIGHT_LINES;

  const rows = useMemo<Row[] | null>(() => {
    if (diffLines === null) return null;
    const lines = diffLines;
    const highlight = !largeDiff || forceHighlight === path;
    // Which part of each changed line changed, against the line it replaced:
    // a run of deletions followed by as many additions is read as the same
    // lines rewritten, pairwise. Keyed by index into `lines`.
    const spans = new Map<number, { from: number; to: number }>();
    for (let i = 0; i < lines.length; ) {
      if (lines[i].kind !== "del") {
        i++;
        continue;
      }
      const delStart = i;
      while (i < lines.length && lines[i].kind === "del") i++;
      const addStart = i;
      while (i < lines.length && lines[i].kind === "add") i++;
      // Pair each deleted line with the next added line that's similar
      // enough to be the same line rewritten (`changedSpan` says so), in
      // order. A line inserted or dropped mid-block then doesn't shift every
      // pair after it onto the wrong partner.
      let next = addStart;
      for (let d = delStart; d < addStart; d++) {
        const before = lines[d].text.slice(1);
        for (let a = next; a < i; a++) {
          const span = changedSpan(before, lines[a].text.slice(1));
          if (!span) continue;
          spans.set(d, { from: span.prefix, to: span.beforeEnd });
          spans.set(a, { from: span.prefix, to: span.afterEnd });
          next = a + 1;
          break;
        }
      }
    }
    // Highlight the whole line once and mark the changed span inside the
    // result: highlighting the pieces separately would tear a token (a
    // string, an identifier) that straddles the span's edge.
    const codeHtml = (code: string, span?: { from: number; to: number }) => {
      const html = highlightCode(code, language);
      return span
        ? wrapTextRange(
            html,
            span.from,
            span.to,
            '<span class="diff-word">',
            "</span>",
          )
        : html;
    };

    const out: Row[] = [];
    // A gap's fold, with whatever of it has been let out above and below.
    // "Changed lines only" hides context, so there its folds stay counts.
    const gapById = new Map(gaps.map((g) => [g.id, g]));
    // A copy read once still has to be the file the diff shows right now:
    // an agent saving the file mid-read makes the two disagree, and then the
    // folds stay counts rather than let out lines of another version.
    const usableCopy =
      copyLines !== null &&
      diffLines !== null &&
      matchesWorkingCopy(diffLines, copyLines)
        ? copyLines
        : null;
    const canOpen = usableCopy !== null && !hideUnchanged;
    const shownRow = (l: RevealedLine): Row => {
      const base: Row = {
        kind: "plain",
        cls: "ctx",
        text: ` ${l.text}`,
        prefix: "",
        html: "",
        oldNo: l.oldNo,
        newNo: l.newNo,
        shown: true,
      };
      return highlight
        ? { ...base, kind: "code", prefix: " ", html: codeHtml(l.text) }
        : base;
    };
    const pushGap = (gap: Gap | undefined) => {
      if (!gap) return;
      const parts =
        canOpen && usableCopy
          ? foldParts(
              gap,
              revealsHere.get(gap.id) ?? NOTHING_REVEALED,
              usableCopy,
            )
          : { top: [], hidden: gap.length, bottom: [] };
      for (const l of parts.top) out.push(shownRow(l));
      if (parts.hidden > 0) {
        out.push({
          kind: "plain",
          cls: "meta",
          text: "",
          prefix: "",
          html: "",
          fold: { gap, hidden: parts.hidden, open: canOpen },
        });
      }
      for (const l of parts.bottom) out.push(shownRow(l));
    };
    // Old/new counters from each hunk header: context lines take both,
    // additions only the new side, deletions only the old.
    let oldNo = 0;
    let newNo = 0;
    let hunkIndex = 0;
    lines.forEach((l, i) => {
      if (hideUnchanged && l.kind === "ctx") {
        // Still counted, so the numbers on the lines shown stay right.
        oldNo++;
        newNo++;
        return;
      }
      const row: Row = {
        kind: "plain",
        cls: l.kind,
        text: l.text || " ",
        prefix: "",
        html: "",
      };
      if (l.kind === "hunk") {
        const header = parseHunkHeader(l.text);
        if (header) {
          hunkIndex++;
          // The unchanged lines above this change (see `diffGaps`).
          pushGap(gapById.get(hunkIndex));
          oldNo = header.oldStart;
          newNo = header.newStart;
          row.hunk = { index: hunkIndex, header };
          out.push(row);
        }
        // An `@@` line that doesn't parse isn't a change git would write;
        // drop it rather than number a band nothing can jump to.
        return;
      }
      if (l.kind === "meta") {
        out.push(row);
        return;
      }
      if (l.kind === "del") row.oldNo = oldNo++;
      else if (l.kind === "add") row.newNo = newNo++;
      else {
        row.oldNo = oldNo++;
        row.newNo = newNo++;
      }
      if (!highlight) {
        out.push(row);
        return;
      }
      out.push({
        ...row,
        kind: "code",
        prefix: l.text[0] ?? " ",
        html: codeHtml(l.text.slice(1), spans.get(i)),
      });
    });
    // And the ones after the last change, when the file's length is known.
    pushGap(gapById.get(hunkIndex + 1));
    return out;
  }, [
    diffLines,
    hideUnchanged,
    language,
    largeDiff,
    forceHighlight,
    path,
    gaps,
    copyLines,
    revealsHere,
  ]);
  // ----- Split view -----
  // Chosen once for every file (a setting), and drawn only where two columns
  // of code fit: below `SPLIT_MIN_WIDTH` the pane shows unified and the
  // Split button says why. Starts as fitting, so a test (with no layout) and
  // the first frame before the observer reports both draw what was chosen.
  const splitChosen = useStore((s) => s.settings.diff_split);
  const [paneWidth, setPaneWidth] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width) setPaneWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const splitFits = paneWidth >= SPLIT_MIN_WIDTH;
  const split = splitChosen && splitFits;

  // Counted from the rows themselves, so it agrees with the `data-hunk`
  // bands `jumpHunk` looks for.
  const hunkCount = useMemo(
    () => (rows ?? []).filter((r) => r.hunk).length,
    [rows],
  );
  // Whether the body draws diff lines (not a preview, an error, a binary
  // file or an empty diff): the line tools only make sense then.
  const showsLines =
    !preview &&
    !diffError &&
    diffContent !== null &&
    !!diffContent.trim() &&
    summary?.status !== "binary";

  // ----- Change navigation -----
  // "Change 2 of 5" follows the scroll position: the last hunk whose band
  // has reached the top of the body. `n`/`p` and the header arrows move to
  // the next/previous band from there.
  const [currentHunk, setCurrentHunk] = useState(1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new diff, or showing or hiding unchanged lines, starts back at the first change; turning colours on doesn't.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || hunkCount === 0) return;
    let frame = 0;
    function onScroll() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (body) setCurrentHunk(hunkAtTop(body, hunkCount));
      });
    }
    setCurrentHunk(1);
    body.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      body.removeEventListener("scroll", onScroll);
    };
  }, [hunkCount, diffContent, hideUnchanged]);

  function jumpHunk(delta: -1 | 1) {
    const body = bodyRef.current;
    if (hunkCount === 0 || !body) return;
    // Read where the body is now rather than `currentHunk`, which trails a
    // scroll by a frame: a click right after scrolling (or a quick double
    // click) moves from where you are, not from where you were.
    const from = hunkAtTop(body, hunkCount);
    const target = Math.min(hunkCount, Math.max(1, from + delta));
    bodyRef.current
      ?.querySelector(`[data-hunk="${target}"]`)
      ?.scrollIntoView({ block: "start" });
    setCurrentHunk(target);
  }

  // `j`/`k` step through this file's comments — the buttons live behind the
  // badge; the keys are the fast path. The arrow keys are deliberately left
  // to the diff body's own scrolling: binding ↓/↑ to jumps stole normal
  // scrolling from every file that has a comment. File-to-file navigation is
  // clicking a row in the Changes list, so nothing is bound to that.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const st = useStore.getState();
      if (st.activeTab !== "file") return;
      // A modal over the File tab owns the keyboard, focused input or not
      // (the same guard the global Ctrl+Tab uses).
      if (st.paletteOpen || st.settingsOpen || st.shortcutsOpen) return;
      if (isEditableTarget(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "j") jumpTo(1);
      else if (e.key === "k") jumpTo(-1);
      // n/p only claim the key when there's more than one change to move
      // between.
      else if (e.key === "n" && showsLines && hunkCount > 1) jumpHunk(1);
      else if (e.key === "p" && showsLines && hunkCount > 1) jumpHunk(-1);
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  /** `path:line` for a clicked diff row — the new-side number where the line
   * lives now, the old-side one for a pure deletion. Meta and hunk rows copy
   * nothing (their gutter is disabled). */
  async function copyLineRef(row: Row) {
    const line = row.newNo ?? row.oldNo;
    if (line === undefined) return;
    const ref = `${path}:${line}`;
    try {
      await writeText(ref);
    } catch (err) {
      showError({ title: `Couldn't copy ${ref}`, output: err });
    }
  }

  // ----- Find in file (DEV-83) -----
  // The bar's state lives here rather than in `FindBar` because this view is
  // what knows which rendered lines matched and can scroll them into view.
  // Only meaningful when the body actually draws lines: an image, or markdown
  // still in Preview, has none (`previewShowsText`), so Cmd/Ctrl+F falls
  // through to the webview's own find there (see the key handler below).
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  // Wraps whichever body is drawn, so `stepFind` can scroll the active match
  // in either the diff `<pre>` or the preview's `<pre>` — `bodyRef` alone only
  // covers the diff.
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  // Whether the body has searchable text lines. Both the key handler and
  // `findLines` read this, so they agree with what `FilePreview` renders.
  const searchable = preview
    ? previewShowsText(path, showSource, fileContent?.kind)
    : true;
  // Searchable lines in visual order, one entry per rendered row (diff) or
  // source line (preview), keyed the same way the render sites key their
  // `data-find-line`.
  const findLines = useMemo<string[]>(() => {
    if (!searchable) return [];
    if (preview) {
      if (fileContent?.kind !== "text") return [];
      return fileContent.text.split("\n");
    }
    return (rows ?? []).map((row) => row.text);
  }, [searchable, preview, fileContent, rows]);
  // Indices (into `findLines`) of every line containing the query, in file
  // order. Recomputed as the query narrows; `activeHit` clamps a stale index
  // below so it can't point past the new list.
  const findHits = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    const hits: number[] = [];
    findLines.forEach((line, i) => {
      if (line.toLowerCase().includes(q)) hits.push(i);
    });
    return hits;
  }, [findLines, findQuery]);
  const activeHit =
    findHits.length === 0 ? -1 : Math.min(findIndex, findHits.length - 1);
  // The line index of the active match, so its row can be scrolled to and
  // marked "current" rather than merely highlighted.
  const activeLine = activeHit === -1 ? -1 : findHits[activeHit];

  // Flipping a `.md`/`.svg` from Source back to Preview removes the line list
  // the bar was searching, so close it rather than leave a counter over a
  // rendered body it can't mark. (Same reason Cmd+F doesn't open there.)
  useEffect(() => {
    if (!searchable) {
      setFindOpen(false);
      setFindQuery("");
      setFindIndex(0);
    }
  }, [searchable]);

  function stepFind(delta: -1 | 1) {
    if (findHits.length === 0) return;
    const next =
      (Math.min(findIndex, findHits.length - 1) + delta + findHits.length) %
      findHits.length;
    setFindIndex(next);
    const lineIdx = findHits[next];
    requestAnimationFrame(() => {
      scrollerRef.current
        ?.querySelector(`[data-find-line="${lineIdx}"]`)
        ?.scrollIntoView({ block: "center" });
    });
  }

  // Cmd/Ctrl+F opens the bar. Bound here rather than in `useGlobalShortcuts`
  // because it must only fire on the File tab — the terminal owns Ctrl+F
  // everywhere else — and `FileViewer` is mounted (hidden) even when another
  // tab is active, so the `activeTab` check matters.
  useEffect(() => {
    function onFindKey(e: KeyboardEvent) {
      const st = useStore.getState();
      if (st.activeTab !== "file") return;
      // A modal over the File tab owns the keyboard (same guard as the
      // diff's j/k/n/p below).
      if (st.paletteOpen || st.settingsOpen || st.shortcutsOpen) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "f") return;
      // A body with no searchable lines (an image, rendered markdown) leaves
      // the key to the webview's own find.
      if (!searchable) return;
      e.preventDefault();
      // Open seeded with a one-line selection, the way editors do — the bar
      // focuses and selects the input, so typing replaces it either way.
      const seed = selectionQuery();
      if (seed) {
        setFindQuery(seed);
        setFindIndex(0);
      }
      setFindOpen(true);
    }
    window.addEventListener("keydown", onFindKey);
    return () => window.removeEventListener("keydown", onFindKey);
  }, [searchable]);

  /** `text` split into plain/marked segments for the current query, or `null`
   * when it has no match — so a caller can fall back to its normal
   * (syntax-highlighted) rendering. A matched line loses its highlighting and
   * renders plain-with-`<mark>`s: injecting marks into highlight.js's own
   * escaped HTML would need re-parsing it, and correctness beats color on the
   * handful of lines you're actively searching. */
  function marked(text: string): React.ReactNode[] | null {
    if (!findQuery.trim()) return null;
    const segs = splitByMatches(text, findQuery);
    if (!segs.some((s) => s.match)) return null;
    return segs.map((s, i) =>
      s.match ? (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional segments, replaced wholesale on every query change.
        <mark key={i} className="find-hit">
          {s.text}
        </mark>
      ) : (
        // biome-ignore lint/suspicious/noArrayIndexKey: see above.
        <span key={i}>{s.text}</span>
      ),
    );
  }

  /** A row drawn across the whole body, in either layout: a fold or a
   * change's band. `null` for a line of code. */
  function bandRow(row: Row, i: number): React.ReactNode {
    if (row.fold) {
      const { gap } = row.fold;
      return (
        <FoldRow
          key={i}
          fold={row.fold}
          onOpen={(step) => openFold(gap, step)}
        />
      );
    }
    if (row.hunk) {
      const { header, index } = row.hunk;
      // The new side's range, or the old side's for a deletion.
      const [start, len] =
        header.newLen > 0
          ? [header.newStart, header.newLen]
          : [header.oldStart, header.oldLen];
      return (
        <span
          key={i}
          className={clsx(
            "diff-hunk",
            index === currentHunk && hunkCount > 1 && "current",
          )}
          data-hunk={index}
          data-find-line={i}
        >
          <span className="diff-hunk-range">
            {len <= 1 ? `Line ${start}` : `Lines ${start}–${start + len - 1}`}
          </span>
          {header.section && (
            <span className="diff-hunk-section">{header.section}</span>
          )}
          {hunkCount > 1 && (
            <span className="diff-hunk-pos">
              Change {index} of {hunkCount}
            </span>
          )}
        </span>
      );
    }
    return null;
  }

  /** A line's code, after its gutter and sign. A row that matches the find
   * query renders plain with `<mark>`s; every other row keeps its syntax
   * highlighting. */
  function lineText(row: Row): React.ReactNode {
    const text = row.cls === "meta" ? row.text : row.text.slice(1);
    if (marked(row.text)) return marked(text);
    if (row.kind === "plain") return text;
    return (
      <span
        // biome-ignore lint/security/noDangerouslySetInnerHtml: hljs output is fully HTML-escaped (see highlight.ts), and the only markup added is a fixed `diff-word` span.
        dangerouslySetInnerHTML={{ __html: row.html }}
      />
    );
  }

  /** The review comments drawn under a line. */
  function inlineFindings(row: Row | null): React.ReactNode[] {
    const line = row ? (row.newNo ?? row.oldNo) : undefined;
    if (!row || row.cls === "hunk" || line === undefined) return [];
    return (findingsByLine.get(line) ?? []).map(({ finding, id }) => (
      <FindingRow
        key={id}
        id={id}
        finding={finding}
        wt={wt}
        flash={flashId === id}
        onDismiss={() => wt && dismissReviewFinding(wt, id)}
      />
    ));
  }

  function sign(row: Row): string {
    return row.cls === "add" ? "+" : row.cls === "del" ? "−" : " ";
  }

  // Rows are keyed by index: the list is rebuilt wholesale on every new diff
  // (or fold opened), never reordered.
  function unifiedRow(row: Row, i: number): React.ReactNode {
    const band = bandRow(row, i);
    if (band) return band;
    return (
      <span
        key={i}
        className={clsx("diff-row", i === activeLine && "find-current")}
        data-find-line={i}
      >
        <span className={clsx("diff-line", row.cls, row.shown && "shown")}>
          <DiffGutter row={row} path={path} onCopy={copyLineRef} />
          {row.cls !== "meta" && (
            <span className="diff-sign" aria-hidden>
              {sign(row)}
            </span>
          )}
          {lineText(row)}
        </span>
        {inlineFindings(row)}
      </span>
    );
  }

  /** One side of a split line: the base's number on the left, the
   * worktree's on the right. The number a reference would use (the
   * worktree's, or the base's for a deletion) copies `path:line`, as in the
   * unified gutter. An empty side is hatched. */
  function splitCell(
    row: Row | null,
    i: number | null,
    side: "old" | "new",
  ): React.ReactNode {
    if (!row || i === null) {
      return <span className="diff-line pad" aria-hidden />;
    }
    const no = side === "old" ? row.oldNo : row.newNo;
    // As in the unified gutter: an addition or context line copies its
    // worktree number, a deletion its base number; a deletion has no
    // worktree number, and the base's slot on an addition copies nothing.
    const copyable = row.cls === "del" ? side === "old" : side === "new";
    return (
      <span
        className={clsx(
          "diff-line",
          row.cls,
          row.shown && "shown",
          i === activeLine && "find-current",
        )}
        data-find-line={i}
      >
        {copyable && no !== undefined ? (
          <button
            type="button"
            className="diff-lineno"
            aria-label={`Copy ${path}:${no}`}
            onClick={() => void copyLineRef(row)}
          >
            {no}
          </button>
        ) : (
          <span className="diff-lineno old" aria-hidden>
            {no ?? ""}
          </span>
        )}
        <span className="diff-sign" aria-hidden>
          {sign(row)}
        </span>
        <span className="diff-code">{lineText(row)}</span>
      </span>
    );
  }

  /** The rows in two columns (see `pairForSplit`). Bands, folds and git's
   * notes span both; a context line sits on both sides; a deletion sits
   * beside the addition that follows it. A line's comments run under the
   * pair, across both columns. */
  function splitBody(): React.ReactNode[] {
    const all = rows ?? [];
    const roles = all.map((r) =>
      r.fold || r.hunk || r.cls === "meta" ? ("span" as const) : splitRole(r),
    );
    return pairForSplit(roles).map((pair) => {
      if ("span" in pair) return unifiedRow(all[pair.span], pair.span);
      const left = pair.left === null ? null : all[pair.left];
      const right = pair.right === null ? null : all[pair.right];
      const comments =
        left === right
          ? inlineFindings(left)
          : [...inlineFindings(left), ...inlineFindings(right)];
      return (
        <span
          key={`${pair.left}:${pair.right}`}
          className={clsx(
            "diff-row",
            (pair.left === activeLine || pair.right === activeLine) &&
              "find-current",
          )}
        >
          <span className="diff-split">
            {splitCell(left, pair.left, "old")}
            {splitCell(right, pair.right, "new")}
          </span>
          {comments}
        </span>
      );
    });
  }

  return (
    <div
      ref={scrollerRef}
      className="file-viewer relative flex flex-1 flex-col min-h-0"
    >
      <div className="diff-head flex items-center gap-3 border-b border-border bg-surface py-2 pr-2 pl-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="diff-path m-0 flex min-w-0 items-baseline font-mono text-sub whitespace-nowrap">
            {dir && <span className="min-w-0 truncate text-muted">{dir}</span>}
            <span className="shrink-0 font-semibold text-text">{name}</span>
          </p>
          {!preview && summary && summary.status !== "binary" && (
            <p className="m-0 flex items-baseline gap-2 text-label text-muted">
              <span>{STATUS_LABEL[summary.status]}</span>
              {summary.added > 0 && (
                <span className="text-success">+{summary.added}</span>
              )}
              {summary.removed > 0 && (
                <span className="text-danger">−{summary.removed}</span>
              )}
            </p>
          )}
        </div>
        <div className="diff-tools flex shrink-0 items-center gap-1">
          <FileCommentCount count={shownFindingCount} />
          {previewHasFindings ? (
            <Tooltip label="Show the diff with review comments">
              <Button
                variant="ghost"
                className="px-2 py-1 text-label"
                aria-label="Show diff with review comments"
                onClick={() => wt && openDiff(wt, path)}
              >
                Show diff
              </Button>
            </Tooltip>
          ) : (
            shownFindingCount > 0 && (
              <>
                <Tooltip label="Previous comment (k)">
                  <Button
                    variant="ghost"
                    square
                    aria-label="Previous comment"
                    onClick={() => jumpTo(-1)}
                  >
                    <ArrowUp size={13} />
                  </Button>
                </Tooltip>
                <Tooltip label="Next comment (j)">
                  <Button
                    variant="ghost"
                    square
                    aria-label="Next comment"
                    onClick={() => jumpTo(1)}
                  >
                    <ArrowDown size={13} />
                  </Button>
                </Tooltip>
              </>
            )
          )}
          {showsLines && hunkCount > 1 && (
            <>
              {shownFindingCount > 0 && <Separator />}
              <Tooltip label="Previous change (p)">
                <Button
                  variant="ghost"
                  square
                  aria-label="Previous change"
                  disabled={currentHunk <= 1}
                  onClick={() => jumpHunk(-1)}
                >
                  <ChevronUp size={14} />
                </Button>
              </Tooltip>
              <span
                className="min-w-[6.5em] text-center text-label text-muted tabular-nums"
                aria-live="polite"
              >
                Change {currentHunk} of {hunkCount}
              </span>
              <Tooltip label="Next change (n)">
                <Button
                  variant="ghost"
                  square
                  aria-label="Next change"
                  disabled={currentHunk >= hunkCount}
                  onClick={() => jumpHunk(1)}
                >
                  <ChevronDown size={14} />
                </Button>
              </Tooltip>
            </>
          )}
          {showsLines && (
            <>
              {(shownFindingCount > 0 || hunkCount > 1) && <Separator />}
              {summary?.status === "added" && wt && (
                <Button
                  variant="ghost"
                  className="px-2 py-1 text-label"
                  onClick={() => void openFile(wt, path, "preview")}
                >
                  Show as file
                </Button>
              )}
              <Button
                variant="ghost"
                className="gap-1.5 px-2 py-1 text-label"
                active={hideUnchanged}
                aria-pressed={hideUnchanged}
                onClick={() => setHideUnchanged((v) => !v)}
              >
                <FoldVertical size={14} />
                Changed lines only
              </Button>
              <LayoutToggle
                split={split}
                fits={splitFits}
                onChange={(next) => toggleSetting("diff_split", next)}
              />
            </>
          )}
          {preview && renderKind !== null && fileContent?.kind === "text" && (
            <ViewToggle
              source={showSource}
              onChange={(source) => setSourceFor(source ? path : null)}
            />
          )}
          {(showsLines || preview || shownFindingCount > 0) && <Separator />}
          <Tooltip
            label={`Text size (${shortcutLabel("+")} / ${shortcutLabel("−")})`}
          >
            <span className="flex items-center">
              <Button
                variant="ghost"
                square
                aria-label="Smaller text"
                onClick={() => zoomDiffFont(-1)}
              >
                <Minus size={13} />
              </Button>
              <span className="min-w-[2ch] text-center font-mono text-label text-muted tabular-nums">
                {diffFontSize}
              </span>
              <Button
                variant="ghost"
                square
                aria-label="Larger text"
                onClick={() => zoomDiffFont(1)}
              >
                <Plus size={13} />
              </Button>
            </span>
          </Tooltip>
        </div>
      </div>
      {findOpen && (
        <FindBar
          query={findQuery}
          count={findHits.length}
          index={activeHit}
          onQueryChange={(q) => {
            setFindQuery(q);
            // A fresh query starts at the first match rather than wherever
            // the previous one happened to be.
            setFindIndex(0);
          }}
          onStep={stepFind}
          // Closing drops the query too, so the next Cmd+F starts clean and
          // the body isn't left permanently marked up after the bar is gone.
          onClose={() => {
            setFindOpen(false);
            setFindQuery("");
            setFindIndex(0);
          }}
        />
      )}
      {preview ? (
        // Keyed by path so switching files starts from a clean load rather
        // than briefly showing the previous file's body under the new name.
        <FilePreview
          key={path}
          showSource={showSource}
          findQuery={findQuery}
          activeFindLine={activeLine}
        />
      ) : (
        <pre
          ref={bodyRef}
          className="diff-body flex-1 m-0 overflow-auto py-2 font-mono leading-[1.5]"
          style={{ fontSize: diffFontSize }}
        >
          {diffError ? (
            <DiffState
              Icon={CircleX}
              title="Couldn't load the diff"
              action={
                wt && (
                  <Button onClick={() => void openDiff(wt, path)}>
                    Try again
                  </Button>
                )
              }
            >
              {diffError}
            </DiffState>
          ) : diffContent === null ? (
            <span className="diff-loading">Loading…</span>
          ) : summary?.status === "binary" ? (
            <DiffState
              Icon={FileImage}
              title="Binary file changed"
              action={
                wt && (
                  <Button onClick={() => void openFile(wt, path, "preview")}>
                    Open file
                  </Button>
                )
              }
            >
              Git can't show what changed inside it. Open it to see the current
              version.
            </DiffState>
          ) : !diffContent.trim() ? (
            <DiffState Icon={Check} title="No changes left">
              This file matches its base again. It drops off the Changes list on
              the next refresh.
            </DiffState>
          ) : rows && rows.length === 0 ? (
            <span className="diff-loading">No changed lines to show.</span>
          ) : (
            <>
              {largeDiff && forceHighlight !== path && (
                <span className="diff-large">
                  <Zap size={14} aria-hidden />
                  <span>
                    Large diff: {diffLines?.length.toLocaleString()} lines.
                    Syntax colours are off to keep scrolling smooth.
                  </span>
                  <Button
                    variant="ghost"
                    className="ml-auto px-2 py-0.5 text-label"
                    onClick={() => setForceHighlight(path)}
                  >
                    Turn colours on
                  </Button>
                </span>
              )}
              {/* File-level findings (no line) and findings on a line the
                  diff doesn't render lead, so they're never silently lost. */}
              {(() => {
                const shown = new Set<number>();
                for (const row of rows ?? []) {
                  const n = row.newNo ?? row.oldNo;
                  if (n !== undefined && findingsByLine.has(n)) shown.add(n);
                }
                const orphans: Identified[] = [];
                for (const [line, bucket] of findingsByLine) {
                  if (line === 0 || !shown.has(line)) orphans.push(...bucket);
                }
                // Deterministic order: file-level first, then by line, and
                // within a line by severity (blocking before should-fix before
                // question) — never alphabetically, which could bury a
                // blocking note under a `[note]` one.
                const rank = (s: string) =>
                  s === "blocking" ? 0 : s === "should-fix" ? 1 : 2;
                orphans.sort(
                  (a, b) =>
                    (a.finding.line === b.finding.line
                      ? 0
                      : a.finding.line > b.finding.line
                        ? 1
                        : -1) ||
                    rank(a.finding.severity) - rank(b.finding.severity),
                );
                if (orphans.length === 0) return null;
                return (
                  <span className="diff-findings-orphans">
                    {orphans.map(({ finding, id }) => (
                      <FindingRow
                        key={id}
                        id={id}
                        finding={finding}
                        wt={wt}
                        flash={flashId === id}
                        onDismiss={() => wt && dismissReviewFinding(wt, id)}
                      />
                    ))}
                  </span>
                );
              })()}
              {split ? splitBody() : rows?.map(unifiedRow)}
            </>
          )}
        </pre>
      )}
    </div>
  );
}

/** The two line-number columns for one diff row: old on the left, new on
 * the right, each blank where the line doesn't exist on that side. The
 * number a reference would use (new, or old for a deletion) is a button that
 * copies `path:line`. */
function DiffGutter({
  row,
  path,
  onCopy,
}: {
  row: Row;
  path: string;
  onCopy: (row: Row) => void;
}) {
  const line = row.newNo ?? row.oldNo;
  const copy = (
    <button
      type="button"
      className="diff-lineno"
      title={line === undefined ? undefined : `Copy ${path}:${line}`}
      aria-label={line === undefined ? undefined : `Copy ${path}:${line}`}
      disabled={line === undefined}
      onClick={() => onCopy(row)}
    >
      {line ?? ""}
    </button>
  );
  const old = (
    <span className="diff-lineno old" aria-hidden>
      {row.cls === "del" ? "" : (row.oldNo ?? "")}
    </span>
  );
  // A deletion's copyable number is its old one, so it takes the left slot.
  return row.cls === "del" ? (
    <>
      {copy}
      <span className="diff-lineno old" aria-hidden />
    </>
  ) : (
    <>
      {old}
      {copy}
    </>
  );
}

/** The change whose band has reached the top of `body`, counting from 1. A
 * last change shorter than the view can't scroll its band to the top, so once
 * the body is scrolled to its end, the last change is the current one. */
function hunkAtTop(body: HTMLElement, hunkCount: number): number {
  const top = body.getBoundingClientRect().top;
  let current = 1;
  for (const el of body.querySelectorAll<HTMLElement>("[data-hunk]")) {
    if (el.getBoundingClientRect().top - top <= 8) {
      current = Number(el.dataset.hunk);
    }
  }
  const scrollable = body.scrollHeight > body.clientHeight + 2;
  if (
    scrollable &&
    body.scrollTop + body.clientHeight >= body.scrollHeight - 2
  ) {
    current = hunkCount;
  }
  return current;
}

/** What the body shows instead of a diff: binary, no changes, an error. */
function DiffState({
  Icon,
  title,
  action,
  children,
}: {
  Icon: typeof Check;
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <span className="diff-state">
      <Icon size={18} className="mt-0.5 shrink-0 text-muted" aria-hidden />
      <span className="flex min-w-0 flex-col gap-1">
        <span className="font-semibold text-text">{title}</span>
        <span className="text-muted">{children}</span>
        {action && <span className="mt-2 flex">{action}</span>}
      </span>
    </span>
  );
}

function Separator() {
  return <span className="mx-1 h-4.5 w-px bg-border" aria-hidden />;
}

/** The count of review comments on the open file, beside its tools. */
function FileCommentCount({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="diff-file-comments">
      <MessageSquare size={14} aria-hidden />
      {count} comment{count === 1 ? "" : "s"}
    </span>
  );
}

/** A run of unchanged lines the diff leaves out. When the worktree's copy
 * of the file is at hand it opens: a step at a time from either edge, each
 * step growing toward the change it borders, or all at once. The first
 * fold has no change above it and the last none below, so each offers only
 * the one way. */
function FoldRow({
  fold,
  onOpen,
}: {
  fold: { gap: Gap; hidden: number; open: boolean };
  onOpen: (step: RevealStep) => void;
}) {
  const { gap, hidden, open } = fold;
  const lines = `${hidden.toLocaleString()} ${hidden === 1 ? "line" : "lines"}`;
  const label = gap.end
    ? `${lines} more to the end`
    : `${hidden.toLocaleString()} unchanged ${hidden === 1 ? "line" : "lines"}`;
  return (
    <span className="diff-fold">
      <FoldVertical size={13} aria-hidden />
      <span className="diff-fold-label">{label}</span>
      {open && (
        <span className="diff-fold-actions">
          {hidden <= FOLD_STEP ? (
            <button
              type="button"
              className="diff-fold-btn"
              onClick={() => onOpen("all")}
            >
              <UnfoldVertical size={12} aria-hidden />
              Show {hidden === 1 ? "it" : `all ${hidden}`}
            </button>
          ) : (
            <>
              {!gap.end && (
                <Tooltip
                  label={`Show ${FOLD_STEP} more above the change below`}
                >
                  <button
                    type="button"
                    className="diff-fold-btn"
                    aria-label={`Show ${FOLD_STEP} more lines above the change below`}
                    onClick={() => onOpen("up")}
                  >
                    <ArrowUp size={12} aria-hidden />
                    {FOLD_STEP} more
                  </button>
                </Tooltip>
              )}
              {!gap.first && (
                <Tooltip
                  label={`Show ${FOLD_STEP} more below the change above`}
                >
                  <button
                    type="button"
                    className="diff-fold-btn"
                    aria-label={`Show ${FOLD_STEP} more lines below the change above`}
                    onClick={() => onOpen("down")}
                  >
                    <ArrowDown size={12} aria-hidden />
                    {FOLD_STEP} more
                  </button>
                </Tooltip>
              )}
              <button
                type="button"
                className="diff-fold-btn"
                onClick={() => onOpen("all")}
              >
                <UnfoldVertical size={12} aria-hidden />
                All {hidden.toLocaleString()}
              </button>
            </>
          )}
        </span>
      )}
    </span>
  );
}

/** Unified or Split, beside "Changed lines only". Split is a setting, the
 * same for every file. In a pane too narrow for two columns the diff shows
 * unified whatever was chosen, and the Split button, disabled, says why. */
function LayoutToggle({
  split,
  fits,
  onChange,
}: {
  split: boolean;
  fits: boolean;
  onChange: (split: boolean) => void;
}) {
  const option = (selected: boolean) =>
    clsx(
      "inline-flex items-center gap-1.5 rounded-sm px-2 py-1 text-label font-medium transition-colors duration-150",
      selected
        ? "bg-surface-2 text-text"
        : "text-muted enabled:cursor-pointer enabled:hover:text-text disabled:opacity-50",
    );
  const splitButton = (
    <button
      type="button"
      className={option(split)}
      aria-pressed={split}
      disabled={!fits}
      onClick={() => onChange(true)}
    >
      <Columns2 size={13} aria-hidden />
      Split
    </button>
  );
  return (
    <nav
      className="flex items-center gap-0.5 rounded-md bg-bg p-0.5"
      aria-label="Diff layout"
    >
      <button
        type="button"
        className={option(!split)}
        aria-pressed={!split}
        onClick={() => onChange(false)}
      >
        <Rows2 size={13} aria-hidden />
        Unified
      </button>
      {fits ? (
        splitButton
      ) : (
        <Tooltip label="Too narrow for two columns. Widen the pane to split it.">
          {/* A disabled button gets no pointer events; the span takes the hover. */}
          <span className="inline-flex">{splitButton}</span>
        </Tooltip>
      )}
    </nav>
  );
}
