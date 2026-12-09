import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { isImageFile, loadFileView } from "./files";
import { invoke } from "./tauri";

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
  // while we asked — same guard `openFile` uses, so a stale answer can't
  // land on the wrong file.
  const s = useStore.getState();
  if (s.selectedId !== id) return;
  if (viewFor(s.changes, path, image) === "diff") {
    await loadDiff(wt, path);
  } else {
    await loadFileView(wt, path);
  }
}

/** Opens `path`'s *diff* in the center File tab. Kept separate from
 * `openFileView` for callers that already know the file has text changes
 * (`stepDiff`, and tests that exercise a diff directly). */
export async function openDiff(wt: Worktree, path: string): Promise<void> {
  useStore.setState({ fileTab: { path }, activeTab: "file" });
  await loadDiff(wt, path);
}

/** Fetches `path`'s unified diff into the open File tab. Assumes the tab
 * already points at `path`. */
async function loadDiff(wt: Worktree, path: string): Promise<void> {
  const id = wtId(wt);
  useStore.setState({
    fileTab: { path },
    activeTab: "file",
    diffContent: null,
    diffError: null,
    fileContent: null,
    fileError: null,
  });
  // Compare the worktree too, not just the path: two worktrees can each have
  // a `src/main.rs`, and `selectWorktree` clearing `fileTab` isn't enough when
  // the same path is opened again in the new worktree before an in-flight
  // fetch for the old one lands.
  const isStillActive = () => {
    const s = useStore.getState();
    return s.selectedId === id && s.fileTab?.path === path;
  };
  try {
    const diff = await invoke("file_diff", {
      project: wt.project,
      feature: wt.feature,
      path,
    });
    if (isStillActive()) useStore.setState({ diffContent: diff });
  } catch (err) {
    if (isStillActive()) useStore.setState({ diffError: String(err) });
  }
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
  openFileView(wt, target.path);
}
