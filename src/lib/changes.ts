import { currentWt, useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { invoke } from "./tauri";

export async function loadChanges(wt: Worktree): Promise<void> {
  const id = wtId(wt);
  const isStillSelected = () => useStore.getState().selectedId === id;
  try {
    const changes = await invoke("branch_changes", {
      project: wt.project,
      feature: wt.feature,
    });
    if (isStillSelected()) useStore.setState({ changes });
  } catch {
    if (isStillSelected())
      useStore.setState({ changes: { base: null, files: [] } });
  }
}

/** Refresh the pane after a mutation that already succeeded. Unlike
 * `loadChanges` (whose empty-list fallback is right for a worktree's initial
 * load), a failed refresh here must not wipe the list to "Clean" — the write
 * landed, so the rows are stale, not gone. Let the error propagate so the
 * caller reports it; the file watcher will re-fetch shortly anyway. */
async function refreshAfterWrite(wt: Worktree): Promise<void> {
  const id = wtId(wt);
  const changes = await invoke("branch_changes", {
    project: wt.project,
    feature: wt.feature,
  });
  if (useStore.getState().selectedId === id) useStore.setState({ changes });
}

/** Discard uncommitted changes to one file (restore to `HEAD`, or delete if
 * untracked/new), then refresh the Changes pane. Destructive — callers must
 * confirm with the user first. */
export async function revertFile(
  wt: Worktree,
  path: string,
  oldPath: string | null,
): Promise<void> {
  await invoke("revert_file", {
    project: wt.project,
    feature: wt.feature,
    path,
    oldPath,
  });
  await loadChanges(wt);
}

/** Stage one file's whole working-tree change into the index, then refresh
 * the Changes pane. `oldPath` is a renamed/copied file's original path, so
 * its deletion in the index is staged alongside the new copy. */
export async function stageFile(
  wt: Worktree,
  path: string,
  oldPath: string | null,
): Promise<void> {
  await invoke("stage_file", {
    project: wt.project,
    feature: wt.feature,
    path,
    oldPath,
  });
  await refreshAfterWrite(wt);
}

/** Unstage one file (index entry back to `HEAD`), leaving the working-tree
 * change alone, then refresh the Changes pane. */
export async function unstageFile(
  wt: Worktree,
  path: string,
  oldPath: string | null,
): Promise<void> {
  await invoke("unstage_file", {
    project: wt.project,
    feature: wt.feature,
    path,
    oldPath,
  });
  await refreshAfterWrite(wt);
}

let changesTimer: number | null = null;

export function scheduleChangesRefresh(): void {
  if (changesTimer) clearTimeout(changesTimer);
  changesTimer = window.setTimeout(() => {
    const wt = currentWt(useStore.getState());
    if (wt) loadChanges(wt);
  }, 1500);
}
