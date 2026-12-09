import { sessionStatus, type TabId, useStore } from "../store";
import type { Worktree } from "../types";
import { adjacentWorktreeId, wtId } from "../utils";
import { loadChanges } from "./changes";
import { refreshGithubCapability } from "./github";
import { forgetPrState, movePrState } from "./pr";
import { invoke } from "./tauri";
import { showError, showSuccess } from "./toasts";
import { fetchPrStatus } from "./worktrees";

/** Refreshes the derived state tied to `id` — changes, the worktree
 * watcher, PR status — without touching `activeTab`/`fileTab`. Split out
 * of `selectWorktree` so `loadAll` can re-affirm an already-selected
 * worktree's data (e.g. after a background refresh) without yanking the
 * user back to the Agent tab or closing their open Diff tab. */
export function syncSelectedWorktree(id: string): void {
  const target = useStore
    .getState()
    .worktrees.find((w) => `${w.project}/${w.feature}` === id);
  if (target) {
    loadChanges(target);
    invoke("watch_worktree", {
      project: target.project,
      feature: target.feature,
    }).catch((err) => showError(`Lost track of that worktree: ${err}`));
    if (target.status?.has_remote) fetchPrStatus(target);
    // Whether GitHub can work here at all — the PR tab's absence is otherwise
    // indistinguishable from "no PR yet" (DEV-69). Cheap enough to ask on every
    // selection: the backend caches the `gh` probe for a minute, and a silent
    // failure just leaves the neutral state.
    refreshGithubCapability(target.project);
  }
}

export function selectWorktree(id: string): void {
  const s = useStore.getState();
  const unreadOutput = new Set(s.unreadOutput);
  unreadOutput.delete(id);
  const acknowledgedWaiting = new Set(s.acknowledgedWaiting);
  if (sessionStatus(s, id)?.cls === "waiting") acknowledgedWaiting.add(id);

  // Re-selecting the already-selected worktree (e.g. clicking its own sidebar
  // row) should only clear its attention cues — not discard the user's open
  // Diff/File tab or their place in the right pane.
  if (s.selectedId === id) {
    useStore.setState({ unreadOutput, acknowledgedWaiting });
    return;
  }

  useStore.setState({
    selectedId: id,
    unreadOutput,
    acknowledgedWaiting,
    fileTab: null,
    activeTab: "agent",
    changesPanelTab: "changes",
    // Drop the previous worktree's file list immediately. `loadChanges`
    // replaces it only once `branch_changes` resolves (and its stale-response
    // guard keys on `selectedId`), so without this the pane renders the old
    // worktree's files under the new worktree's `vs <base>` label for a beat.
    changes: null,
  });

  syncSelectedWorktree(id);
}

export function clearSelection(): void {
  useStore.setState({
    selectedId: null,
    fileTab: null,
    activeTab: "agent",
    changesPanelTab: "changes",
  });
}

export function closeTab(id: TabId): void {
  if (id === "file") useStore.setState({ fileTab: null });
  if (useStore.getState().activeTab === id)
    useStore.setState({ activeTab: "agent" });
}

/** How long the sidebar row's collapse/expand transition runs — shared by the
 * removal (which waits it out before dropping the row) and the sidebar (which
 * waits it out before handing a resurrected row back). Mirrors the `.wt-item`
 * transition in `styles.css`; keep them in step. */
export const ROW_EXIT_MS = 200;

/** Removes a worktree optimistically. The confirm dialog closes and the
 * sidebar row collapses immediately; the deletion (git worktree remove, branch
 * delete, harness session cleanup) then proceeds in the background while the
 * user keeps working, and `ROW_EXIT_MS` later the row is dropped from the
 * store locally — no `loadAll()`, since `list_worktrees` simply stops
 * returning it.
 *
 * If the backend fails, the row slides back in — with its session and other
 * state intact — and this rejects so the caller can say why. The rejection is
 * held until the collapse window has elapsed, so the error toast lands as the
 * row returns rather than before it. The backend's contract is all-or-nothing
 * (`worktree::remove` only errors before `git worktree remove` runs; the
 * branch/remote/session cleanup afterwards is best-effort), so a failure also
 * means nothing was removed — the row and the list are already correct and
 * need no re-read. */
export async function removeWorktree(
  wt: Worktree,
  deleteBranch: boolean,
): Promise<void> {
  const id = wtId(wt);
  useStore.setState({ deleteTarget: null });
  const removingIds = new Set(useStore.getState().removingIds);
  removingIds.add(id);
  useStore.setState({ removingIds });

  let failure: unknown = null;
  const backend = invoke("remove_worktree", {
    project: wt.project,
    feature: wt.feature,
    deleteBranch,
  }).catch((err) => {
    failure = err;
  });
  await Promise.all([
    backend,
    new Promise<void>((resolve) => setTimeout(resolve, ROW_EXIT_MS)),
  ]);
  if (failure !== null) {
    restoreRemovedRow(id);
    throw failure;
  }
  // Drop the row and its state locally: this *is* the update the backend's
  // list would have given, and it has already confirmed the removal.
  finishRowExit(id);
  showSuccess("Cleared out.");
}

/** Puts a failed removal's row back out of its exit animation. The backend
 * removed nothing, so its session and the rest of its state are untouched
 * (`finishRowExit` never ran for it). */
function restoreRemovedRow(id: string): void {
  const rowResurrection = new Set(useStore.getState().rowResurrection);
  rowResurrection.add(id);
  const removingIds = new Set(useStore.getState().removingIds);
  removingIds.delete(id);
  useStore.setState({ rowResurrection, removingIds });
  // The row never actually left `worktrees`, so the selection never moved;
  // re-assert it only if something else (a background reload, a click) moved
  // it meanwhile. The open tab is deliberately left alone.
  const current = useStore.getState();
  if (
    current.selectedId !== id &&
    current.worktrees.some((w) => wtId(w) === id)
  ) {
    useStore.setState({ selectedId: id });
  }
}

/** Drops `key` from `map`, returning the *same* map when it's already absent
 * so a removal doesn't churn every subscriber for an unchanged map. */
function withoutKey<K, V>(map: Map<K, V>, key: K): Map<K, V> {
  if (!map.has(key)) return map;
  const next = new Map(map);
  next.delete(key);
  return next;
}

function withoutMember<T>(set: Set<T>, value: T): Set<T> {
  if (!set.has(value)) return set;
  const next = new Set(set);
  next.delete(value);
  return next;
}

/** Same as [`withoutKey`] for the maps/sets keyed `<wtId>:<relativePath>`
 * (the Files tree's directory cache and expansion set). */
function withoutKeyPrefix<V>(
  map: Map<string, V>,
  prefix: string,
): Map<string, V> {
  let next: Map<string, V> | null = null;
  for (const key of map.keys()) {
    if (!key.startsWith(prefix)) continue;
    next ??= new Map(map);
    next.delete(key);
  }
  return next ?? map;
}

function withoutMemberPrefix(set: Set<string>, prefix: string): Set<string> {
  let next: Set<string> | null = null;
  for (const value of set) {
    if (!value.startsWith(prefix)) continue;
    next ??= new Set(set);
    next.delete(value);
  }
  return next ?? set;
}

function finishRowExit(id: string): void {
  const s = useStore.getState();
  s.sessionMgr?.closeTerminal(id);
  // Forget the PR record through its owner (generation included), so a fetch
  // still in flight for this id is stale rather than authoritative — see
  // `syncPr`'s guard.
  forgetPrState(id);
  // Every map/set below is keyed by `<project>/<feature>`, an id a future
  // worktree can legitimately reuse. Anything left behind then belongs to the
  // *old* worktree — most visibly a PR tab (tab membership is derived from
  // `prByWtId`) plus dead checks and Run/Setup output — so sweep the whole
  // set rather than the handful this used to delete. The worktree row itself
  // goes too: the backend confirmed the removal, so dropping it locally is
  // the same answer `list_worktrees` would give, just without waiting.
  //
  // `prByWtId` is swept by `forgetPrState` above (record *and* generation),
  // so it is deliberately absent here. It is only the *live* per-worktree
  // cache anyway: `resolvePr` also falls back to `wt.pr_state`, so neither
  // sweep is what clears a reused id's stale PR — that comes from `pr_poll`'s
  // removal eviction plus `list_worktrees` rebuilding `pr_state` from the
  // (now empty) cache.
  useStore.setState({
    worktrees: s.worktrees.filter((w) => wtId(w) !== id),
    rowResurrection: withoutMember(s.rowResurrection, id),
    sessions: withoutKey(s.sessions, id),
    unreadOutput: withoutMember(s.unreadOutput, id),
    acknowledgedWaiting: withoutMember(s.acknowledgedWaiting, id),
    notifiedWaiting: withoutMember(s.notifiedWaiting, id),
    justMergedIds: withoutMember(s.justMergedIds, id),
    mergingIds: withoutMember(s.mergingIds, id),
    startingIds: withoutMember(s.startingIds, id),
    rebasingIds: withoutMember(s.rebasingIds, id),
    mergingPrIds: withoutMember(s.mergingPrIds, id),
    markingPrReadyIds: withoutMember(s.markingPrReadyIds, id),
    preparingPr: withoutKey(s.preparingPr, id),
    checksByWtId: withoutKey(s.checksByWtId, id),
    fetchedChecksIds: withoutMember(s.fetchedChecksIds, id),
    provisioning: withoutKey(s.provisioning, id),
    run: withoutKey(s.run, id),
    fileTree: withoutKeyPrefix(s.fileTree, `${id}:`),
    expandedDirs: withoutMemberPrefix(s.expandedDirs, `${id}:`),
  });

  if (s.selectedId === id) {
    const next = adjacentWorktreeId(
      s.worktrees,
      s.projects,
      s.settings.project_order,
      id,
    );
    if (next) selectWorktree(next);
    else clearSelection();
    useStore.setState({ reselectFlash: true });
  }
}

/** Carries `from`'s PR record across to `to` after a rename (see
 * `movePrState`), then re-selects so the pane picks up the new id. */
export function moveWorktreeState(from: string, to: string): void {
  movePrState(from, to);
  if (useStore.getState().selectedId === from) {
    useStore.setState({ selectedId: to });
  }
}
