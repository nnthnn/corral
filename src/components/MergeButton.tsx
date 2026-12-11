import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";
import { checksAreBlocking, checksBlockedNote, mergePr } from "../lib/checks";
import { prRecordKnown, resolvePr, settledPrInfo } from "../lib/pr";
import {
  askAgentToPreparePullRequest,
  mergeWorktree,
  openDeleteDialog,
} from "../lib/worktrees";
import { useStore } from "../store";
import type { CheckRun, PrInfo, Worktree } from "../types";
import { isFullyMerged, isMergeComplete, wtId } from "../utils";
import { Button } from "./Button";

export type MergeButtonState =
  | { kind: "hidden" }
  | { kind: "note"; text: string }
  | { kind: "merge" }
  | { kind: "remove" }
  | { kind: "open_pr" }
  | { kind: "push_updates" }
  | { kind: "merge_pr"; blocked: boolean; blockedByReview: boolean };

/** The pieces `ChangesPane` needs to lay the header out as
 * PR controls | status text | action buttons. `note` is the muted reason
 * (dirty tree, waiting checks, …), and `action` is the primary button/loader
 * (or `null` when the state has no action, e.g. blocked checks). */
export type MergeButtonContent = {
  state: MergeButtonState;
  note: string | null;
  action: ReactNode;
};

/** When there's nothing to merge or push, the button is hidden — but if the
 * worktree still has work in flight (uncommitted edits, unresolved
 * conflicts), surface a muted note instead of silence so the empty header
 * slot doesn't look broken or hide why there's no action available.
 *
 * Uncommitted changes take precedence over conflicts: either way the tree
 * must be clean before merging or rebasing, and this matches `RebaseButton`,
 * which shows alongside this one. */
function noteOrHidden(st: NonNullable<Worktree["status"]>): MergeButtonState {
  if (st.staged + st.modified + st.untracked > 0)
    return { kind: "note", text: "Uncommitted changes" };
  if (st.conflicts > 0) return { kind: "note", text: "Resolve conflicts" };
  return { kind: "hidden" };
}

/** Picks the one action the worktree header offers. Two PR inputs, on purpose:
 *
 * - `prInfo` (`resolvePr`) is what the *acting* arms may use — "Merge PR",
 *   "Push updates", "Open PR". A poll-reported PR is not evidence for those
 *   (it can be minutes old, and a poll-reported open PR can hide a merge), so
 *   they also wait on `known` (`prRecordKnown`).
 * - `settledInfo` (`settledPrInfo`) is what the *finished* arms use — only the
 *   "Remove" decision. It additionally honours a poll-reported merge, which is
 *   the one stale answer that costs nothing: `git branch -d` refuses an
 *   unmerged branch.
 *
 * `known` (`prRecordKnown`) is whether this app-run has a live answer for the
 * worktree's PR at all, not a PR's contents. Keep the inputs sharp: the acting
 * arms must not read `settledInfo`'s poll fallback, and the remove arm must not
 * be gated on `known` — each is deliberately blind to the other. */
function mergeButtonState(
  wt: Worktree,
  justMerged: boolean,
  prInfo: PrInfo | null,
  settledInfo: PrInfo | null,
  known: boolean,
  checks: CheckRun[] | undefined,
): MergeButtonState {
  const st = wt.status;
  if (!st) return { kind: "hidden" };
  const dirty = st.staged + st.modified + st.untracked;

  if (st.has_remote) {
    // Shared with `RebaseButton`: a merged PR means "Remove", even while the
    // local branch still looks ahead/conflicted after a squash merge.
    // Deliberately before the `known` gate below, and read off `settledInfo`:
    // removal is the one decision a poll-reported merge may settle, since
    // `git branch -d` refuses an unmerged branch, so a stale "merged" costs
    // nothing but a refusal — while leaving a finished worktree with no
    // action at all costs the user a dead end (`prRecordKnown` is often never
    // true for a local-only worktree or a `gh` that keeps failing).
    if (isMergeComplete(st, settledInfo, justMerged)) return { kind: "remove" };
    const prOpen = prInfo?.state === "open";
    if (!prOpen && st.commits_ahead_of_base === 0 && dirty === 0)
      return noteOrHidden(st);
    // No live answer for this worktree's PR this app-run: `prInfo` comes from
    // the coarse poll at best, so "open" and "no PR" are both unconfirmed.
    // Offering "Open PR" here asks the agent to create a second PR when one
    // may already exist; the selected worktree's own `syncPr` is on its way,
    // so hold the action until it answers (DEV-81).
    if (!known) return { kind: "note", text: "Checking PR…" };
    if (prOpen) {
      if (st.ahead > 0 || dirty > 0) {
        return { kind: "push_updates" };
      }
      // GitHub gates a merge on an outstanding required review just as hard as
      // on a red check: `gh pr merge` would refuse, and its refusal ("not
      // mergeable: reviews not approved") reads as corral being broken rather
      // than GitHub's rule. So hide the action and say why, the way a failing
      // check does (DEV-72). `review_decision` lives on the *status*
      // (`PrInfo`), so a status-only sync still carries the fresh verdict —
      // see `PrPane`'s note on DEV-84. Only `REVIEW_REQUIRED` blocks; an empty
      // decision means the repo requires no review, and `APPROVED` is GitHub
      // saying there is nothing left to wait for.
      const blockedByReview = prInfo.review_decision === "REVIEW_REQUIRED";
      return {
        kind: "merge_pr",
        blocked: blockedByReview || checksAreBlocking(checks),
        blockedByReview,
      };
    }
    return { kind: "open_pr" };
  }

  if (isFullyMerged(st, prInfo, justMerged)) return { kind: "remove" };
  if (st.commits_ahead_of_base === 0) return noteOrHidden(st);
  if (dirty > 0 || st.conflicts > 0) return noteOrHidden(st);
  return { kind: "merge" };
}

/** Shared state + rendered pieces for `MergeButton` and the Changes pane
 * header. Kept as a hook so `ChangesPane` can place the note and action in
 * separate layout slots without duplicating the merge-state logic. */
export function useMergeButtonContent(
  wt: Worktree | null,
  allowAgentActions = true,
): MergeButtonContent {
  const id = wt ? wtId(wt) : null;
  const justMerged = useStore((s) => (id ? s.justMergedIds.has(id) : false));
  const merging = useStore((s) => (id ? s.mergingIds.has(id) : false));
  const mergingPr = useStore((s) => (id ? s.mergingPrIds.has(id) : false));
  const preparingPr = useStore((s) => (id ? s.preparingPr.has(id) : false));
  const prByWtId = useStore((s) => s.prByWtId);
  // The status a *pure* decision would see, and the one the "finished" arms
  // get: the latter also honours a poll-reported merge when there's no live
  // record (`settledPrInfo`), so a squash-merged worktree stays removable even
  // when `gh` never answers — see `mergeButtonState`'s call.
  const livePrInfo = wt ? resolvePr(wt, prByWtId).info : null;
  const settledInfo = wt ? settledPrInfo(wt, prByWtId) : null;
  // Whether `prInfo` is a live answer at all, or a guess from the coarse poll
  // — see `prRecordKnown`.
  const known = wt ? prRecordKnown(wt, prByWtId) : false;
  const checks = useStore((s) => (id ? s.checksByWtId.get(id) : undefined));

  if (!wt) return { state: { kind: "hidden" }, note: null, action: null };

  const state = mergeButtonState(
    wt,
    justMerged,
    livePrInfo,
    settledInfo,
    known,
    checks,
  );
  const note =
    state.kind === "note"
      ? state.text
      : state.kind === "merge_pr" && state.blocked
        ? state.blockedByReview
          ? "Approval required"
          : checksBlockedNote(checks)
        : null;

  let action: ReactNode = null;
  if (state.kind === "remove") {
    action = (
      <Button variant="primary" onClick={() => openDeleteDialog(wt)}>
        Remove
      </Button>
    );
  } else if (state.kind === "open_pr" && allowAgentActions) {
    action = (
      <Button
        variant="primary"
        disabled={preparingPr}
        onClick={() => askAgentToPreparePullRequest(wt, "create")}
      >
        {preparingPr ? "Preparing PR…" : "Open PR"}
      </Button>
    );
  } else if (state.kind === "push_updates" && allowAgentActions) {
    action = (
      <Button
        variant="primary"
        disabled={preparingPr}
        onClick={() => askAgentToPreparePullRequest(wt, "update")}
      >
        {preparingPr ? "Preparing PR…" : "Push updates"}
      </Button>
    );
  } else if (state.kind === "merge_pr") {
    if (mergingPr) {
      action = (
        // `min-w-28` gives the loading state a floor instead of letting it
        // be sized purely by its (short) label. Without it, the Changes
        // column's crowded header — PR chip, note, Rebase, Review, this
        // button — can squeeze it until webkit ellipsises the text *without*
        // an ellipsis, which read as "Merging…" losing its tail. While a
        // merge is in flight this is the only control that matters, so it
        // keeps its width and takes the space from the note instead.
        <Button
          variant="primary"
          disabled
          className="inline-flex items-center justify-center gap-1.5 min-w-28"
        >
          <Loader2 size={14} className="animate-spin" />
          Merging…
        </Button>
      );
    } else if (!state.blocked) {
      action = (
        <Button variant="primary" onClick={() => mergePr(wt)}>
          Merge PR
        </Button>
      );
    }
  } else if (state.kind === "merge") {
    action = merging ? (
      // Same loading-state width as the PR arm above (see the comment there).
      <Button
        variant="primary"
        disabled
        className="inline-flex items-center justify-center gap-1.5 min-w-28"
      >
        <Loader2 size={14} className="animate-spin" />
        Merging…
      </Button>
    ) : (
      <Button variant="primary" onClick={() => mergeWorktree(wt)}>
        Merge to main
      </Button>
    );
  }

  return { state, note, action };
}

/** The worktree's primary git-workflow action (merge / open PR / push
 * updates / remove), derived from its status + PR state. Shared by
 * `ChangesPane` (the right-hand branch-diff pane) and `WorktreeHoverCard`
 * (the sidebar's compact hover panel) so the two surfaces never disagree
 * about what action is available.
 *
 * Renders no "View PR" link of its own: that lives with the PR-number
 * indicator instead, passed in as `children` (see below).
 *
 * `children` render *between* the status note and the action button — so the
 * Changes pane header can slot its PR controls in there, leaving the note
 * ("Waiting on checks…", "Uncommitted changes", …) reading to their left and
 * the action button on the far right. The Changes pane uses
 * `useMergeButtonContent` directly when it needs those pieces in separate
 * layout slots; this component is the compact `note + children + action`
 * composition used elsewhere (and by the hover card).
 */
export function MergeButton({
  wt,
  allowAgentActions = true,
  children,
}: {
  wt: Worktree;
  allowAgentActions?: boolean;
  children?: ReactNode;
}) {
  const { state, note, action } = useMergeButtonContent(wt, allowAgentActions);
  if (state.kind === "hidden") return children ?? null;
  return (
    <>
      {note && (
        <span className="text-muted text-label whitespace-nowrap" title={note}>
          {note}
        </span>
      )}
      {children}
      {action}
    </>
  );
}
