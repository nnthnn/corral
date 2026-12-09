import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import clsx from "clsx";
import { ChevronDown, ChevronUp, EyeOff } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { canStepFiles, stepDiff } from "../lib/diff";
import { type DiffLineKind, languageForPath, splitDiff } from "../lib/diffView";
import { highlightCode } from "../lib/highlight";
import { showError } from "../lib/toasts";
import { useStore } from "../store";
import { Button } from "./Button";
import { FilePreview, renderKindFor, ViewToggle } from "./FilePreview";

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

/** The center File tab: one tab, two bodies. A file with text changes gets
 * the unified diff; everything else (images, unversioned files, brand-new
 * untracked files) gets the preview — so `j`/`k` walks the Changes list end
 * to end without the tab changing identity. Which body a path gets is decided
 * up front by `openFileView` in `lib/diff.ts`. */
export function FileViewer() {
  const fileTab = useStore((s) => s.fileTab);
  const diffContent = useStore((s) => s.diffContent);
  const diffError = useStore((s) => s.diffError);
  const fileContent = useStore((s) => s.fileContent);
  const changes = useStore((s) => s.changes);
  const diffFontSize = useStore((s) => s.settings.diff_font_size);
  const [hideUnchanged, setHideUnchanged] = useState(false);
  // Which path was flipped to Source, recorded bidirectionally across the
  // toggle in this tab's header (the preview body itself no longer has one).
  // Keyed by path rather than a boolean so opening a different file starts
  // back in Preview with no reset effect to get wrong.
  const [sourceFor, setSourceFor] = useState<string | null>(null);
  const path = fileTab?.path ?? "";
  // SVG and markdown have a rendered and a source view; everything else is
  // one or the other. A source-flipped preview still counts as the preview
  // body — `FilePreview` renders the highlighted text itself.
  const renderKind = renderKindFor(path);
  const showSource = renderKind !== null && sourceFor === path;
  // The ^/v arrows walk the Changes list. A file opened from the Files tree
  // isn't in it, so there's nowhere for them to step — hide them rather than
  // show two dead buttons.
  const steppable = fileTab !== null && canStepFiles(changes, path);
  // A preview body always lands `fileContent` (even an error lands text or a
  // message); a diff body lands `diffContent`. The openers clear the other
  // side's fields first, so exactly one is non-null per open.
  const preview = fileContent !== null;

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

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (useStore.getState().activeTab !== "file") return;
      if (isEditableTarget(e)) return;
      let delta: -1 | 1 | 0 = 0;
      if (e.key === "j" || e.key === "ArrowDown") delta = 1;
      else if (e.key === "k" || e.key === "ArrowUp") delta = -1;
      else return;
      e.preventDefault();
      stepDiff(delta);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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

  return (
    <>
      <div className="diff-head flex items-center gap-1 border-b border-border bg-surface">
        <p className="diff-path flex-1 m-0 py-3 pl-4 pr-2 font-mono text-sub whitespace-nowrap overflow-hidden text-ellipsis">
          {path}
        </p>
        <div className="diff-tools flex items-center gap-1 pr-2">
          {steppable && (
            <>
              <Button
                variant="ghost"
                square
                title="Previous changed file (k / ↑)"
                onClick={() => stepDiff(-1)}
              >
                <ChevronUp size={14} />
              </Button>
              <Button
                variant="ghost"
                square
                title="Next changed file (j / ↓)"
                onClick={() => stepDiff(1)}
              >
                <ChevronDown size={14} />
              </Button>
            </>
          )}
          {!preview && (
            <Button
              variant="ghost"
              square
              active={hideUnchanged}
              aria-pressed={hideUnchanged}
              title={
                hideUnchanged ? "Show unchanged lines" : "Hide unchanged lines"
              }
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
      {preview ? (
        // Keyed by path so switching files starts from a clean load rather
        // than briefly showing the previous file's body under the new name.
        <FilePreview key={path} showSource={showSource} />
      ) : (
        <pre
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
            rows?.map((row, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: whole list is replaced wholesale on every new diff load, never reordered.
              <span key={i} className={clsx("diff-line", row.cls)}>
                <DiffLineNo row={row} path={path} onCopy={copyLineRef} />
                {row.kind === "plain" ? (
                  row.text
                ) : (
                  <>
                    {row.prefix}
                    {/* biome-ignore lint/security/noDangerouslySetInnerHtml: hljs output is fully HTML-escaped (see highlight.ts). */}
                    <span dangerouslySetInnerHTML={{ __html: row.html }} />
                  </>
                )}
              </span>
            ))
          )}
        </pre>
      )}
    </>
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
