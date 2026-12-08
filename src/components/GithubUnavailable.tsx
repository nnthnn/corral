import { GitPullRequest } from "lucide-react";
import {
  githubFor,
  githubHeadline,
  githubNeedsGh,
  githubPrHint,
  openGithubSettings,
  refreshGithubCapability,
} from "../lib/github";
import { prRecordKnown } from "../lib/pr";
import { useStore } from "../store";
import type { GithubCapability, Worktree } from "../types";
import { Button } from "./Button";

/** The GitHub explanation for the selected worktree, or `null` when there is
 * nothing to explain. Reads the store itself so `TabBar` (which decides
 * whether to offer the PR tab at all) and `PrPane` (which can be open with no
 * PR) can't each hold their own copy of the rule.
 *
 * The `prKnown` half is `prRecordKnown`, not `resolvePr`: a record this
 * app-run wrote is a live answer, while the coarse poll's `pr_state` can be
 * minutes old and says nothing about whether a read is failing (DEV-69). */
export function useGithubPrHint(wt: Worktree): GithubCapability | null {
  const cap = useStore((s) => githubFor(s.github, wt.project));
  const prKnown = useStore((s) => prRecordKnown(wt, s.prByWtId));
  return githubPrHint(cap, wt, prKnown);
}

/** The PR tab's reason for not showing a PR, rendered in the PR pane in place
 * of an empty shell — and under the Agent tab when the PR tab has no PR to
 * show (see `TabBar`). Explains the state in one sentence and sends the user
 * to Settings, which holds the install/sign-in instructions.
 *
 * Deliberately not an error banner: `no_remote` has nothing to fix, and a
 * missing `gh` is a missing optional dependency, not a broken worktree. */
export function GithubUnavailable({ cap }: { cap: GithubCapability }) {
  const needsGh = githubNeedsGh(cap);
  return (
    <div className="m-6 flex items-start gap-3 rounded-lg border border-border bg-surface px-5 py-4">
      <GitPullRequest className="mt-0.5 size-5 shrink-0 text-muted" />
      <div className="min-w-0 flex-1">
        <h3 className="text-base font-semibold">{githubHeadline(cap)}</h3>
        <p className="mt-1 text-base text-muted">{cap.detail}</p>
        {needsGh && (
          <p className="mt-1 text-sub text-muted">
            The PR tab, checks, and merge need the <code>gh</code> CLI, signed
            in. Everything else — worktrees, agents, Run, diffs — works without
            it.
          </p>
        )}
      </div>
      <Button
        variant="ghost"
        className="shrink-0 gap-1.5 px-3 py-1.5 text-sub"
        onClick={() => {
          openGithubSettings();
          // Settings' GitHub section asks the machine-wide question; re-ask so
          // a fix made since selection (a `gh auth login` in another window)
          // shows up instead of a stale verdict.
          refreshGithubCapability();
        }}
      >
        GitHub settings
      </Button>
    </div>
  );
}
