import { Loader2 } from "lucide-react";
import { pollSaysMerged, prRecordKnown, settledPrInfo } from "../lib/pr";
import { askClaudeToRebase, rebaseWorktree } from "../lib/worktrees";
import { useStore } from "../store";
import type { PrInfo, Worktree } from "../types";
import { isMergeComplete, wtId } from "../utils";
import { Button } from "./Button";
import { Tooltip } from "./Tooltip";

type RebaseButtonState =
  | { kind: "hidden" }
  | { kind: "note"; text: string }
  | { kind: "rebase" };

export function rebaseButtonState(
  wt: Worktree,
  prInfo: PrInfo | null = null,
  justMerged = false,
): RebaseButtonState {
  const st = wt.status;
  // A merged branch has nothing left to rebase, even when the local ancestry
  // check still reports a conflict: a squash merge rewrites the commit, so
  // `base` has moved in a way `conflicts_with_base` sees as divergent forever.
  // `MergeButton` already shows "Remove" in that state, so offering "Rebase"
  // beside it (see DEV-9) was pure noise.
  //
  // Checked here rather than by the caller so every caller — including tests
  // and any future surface — gets it: a merged worktree with the defaults
  // (`prInfo: null`, `justMerged: false`) still hides the button via
  // `merged_into_base`. Pass the caller's live `prInfo`/`justMerged` when it
  // has them, so a squash-merged PR (which local ancestry can't see) hides it
  // too.
  if (isMergeComplete(st, prInfo, justMerged)) return { kind: "hidden" };
  if (!st?.conflicts_with_base) return { kind: "hidden" };
  const dirty = st.staged + st.modified + st.untracked;
  if (dirty > 0) {
    return { kind: "note", text: "Uncommitted changes" };
  }
  return { kind: "rebase" };
}

/** Offers to rebase a worktree's branch onto its base once
 * `GitStatus.conflicts_with_base` says a plain merge would conflict.
 * Rendered alongside `MergeButton` in the same two surfaces — and hidden once
 * the branch is merged (`isMergeComplete`), since a squash-merged PR keeps
 * reporting a conflict with the base it was already merged into.
 *
 * `mode` picks how the rebase actually happens:
 * - `"direct"` (default, `WorktreeHoverCard`): corral runs `git rebase`
 *   itself and auto-aborts on the first conflict.
 * - `"chat"` (`ChangesPane` only): asks the active agent session to do the
 *   rebase and work through conflicts instead. Only safe where `wt` is
 *   always the currently-selected worktree — see `askClaudeToRebase`'s doc
 *   comment. `base` is required in this mode since that's what gets named
 *   in the prompt/instructions. */
export function RebaseButton({
  wt,
  mode = "direct",
  base,
}: {
  wt: Worktree;
  mode?: "direct" | "chat";
  base?: string | null;
}) {
  const id = wtId(wt);
  const rebasing = useStore((s) => s.rebasingIds.has(id));
  const justMerged = useStore((s) => s.justMergedIds.has(id));
  const prByWtId = useStore((s) => s.prByWtId);
  // Patience only: with no live record this app-run *and* no poll-reported
  // merge (`pollSaysMerged`), wait for the record's own `syncPr` (DEV-81)
  // rather than act on a poll-reported open PR that could hide a merge. The
  // merged arm isn't a leak past that gate — a merged PR has nothing left to
  // rebase, so `rebaseButtonState` below hides the button anyway.
  if (!prRecordKnown(wt, prByWtId) && !pollSaysMerged(wt, prByWtId)) {
    return null;
  }
  const prInfo = settledPrInfo(wt, prByWtId);
  const state = rebaseButtonState(wt, prInfo, justMerged);

  if (state.kind === "hidden") return null;
  if (state.kind === "note") {
    return (
      <span
        className="text-muted text-label whitespace-nowrap"
        title={state.text}
      >
        {state.text}
      </span>
    );
  }
  if (mode === "chat") {
    return (
      <Tooltip label={base ? undefined : "Couldn't detect a base branch"}>
        <Button
          variant="ghost"
          disabled={!base}
          onClick={() => base && askClaudeToRebase(wt, base)}
        >
          Rebase
        </Button>
      </Tooltip>
    );
  }
  if (rebasing) {
    return (
      <Button
        variant="ghost"
        disabled
        className="inline-flex items-center justify-center gap-1.5 min-w-28"
      >
        <Loader2 size={14} className="animate-spin" />
        Rebasing…
      </Button>
    );
  }
  return (
    <Button variant="ghost" onClick={() => rebaseWorktree(wt)}>
      Rebase
    </Button>
  );
}
