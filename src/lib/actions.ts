import { sessionStatus, type TabId, useStore } from "../store";
import type { Worktree } from "../types";
import { adjacentWorktreeId, insertWorktree, wtId } from "../utils";
import { loadChanges } from "./changes";
import { forgetChecksState, moveChecksState } from "./checks";
import { refreshGithubCapability } from "./github";
import { markChecksSeen } from "./home";
import { resetAlertLatch } from "./notifications";
import { forgetPrState, movePrState } from "./pr";
import { refreshReviewFindings } from "./review";
import { toggleSetting } from "./settings";
import { invoke } from "./tauri";
import { showSuccess, showWarning } from "./toasts";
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
    }).catch((err) =>
      showWarning({
        title: "Not watching this worktree for changes",
        detail: "Its file list won't update on its own until you reselect it.",
        subject: id,
        output: err,
      }),
    );
    if (target.status?.has_remote) fetchPrStatus(target);
    // Findings an agent published (or that a rebuild's fresh session should
    // show) load with the worktree, so the Diff view has them before a file
    // is opened — and a `corral review` run in another terminal shows up on
    // the next selection.
    void refreshReviewFindings(target);
    // Whether GitHub can work here at all — the PR tab's absence is otherwise
    // indistinguishable from "no PR yet" (DEV-69). Cheap enough to ask on every
    // selection: the backend caches the `gh` probe for a minute, and a silent
    // failure just leaves the neutral state.
    refreshGithubCapability(target.project);
  }
}

export function selectWorktree(id: string): void {
  // Both the worktree you're leaving and the one you're opening: you've
  // seen any failed checks on either, so the home screen can let them go.
  const leaving = useStore.getState().selectedId;
  if (leaving) markChecksSeen(leaving);
  markChecksSeen(id);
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
  const leaving = useStore.getState().selectedId;
  if (leaving) markChecksSeen(leaving);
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

/** Selects the worktree a user should be looking at instead of `id` — the
 * next one in sidebar order (or the previous, if `id` was last), or the
 * homepage when there is no other — and returns what it selected (or `null`
 * for the homepage), so a caller can tell later whether the user is still
 * where it left them. `selectWorktree` is the right primitive: it also clears
 * the ended worktree's open Diff/File tab, which would otherwise point into a
 * directory that is about to be deleted. */
function focusAdjacentWorktree(id: string): string | null {
  const s = useStore.getState();
  if (s.selectedId !== id) return null;
  // A worktree that is itself mid-removal must not be picked: its files are
  // going away just like `id`'s.
  const candidates = s.worktrees.filter((w) => !s.removingIds.has(wtId(w)));
  const next =
    candidates.length > 0
      ? adjacentWorktreeId(
          candidates,
          s.projects,
          s.settings.project_order,
          id,
          s.settings.pinned_worktrees,
        )
      : null;
  if (next) {
    selectWorktree(next);
    return next;
  }
  clearSelection();
  return null;
}

/** Removes a worktree optimistically. As soon as the user confirms, the focus
 * moves off it — to the next worktree, or the homepage if it was the only one
 * — *before* any deletion work starts, so neither the side panes nor the
 * center pane show a worktree that is going away (previously the Changes pane
 * kept listing the doomed worktree's files, which vanished one by one as git
 * deleted them). The sidebar row then collapses while the deletion (git
 * worktree remove, branch delete, harness session cleanup) proceeds in the
 * background; `ROW_EXIT_MS` later the row and its state are dropped locally —
 * no `loadAll()`, since `list_worktrees` simply stops returning it. The row
 * is dropped on that timer alone, not when the backend answers: the backend
 * serializes removals (`remove_worktree` under `worktree_lock`), so waiting
 * for it would make each confirmed row linger behind every removal queued
 * ahead of it.
 *
 * If the backend fails, the row slides back in — with its session and other
 * state intact — and the focus returns to it unless the user has since picked
 * another worktree. This rejects so the caller can say why, once the collapse
 * window has elapsed so the error lands as the row returns rather than before
 * it. The backend's contract is all-or-nothing (`worktree::Removal::mutate`
 * only errors before `git worktree remove` has removed the directory, and
 * restores the slug alias if it does; the branch/remote/session cleanup
 * afterwards is best-effort), so a failure also means nothing was removed —
 * the row and the list are already correct and need no re-read.
 *
 * Dismissing the confirm dialog (`deleteTarget: null`) is part of that
 * optimistic step, not the caller's job: it happens unconditionally, before
 * the already-claimed guard below, so a confirm always closes the dialog even
 * when another call owns this removal. Leaving that to `DeleteDialog` would
 * split one confirm across two places and let the dialog read as dead again
 * (see the guard's comment) — so a caller other than the dialog should not
 * call this expecting `deleteTarget` to be left alone. */
export async function removeWorktree(
  wt: Worktree,
  deleteBranch: boolean,
): Promise<void> {
  const id = wtId(wt);
  // The confirm dialog is on screen only because `deleteTarget` names this
  // worktree, so a confirmed removal dismisses it. This runs before the
  // already-claimed guard below *on purpose*: that guard returns without
  // doing anything, and if the dismissal lived after it, a second confirm on a
  // row whose removal is already in flight would leave the dialog open and
  // dead until something else closed it — the user reads that as the button
  // not working (see the doc comment's note on this coupling).
  useStore.setState({ deleteTarget: null });
  // Already claimed by another call (a double submit, or two code paths
  // racing): the backend would plan the same worktree twice and the second
  // one would fail with "not found". The first call owns the removal and
  // its outcome — success toast or failure resurrection — so this one just
  // stops here.
  if (useStore.getState().removingIds.has(id)) return;
  // Where the removal is about to send the user. If it fails, this is the one
  // they were moved to — not a choice of their own — so focus may go back.
  const focusMovedTo = focusAdjacentWorktree(id);
  const removingIds = new Set(useStore.getState().removingIds);
  removingIds.add(id);
  useStore.setState({ removingIds });

  // `{ error }` on failure, `{ kept }` on success: the branch the user asked
  // to delete that git refused (unmerged), or null.
  const backend = invoke("remove_worktree", {
    project: wt.project,
    feature: wt.feature,
    deleteBranch,
  }).then(
    (kept) => ({ ok: true as const, kept: kept ?? null }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  // Drop the row as soon as its collapse has played — *not* when the backend
  // answers. From the user's side the deletion is background cleanup: a bulk
  // delete confirms several rows in a row, and each must leave the sidebar on
  // its own schedule rather than one per completed removal (the backend
  // serializes them; see `worktree_lock`). Only a failure puts the row back.
  await new Promise<void>((resolve) => setTimeout(resolve, ROW_EXIT_MS));
  finishRowExit(id, false);

  const outcome = await backend;
  if (!outcome.ok) {
    restoreRemovedRow(wt, focusMovedTo);
    throw outcome.error;
  }
  // The backend unpins in `settings.json` too, but the webview's copy is the
  // one that gets saved next, so it has to forget the pin itself.
  unpinWorktrees([id]);
  // The dialog said git might keep the branch; say when it did. Only that it
  // still exists: the backend reports a refusal, not its reason. One toast
  // per removal, at the normal length, so a bulk delete doesn't pile up.
  if (outcome.kept) {
    showWarning({
      title: `Cleared out ${wt.feature}`,
      detail: `Git kept the branch ${outcome.kept}.`,
    });
  } else {
    showSuccess(`Cleared out ${wt.feature}`);
  }
}

/** Puts a failed removal's row back into the sidebar, and returns the focus to
 * it if the user is still where `focusMovedTo` left them. If they've since
 * picked another worktree (or another removal has moved them on), that choice
 * stands — the row is back and the caller's error says why, which is enough.
 *
 * The row may already have been dropped by `finishRowExit`: the deletion is
 * confirmed before the backend answers (see `removeWorktree`), so a failure
 * arriving late re-inserts it. Its state was swept, though — the backend
 * removed nothing, but the local copies are gone, so the caller's owning list
 * (`loadAll`) has to repopulate it. Re-inserting with `insertWorktree` keeps
 * the sidebar in creation order rather than appending the row at the end. */
function restoreRemovedRow(wt: Worktree, focusMovedTo: string | null): void {
  const id = wtId(wt);
  const state = useStore.getState();
  const rowResurrection = new Set(state.rowResurrection);
  rowResurrection.add(id);
  const removingIds = new Set(state.removingIds);
  removingIds.delete(id);
  useStore.setState({
    rowResurrection,
    removingIds,
    worktrees: state.worktrees.some((w) => wtId(w) === id)
      ? state.worktrees
      : insertWorktree(state.worktrees, wt),
  });
  const { selectedId, worktrees } = useStore.getState();
  if (selectedId === focusMovedTo && worktrees.some((w) => wtId(w) === id)) {
    selectWorktree(id);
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

/** Drops everything keyed by a removed worktree's id (`<project>/<feature>`,
 * which a future worktree can legitimately reuse) and the row itself — the
 * backend confirmed the removal, so this is the same answer `list_worktrees`
 * would give, just without waiting for it. `flash` is what the caller wants
 * if it still has to step in and move focus (see below). */
function finishRowExit(id: string, flash: boolean): void {
  const s = useStore.getState();
  s.sessionMgr?.closeTerminal(id);
  // Forget the PR record through its owner (generation included), so a fetch
  // still in flight for this id is stale rather than authoritative — see
  // `syncPr`'s guard.
  forgetPrState(id);
  forgetChecksState(id);
  // Drop the latch *and* the banner id through the module that owns them. A
  // worktree recreated with the same `project/feature` must not inherit the
  // removed one's banner, or its first alert asks the daemon to replace a
  // notification that no longer exists and the alert silently disappears.
  resetAlertLatch([id]);
  // Every map/set below is keyed by the worktree id. Anything left behind
  // belongs to the *old* worktree — most visibly a PR tab (tab membership is
  // derived from `prByWtId`) plus dead checks and Run/Setup output — so sweep
  // the whole set rather than the handful this used to delete.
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
    // The row is gone, so nothing is "being removed" any more — and leaving
    // the id here would make `removeWorktree`'s double-submit guard reject a
    // future worktree that reuses the same `project/feature`.
    removingIds: withoutMember(s.removingIds, id),
    sessions: withoutKey(s.sessions, id),
    unreadOutput: withoutMember(s.unreadOutput, id),
    acknowledgedWaiting: withoutMember(s.acknowledgedWaiting, id),
    seenCheckFailures: withoutKey(s.seenCheckFailures, id),
    notifiedWaiting: withoutMember(s.notifiedWaiting, id),
    alertedWorktrees: withoutMember(s.alertedWorktrees, id),
    justMergedIds: withoutMember(s.justMergedIds, id),
    mergingIds: withoutMember(s.mergingIds, id),
    startingIds: withoutMember(s.startingIds, id),
    rebasingIds: withoutMember(s.rebasingIds, id),
    mergingPrIds: withoutMember(s.mergingPrIds, id),
    markingPrReadyIds: withoutMember(s.markingPrReadyIds, id),
    preparingPr: withoutKey(s.preparingPr, id),
    checksByWtId: withoutKey(s.checksByWtId, id),
    fetchedChecksIds: withoutMember(s.fetchedChecksIds, id),
    checksErrors: withoutKey(s.checksErrors, id),
    provisioning: withoutKey(s.provisioning, id),
    run: withoutKey(s.run, id),
    fileTree: withoutKeyPrefix(s.fileTree, `${id}:`),
    expandedDirs: withoutMemberPrefix(s.expandedDirs, `${id}:`),
    closedChangeDirs: withoutKey(s.closedChangeDirs, id),
    paneErrors: withoutKey(s.paneErrors, id),
  });

  // Last-resort focus fix: `removeWorktree` moved it already, and an exiting
  // row ignores clicks, so the only way to land back on `id` is a keyboard
  // shortcut or a reload re-asserting it. `flash` makes that visible.
  if (useStore.getState().selectedId === id) {
    focusAdjacentWorktree(id);
    if (flash) useStore.setState({ reselectFlash: true });
  }
}

/** Ids mid-rename: `loadAll` mustn't read one vanishing from the list as a
 * removal and unpin it, since an `fs-changed` reload can land between the
 * backend's rename and `moveWorktreeState` carrying the pin across. */
const renamingIds = new Set<string>();

/** Marks `id` as mid-rename (see `renamingIds`); call the returned function
 * once the rename has finished or failed. */
export function holdThroughRename(id: string): () => void {
  renamingIds.add(id);
  return () => renamingIds.delete(id);
}

export function isRenaming(id: string): boolean {
  return renamingIds.has(id);
}

/** Drops `ids` from the pinned worktrees, so a pin can't outlive its
 * worktree and reattach to a new one that reuses the name. A no-op (no
 * settings write) when none of them is pinned. */
export function unpinWorktrees(ids: readonly string[]): void {
  const pinned = useStore.getState().settings.pinned_worktrees;
  const kept = pinned.filter((p) => !ids.includes(p));
  if (kept.length !== pinned.length) toggleSetting("pinned_worktrees", kept);
}

/** Carries `from`'s PR record and pin across to `to` after a rename (see
 * `movePrState`), then re-selects so the pane picks up the new id. */
export function moveWorktreeState(from: string, to: string): void {
  movePrState(from, to);
  moveChecksState(from, to);
  const pinned = useStore.getState().settings.pinned_worktrees;
  if (pinned.includes(from)) {
    toggleSetting(
      "pinned_worktrees",
      pinned.map((p) => (p === from ? to : p)),
    );
  }
  // Overwriting `to` is safe: the backend refuses a rename onto a live
  // worktree, and a removed one's entry went in `finishRowExit`.
  const seen = useStore.getState().seenCheckFailures.get(from);
  if (seen) {
    useStore.setState((s) => {
      const next = new Map(s.seenCheckFailures);
      next.delete(from);
      next.set(to, seen);
      return { seenCheckFailures: next };
    });
  }
  const paneErrors = useStore.getState().paneErrors.get(from);
  if (paneErrors) {
    useStore.setState((s) => {
      const next = new Map(s.paneErrors);
      next.delete(from);
      next.set(to, paneErrors);
      return { paneErrors: next };
    });
  }
  const closed = useStore.getState().closedChangeDirs.get(from);
  if (closed) {
    useStore.setState((s) => {
      const closedChangeDirs = new Map(s.closedChangeDirs);
      closedChangeDirs.delete(from);
      closedChangeDirs.set(to, closed);
      return { closedChangeDirs };
    });
  }
  if (useStore.getState().selectedId === from) {
    useStore.setState({ selectedId: to });
  }
}
