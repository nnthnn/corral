import { currentWt, useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { isImageFile, openFile } from "./files";
import { invoke } from "./tauri";

export async function openDiff(wt: Worktree, path: string): Promise<void> {
  const id = wtId(wt);
  useStore.setState({
    diffTab: { path },
    activeTab: "diff",
    diffContent: null,
    diffError: null,
  });
  // Compare the worktree too, not just the path: two worktrees can each have
  // a `src/main.rs`, and `selectWorktree` clearing `diffTab` isn't enough when
  // the same path is opened again in the new worktree before an in-flight
  // fetch for the old one lands.
  const isStillActive = () => {
    const s = useStore.getState();
    return s.selectedId === id && s.diffTab?.path === path;
  };
  // An image has no meaningful text diff (git emits a `Binary files … differ`
  // stub at best), so it goes to the File tab instead — the image preview,
  // which is the only way to see it here. Deliberately not a
  // `read_worktree_file` fetch inside this tab: `AppState.diffContent` is
  // diff *text* shared with everything that steps the diff list (`stepDiff`,
  // the j/k keys), so an image fetched into it would display under whichever
  // neighbouring file was opened next. `openFile` owns the image body.
  if (await isImageFile(path)) {
    // Re-check after the await: the user may have moved on while we asked.
    if (!isStillActive()) return;
    useStore.setState({ diffTab: null });
    await openFile(wt, path);
    return;
  }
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

/** Steps the open diff to the next (`1`) or previous (`-1`) changed file in
 * the Changes list — the `j`/`k` (or arrow-key) navigation for the diff
 * overlay. No-op at the ends (no wrap), matching GitHub's per-file nav.
 * Uses the currently-selected worktree's `changes.files` order, which is what
 * the Changes pane renders. Stepping onto an image opens its File-tab
 * preview (see `openDiff`), but the walk itself stays on the same list. */
export function stepDiff(delta: -1 | 1): void {
  const s = useStore.getState();
  if (s.activeTab !== "diff") return;
  const wt = currentWt(s);
  if (!wt || !s.diffTab) return;
  const files = s.changes?.files ?? [];
  if (files.length === 0) return;

  const idx = files.findIndex((f) => f.path === s.diffTab?.path);
  const nextIdx = idx === -1 ? 0 : idx + delta;
  const target = files[nextIdx];
  if (!target) return;
  openDiff(wt, target.path);
}
