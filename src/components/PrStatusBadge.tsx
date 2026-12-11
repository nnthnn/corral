import clsx from "clsx";
import {
  GitBranchPlus,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from "lucide-react";
import type { PrInfo } from "../types";

/** A PR's state as a word, for the badge.
 *
 * Lowercase on purpose: the badge is a small *label* in a dense header, not a
 * sentence and not a button. Title case ("No PR yet") read as prose next to
 * the muted PR number beside it, so the whole chip shipped louder than the
 * information it carried.
 *
 * `none` deliberately drops the "yet" — beside `#61` in a header, the short
 * form is all that fits before the chip starts competing with the number. */
export const PR_STATUS_LABEL: Record<PrStateKey, string> = {
  draft: "draft",
  open: "open",
  merged: "merged",
  closed: "closed",
  none: "no PR",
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
        // 12px, ~20px tall, squared corners and a hairline — a *label*, not a
        // pill. The border is **muted, not `border-current`**: at full opacity
        // the state colour (especially merged's decorative purple) drew a
        // saturated 1px ring that, on a HiDPI display, read as a heavy
        // outline. The tint comes from the CSS rule's `rgb(currentColor / x)`
        // instead, so the ring is a faint echo of the text rather than a
        // second statement of it.
        "inline-flex h-5 shrink-0 -translate-y-px items-center gap-1 rounded-[3px] border px-1.5 text-[11px] font-medium leading-none",
        className,
      )}
    >
      <Icon size={12} />
      {PR_STATUS_LABEL[key]}
    </span>
  );
}
