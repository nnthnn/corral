import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  CircleX,
  FileImage,
  FoldVertical,
  MessageSquare,
  Minus,
  Plus,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { openDiff } from "../lib/diff";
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
  /** A fold row: how many unchanged lines the diff leaves out here. */
  fold?: number;
};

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
    let oldNo = 0;
    for (const line of splitDiff(diffContent ?? "")) {
      if (line.kind === "hunk") {
        const header = parseHunkHeader(line.text);
        if (header) {
          oldNo = header.oldStart;
          newNo = header.newStart;
        }
        continue;
      }
      if (line.kind === "meta") continue;
      let lineNo: number;
      if (line.kind === "add") lineNo = newNo++;
      else if (line.kind === "del") lineNo = oldNo++;
      else {
        lineNo = newNo;
        oldNo++;
        newNo++;
      }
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
    // Old/new counters from each hunk header: context lines take both,
    // additions only the new side, deletions only the old.
    let oldNo = 0;
    let newNo = 0;
    // Where the previous hunk ended on the old side, for the fold count.
    let oldEnd = 1;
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
          // A new file's hunk starts at old line 0: nothing was left out.
          const skipped = header.oldStart - oldEnd;
          if (header.oldStart > 0 && skipped > 0) {
            out.push({ ...row, cls: "meta", text: "", fold: skipped });
          }
          oldEnd = header.oldStart + header.oldLen;
          oldNo = header.oldStart;
          newNo = header.newStart;
          hunkIndex++;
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
    return out;
  }, [diffLines, hideUnchanged, language, largeDiff, forceHighlight, path]);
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
              {rows?.map((row, i) => {
                if (row.fold !== undefined) {
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: whole list is replaced wholesale on every new diff load, never reordered.
                    <span key={i} className="diff-fold">
                      <FoldVertical size={13} aria-hidden />
                      {row.fold.toLocaleString()} unchanged line
                      {row.fold === 1 ? "" : "s"}
                    </span>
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
                      // biome-ignore lint/suspicious/noArrayIndexKey: see above.
                      key={i}
                      className={clsx(
                        "diff-hunk",
                        index === currentHunk && hunkCount > 1 && "current",
                      )}
                      data-hunk={index}
                      data-find-line={i}
                    >
                      <span className="diff-hunk-range">
                        {len <= 1
                          ? `Line ${start}`
                          : `Lines ${start}–${start + len - 1}`}
                      </span>
                      {header.section && (
                        <span className="diff-hunk-section">
                          {header.section}
                        </span>
                      )}
                      {hunkCount > 1 && (
                        <span className="diff-hunk-pos">
                          Change {index} of {hunkCount}
                        </span>
                      )}
                    </span>
                  );
                }
                const line = row.newNo ?? row.oldNo;
                const inline =
                  row.cls !== "hunk" && line !== undefined
                    ? findingsByLine.get(line)
                    : undefined;
                // A row that matches the find query renders plain with
                // `<mark>`s; every other row keeps its syntax highlighting.
                // The diff prefix (`+`/`-`/space) is prepended to the marked
                // segments so it sits before the first `<mark>`, exactly as
                // it does in the highlighted path.
                const marks = marked(row.text);
                const sign =
                  row.cls === "add" ? "+" : row.cls === "del" ? "−" : " ";
                return (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: whole list is replaced wholesale on every new diff load, never reordered.
                    key={i}
                    className={clsx(
                      "diff-row",
                      i === activeLine && "find-current",
                    )}
                    data-find-line={i}
                  >
                    <span className={clsx("diff-line", row.cls)}>
                      <DiffGutter row={row} path={path} onCopy={copyLineRef} />
                      {row.cls !== "meta" && (
                        <span className="diff-sign" aria-hidden>
                          {sign}
                        </span>
                      )}
                      {marks ? (
                        marked(
                          row.cls === "meta" ? row.text : row.text.slice(1),
                        )
                      ) : row.kind === "plain" ? (
                        row.cls === "meta" ? (
                          row.text
                        ) : (
                          row.text.slice(1)
                        )
                      ) : (
                        <span
                          // biome-ignore lint/security/noDangerouslySetInnerHtml: hljs output is fully HTML-escaped (see highlight.ts), and the only markup added is a fixed `diff-word` span.
                          dangerouslySetInnerHTML={{ __html: row.html }}
                        />
                      )}
                    </span>
                    {inline?.map(({ finding, id }) => (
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
              })}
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
