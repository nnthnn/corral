import clsx from "clsx";
import {
  GitBranchPlus,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from "lucide-react";
import type { PrInfo } from "../types";

/** A PR's state as a word, for the badge. */
export const PR_STATUS_LABEL: Record<PrStateKey, string> = {
  draft: "Draft",
  open: "Open",
  merged: "Merged",
  closed: "Closed",
  none: "No PR yet",
};

const STATUS_ICON = {
  // Same glyph `FeatureStatusIcon` draws for a worktree with no PR — a branch
  // with a `+`, i.e. work that hasn't been proposed yet.
  none: GitBranchPlus,
  draft: GitPullRequestDraft,
  open: GitPullRequest,
  merged: GitMerge,
  closed: GitPullRequestClosed,
} as const;

/** `none` is "this branch has no PR" — not a GitHub state, but the same chip
 * shape, so a card can state that fact where a PR's state would otherwise be
 * absent and silently unexplained. */
export type PrStateKey = "draft" | "open" | "merged" | "closed" | "none";

/** The badge's state key: a draft is its own state even while the PR is open. */
export function prStateKey(
  info: Pick<PrInfo, "state" | "is_draft">,
): PrStateKey {
  return info.is_draft ? "draft" : info.state;
}

/** Colored status chip mirroring GitHub's own PR-state coloring, so every
 * surface shows the same thing the user would see on github.com.
 *
 * Shared by the PR pane (beside the PR title), `MainHead` (beside the
 * worktree's branch name, DEV-29) and the sidebar's hover card — one
 * implementation, so they can't describe one PR differently. */
export function PrStatusBadge({
  info,
  className,
}: {
  /** Omitted for a "no PR yet" badge. */
  info?: PrInfo | null;
  className?: string;
}) {
  const key = info ? prStateKey(info) : "none";
  const Icon = STATUS_ICON[key];
  return (
    <span
      className={clsx(
        "pr-status-badge",
        key,
        // The PR pane renders this next to a heading whose descenders (the
        // "g"s in "backlog grooming") visually shift its glyphs upward within
        // the line box — a symmetric-padding badge centered via flex
        // `items-center` (which centers line boxes, not glyphs) reads as
        // sitting too low against it. A small upward nudge corrects it
        // without touching the heading's own line-height.
        //
        // 12px text in a ~22px pill: at `text-sub` it was the heaviest thing
        // in a hover card's header, louder than the PR title below it.
        "inline-flex h-[22px] shrink-0 -translate-y-px items-center gap-1 rounded-full px-2 text-[12px] font-medium leading-none",
        className,
      )}
    >
      <Icon size={12} />
      {PR_STATUS_LABEL[key]}
    </span>
  );
}
