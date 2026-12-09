import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { isImageFile, loadFileView } from "./files";

/** Which body the center "File" tab shows for an open path. There's only one
 * file tab (it was split into separate Diff and File tabs), and this is what
 * decides which half of it a given file gets:
 *
 * - `"diff"` — the file is part of the branch's changes and has text, so the
 *   unified diff is the useful view;
 * - `"preview"` — everything else: images (no meaningful text diff), files
 *   with no branch changes (opened from the Files tree — a diff would be
 *   empty), and untracked brand-new files of any type (likewise).
 *
 * `isImage` is the backend's answer (the same extension table
 * `read_worktree_file` uses), passed in so the caller can ask once. */
export function viewFor(
  changes: { files: { path: string; status: string }[] } | null,
  path: string,
  isImage: boolean,
): "diff" | "preview" {
  const file = changes?.files.find((f) => f.path === path);
  if (!file || file.status === "untracked") return "preview";
  return isImage ? "preview" : "diff";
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
