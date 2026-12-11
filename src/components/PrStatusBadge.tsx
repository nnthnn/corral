import clsx from "clsx";
import {
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from "lucide-react";
import type { PrInfo } from "../types";

const PR_STATUS_LABEL: Record<"draft" | PrInfo["state"], string> = {
  draft: "Draft",
  open: "Open",
  merged: "Merged",
  closed: "Closed",
};

const STATUS_ICON = {
  draft: GitPullRequestDraft,
  open: GitPullRequest,
  merged: GitMerge,
  closed: GitPullRequestClosed,
} as const;

/** Colored status chip mirroring GitHub's own PR-state coloring, so the
 * pane's state matches what the user would see on github.com.
 *
 * Shared by the PR pane (beside the PR title) and `MainHead` (beside the
 * worktree's branch name, DEV-29), so the two surfaces can't describe one PR
 * differently. */
export function PrStatusBadge({ info }: { info: PrInfo }) {
  const key = info.is_draft ? "draft" : info.state;
  const Icon = STATUS_ICON[key];
  return (
    <span
      className={clsx(
        "pr-status-badge",
        key,
        // The title next to this badge is a larger heading font with
        // descenders (e.g. the "g"s in "backlog grooming"), which visually
        // shift its glyphs upward within its line box — a symmetric-padding
        // badge centered via flex `items-center` (which centers line boxes,
        // not glyph outlines) reads as sitting slightly too low against it.
        // A small upward nudge corrects for that without touching the
        // title's own line-height.
        "inline-flex shrink-0 -translate-y-px items-center gap-1.5 rounded-full px-2.5 py-1 text-sub font-medium",
      )}
    >
      <Icon size={13} />
      {PR_STATUS_LABEL[key]}
    </span>
  );
}
