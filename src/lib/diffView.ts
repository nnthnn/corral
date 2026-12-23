/** Pure helpers for rendering a unified diff — line classification, splitting,
 * and language detection. Kept free of React and highlight.js so the logic is
 * trivially unit-testable; the highlight.js wiring lives in `highlight.ts`. */

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "ctx";

export interface DiffLine {
  /** Full raw line text, including git's leading `+`/`-`/space prefix. */
  text: string;
  kind: DiffLineKind;
}

/** Classifies one raw unified-diff line. Order matters: `---`/`+++` must be
 * checked before the single `+`/`-` cases, and `@@`/`diff `/`index ` before
 * treating a leading `-` as a deletion. */
export function classifyDiffLine(line: string): DiffLineKind {
  // `\ No newline at end of file` — render muted, not as code.
  if (line.startsWith("\\")) return "meta";
  if (line.startsWith("+++") || line.startsWith("---")) return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("diff ") || line.startsWith("index ")) return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

/** Splits a unified diff into classified lines. git ends its output with a
 * newline; that ends the last line rather than starting an empty one, which
 * would otherwise draw as a blank, numbered context line after the last
 * change (and a line the file doesn't have). */
export function splitDiff(diff: string): DiffLine[] {
  const lines = diff.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((text) => ({ text, kind: classifyDiffLine(text) }));
}

const EXT_LANGUAGE: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  py: "python",
  pyi: "python",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "scss",
  less: "css",
  sass: "scss",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  md: "markdown",
  markdown: "markdown",
  yaml: "yaml",
  yml: "yaml",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  go: "go",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  java: "java",
  rb: "ruby",
  php: "php",
  ini: "ini",
  conf: "ini",
  cfg: "ini",
  toml: "ini",
};

/** A few files identified by name rather than extension. */
const BASENAME_LANGUAGE: Record<string, string> = {
  Dockerfile: "dockerfile",
  Makefile: "makefile",
};

/** Maps a repo-relative path to a highlight.js language name, or `null` when
 * none is known (callers fall back to plain text). */
export function languageForPath(path: string): string | null {
  const slash = path.lastIndexOf("/");
  const basename = slash === -1 ? path : path.slice(slash + 1);
  const known = BASENAME_LANGUAGE[basename];
  if (known) return known;

  const dot = basename.lastIndexOf(".");
  if (dot === -1 || dot === basename.length - 1) return null;
  return EXT_LANGUAGE[basename.slice(dot + 1).toLowerCase()] ?? null;
}

/** A `@@ -a,b +c,d @@ section` header, parsed. A missing length means 1, as
 * in git's own format. `section` is the enclosing function/class line git
 * prints after the second `@@`, or "". */
export interface HunkHeader {
  oldStart: number;
  oldLen: number;
  newStart: number;
  newLen: number;
  section: string;
}

export function parseHunkHeader(text: string): HunkHeader | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(text);
  if (!m) return null;
  return {
    oldStart: Number(m[1]),
    oldLen: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newLen: m[4] === undefined ? 1 : Number(m[4]),
    section: m[5].trim(),
  };
}

/** What happened to the file, read from git's extended header lines. */
export type DiffFileStatus =
  | "added"
  | "deleted"
  | "renamed"
  | "modified"
  | "binary";

export interface DiffSummary {
  status: DiffFileStatus;
  added: number;
  removed: number;
  /** Number of hunks (`@@` sections). */
  hunks: number;
}

/** Status and line counts for one file's diff. Binary wins over the rest: a
 * binary file has no lines to count either way. */
export function summarizeDiff(lines: DiffLine[]): DiffSummary {
  let status: DiffFileStatus = "modified";
  let added = 0;
  let removed = 0;
  let hunks = 0;
  for (const { text, kind } of lines) {
    if (kind === "add") added++;
    else if (kind === "del") removed++;
    else if (kind === "hunk") hunks++;
    else if (kind === "ctx" || kind === "meta") {
      if (text.startsWith("Binary files ") || text === "GIT binary patch") {
        status = "binary";
      } else if (status === "binary") {
        // stays binary
      } else if (text.startsWith("new file mode") || text === "--- /dev/null") {
        status = "added";
      } else if (
        text.startsWith("deleted file mode") ||
        text === "+++ /dev/null"
      ) {
        status = "deleted";
      } else if (text.startsWith("rename from ") && status === "modified") {
        status = "renamed";
      }
    }
  }
  return { status, added, removed, hunks };
}

/** Lines git prints before the first hunk to describe the file (`diff --git`,
 * `index`, `---`/`+++`, mode and rename lines). The viewer's header says all
 * of this in words, so these aren't drawn. `\ No newline at end of file` is
 * not one of them: it belongs to the line above it. */
export function isFileHeaderLine(line: DiffLine): boolean {
  if (line.kind === "meta") return !line.text.startsWith("\\");
  // `classifyDiffLine` reads these as context (no leading `+`/`-`/`@@`).
  return /^(new file mode|deleted file mode|old mode|new mode|similarity index|dissimilarity index|rename from|rename to|copy from|copy to|Binary files )/.test(
    line.text,
  );
}

/** The part of a changed line that actually changed, against the line it
 * replaced: the common prefix and suffix trimmed off both. `null` when the
 * two share too little for a highlight to help (more than `maxChanged` of
 * the longer line differs), so a rewritten line just reads as rewritten. */
export function changedSpan(
  before: string,
  after: string,
  maxChanged = 0.6,
): { prefix: number; beforeEnd: number; afterEnd: number } | null {
  let prefix = 0;
  const limit = Math.min(before.length, after.length);
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  // Never split a surrogate pair (an emoji, say): back a boundary off a
  // high surrogate so the mark covers the whole character.
  const high = (s: string, i: number) => {
    const c = s.charCodeAt(i);
    return c >= 0xd800 && c <= 0xdbff;
  };
  if (prefix > 0 && high(before, prefix - 1)) prefix--;
  while (
    suffix > 0 &&
    (high(before, before.length - suffix - 1) ||
      high(after, after.length - suffix - 1))
  ) {
    suffix--;
  }
  const beforeEnd = before.length - suffix;
  const afterEnd = after.length - suffix;
  if (beforeEnd === prefix && afterEnd === prefix) return null;
  const changed = Math.max(beforeEnd - prefix, afterEnd - prefix);
  if (changed > Math.max(before.length, after.length) * maxChanged) return null;
  return { prefix, beforeEnd, afterEnd };
}

/** Wraps characters `from`..`to` of `html`'s *text* in `open`/`close`, where
 * `html` is highlight.js output: escaped text interleaved with `<span>` tags.
 * Offsets count text characters (an entity like `&amp;` is one), so a range
 * found on the raw line lands on the same characters after highlighting.
 * Where the range crosses a tag, the wrapper is closed before it and opened
 * again after, so the result stays properly nested and the token colours on
 * either side of the boundary are the ones the whole-line highlight gave. */
export function wrapTextRange(
  html: string,
  from: number,
  to: number,
  open: string,
  close: string,
): string {
  if (from >= to) return html;
  let out = "";
  let pos = 0;
  let inside = false;
  let i = 0;
  while (i < html.length) {
    if (html[i] === "<") {
      const end = html.indexOf(">", i);
      const tag = end === -1 ? html.slice(i) : html.slice(i, end + 1);
      if (inside) out += close;
      out += tag;
      if (inside) out += open;
      i += tag.length;
      continue;
    }
    let len = 1;
    if (html[i] === "&") {
      const semi = html.indexOf(";", i);
      if (semi !== -1 && semi - i <= 10) len = semi - i + 1;
    }
    if (pos === from && !inside) {
      out += open;
      inside = true;
    }
    out += html.slice(i, i + len);
    i += len;
    pos++;
    if (pos === to && inside) {
      out += close;
      inside = false;
    }
  }
  if (inside) out += close;
  // Drop empty wrappers left where the range met a tag boundary. Safe because
  // `open`/`close` are a fixed marker pair this function alone inserts; text
  // can't contain them (highlight.js escapes `<`).
  return out.split(`${open}${close}`).join("");
}
