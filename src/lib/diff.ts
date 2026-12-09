import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { loadFileView } from "./files";

/** Opens `path` in the center File tab and loads whichever body it gets.
 * This is the single entry point for both the Changes list and the Files
 * tree — they differ only in which right-hand panel highlights the row. */
export function openFileView(wt: Worktree, path: string): Promise<void> {
  return loadFileView(wt, path, "auto");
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
  openFileView(wt, target.path);
}
