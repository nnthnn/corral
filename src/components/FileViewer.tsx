import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import { ArrowDown, ArrowUp, EyeOff, MessageSquare, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { openDiff } from "../lib/diff";
import { type DiffLineKind, languageForPath, splitDiff } from "../lib/diffView";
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
import { wtId } from "../utils";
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

/** A small `💬 N` chip next to the open file's name, so a file with review
 * comments is obvious without scrolling the diff to find them. Muted chip
 * style with the count; nothing renders at zero. */
function FileCommentBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span
      className="diff-file-comments"
      role="img"
      aria-label={`${count} review comment${count === 1 ? "" : "s"} on this file`}
      title={`${count} review comment${count === 1 ? "" : "s"}`}
    >
      <MessageSquare size={13} />
      {count}
    </span>
  );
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
        const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line.text);
        if (m) {
          oldNo = Number(m[1]);
          newNo = Number(m[2]);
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

  const rows = useMemo<Row[] | null>(() => {
    if (diffContent === null) return null;
    const lines = splitDiff(diffContent);
    const visible = hideUnchanged
      ? lines.filter((l) => l.kind !== "ctx")
      : lines;
    const highlight = lines.length <= MAX_HIGHLIGHT_LINES;
    // Old/new counters from each `@@ -a,b +c,d @@` header: context lines take
    // both, additions only the new side, deletions only the old.
    let oldNo = 0;
    let newNo = 0;
    return visible.map((l) => {
      const row: Row = {
        kind: "plain",
        cls: l.kind,
        text: l.text || " ",
        prefix: "",
        html: "",
      };
      if (l.kind === "hunk") {
        const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l.text);
        if (m) {
          oldNo = Number(m[1]);
          newNo = Number(m[2]);
        }
        return row;
      }
      if (l.kind === "meta") return row;
      if (l.kind === "del") row.oldNo = oldNo++;
      else if (l.kind === "add") row.newNo = newNo++;
      else {
        row.oldNo = oldNo++;
        row.newNo = newNo++;
      }
      if (!highlight) return row;
      return {
        ...row,
        kind: "code",
        prefix: l.text[0] ?? " ",
        html: highlightCode(l.text.slice(1), language),
      };
    });
  }, [diffContent, hideUnchanged, language]);

  // `j`/`k` step through this file's comments — the buttons live behind the
  // badge; the keys are the fast path. The arrow keys are deliberately left
  // to the diff body's own scrolling: binding ↓/↑ to jumps stole normal
  // scrolling from every file that has a comment. File-to-file navigation is
  // clicking a row in the Changes list, so nothing is bound to that.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (useStore.getState().activeTab !== "file") return;
      if (isEditableTarget(e)) return;
      if (e.key === "j") jumpTo(1);
      else if (e.key === "k") jumpTo(-1);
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
      showError(`Wouldn't copy ${ref}: ${err}`);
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
      if (useStore.getState().activeTab !== "file") return;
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
      <div className="diff-head flex items-center gap-1 border-b border-border bg-surface">
        <p className="diff-path flex-1 m-0 py-3 pl-4 pr-2 font-mono text-sub whitespace-nowrap overflow-hidden text-ellipsis">
          {path}
        </p>
        <FileCommentBadge count={shownFindingCount} />
        {previewHasFindings ? (
          <Tooltip label="Show the diff with review comments">
            <Button
              variant="ghost"
              className="mr-1 px-2 py-1 text-label"
              aria-label="Show diff with review comments"
              onClick={() => wt && openDiff(wt, path)}
            >
              Show diff
            </Button>
          </Tooltip>
        ) : (
          shownFindingCount > 0 && (
            <>
              <Tooltip label="Previous comment">
                <Button
                  variant="ghost"
                  square
                  aria-label="Previous comment"
                  onClick={() => jumpTo(-1)}
                >
                  <ArrowUp size={13} />
                </Button>
              </Tooltip>
              <Tooltip label="Next comment">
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
        <div className="diff-tools flex items-center gap-1 pr-2">
          {!preview && (
            <Button
              variant="ghost"
              square
              active={hideUnchanged}
              aria-pressed={hideUnchanged}
              aria-label="Toggle unchanged lines"
              onClick={() => setHideUnchanged((v) => !v)}
            >
              <EyeOff size={14} />
            </Button>
          )}
          {preview && renderKind !== null && fileContent?.kind === "text" && (
            <ViewToggle
              source={showSource}
              onChange={(source) => setSourceFor(source ? path : null)}
            />
          )}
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
            <span className="diff-line err">{diffError}</span>
          ) : diffContent === null ? (
            <span className="diff-loading">Loading…</span>
          ) : !diffContent.trim() ? (
            <span className="diff-loading">
              No textual diff (binary or unchanged).
            </span>
          ) : rows && rows.length === 0 ? (
            <span className="diff-loading">No changed lines to show.</span>
          ) : (
            <>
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
                      <DiffLineNo row={row} path={path} onCopy={copyLineRef} />
                      {marks ? (
                        <>
                          {row.kind === "code" && row.prefix}
                          {marks}
                        </>
                      ) : row.kind === "plain" ? (
                        row.text
                      ) : (
                        <>
                          {row.prefix}
                          <span
                            // biome-ignore lint/security/noDangerouslySetInnerHtml: hljs output is fully HTML-escaped (see highlight.ts).
                            dangerouslySetInnerHTML={{ __html: row.html }}
                          />
                        </>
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

/** The click-to-copy gutter for one diff row: shows the new-side line number
 * (or the old-side one for a deletion), and copies `path:line` on click. */
function DiffLineNo({
  row,
  path,
  onCopy,
}: {
  row: Row;
  path: string;
  onCopy: (row: Row) => void;
}) {
  const line = row.newNo ?? row.oldNo;
  return (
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
}
