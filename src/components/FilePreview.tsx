import clsx from "clsx";
import { useMemo } from "react";
import { languageForPath } from "../lib/diffView";
import {
  imageDataUrl,
  isMarkdownPath,
  isSvgPath,
  svgDataUrl,
} from "../lib/files";
import { splitByMatches } from "../lib/find";
import { highlightCode } from "../lib/highlight";
import { currentWt, useStore } from "../store";
import styles from "./FilePreview.module.css";
import { MarkdownPreview } from "./MarkdownPreview";

/** Above this many lines, skip highlighting and render plain escaped text —
 * same guard (and rationale) as `FileViewer`'s. A whole file is highlighted
 * in one pass rather than line-by-line, so multi-line constructs (block
 * comments, template strings) tokenize correctly. */
const MAX_HIGHLIGHT_LINES = 3000;

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Text formats that have both a rendered and a source view. Raster images
 * aren't here — they only render. */
export function renderKindFor(path: string): "svg" | "markdown" | null {
  if (isSvgPath(path)) return "svg";
  if (isMarkdownPath(path)) return "markdown";
  return null;
}

/** Whether a preview body renders searchable *text* lines for this file, given
 * the Preview/Source toggle — the same three-way choice `FilePreview` makes,
 * so find-in-file can't count matches in source it isn't drawing.
 *
 * An image (raster or SVG in Preview) and rendered markdown have no line list;
 * a `.md`/`.svg` flipped to Source does, and so does any other text file. A
 * binary/too-large body has none either. `kind` is `fileContent?.kind`. */
export function previewShowsText(
  path: string,
  showSource: boolean,
  kind: string | undefined,
): boolean {
  if (kind !== "text") return false;
  const renderKind = renderKindFor(path);
  // SVG renders as an image, markdown as prose; both only have lines in Source.
  return renderKind === null || showSource;
}

/** Pre-highlighted file HTML, rendered as one `.diff-line` block so newlines
 * and multi-line tokens (block comments, template strings) survive. Split out
 * from the caller so the `dangerouslySetInnerHTML` element stays short enough
 * to keep `FileViewer`'s biome-suppression pattern intact. */
function HighlightedText({ html }: { html: string }) {
  return (
    <span className="diff-line">
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: hljs output is fully HTML-escaped (see highlight.ts). */}
      <span dangerouslySetInnerHTML={{ __html: html }} />
    </span>
  );
}

/** Centered, fit-to-view canvas for a rendered image (raster or SVG), on a
 * subtle checkerboard so transparent PNGs/GIFs/SVGs read as transparent
 * without shouting. */
export function ImageView({ src, alt }: { src: string; alt: string }) {
  return (
    <div className={styles.imageBody}>
      <img className={styles.image} src={src} alt={alt} />
    </div>
  );
}

/** Preview/Source segmented control for a file that has both views (SVG,
 * markdown). */
export function ViewToggle({
  source,
  onChange,
}: {
  source: boolean;
  onChange: (source: boolean) => void;
}) {
  const tabClass = (selected: boolean) =>
    clsx(
      "inline-flex cursor-pointer items-center justify-center rounded-sm px-2 py-1 text-label font-medium transition-colors duration-150",
      selected ? "bg-surface-2 text-text" : "text-muted hover:text-text",
    );

  return (
    <nav
      className="file-view-toggle mr-2 flex items-center gap-0.5 rounded-md bg-bg p-0.5"
      aria-label="Preview or source"
    >
      <button
        type="button"
        className={tabClass(!source)}
        aria-pressed={!source}
        onClick={() => onChange(false)}
      >
        Preview
      </button>
      <button
        type="button"
        className={tabClass(source)}
        aria-pressed={source}
        onClick={() => onChange(true)}
      >
        Source
      </button>
    </nav>
  );
}

/** `showSource` comes from the tab's header (`FileViewer`), which owns the
 * Preview/Source toggle so the file tab has exactly one header bar.
 * `findQuery` is the File tab's find term: source lines containing it render
 * with `<mark>`s (and lose highlighting, like a matched diff row) so a
 * search is visible in the preview body too. */
export function FilePreview({
  showSource,
  findQuery = "",
  activeFindLine = -1,
}: {
  showSource: boolean;
  findQuery?: string;
  /** Index of the find match currently stepped to, so its row reads as the
   * active one (`find-current`) exactly as in the diff body. `-1` for none. */
  activeFindLine?: number;
}) {
  const wt = useStore(currentWt);
  const fileTab = useStore((s) => s.fileTab);
  const fileContent = useStore((s) => s.fileContent);
  const fileError = useStore((s) => s.fileError);
  const fileFontSize = useStore((s) => s.settings.diff_font_size);
  const path = fileTab?.path ?? "";
  const text = fileContent?.kind === "text" ? fileContent.text : null;
  const renderKind = renderKindFor(path);

  // Raster images always render; SVG/markdown render unless flipped to Source.
  const showRasterImage = fileContent?.kind === "image";
  const showSvg = renderKind === "svg" && !showSource;
  const showMarkdown = renderKind === "markdown" && !showSource;
  const showImage = showRasterImage || showSvg;

  // Pre-highlighted HTML for the source body, or `null` to render plain lines
  // (unknown language, or too big to tokenize). `.svg` maps to `xml` and
  // `.md` to `markdown` via `languageForPath`, so both Source views highlight.
  const highlighted = useMemo(() => {
    if (text === null) return null;
    const language = languageForPath(path);
    if (!language) return null;
    if (text.split("\n").length > MAX_HIGHLIGHT_LINES) return null;
    return highlightCode(text, language);
  }, [text, path]);

  // A find query drops the single-block highlighted render (marks can't be
  // injected into hljs's escaped HTML without re-parsing it), so matched
  // lines can be marked. See `FileViewer`'s note on the same trade-off.
  const searching = findQuery.trim() !== "";
  const lineMarks = searching
    ? (text ?? "").split("\n").map((line) => splitByMatches(line, findQuery))
    : null;

  return (
    <div className="file-preview-body flex flex-1 flex-col min-h-0">
      {showImage ? (
        <ImageView
          src={
            fileContent?.kind === "image"
              ? imageDataUrl(fileContent.mime, fileContent.data)
              : fileContent?.kind === "text"
                ? svgDataUrl(fileContent.text)
                : ""
          }
          alt={path}
        />
      ) : showMarkdown ? (
        <MarkdownPreview
          wt={wt}
          path={path}
          text={text ?? ""}
          className={styles.markdownPreview}
        />
      ) : (
        <pre
          className="diff-body flex-1 m-0 overflow-auto py-2 font-mono leading-[1.5]"
          style={{ fontSize: fileFontSize }}
        >
          {fileError ? (
            <span className="diff-line err">{fileError}</span>
          ) : fileContent === null ? (
            <span className="diff-loading">Loading…</span>
          ) : fileContent.kind === "binary" ? (
            <span className="diff-loading">Binary file, not previewed.</span>
          ) : fileContent.kind === "too_large" ? (
            <span className="diff-loading">
              File too large to preview ({formatBytes(fileContent.size)}).
            </span>
          ) : lineMarks !== null ? (
            lineMarks.map((segs, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: whole list is replaced wholesale on every new file load, never reordered.
                key={i}
                className={clsx(
                  "diff-line",
                  i === activeFindLine && "find-current",
                )}
                data-find-line={i}
              >
                {segs.some((s) => s.match)
                  ? segs.map((s, j) =>
                      s.match ? (
                        // biome-ignore lint/suspicious/noArrayIndexKey: positional segments, replaced wholesale on every query change.
                        <mark key={j} className="find-hit">
                          {s.text}
                        </mark>
                      ) : (
                        // biome-ignore lint/suspicious/noArrayIndexKey: see above.
                        <span key={j}>{s.text}</span>
                      ),
                    )
                  : text?.split("\n")[i] || " "}
              </span>
            ))
          ) : highlighted !== null ? (
            <HighlightedText html={highlighted} />
          ) : (
            fileContent.text.split("\n").map((line, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: whole list is replaced wholesale on every new file load, never reordered.
              <span key={i} className="diff-line" data-find-line={i}>
                {line || " "}
              </span>
            ))
          )}
        </pre>
      )}
    </div>
  );
}
