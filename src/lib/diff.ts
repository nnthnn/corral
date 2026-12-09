import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { isImageFile, loadFileView } from "./files";

/** Which body the center "File" tab shows for an open path. There's only one
 * file tab (it was split into separate Diff and File tabs), and this is what
 * decides which half of it a given file gets:
 *
 * - `"diff"` — the file has a text diff to show;
 * - `"preview"` — images (no meaningful text diff) and brand-new untracked
 *   files (nothing to diff against).
 *
 * `changes === null` means "the branch diff hasn't loaded yet", which is
 * **not** the same as "this file has no changes": a modified `src/main.rs`
 * opened in that window would otherwise preview as plain text and look
 * unedited. Unknown therefore takes the diff.
 *
 * A *loaded* list that doesn't contain the path also takes the diff — it's
 * normally a file opened from the Files tree, which is outside the branch
 * diff (a preview), but "not in the list" can't prove that: against a base
 * that doesn't exist (an unbased branch, or a base that shares no history)
 * the diff falls back to HEAD → working tree, so a committed, unmodified
 * file does have something to show — its whole contents. `file_diff` is the
 * only thing that can answer, and it renders "No textual diff" for a file
 * with nothing to say.
 *
 * `isImage` is the backend's answer (the same extension table
 * `read_worktree_file` uses), passed in so the caller can ask once. */
export function viewFor(
  changes: { files: { path: string; status: string }[] } | null,
  path: string,
  isImage: boolean,
): "diff" | "preview" {
  if (isImage) return "preview";
  // Untracked is the only "definitely nothing to diff" case a loaded list can
  // prove. Everything else falls through to the diff, whose body is honest
  // about having no changes to show — `path` is only read for this one check,
  // hence the deliberate lookup rather than an early return on a missing file.
  const file = changes?.files.find((f) => f.path === path);
  return file?.status === "untracked" ? "preview" : "diff";
}

/** Opens `path` in the center File tab and loads whichever body it gets.
 * This is the single entry point for both the Changes list and the Files
 * tree — they differ only in which right-hand panel highlights the row. */
export async function openFileView(wt: Worktree, path: string): Promise<void> {
  const id = wtId(wt);
  const image = await isImageFile(path);
  // The user may have selected a different worktree, or opened another file,
  // while we asked. Both have to be re-checked: the loaders below write
  // `fileTab`, so without the path check a slow answer for file A would yank
  // the tab back from the file the user actually clicked next.
  const s = useStore.getState();
  if (s.selectedId !== id || s.fileTab?.path !== path) return;
  // Both bodies are loaded through the same loader: it sets the tab, guards
  // its own response, and fetches the side this view needs. Deciding the body
  // here instead (and letting `loadDiff`/`loadFileView` each set the tab) left
  // a window where a second open's tab could be overwritten.
  await loadFileView(wt, path, viewFor(s.changes, path, image));
}

/** Opens `path`'s *diff* in the center File tab. Kept separate from
 * `openFileView` for callers that already know the file has text changes
 * (`stepDiff`, and tests that exercise a diff directly). */
export async function openDiff(wt: Worktree, path: string): Promise<void> {
  await loadFileView(wt, path, "diff");
}

/** Whether `path` is one of the Changes-list files, i.e. whether it has
 * neighbours to step to. A file opened from the Files tree has none: it's not
 * in the branch diff at all, so the File tab hides its prev/next arrows and
 * `j`/`k` are inert rather than quietly jumping somewhere unrelated. */
export function canStepFiles(
  changes: { files: { path: string }[] } | null,
  path: string,
): boolean {
  return changes?.files.some((f) => f.path === path) ?? false;
}

/** Steps the open file to the next (`1`) or previous (`-1`) changed file in
 * the Changes list — the `j`/`k` (or arrow-key) navigation for the File tab.
 * No-op at the ends (no wrap), matching GitHub's per-file nav. Uses the
 * currently-selected worktree's `changes.files` order, which is what the
 * Changes pane renders. Because the tab shows one file either way, the walk
 * crosses images and text files alike. */
export function stepDiff(delta: -1 | 1): void {
  const s = useStore.getState();
  if (s.activeTab !== "file") return;
  const wt = s.worktrees.find((w) => wtId(w) === s.selectedId);
  if (!wt || !s.fileTab) return;
  const files = s.changes?.files ?? [];
  // Only a Changes-list file has a place in the walk (see `canStepFiles`).
  if (!canStepFiles(s.changes, s.fileTab.path)) return;
  if (files.length === 0) return;

  const idx = files.findIndex((f) => f.path === s.fileTab?.path);
  const nextIdx = idx === -1 ? 0 : idx + delta;
  const target = files[nextIdx];
  if (!target) return;
  // The walk moves the tab itself. `openFileView` only commits a load when
  // the tab is already pointing at that path (its guard against a slow answer
  // landing on a file the user has moved on from), so the tab has to be set
  // first — otherwise a keypress would decide, set nothing, and be ignored.
  useStore.setState({ fileTab: { path: target.path }, activeTab: "file" });
  openFileView(wt, target.path);
}
