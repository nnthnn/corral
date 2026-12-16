import { settledPrInfo } from "../lib/pr";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { isMergeComplete, isUnregistered, wtId } from "../utils";
import { AgentBriefing } from "./AgentBriefing";
import { Home } from "./Home";
import { UnregisteredWorktree } from "./UnregisteredWorktree";

/** Shown inside the agent pane, on top of `TerminalHost`, whenever the
 * selected worktree has no attached or running session — or when nothing is
 * selected at all. `AgentPane` decides *whether* to mount this; `Detail`
 * picks which of its empty states to show: nothing selected, or the
 * worktree's briefing (start/resume, or Remove once fully merged). */
export function Detail({
  wt,
  loadingTerminal = false,
}: {
  wt: Worktree | null;
  /** True once `start_session` has resolved with a running session but its
   * xterm entry hasn't been created yet — `AgentPane` keeps `Detail` mounted
   * through that gap instead of briefly rendering nothing (see its own
   * `loadingTerminal` comment), so this needs the same loading treatment as
   * `starting` even though `startingIds` has already cleared by then. */
  loadingTerminal?: boolean;
}) {
  const justMerged = useStore((s) =>
    wt ? s.justMergedIds.has(wtId(wt)) : false,
  );
  const prByWtId = useStore((s) => s.prByWtId);
  // "Done" as every other surface means it: `isMergeComplete` is the single
  // merged predicate the merge buttons, the Changes pane and the sidebar row
  // already share, so this empty state can't claim "Merged into <base>." over a
  // header that still offers Open PR / Merge PR for the same worktree (DEV-66).
  // It deliberately honours a poll-reported *merge* (see `settledPrInfo`)
  // because that is often the only evidence there is: a squash merge creates a
  // commit local ancestry never sees, and a `gh` that is unauthenticated or
  // offline never writes a record at all. Dropping that arm left the view on
  // "No agent in this pen." — inviting a new agent onto a branch that is
  // already merged — while the sidebar row and the Changes pane offered Remove.
  //
  // The difference from `isFullyMerged` that this fixes: for a *remote*
  // worktree, a PR-less branch that is merely an ancestor of base is not
  // "merged" until GitHub says so — local ancestry is the fallback only for a
  // worktree with no remote, exactly as `isMergeComplete` decides it.
  //
  // The poll's merge only decides here when the live record doesn't answer:
  // `pollSaysMerged` yields to any record that names a PR, so this can't
  // resurrect a merge GitHub has since reopened.
  const prInfo = wt ? settledPrInfo(wt, prByWtId) : null;
  const starting =
    useStore((s) => (wt ? s.startingIds.has(wtId(wt)) : false)) ||
    loadingTerminal;

  // Nothing selected: the home screen (what needs you, what's working).
  if (!wt) return <Home />;

  // A worktree whose directory isn't a git worktree at all (its `status` is
  // the `null` that `deriveLifecycleState` calls "broken") gets neither
  // briefing: there's nothing to merge, resume, or start. Its own state says
  // why, and offers the removal that clears the row.
  if (isUnregistered(wt)) return <UnregisteredWorktree wt={wt} />;

  // A merged worktree gets the same briefing (`AgentBriefing`'s `merged`
  // prop): what the work was and where it landed is the same question either
  // way, with Remove in place of Start/Resume.
  //
  // Scrolls rather than centring with `items-center`: the briefing is taller
  // than the other empty states, and a centred block taller than a short pane
  // would be clipped at both ends. `m-auto` on the block still centres it
  // whenever it fits.
  return (
    <div className="detail absolute inset-0 flex overflow-y-auto bg-bg">
      <AgentBriefing
        wt={wt}
        starting={starting}
        merged={isMergeComplete(wt.status, prInfo, justMerged)}
      />
    </div>
  );
}
