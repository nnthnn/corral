import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { refreshReviewFindings } from "./review";
import { invoke } from "./tauri";
import { showError } from "./toasts";

/** Cache key for `AppState.fileTree`, shared by `loadDir`/`openFile` here
 * and `FileTree.tsx`'s lookups — exported so both stay in sync instead of
 * each hand-rolling the same string format. */
export function dirKey(wt: Worktree, path: string): string {
  return `${wtId(wt)}:${path}`;
}

/** Fetches and caches `path`'s directory listing (keyed by worktree + path
 * in `fileTree`) unless it's already cached — `FileTree`'s expand-on-click
 * relies on this no-op-when-cached behavior to avoid refetching on every
 * collapse/re-expand. */
export async function loadDir(wt: Worktree, path: string): Promise<void> {
  const key = dirKey(wt, path);
  if (useStore.getState().fileTree.has(key)) return;
  try {
    const entries = await invoke("list_worktree_dir", {
      project: wt.project,
      feature: wt.feature,
      path,
    });
    const fileTree = new Map(useStore.getState().fileTree);
    fileTree.set(key, entries);
    useStore.setState({ fileTree });
  } catch (err) {
    showError({
      title: `Couldn't list ${path || "the worktree's files"}`,
      subject: wtId(wt),
      output: err,
    });
  }
}

/** `data:` URL for a raster image returned as `FileContent.image` — the
 * `mime`/`data` split from the backend keeps the encoding decision (base64)
 * on the Rust side, so this is just the URL wrapper `<img src>` needs. */
export function imageDataUrl(mime: string, base64: string): string {
  return `data:${mime};base64,${base64}`;
}

/** `data:` URL for an SVG's *source text*. Unlike raster images SVG isn't
 * returned pre-encoded (it comes back as plain `text` so the preview can
 * also show it as source), so encode it here — `encodeURIComponent` rather
 * than base64 because it survives non-Latin1 characters that `btoa` chokes
 * on. In an `<img>` the SVG is isolated from the page: its scripts don't
 * run and it can't reach the app's DOM, so inline/interactive SVG can't
 * target the shell. */
export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** True for `.svg` paths. SVG loads as `text` (it's a text format), so the
 * preview has to recognize it by path to offer the rendered/source toggle.
 * Mirrors the backend's raster-only `image_mime` split in
 * `crates/corral-core/src/files.rs`. */
export function isSvgPath(path: string): boolean {
  return /\.svg$/i.test(path);
}

/** True for markdown paths that get a rendered view. `.mdx` is deliberately
 * excluded: it can contain JSX/expressions that a plain GFM renderer would
 * mangle, so those stay in the highlighted source view. */
export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

/** Whether `path` is a raster image (PNG, JPEG, GIF, …) the preview renders
 * in an `<img>` — asked of the backend so this agrees exactly with what
 * `read_worktree_file` returns as `kind: "image"`, rather than duplicating
 * the extension table on the TS side. `.svg` is deliberately not an image
 * here (it previews as text with a rendered/source toggle).
 *
 * Resolves `false` on IPC failure: a caller then takes the normal
 * text/binary path, which is the pre-existing behavior. */
export async function isImageFile(path: string): Promise<boolean> {
  try {
    return await invoke("is_image_file", { path });
  } catch {
    return false;
  }
}

/** Missing from the changes list doesn't prove there's no diff. If there's
 * no usable base, `file_diff` can show a file absent from that list. */
export function viewFor(
  changes: { files: { path: string; status: string }[] } | null,
  path: string,
  isImage: boolean,
): "diff" | "preview" {
  if (isImage) return "preview";
  const file = changes?.files.find((f) => f.path === path);
  return file?.status === "untracked" ? "preview" : "diff";
}

/** How a file's body was resolved when it was opened — `auto` until the first
 * fetch decides, then the body that was loaded. */
export type FileBody = "auto" | "diff" | "preview";

/** Bumped per worktree and path on every load, so a reload that settles after
 * a *newer* open/reload of the same file can't paint the older text — the
 * same generation idea as `refreshReviewFindings`' `refreshSeq`. */
const loadSeq = new Map<string, number>();

/** Exported for tests, which need a clean slate: a generation left over from
 * an earlier test would make the next load of the same path look superseded. */
export function forgetFileLoads(): void {
  loadSeq.clear();
}

/** Which load is current for one file — the same sequence `loadFileView`
 * checks, so callers can tell "my answer landed" from "a newer load owns the
 * tab". `0` means nothing has been loaded for it yet. */
export function currentFileLoad(
  wt: { project: string; feature: string },
  path: string,
): number {
  return loadSeq.get(loadKey(wt, path)) ?? 0;
}

function loadKey(
  wt: { project: string; feature: string },
  path: string,
): string {
  return `${wt.project}/${wt.feature}:${path}`;
}

export async function loadFileView(
  wt: Worktree,
  path: string,
  body: FileBody = "preview",
  /** `activate: false` reloads the open file in place without switching to
   * the File tab — what the worktree watcher wants, so an agent's save can't
   * yank the user back from the Agent tab they moved to, or steal focus from
   * the terminal. A non-activating reload also keeps the old text on screen
   * until the new text lands (no blank "Loading…" frame, and the reader's
   * text selection survives) and skips the review-findings refresh: the
   * agent isn't publishing a review just because it saved a file. */
  {
    refreshFindings = true,
    activate = true,
  }: {
    refreshFindings?: boolean;
    activate?: boolean;
  } = {},
): Promise<void> {
  const id = wtId(wt);
  const before = useStore.getState();
  if (before.selectedId !== id) return;
  // A do-not-activate load is the watcher re-reading whatever file is already
  // open: it must leave the pane's text up until the new text lands (see the
  // option's comment above). Only when it is *not* that (a user opening or
  // switching files) do the bodies get cleared below.
  const inPlace = !activate && before.fileTab?.path === path;
  useStore.setState({
    fileTab: { path },
    ...(activate ? { activeTab: "file" as const } : {}),
    // Clear both bodies' state only when opening/switching files: which one
    // is showing is derived from `fileContent !== null` (diff when it's
    // null), so a stale field from the previous file would show the wrong
    // body under the new name. An in-place reload leaves the current body
    // up until the new text replaces it.
    ...(inPlace
      ? {}
      : {
          fileContent: null,
          fileError: null,
          diffContent: null,
          diffError: null,
        }),
  });
  const isStillActive = () => {
    const s = useStore.getState();
    return s.selectedId === id && s.fileTab?.path === path;
  };
  // Review comments are decoration on the *diff*, but the file header shows
  // their count on a preview too (with a "Show diff" affordance), and the tree
  // now opens previews only. So refresh for every body, not just a diff: a
  // review published while this worktree stayed selected — the common flow:
  // click Review, the agent reports — then shows up in the preview header, the
  // Changes rows and the Diff view without a re-selection. Fire-and-forget
  // (`refreshReviewFindings` sequences concurrent calls per worktree); the
  // badge or inline rows appear when the read lands. The extra two reads for a
  // plain preview are what keep the count from going stale there.
  if (refreshFindings) void refreshReviewFindings(wt);
  // The generation this load owns, taken up front: the body resolution below
  // can itself await, and a load for a file that's been replaced in the
  // meantime must not land — neither its body nor its text.
  const key = loadKey(wt, path);
  const seq = (loadSeq.get(key) ?? 0) + 1;
  loadSeq.set(key, seq);
  const isCurrent = () => loadSeq.get(key) === seq && isStillActive();
  const image = body === "auto" && (await isImageFile(path));
  if (!isCurrent()) return;
  const resolvedBody =
    body === "auto" ? viewFor(useStore.getState().changes, path, image) : body;
  // Recorded on the tab so a later reload (the worktree watcher) re-fetches
  // the body the user is actually looking at instead of re-deriving it.
  useStore.setState({ fileTab: { path, body: resolvedBody } });
  try {
    if (resolvedBody === "diff") {
      const diff = await invoke("file_diff", {
        project: wt.project,
        feature: wt.feature,
        path,
      });
      if (isCurrent()) {
        // `diffError` is what the body renders when present (see FileViewer),
        // so a reload that lands must clear an earlier error, or the pane
        // stays on "Couldn't load the diff" forever.
        useStore.setState({ diffContent: diff, diffError: null });
      }
    } else {
      const content = await invoke("read_worktree_file", {
        project: wt.project,
        feature: wt.feature,
        path,
      });
      if (isCurrent()) {
        useStore.setState({ fileContent: content, fileError: null });
      }
    }
  } catch (err) {
    if (!isCurrent()) return;
    // Clearing the stale body along with announcing the error: the
    // image/markdown/SVG branches of `FilePreview` render from `fileContent`
    // without checking `fileError` (FilePreview.tsx:169–186), so a body left
    // up on an in-place reload would paint the old file as if nothing failed.
    // The error is what belongs on screen instead — as when an opening fetch
    // fails.
    useStore.setState(
      resolvedBody === "diff"
        ? { diffError: String(err), diffContent: null }
        : { fileError: String(err), fileContent: null },
    );
  }
}

/** Re-fetch the open file's body from disk after it changed there (the
 * worktree watcher), keeping the view the user is already looking at — a diff
 * stays a diff, a preview stays a preview — without switching to the File tab
 * and without blanking the current text while the read is in flight. The
 * caller saves and restores the scroll position: this only replaces the text.
 *
 * Dropped unless `path` is still the open file: the watcher is per worktree,
 * so the event can arrive long after the user moved on.
 *
 * Returns `false` when this reload lost its generation to a newer load of the
 * *same* path — e.g. an open that landed while this one was fetching. Nothing
 * is painted then (the newer load owns the tab). Whether that leaves the tab
 * stale depends on which load started first, so the caller gets the sequence
 * this reload began at (`before`, as `currentFileLoad` reports it) and can
 * compare it with `currentFileLoad` afterwards:
 *
 * - the current load is exactly `before + 1` → the very next load took over,
 *   the one whose read raced ours. Its body may have been decided before the
 *   disk changed, so a watcher caller queues another reload (the next
 *   filesystem event may never come for a file the agent has stopped writing);
 * - anything further along → loads issued after that one, so the newest read
 *   a state at least as recent.
 *
 * `applied: true` (no load started after this one) means our own read is on
 * screen.
 *
 * A `null` return means nothing was attempted (the file isn't the open one,
 * or another worktree is selected). */
export async function reloadFileView(
  wt: Worktree,
  path: string,
): Promise<{ before: number; applied: boolean } | null> {
  const s = useStore.getState();
  if (s.selectedId !== wtId(wt)) return null;
  if (s.fileTab?.path !== path) return null;
  // Until the first load resolves, `body` is still `auto`: reloading with
  // that re-derives it, which is right.
  const key = loadKey(wt, path);
  const before = loadSeq.get(key) ?? 0;
  await loadFileView(wt, path, s.fileTab.body ?? "auto", {
    refreshFindings: false,
    // A background save must not switch tabs: reloading the File tab while
    // the user has moved on to the Agent tab would yank them back — and,
    // with the File pane hidden, steer focus out of the terminal.
    activate: false,
  });
  return { before, applied: (loadSeq.get(key) ?? 0) === before + 1 };
}

/** Opens `path` in the File tab with an explicit body. */
export async function openFile(
  wt: Worktree,
  path: string,
  body: "diff" | "preview" = "preview",
): Promise<void> {
  await loadFileView(wt, path, body);
}
