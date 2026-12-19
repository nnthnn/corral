import { openUrl } from "@tauri-apps/plugin-opener";
import clsx from "clsx";
import {
  ArrowDown,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  ExternalLink,
  FileDiff,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  MessageSquare,
  RefreshCw,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  addCheckToChat,
  addCommentsToChat,
  checksArePending,
  fetchPrChecks,
  formatPrCommentLocation,
  markPrReady,
  reviewThreadComments,
} from "../lib/checks";
import { githubFor, githubPrHint } from "../lib/github";
import { clearPaneError, usePaneError } from "../lib/pane-errors";
import {
  isLivePr,
  prDetailsFetching,
  prDetailsParkedFor,
  type ResolvedPr,
  resolvePr,
  syncPrTracked,
} from "../lib/pr";
import { buildPrTimeline, type TimelineItem } from "../lib/pr-timeline";
import { type PaneError, useStore } from "../store";
import type {
  CheckRun,
  ChecksSummary,
  PrComment,
  PrCommit,
  PrInfo,
  PrReview,
  PrReviewThread,
  Worktree,
} from "../types";
import { checksWereFetched, relativeTime, wtId } from "../utils";
import { Button } from "./Button";
import { GithubUnavailable } from "./GithubUnavailable";
import { LassoSpinner } from "./LassoSpinner";
import { MarkdownPreview } from "./MarkdownPreview";
import { PaneErrorBanner } from "./PaneError";
import styles from "./PrPane.module.css";
import { PrStatusBadge } from "./PrStatusBadge";
import { SkeletonGroup, SkeletonLine } from "./Skeleton";
import { Tooltip } from "./Tooltip";

/** "Nothing known about this PR's checks yet" — distinct from a fetched,
 * genuinely empty list only via `checksKnown`, so callers must not treat a
 * zero `total` here as "no CI configured". */
const ZERO_CHECKS: ChecksSummary = { total: 0, pending: 0, failed: 0 };

/** Auto-retry schedule for a failed pane refresh: 2s, 4s, 8s, 16s, then give
 * up and wait for a manual Refresh (or a new tab activation). Bounded so a
 * genuinely broken `gh` doesn't become a `gh` storm; a transient network
 * hiccup recovers without the user having to notice the banner. */
const RETRY_BASE_MS = 2_000;
const MAX_AUTO_RETRIES = 4;

/** Round GitHub-style author avatar. We only have logins (no avatar URLs from
 * `gh`), so this renders the login's initials on a warm surface — enough to
 * make the timeline read like GitHub's. */
function Avatar({ name }: { name: string }) {
  const initials =
    name
      .replace(/[^a-zA-Z0-9]/g, "")
      .slice(0, 2)
      .toUpperCase() || "?";
  return (
    <span
      aria-hidden
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-surface-2 text-[9px] font-semibold leading-none text-muted"
    >
      {initials}
    </span>
  );
}

function CheckStatusIcon({ bucket }: { bucket: CheckRun["bucket"] }) {
  if (bucket === "pass")
    return <CircleCheck size={16} className="text-success" />;
  if (bucket === "fail") return <CircleX size={16} className="text-danger" />;
  if (bucket === "pending") return <LassoSpinner className="size-4" />;
  return <span className="text-muted">—</span>;
}

function CheckRow({ wt, check }: { wt: Worktree; check: CheckRun }) {
  return (
    <div className="flex items-center gap-3 border-t border-border px-3 py-2.5 first:border-t-0 hover:bg-surface-2/60">
      <CheckStatusIcon bucket={check.bucket} />
      <span className="min-w-0 flex-1 truncate text-base">{check.name}</span>
      <span className="text-sub text-muted">{check.workflow}</span>
      {check.bucket === "fail" && (
        <Button
          variant="ghost"
          className="px-2 py-1 text-sub"
          onClick={() => addCheckToChat(wt, check)}
        >
          Add to chat
        </Button>
      )}
      <Tooltip label="View on GitHub">
        <a
          href={check.url}
          target="_blank"
          rel="noreferrer"
          aria-label="View on GitHub"
          className="text-muted hover:text-text"
        >
          <ExternalLink size={16} />
        </a>
      </Tooltip>
    </div>
  );
}

const CHECK_GROUPS: { label: string; buckets: CheckRun["bucket"][] }[] = [
  { label: "Failed", buckets: ["fail", "cancel"] },
  { label: "In progress", buckets: ["pending"] },
  { label: "Passed", buckets: ["pass"] },
  { label: "Skipped", buckets: ["skipping"] },
];

/** Human label + tone for one review state, mirroring GitHub's review chips. */
function reviewStatus(state: string): {
  label: string;
  tone: "success" | "danger" | "muted";
} {
  switch (state) {
    case "APPROVED":
      return { label: "Approved", tone: "success" };
    case "CHANGES_REQUESTED":
      return { label: "Changes requested", tone: "danger" };
    case "DISMISSED":
      return { label: "Dismissed", tone: "muted" };
    default:
      return { label: "Commented", tone: "muted" };
  }
}

function ReviewRow({ review, prUrl }: { review: PrReview; prUrl?: string }) {
  const status = reviewStatus(review.state);
  return (
    <div className="flex items-center gap-3 border-t border-border px-3 py-2.5 first:border-t-0 hover:bg-surface-2/60">
      <Avatar name={review.author} />
      <span className="min-w-0 flex-1 truncate text-base">{review.author}</span>
      <span
        className={clsx(
          "text-sub",
          status.tone === "success" && "text-success",
          status.tone === "danger" && "text-danger",
          status.tone === "muted" && "text-muted",
        )}
      >
        {status.label}
      </span>
      <span className="shrink-0 text-sub text-muted">
        {relativeTime(new Date(review.submitted_at).getTime() / 1000)}
      </span>
      {prUrl && (
        <Tooltip label="View review on GitHub">
          <a
            href={prUrl}
            target="_blank"
            rel="noreferrer"
            aria-label="View review on GitHub"
            className="text-muted hover:text-text"
          >
            <ExternalLink size={16} />
          </a>
        </Tooltip>
      )}
    </div>
  );
}

function CheckGroup({
  wt,
  label,
  checks: groupChecks,
}: {
  wt: Worktree;
  label: string;
  checks: CheckRun[];
}) {
  const [open, setOpen] = useState(true);
  if (groupChecks.length === 0) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="border-t border-border first:border-t-0">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-2 border-none bg-transparent px-3 py-2 text-left text-inherit [font:inherit] hover:bg-surface-2/40"
        onClick={() => setOpen((o) => !o)}
      >
        <Chevron size={14} className="text-muted" />
        <span className="text-sub font-medium uppercase tracking-[0.6px] text-muted">
          {label} {groupChecks.length}
        </span>
      </button>
      {open && (
        <div className="flex flex-col">
          {groupChecks.map((c) => (
            <CheckRow key={c.url} wt={wt} check={c} />
          ))}
        </div>
      )}
    </div>
  );
}

/** The verb GitHub puts in a timeline header. Reviews with a body show up in
 * the same comment timeline on github.com, tagged with what the reviewer did
 * — say so instead of calling an approval "commented". */
function commentAction(reviewState: string): string {
  switch (reviewState) {
    case "APPROVED":
      return "approved these changes";
    case "CHANGES_REQUESTED":
      return "requested changes";
    case "DISMISSED":
      // The state of a review someone else dismissed, not something the
      // reviewer did.
      return "reviewed (since dismissed)";
    default:
      return "commented";
  }
}

/** Tone for a review state, shared by the timeline's markers and headers. */
type Tone = "success" | "danger" | "warning" | "muted";

function reviewTone(reviewState: string): Tone {
  return reviewStatus(reviewState).tone;
}

const TONE_TEXT: Record<Tone, string> = {
  success: "text-success",
  danger: "text-danger",
  warning: "text-warning",
  muted: "text-muted",
};

/** "· 2 hours ago" for an ISO timestamp, or nothing for a missing one. */
function ago(iso: string): string {
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? "" : ` · ${relativeTime(ms / 1000)}`;
}

/** The PR's description: a card with no author chrome (the timeline's
 * "opened" row says who and when). */
function DescriptionCard({ body, wt }: { body: string; wt: Worktree }) {
  return (
    <section
      aria-label="Description"
      className="max-h-[25vh] overflow-y-auto rounded-md border border-border bg-surface px-4 py-3"
    >
      {body.trim() === "" ? (
        <p className="text-sub text-muted">No description provided.</p>
      ) : (
        <MarkdownPreview wt={wt} path="" text={body} compact />
      )}
    </section>
  );
}

/** The square marker on the timeline's rail. `dashed` is the "Now" row: a
 * state, not an event. `inCard` nudges it down to the card header's line. */
function TimelineMarker({
  tone = "muted",
  dashed = false,
  inCard = false,
  children,
}: {
  tone?: Tone;
  dashed?: boolean;
  inCard?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      aria-hidden
      className={clsx(
        "relative flex size-6 shrink-0 items-center justify-center rounded-md border bg-bg",
        dashed ? "border-dashed border-muted" : "border-border",
        !dashed && tone === "success" && "border-success/60",
        !dashed && tone === "danger" && "border-danger/60",
        TONE_TEXT[tone],
        inCard && "mt-2",
      )}
    >
      {children}
    </span>
  );
}

/** A one-line timeline entry: marker, then a sentence. */
function TimelineLine({
  marker,
  children,
}: {
  marker: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex items-center gap-3 text-base">
      {marker}
      <span className="min-w-0">{children}</span>
    </li>
  );
}

/** `gh pr view --json commits` stops here: its query asks for the first 100
 * and doesn't page. */
const GH_COMMIT_LIMIT = 100;

/** How many of a commit run show before "Show N more": a branch pushed before
 * its PR was opened can carry dozens. */
const COMMITS_SHOWN = 5;

function CommitRun({ commits, at }: { commits: PrCommit[]; at: string }) {
  const [expanded, setExpanded] = useState(false);
  const authors = [...new Set(commits.map((c) => c.author).filter(Boolean))];
  const shown = expanded ? commits : commits.slice(0, COMMITS_SHOWN);
  const hidden = commits.length - shown.length;
  return (
    <li className="flex items-start gap-3 text-base">
      <TimelineMarker>
        <GitCommitHorizontal size={13} />
      </TimelineMarker>
      <div className="flex min-w-0 flex-col gap-1.5 pt-0.5">
        <span>
          {authors.length > 0 && (
            <span className="font-semibold">{authors.join(", ")} </span>
          )}
          <span className="text-muted">
            pushed {commits.length} commit{commits.length === 1 ? "" : "s"}
            {ago(at)}
          </span>
        </span>
        <ul className="flex flex-col gap-1">
          {shown.map((commit) => (
            <li key={commit.oid} className="flex min-w-0 gap-2.5">
              <code className="shrink-0 font-mono text-sub text-muted">
                {commit.oid.slice(0, 7)}
              </code>
              <span className="min-w-0 truncate">{commit.headline}</span>
            </li>
          ))}
        </ul>
        {hidden > 0 && (
          <button
            type="button"
            className="self-start text-sub text-muted hover:text-text"
            onClick={() => setExpanded(true)}
          >
            Show {hidden} more
          </button>
        )}
      </div>
    </li>
  );
}

/** A comment, or a review with a body, as a card on the timeline. Inline
 * review comments are not part of this card — they render as their own
 * `ThreadCard`s (one per file/line, with their replies and resolved state),
 * the way github.com shows a Bugbot-style review's findings. */
function CommentCard({
  comment,
  wt,
  readOnly = false,
}: {
  comment: PrComment;
  wt: Worktree;
  /** Settled (merged/closed) PR history: no "Add to chat" — the PR is done,
   * and reading its record doesn't imply there's something left to act on. */
  readOnly?: boolean;
}) {
  const tone = reviewTone(comment.review_state);
  const isReview = comment.review_state !== "";
  const hasBody = comment.body.trim() !== "";
  return (
    <li className="flex items-start gap-3">
      <TimelineMarker tone={tone} inCard>
        {isReview ? <FileDiff size={13} /> : <MessageSquare size={13} />}
      </TimelineMarker>
      <article className="min-w-0 flex-1 overflow-hidden rounded-md border border-border bg-surface">
        <header className="flex items-center gap-2 border-b border-border px-3.5 py-2 text-base">
          <span className="font-semibold">{comment.author}</span>
          <span className="min-w-0">
            <span className={TONE_TEXT[tone]}>
              {commentAction(comment.review_state)}
            </span>
            <span className="whitespace-nowrap text-muted">
              {ago(comment.created_at)}
            </span>
          </span>
          {!readOnly && (
            <Button
              variant="ghost"
              className="ml-auto shrink-0 px-2 py-1 text-sub"
              onClick={() => void addCommentsToChat(wt, [comment])}
            >
              Add to chat
            </Button>
          )}
        </header>
        <div className="px-3.5 py-3">
          {hasBody ? (
            <MarkdownPreview wt={wt} path="" text={comment.body} compact />
          ) : (
            <p className="text-sub text-muted">No content.</p>
          )}
        </div>
      </article>
    </li>
  );
}

/** One inline review thread — github.com's collapsible conversation box: a
 * header naming the file/line (and a resolved badge when a reviewer closed
 * it), the root comment, then its replies indented beneath it. A thread that
 * hasn't been resolved starts expanded; a resolved one starts folded to its
 * header so a review full of already-handled findings doesn't bury the rest
 * of the timeline. */
function ThreadCard({
  thread,
  wt,
  readOnly = false,
}: {
  thread: PrReviewThread;
  wt: Worktree;
  /** Settled (merged/closed) PR history: no "Add to chat". */
  readOnly?: boolean;
}) {
  const [open, setOpen] = useState(!thread.resolved);
  const [root, ...replies] = thread.comments;
  if (!root) return null;
  const location =
    thread.line !== null
      ? {
          path: thread.path,
          line: thread.line,
          base_side: thread.base_side,
          outdated: thread.outdated,
        }
      : null;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li className="flex items-start gap-3">
      <TimelineMarker tone={thread.resolved ? "muted" : "warning"} inCard>
        <FileDiff size={13} />
      </TimelineMarker>
      <article className="min-w-0 flex-1 overflow-hidden rounded-md border border-border bg-surface">
        <header className="flex items-center gap-2 border-b border-border px-3.5 py-2 text-base">
          <button
            type="button"
            aria-expanded={open}
            aria-label={
              open ? "Collapse review thread" : "Expand review thread"
            }
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-none bg-transparent p-0 text-left text-inherit [font:inherit]"
            onClick={() => setOpen((o) => !o)}
          >
            <Chevron size={14} className="shrink-0 text-muted" />
            {location && (
              <Tooltip label={root.url ? "View on GitHub" : null}>
                <button
                  type="button"
                  className="min-w-0 truncate text-left font-mono text-sub text-text hover:underline"
                  onClick={() => root.url && openUrl(root.url)}
                >
                  {formatPrCommentLocation(location)}
                </button>
              </Tooltip>
            )}
            <span
              className={clsx(
                "ml-auto shrink-0 rounded-full border px-2 py-0.5 text-[11px] leading-tight",
                thread.resolved
                  ? "border-success/50 text-success"
                  : "border-warning/50 text-warning",
              )}
            >
              {thread.resolved ? "Resolved" : "Open"}
            </span>
          </button>
          {!readOnly && (
            <Button
              variant="ghost"
              className="shrink-0 px-2 py-1 text-sub"
              onClick={() =>
                void addCommentsToChat(wt, reviewThreadComments(thread))
              }
            >
              Add to chat
            </Button>
          )}
        </header>
        {!open && thread.resolved && thread.resolved_by && (
          <p className="px-3.5 py-2 text-sub text-muted">
            {thread.resolved_by} marked this conversation as resolved.
          </p>
        )}
        {open && (
          <div className="flex flex-col">
            <ThreadMessage comment={root} wt={wt} />
            {replies.length > 0 && (
              <div className="flex flex-col border-t border-border">
                {replies.map((reply) => (
                  <ThreadMessage key={reply.id} comment={reply} wt={wt} reply />
                ))}
              </div>
            )}
          </div>
        )}
      </article>
    </li>
  );
}

/** One message inside a review thread: author + time, then the markdown. A
 * reply is indented under the root it answers. */
function ThreadMessage({
  comment,
  wt,
  reply = false,
}: {
  comment: PrComment;
  wt: Worktree;
  reply?: boolean;
}) {
  return (
    <div
      className={clsx(
        "flex flex-col gap-1 px-3.5 py-2.5",
        reply && "border-t border-border/60 bg-bg/40 pl-7",
      )}
    >
      <span className="flex min-w-0 items-center gap-2 text-sub text-muted">
        <span className="font-semibold text-text">{comment.author}</span>
        <span className="whitespace-nowrap">{ago(comment.created_at)}</span>
        {comment.url && (
          <Tooltip label="View on GitHub">
            <a
              href={comment.url}
              target="_blank"
              rel="noreferrer"
              aria-label="View on GitHub"
              className="ml-auto text-muted hover:text-text"
            >
              <ExternalLink size={13} />
            </a>
          </Tooltip>
        )}
      </span>
      <MarkdownPreview wt={wt} path="" text={comment.body} compact />
    </div>
  );
}

/** A review with nothing to read, as one line: "sarah approved these
 * changes". */
function ReviewLine({ review }: { review: PrReview }) {
  const tone = reviewTone(review.state);
  const Icon =
    review.state === "APPROVED"
      ? Check
      : review.state === "CHANGES_REQUESTED"
        ? FileDiff
        : CircleSlash;
  return (
    <TimelineLine
      marker={
        <TimelineMarker tone={tone}>
          <Icon size={13} />
        </TimelineMarker>
      }
    >
      <span className="font-semibold">{review.author}</span>{" "}
      <span className={TONE_TEXT[tone]}>{commentAction(review.state)}</span>
      <span className="text-muted">{ago(review.submitted_at)}</span>
    </TimelineLine>
  );
}

function TimelineEntry({
  item,
  wt,
  readOnly = false,
}: {
  item: TimelineItem;
  wt: Worktree;
  readOnly?: boolean;
}) {
  switch (item.kind) {
    case "opened":
      return (
        <TimelineLine
          marker={
            <TimelineMarker tone="success">
              <GitPullRequest size={13} />
            </TimelineMarker>
          }
        >
          <span className="font-semibold">{item.author}</span>{" "}
          <span className="text-muted">
            opened this pull request{ago(item.at)}
          </span>
        </TimelineLine>
      );
    case "commits":
      return <CommitRun commits={item.commits} at={item.at} />;
    case "comment":
      return <CommentCard comment={item.comment} wt={wt} readOnly={readOnly} />;
    case "review":
      return <ReviewLine review={item.review} />;
    case "thread":
      return <ThreadCard thread={item.thread} wt={wt} readOnly={readOnly} />;
  }
}

function timelineKey(item: TimelineItem): string {
  switch (item.kind) {
    case "opened":
      return "opened";
    case "commits":
      return `commits:${item.commits[0].oid}`;
    case "comment":
      return item.comment.id;
    case "review":
      return `review:${item.review.author}:${item.review.submitted_at}`;
    case "thread":
      return `thread:${item.thread.id}`;
  }
}

/** Fixed placeholder widths for the details-driven sections of the pane. They
 * are layout scaffolding — the slot's height matches the real content, so the
 * swap to the loaded pane doesn't shift everything under it. */
const DESCRIPTION_LINES = ["96%", "88%", "72%", "80%", "54%"];
const TIMELINE_LINES = [
  ["90%", "64%"],
  ["84%", "58%"],
  ["92%", "70%"],
];
/** One row of placeholder text on the timeline. The key is the first line's
 * width (unique within `TIMELINE_LINES`), so the rows never need array
 * indices. */
function TimelineSkeletonRow({
  first,
  second,
}: {
  first: string;
  second: string;
}) {
  return (
    <li className="flex items-start gap-3">
      <span className="block size-6 shrink-0 rounded-md border border-border bg-bg" />
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
        <SkeletonLine width={first} />
        <SkeletonLine width={second} />
      </div>
    </li>
  );
}

/** The description card while the PR's details are still being read. Same
 * frame as `DescriptionCard` (border, radius, padding, max height) so the
 * card doesn't jump when its markdown lands. */
function DescriptionSkeleton() {
  return (
    <div
      aria-busy="true"
      className="flex max-h-[25vh] flex-col gap-3 overflow-hidden rounded-md border border-border bg-surface px-4 py-3"
    >
      {DESCRIPTION_LINES.map((width) => (
        <SkeletonLine key={width} width={width} />
      ))}
    </div>
  );
}

/** The timeline while the details are still on their way: a few rows along
 * the rail (marker, a line of text, a shorter line under it). Matches the
 * timeline's gap and marker size, so the real entries land in place. */
function TimelineSkeleton() {
  return (
    <div className="relative">
      <span
        aria-hidden
        className="absolute top-3 bottom-3 left-[11px] w-0.5 bg-border"
      />
      <ol aria-hidden className="relative flex flex-col gap-4">
        {TIMELINE_LINES.map(([first, second]) => (
          <TimelineSkeletonRow key={first} first={first} second={second} />
        ))}
      </ol>
    </div>
  );
}

/** The heading's "#70 [open]" tail. One unbreakable run, so a long title
 * wraps the number and badge to the next line together instead of leaving the
 * badge alone (and indented by its margin) on a line of its own. The space
 * before it stays outside, so the title can still break there. */
function NumberAndBadge({ info }: { info: PrInfo }) {
  return (
    <>
      {" "}
      <span className="whitespace-nowrap">
        <span className="font-normal text-muted">#{info.number}</span>
        <PrStatusBadge info={info} className="ml-3 align-middle" />
      </span>
    </>
  );
}

/** One of the status card's stat buttons: a label, its value, an affordance. */
function StatButton({
  label,
  value,
  tone = "muted",
  icon,
  ariaLabel,
  expanded,
  disabled = false,
  onClick,
}: {
  label: string;
  /** A string once known, or a placeholder while the value is still on its
   * way. */
  value: ReactNode;
  tone?: Tone | "text";
  /** Omitted while there's nothing sensible for the affordance to say (the
   * Checks column's chevron only appears once a check list is known). */
  icon?: ReactNode;
  ariaLabel: string;
  expanded?: boolean;
  /** While a column's value is a placeholder there is nothing to expand, so
   * the button doesn't claim to be expandable (or toggle a section whose
   * content is the same placeholder). */
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
      className="flex min-w-0 items-center gap-2 bg-transparent px-4 py-2.5 text-left text-base text-inherit [font:inherit] hover:bg-surface-2/50 disabled:cursor-default disabled:hover:bg-transparent"
    >
      <span className="shrink-0 text-muted">{label}</span>
      <span
        className={clsx(
          "min-w-0 truncate",
          tone === "text" ? "text-text" : TONE_TEXT[tone],
        )}
      >
        {value}
      </span>
      {icon !== undefined && (
        <span className="ml-auto shrink-0 text-muted">{icon}</span>
      )}
    </button>
  );
}

/** What the pane's latest refresh learned about `id`, recorded as the outcome
 * of *that* refresh, so a later success replaces an earlier failure. Plain
 * booleans rather than the `PrSyncResult` itself: they're read once, when the
 * refresh settles, and never depend on when a render happens to look at the
 * result object. */
interface LastSync {
  id: string;
  /** `syncPr` couldn't answer `pr_read` (a forced read while `gh` is down,
   * say), so nothing about the PR was learned or re-confirmed. */
  statusFailed: boolean;
  /** The read answered but this refresh ended without usable details for the
   * PR it named. A `gh pr view` answers both halves together now, so a live
   * PR that was read *has* details; what this catches is the read erroring
   * while an older record still names a PR, which is the one case a surface
   * has a PR to show and nothing to describe it with. It is not "the record
   * went unwritten": a dropped write whose fetch succeeded leaves
   * `details: true`, and the store's record already says whatever landed.
   *
   * This used to be a pair (`detailsFailed` + `answeredNull`). The second
   * arm is gone because a read that names a PR always brings its details —
   * the "succeeded and answered nothing" contradiction is exactly what one
   * request rules out (DEV-80). */
  noDetails: boolean;
  /** `fetchPrChecks` failed. */
  checksFailed: boolean;
  /** What the failed `pr_read` said, when it said anything — shown beside
   * the generic sentence so a timeout or rate limit isn't mistaken for a
   * broken `gh` login. `null` when there is no message to add. */
  prError?: string | null;
  /** Same for a failed `pr_checks`. */
  checksError?: string | null;
}

/** The part of `LastSync` `prDetailsState` reads — kept separate so tests can
 * reason about the rule without carrying a worktree id. */
type LastSyncOutcome = Pick<LastSync, "statusFailed" | "noDetails">;

/** What tells the states apart is what is (or isn't) still coming:
 *
 * - `fetching`: the details are still on their way — a fetch is owed for this
 *   version of the PR *and* something is actually running it or scheduled to:
 *   the pane's own refresh, a manual Refresh the user pressed, a PR mutation
 *   that forces a re-read, or the sidebar poll not having run its first tick
 *   yet. "Loading…" is honest here.
 * - `failed`: nothing is coming. Either a read ran and ended without details
 *   for the PR it shows — it errored while an older record still names a PR,
 *   or its own status read failed with nothing retained to fall back on — or
 *   the only thing that could fetch them (`usePrChecksPolling`) retried, the
 *   read failed, and the hook parked it for `FAILED_DETAILS_BACKOFF_TICKS`.
 *   That second half is why this takes a `detailsFetch` rather than just
 *   `prDetailsMissing`: the pane's own `LastSync` never hears about the hook's
 *   reads, so a parked failure is invisible in `last`. The one state that
 *   can't recover on its own gets its own caption instead of claiming to be
 *   loading forever.
 * - `none`: nothing is owed — a confirmed "no PR" (`known && info === null`).
 * - `unknown`: nothing has heard anything yet.
 *
 * `details` itself is the source of truth wherever it exists, however old: a
 * stale-but-present record (a push since it was read) still describes *this*
 * PR, so it renders regardless of what the last refresh did.
 *
 * Pure, so the pane and its tests (and the review gallery) share one rule.
 * `detailsFetch` is `prDetailsFetching`'s answer — passed in rather than
 * derived here so this module stays free of store reads, and so a caller that
 * has no store (the preview gallery) can say "fetching" explicitly. */
export type PrDetailsState =
  | "ready"
  | "fetching"
  | "failed"
  | "none"
  | "unknown";

/** One PR's details, as far as the pane's captions are concerned. */
export type DetailsFetch = "fetching" | "failed" | "idle";

export function prDetailsState(
  resolution: Pick<ResolvedPr, "info" | "details" | "known">,
  last: LastSyncOutcome | null,
  detailsFetch: DetailsFetch = "fetching",
): PrDetailsState {
  if (resolution.details) return "ready";
  if (resolution.info) {
    // A merged/closed PR's history is fetched once like an open PR's — it
    // only has no verdict to render, which is the render's concern, not
    // whether details are still owed.
    if (last?.statusFailed || last?.noDetails) return "failed";
    // Nothing is running for this version of the PR (the sidebar poll parked
    // a failed retry, or nothing fetched the details at all), so "Loading…"
    // would be a promise no one is keeping.
    if (detailsFetch === "failed" || detailsFetch === "idle") return "failed";
    return "fetching";
  }
  return resolution.known ? "none" : "unknown";
}

export function PrPane({
  wt,
  active = true,
}: {
  wt: Worktree;
  active?: boolean;
}) {
  const id = wtId(wt);
  // Both halves of the PR come from the one record, so the title/body below
  // can never describe a different PR than the status badge — `resolvePr`
  // withholds details that don't match the current PR's number. Subscribe to
  // the record map (stable between writes) and resolve during render, since
  // `resolvePr` returns a fresh object a selector would treat as a change.
  const prByWtId = useStore((s) => s.prByWtId);
  const { info: prInfo, details, known: prKnown } = resolvePr(wt, prByWtId);
  const checkList = useStore((s) => s.checksByWtId.get(id)) ?? [];
  const markingReady = useStore((s) => s.markingPrReadyIds.has(id));
  const paneError = usePaneError("pr", id);
  /** The banner's retry, matched to what failed and resolved at render: a
   * failed log fetch retries the same check by URL, or offers nothing once
   * that check has left the list (re-run, renamed). */
  function retryFor(error: PaneError): (() => void) | undefined {
    if (error.retry === "ready") return () => void markPrReady(wt);
    if (error.retry === "checkLog") {
      const check = checkList.find((c) => c.url === error.target);
      return check ? () => void addCheckToChat(wt, check) : undefined;
    }
    return undefined;
  }
  const [checksOpen, setChecksOpen] = useState(false);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Whether this PR's checks have *settled* — this app-run's live `pr_checks`
  // fetch for this worktree has resolved (possibly empty: a repo with no CI
  // configured). Derived from the store's `fetchedChecksIds` (set by
  // `fetchPrChecks` on success) rather than local state: local state dies with
  // the component, so with a local flag a pane unmounted while its fetch was
  // in flight, or one opened after the background poll already filled
  // `checksByWtId`, rendered "Loading checks…" over a list it already had.
  //
  // Subscribe to the set itself and ask it below, rather than selecting
  // `checksWereFetched(...)` directly: a selector returning a boolean compares
  // unequal on every store write, so this pane would re-render on every
  // unrelated update (each streamed chunk of session/run/setup output). The
  // set's identity only changes when a fetch records a result.
  const fetchedChecksIds = useStore((s) => s.fetchedChecksIds);
  const checksFetched = checksWereFetched(id, fetchedChecksIds);
  // Which refresh, if any, *failed* — derived from the result of the latest
  // one rather than an accumulating flag, so a later success clears it and a
  // later failure re-raises it, on mount/activation and the Refresh button
  // alike. `id` is carried along so a result that lands after the pane moved
  // to another worktree can't describe this one; the effect below then starts
  // again from nothing. The per-section captions read the flags off it: a
  // forced refresh that fails *details* alone (a `gh` hiccup on `gh pr view`,
  // with the status still answering) is a "couldn't load" for the body and
  // comments, not for the status the pane is still showing.
  const [lastSync, setLastSync] = useState<LastSync | null>(null);
  // Why there is no PR view, when the answer is GitHub itself rather than
  // "none opened yet" — see `githubPrHint`. `null` leaves the pane's normal
  // (possibly empty) shell alone.
  //
  // `prKnown: false` deliberately, unlike the tab and the header warning:
  // this pane's own mount refresh writes a record even when `gh` failed —
  // `syncPr` stores `{ read: null }` for a read that answered "no PR", and
  // leaves whatever was there when the read errored — so the mere existence
  // of a record says nothing about whether GitHub is reachable. What decides
  // it here is whether a PR is actually on screen, which is `prInfo` below.
  // `githubFor` (not `s.github`): the slot holds whichever project answered
  // last, and this pane must not caption this worktree with another's verdict.
  const githubCap = useStore((s) => githubFor(s.github, wt.project));
  const githubWhy = githubPrHint(githubCap, wt, false);
  // Which refresh owns the pane. Only the newest one may record its outcome:
  // an earlier fetch still in flight — a tab deactivated and reactivated, or
  // a Refresh button pressed over a slow one — settles *after* its successor,
  // and its answer is no longer the pane's latest word. `id` alone can't tell
  // those apart (same worktree, different activation), so this is a fresh
  // counter rather than a fact about the worktree. `syncPr`'s generation guard
  // does the same job one layer down, for the store.
  const refreshSeq = useRef(0);
  // How many automatic retries the current run of failures has used, and the
  // pending retry timer — see the retry effect below.
  const failures = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timelineRef = useRef<HTMLElement>(null);

  /** The pane's only refresh path — mount/tab-activation and the Refresh
   * button differ solely by `force`.
   *
   * - `force: false` (opening the tab, switching worktrees): cache-aware.
   *   Opening the tab is one `pr_read`, which the backend answers with one
   *   `gh pr view` — the same cost as any other refresh now, and the same
   *   answer whether or not the record looked current.
   * - `force: true` (the Refresh button): an explicit "ask GitHub again", so
   *   it doesn't join (or reuse) a sync that is already in flight.
   * - `checksOnly: true` (the auto-retry while the polling hook has parked
   *   the details retry): ask only for the check runs, leaving the parked
   *   details backoff alone. The previous `last.statusFailed`/`noDetails`
   *   are carried forward unchanged.
   *
   * Both flags reach `syncPr` through here and nowhere else, so the two
   * paths can't drift apart. A *rejected* fetch leaves whatever was cached in
   * place, so `PrSyncResult` is what says whether an answer arrived at all:
   * `info: undefined` for a failed read, `details: false` for a record whose
   * status answered but which has nothing to render. */
  function refresh({
    force = false,
    checksOnly = false,
  }: {
    force?: boolean;
    checksOnly?: boolean;
  } = {}) {
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    const details = checksOnly
      ? Promise.resolve(null)
      : syncPrTracked(wt, { force });
    Promise.all([details, fetchPrChecks(wt)]).then(([pr, checksOk]) => {
      // A refresh superseded by a newer one says nothing about the pane's
      // current state: recording it would show an old activation's failure
      // over a newer success (and vice versa), and the spinner belongs to
      // whichever refresh is newest too.
      if (seq !== refreshSeq.current) return;
      const checksErrors = useStore.getState().checksErrors;
      if (checksOnly) {
        // A checks-only retry keeps the details half's outcome as it was —
        // only the checks flag moves. It must never clear the details
        // failure: the details read didn't succeed (it was skipped), it is
        // still owed to the polling hook. The updater reads whatever `last`
        // is when the fetch settles, since a details result may have landed
        // in between.
        setLastSync((prev) =>
          prev?.id === id
            ? {
                ...prev,
                checksFailed: !checksOk,
                checksError: !checksOk ? (checksErrors.get(id) ?? null) : null,
              }
            : prev,
        );
        setRefreshing(false);
        return;
      }
      if (pr === null) return; // unreachable: `details` only resolves null for `checksOnly`
      // Read the result into plain booleans *here*, not in render: this
      // closure can run after the next render has begun (a fetch settling
      // while the tab is still mounted), and reading `pr`'s fields later —
      // or handing `pr` itself to `setLastSync` and reading it from the
      // state object in render — ties the outcome to a mutable object's
      // read timing. `statusFailed` + `noDetails` is everything the pane
      // ever needs: `!pr.details` alone can't tell a failed read from a
      // record that simply has none to show yet.
      //
      // A write *dropped* in favour of a newer sync's says nothing about
      // the pane, so it records nothing — but a dropped write is not a
      // failed read, which also stores nothing and is exactly what these
      // captions exist for. Keep the two apart: a failed `pr_read` is
      // reported with `info: undefined`, a dropped one with a real (or
      // `null`) `info`. Known-PR booleans are all false without a PR, so
      // one object covers "no PR", "no usable details" and "no answer yet"
      // without a second state to forget to clear.
      const statusFailed = pr.info === undefined;
      // A status-only answer (`wantDetails: false`) means this call joined a
      // `selectWorktree`/session-event read rather than doing its own. That
      // is "the details are still on their way", not "the details failed":
      // the polling hook's own fetch supplies them, so captioning this as a
      // failure would put "Check your connection" over a healthy fetch.
      // (`prDetailsState`'s `detailsFetch` is what says whether anything is
      // still coming — a parked poll falls back to "couldn't load".)
      const stillComing = !pr.wantDetails;
      const dropped = !pr.stored && !statusFailed;
      if (!dropped) {
        setLastSync({
          id,
          statusFailed,
          noDetails: pr.info != null && !pr.details && !stillComing,
          checksFailed: !checksOk,
          prError: statusFailed ? (pr.error ?? null) : null,
          checksError: !checksOk ? (checksErrors.get(id) ?? null) : null,
        });
      }
      setRefreshing(false);
    });
  }

  // `active` (not just `id`): the pane stays mounted while its tab is hidden,
  // so without this it fetched PR details + checks for every selected worktree
  // even when the PR tab was never opened. It refetches when the tab becomes
  // active. See `MainPane`'s `hidden` panes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh when the worktree identity or tab activity changes, not when this render creates a new refresh function
  useEffect(() => {
    if (!active) return;
    // A new activation starts from nothing: whatever the previous one learned
    // about the worktree the pane is showing now (a failure for the id it's
    // moving back to, on a switch away and back) must not stand in for the
    // fetch about to run.
    failures.current = 0;
    setLastSync(null);
    refresh();
  }, [id, active]);

  // This worktree's last refresh, and whether each half of it failed. A
  // result belonging to another id — `PrPane` keeps one instance across a
  // worktree switch — says nothing about this one and is ignored until the
  // effect above's fetch answers for this worktree.
  const last = lastSync?.id === id ? lastSync : null;

  const prDetailsParked = useStore((s) => s.prDetailsParked);

  // Whether the pane's latest refresh left something on screen stale or in
  // doubt (see the banner below for what it costs): a PR to show whose status
  // or details failed to arrive, or a `pr_checks` failure. Only a PR that is
  // actually rendered can be stale, so `prInfo` is the whole test — a failure
  // with nothing heard of yet is the normal state of a worktree nobody has
  // pushed, and must not show an error or start retrying.
  const refreshFailed =
    !!last &&
    !!prInfo &&
    (last.statusFailed || last.noDetails || last.checksFailed);

  // A failed background refresh (a network hiccup, a rate-limit burst while
  // several worktrees are refreshing at once) used to stay on screen until the
  // user pressed Refresh or re-opened the tab. A failure is usually transient,
  // so retry it on a short backoff while the pane stays open, and stop after a
  // few tries so a genuinely broken `gh` doesn't turn into a `gh` storm. The
  // cap resets on a successful refresh or a new activation.
  //
  // This defers to the polling hook's own retry where there is one: an open
  // PR's missing details are retried by `usePrChecksPolling`, which parks a
  // failed retry for several ticks (`prDetailsParked`). The effect is keyed on
  // the refresh *outcome* (`last`) alone — NOT on the park state — so a park
  // landing or clearing never reschedules the timer or resets the attempt
  // budget; the decision is made when the timer fires: if the details half
  // failed and the park is still set, retry only the checks half
  // (`checksOnly`) and leave the park to the hook. `refreshRef` carries the
  // current `refresh` closure (recreated every render).
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const retryInputs = useRef({ wt, prInfo });
  retryInputs.current = { wt, prInfo };
  useEffect(() => {
    if (!active || !last) return;
    if (!refreshFailed) {
      failures.current = 0;
      return;
    }
    const detailsOwed = () => {
      const { wt: w, prInfo: info } = retryInputs.current;
      return !prDetailsParkedFor(w, info, useStore.getState().prDetailsParked);
    };
    const detailsFailed = last.statusFailed || last.noDetails;
    // Nothing the pane should retry right now: the details half is parked
    // (the polling hook retries it on its own backoff) and the checks half
    // either succeeded or isn't failed.
    if (detailsFailed && !detailsOwed() && !last.checksFailed) return;
    if (failures.current >= MAX_AUTO_RETRIES) return;
    const attempt = failures.current;
    retryTimer.current = setTimeout(
      () => {
        // Re-check at fire time: the poll may have parked the details retry
        // since this timer was armed. Then only the checks half is retried,
        // leaving the park's backoff alone. If there is nothing to retry
        // (parked details, checks fine), skip without spending a try.
        const checksOnly = detailsFailed && !detailsOwed();
        if (checksOnly && !last.checksFailed) return;
        failures.current += 1;
        refreshRef.current({ checksOnly });
      },
      RETRY_BASE_MS * 2 ** attempt,
    );
    return () => {
      if (retryTimer.current !== null) clearTimeout(retryTimer.current);
      retryTimer.current = null;
    };
  }, [active, last, refreshFailed]);

  // What the PR's details are doing — `prDetailsFetching` is the one rule for
  // "is anything coming?", fed by three things the pane can't see on its own:
  // the store's running-writer flag (other panes and the mutation paths),
  // whether the sidebar poll parked a failed retry, and `prDetailsMissing`.
  // Computed once: the caption, the title and the Comments column all read it.
  const prDetailsRefreshing = useStore((s) => s.prDetailsRefreshing);
  const detailsFetch = prDetailsFetching(wt, prByWtId, prDetailsRefreshing, {
    pollParked: prDetailsParkedFor(wt, prInfo, prDetailsParked),
    // The pane's own last read ended without details, and nothing newer is
    // running: `refreshSettled` + a cleared `prDetailsRefreshing` is exactly
    // "a read was tried and gave up".
    refreshSettled: !!(last?.statusFailed || last?.noDetails),
  });
  const detailsState = prDetailsState(
    { info: prInfo, details, known: prKnown },
    last,
    detailsFetch,
  );
  // The actual reason(s) behind a failed refresh, when the backend gave one:
  // `gh`'s own sentence (a timeout, a rate limit) rather than only the
  // generic "check your connection or `gh` auth". Both halves can fail for
  // different reasons; list each distinct reason once.
  const refreshErrorDetail = last
    ? [
        ...new Set(
          [
            (last.statusFailed || last.noDetails) && last.prError,
            last.checksFailed && last.checksError,
          ].filter((line): line is string => !!line),
        ),
      ].join(" · ")
    : "";

  // Why there's no details card or comment list, in place of one — `null`
  // when there is nothing to say (nothing heard yet, a confirmed "no PR", a
  // settled "nothing" answer, or a fetch still on its way). The failure names
  // the recovery (Refresh, `gh` auth); the fetching state is represented by
  // the pane's skeletons (title, verdict, description, timeline) rather than
  // a sentence saying what's coming. A merged/closed PR owes its history
  // exactly like an open one, so its loading and failure states read the
  // same.
  const detailsCaption =
    detailsState === "failed"
      ? `Couldn't load the description and comments.${refreshErrorDetail ? ` (${refreshErrorDetail})` : ""} Check your connection and \`gh\` auth, then use Refresh.`
      : null;
  // The description's own, shorter line for the same failure — "and
  // comments" belongs beside the comment list, not under an empty body.
  const descriptionCaption = detailsCaption;
  // "Couldn't refresh" in the banner only when something on screen is stale or
  // in doubt: a PR to show whose status or details failed to arrive, or a
  // `pr_checks` failure. A failure with nothing heard of yet is the normal
  // state of a worktree nobody has pushed — the header's own caption covers
  // it without an error tone.
  //
  // Only a PR that is actually rendered can be stale, so `prInfo` is the
  // whole test.
  const refreshError = refreshFailed;

  const failed = checkList.filter(
    (c) => c.bucket === "fail" || c.bucket === "cancel",
  ).length;
  const pending = checkList.filter((c) => c.bucket === "pending").length;
  const total = checkList.length;
  // A PR is now shown as soon as the coarse background poll knows about it
  // (`resolvePr`), so this pane routinely opens before its own live
  // `pr_checks` fetch has run — and that fetch and the PR read settle
  // independently. An empty `checksByWtId` therefore often means "not fetched
  // yet", not "no checks configured": fall back to the poll's coarse summary
  // (`checks.ts`'s `summarizeChecks` mirrors the backend's) so the verdict and
  // the Checks column don't claim "Ready to merge / No checks" for a PR whose
  // CI is actually failing or still running.
  const polledChecks = wt.pr_checks ?? null;
  // The live list wins whenever this app-run has one, for *every* number below
  // — not just when it happens to be non-empty or settled. A live all-pass
  // list means the PR's CI is done, so `usePrChecksPolling` stops polling it;
  // meanwhile the coarse poll's cached `wt.pr_checks` can still be minutes old and say
  // "2 pending". Mixing the two sources (live count for the columns, polled
  // count for the "Checks running" chip) made the header contradict the
  // Checks column indefinitely — nothing re-fetches until the tab is
  // toggled or the 5-minute poll catches up. So the poll is a *fallback* for
  // worktrees whose live checks were never fetched this app-run, and nothing
  // more.
  //
  // Two sources, and which one speaks is a single decision: the live list
  // whenever it exists, the coarse poll otherwise. `polled` is hoisted once so
  // the branches below can't each invent their own empty default.
  const polled = polledChecks ?? ZERO_CHECKS;
  const usePolled = total === 0;
  // A live list whose runs are *all* pending says "not done" but nothing about
  // the outcome — and the poll is the only evidence of failures, and of the
  // passes an in-flight re-run replaced (a green check that re-runs turns
  // pending; it doesn't disappear from the total). So that one case extends
  // the poll's totals instead of replacing them.
  const livePendingOnly = !usePolled && total === pending;
  // Whether anything is known about this PR's checks at all. Checked *first*:
  // without it, an empty list is indistinguishable from "fetched, no CI
  // configured", and a "0 failed" summary would read as green. `checksFetched`
  // covers "the live fetch succeeded and returned nothing"; the poll covers a
  // pane opened on a worktree whose live fetch hasn't run yet. `livePendingOnly`
  // implies a live list, which is settled-or-running either way.
  const checksKnown =
    !usePolled || livePendingOnly || checksFetched || !!polledChecks;
  // The expanded checks list is only a real list once a check summary is
  // known. `checksOpen` is component-local and survives a worktree switch
  // (PrPane stays mounted), so a list left open on one worktree would
  // otherwise meet the next worktree's still-unknown checks — disabled
  // column, placeholder rows. Gate the section on the known state as well as
  // the toggle, so an open toggle can't outrun `checksKnown`.
  const checksListOpen = checksOpen && checksKnown;
  const checksSummary: ChecksSummary = usePolled
    ? polled
    : livePendingOnly
      ? {
          total: Math.max(total, polled.total),
          pending: Math.max(pending, polled.pending),
          failed: polled.failed,
        }
      : { total, pending, failed };
  // Passed is everything the total doesn't account for as running or failed
  // (the poll splits exactly that way, and so does `summarizeChecks`), so one
  // rule covers both sources. Clamped: an in-flight re-run can momentarily
  // make the live counts exceed the poll-extended total above.
  const passedCount = Math.max(
    0,
    checksSummary.total - checksSummary.pending - checksSummary.failed,
  );
  const failedCount = checksSummary.failed;
  // The value a known check summary shows; while nothing is known the column
  // draws a placeholder bar instead (never "Loading…" text).
  const checksColumn =
    checksSummary.total === 0
      ? "No checks"
      : `${passedCount}/${checksSummary.total} passed`;
  // The stat's colour, from the same numbers it shows: red for any failure,
  // green only once everything has passed.
  const checksTone: Tone = !checksKnown
    ? "muted"
    : failedCount > 0
      ? "danger"
      : checksSummary.total > 0 && passedCount === checksSummary.total
        ? "success"
        : checksSummary.total > 0
          ? "warning"
          : "muted";
  // Worktrees whose live checks were never fetched this app-run fall back to
  // the poll's summary, so the poll's pending count only means "running" when
  // it's the source above. Otherwise the live list decides, and
  // `usePrChecksPolling` has already stopped polling it. A live list with
  // nothing settled only tells us "not done"; like `checksKnown` above, that
  // must fall back to the poll, which had actual evidence of a running check —
  // otherwise the pane would claim "Checks in progress" from a list that says
  // nothing about the outcome.
  const checksRunning =
    usePolled || livePendingOnly
      ? checksSummary.pending > 0
      : checksArePending(checkList);
  // The header's "Checks running" chip is a verdict, and it must agree with the
  // summary card below it (DEV-88): a push re-runs CI, so it is normal to have
  // some checks pending *and* one already failed. The card calls that "Checks
  // failed" (the failure outranks running); the chip claiming "running" beside
  // it read as a contradiction. A failure — or a merged/closed PR, whose runs
  // are history — settles it, so the chip only shows while nothing has failed
  // and the PR is still open.
  const showChecksRunningChip =
    checksRunning &&
    checksSummary.failed === 0 &&
    prInfo?.state !== "merged" &&
    prInfo?.state !== "closed";
  const comments = details?.comments ?? [];
  // Reviews arrive oldest-first, so writing in order leaves each reviewer's
  // latest state in the map — GitHub shows one row per reviewer, not one per
  // review submission. Keyed by lowercased login: GitHub can report the same
  // account with different casing across review submissions.
  const reviewers = new Map<string, PrReview>();
  for (const review of details?.reviews ?? []) {
    reviewers.set(review.author.toLowerCase(), review);
  }
  // The verdict is read from the *status* (`PrInfo.review_decision`), not the
  // details: a push can change it without changing the number or state, and a
  // status-only sync carries the fresh verdict while `resolvePr` withholds a
  // status-only record's details. Reading the details copy here left a
  // dismissed pre-push approval on screen (DEV-84). `prInfo` may come from the
  // coarse poll, which reports the same field.
  const reviewDecision = prInfo?.review_decision ?? "";
  const approved = reviewDecision === "APPROVED";
  const changesRequested = reviewDecision === "CHANGES_REQUESTED";
  const approvalRequired = reviewDecision === "REVIEW_REQUIRED";

  // The one-line verdict GitHub puts above the Checks/Comments/Approvals
  // columns. Checks are the only signal corral can act on; the review decision
  // just tells you whether GitHub is still waiting on a human.
  //
  // This pane now opens as soon as the coarse background poll knows the PR
  // (`resolvePr`), so `details` and the live `checkList` are routinely
  // empty on first render. A green verdict therefore needs positive evidence
  // (`checksKnown`: the live fetch *or* the poll's coarse `wt.pr_checks`).
  // Without it, "0 failed" only means "nothing fetched yet", so say so instead
  // of claiming "Ready to merge".
  let headline: string;
  let subtitle: string;
  let tone: "success" | "warning" | "danger" | "muted" = "muted";
  const failedSummary = checksSummary.failed;
  const merged = prInfo?.state === "merged";
  const prClosed = prInfo?.state === "closed";
  if (merged) {
    // First, ahead of every CI/review arm: a merged PR's check runs and review
    // decision are history (`wt.pr_checks` is a snapshot from while it was
    // open), and "Checks failed" next to a merged badge reads as something
    // still to act on. The settled card pairs this headline with the merge
    // outcome line (`mergedInto`/`mergedBy`/`mergedWhen`/`mergeCommit`) in
    // place of `subtitle`.
    headline = "Merged";
    subtitle = "This pull request has been merged.";
    tone = "success";
  } else if (prClosed) {
    headline = "Closed";
    subtitle = "This pull request was closed and not merged.";
    tone = "muted";
  } else if (changesRequested) {
    headline = "Changes requested";
    subtitle = "A reviewer requested changes before this can merge.";
    tone = "danger";
  } else if (failedSummary > 0) {
    headline = "Checks failed";
    // Live check runs can name the failures; the coarse poll only counts them.
    subtitle = `${failedSummary} check${failedSummary === 1 ? "" : "s"} did not pass.${
      usePolled ? " Open the pull request on GitHub for the details." : ""
    }`;
    tone = "danger";
  } else if (approvalRequired) {
    headline = "Approval required";
    subtitle = "Request another approving review before this can merge.";
    tone = "warning";
  } else if (checksRunning) {
    headline = "Checks in progress";
    subtitle = "Some checks are still running.";
    tone = "warning";
  } else if (approved) {
    headline = checksSummary.total > 0 ? "All checks have passed" : "Approved";
    subtitle =
      checksSummary.total > 0
        ? "Approved and all checks have passed."
        : "Approved.";
    tone = "success";
  } else if (checksSummary.total > 0) {
    // No review required (the common case). Green needs positive evidence:
    // a live list with nothing settled only says "not done", never "ready".
    if (passedCount === checksSummary.total) {
      headline = "All checks have passed";
      subtitle = "No review required. Ready to merge.";
      tone = "success";
    } else {
      headline = "Checks in progress";
      subtitle = "Some checks are still running.";
      tone = "warning";
    }
  } else {
    // No required checks and no required review. Requires `details`: without
    // them the review decision is simply unknown, not "not required".
    headline = details ? "Ready to merge" : "Open pull request";
    subtitle = details
      ? "No required checks or reviews."
      : detailsState === "failed"
        ? "Check runs are up to date; the title, description and review status couldn't be loaded from GitHub."
        : "Open the pull request on GitHub for the full detail.";
    tone = details ? "success" : "muted";
  }

  const SummaryIcon =
    tone === "success"
      ? CircleCheck
      : tone === "danger"
        ? CircleX
        : tone === "warning"
          ? Clock
          : GitPullRequest;
  const toneIconClass = TONE_TEXT[tone];

  // Who approved, by their latest review — "Approved by sarah" says more than
  // "Approved" in the one line the stat has.
  const approvers = [...reviewers.values()]
    .filter((r) => r.state === "APPROVED")
    .map((r) => r.author);
  const approvalLabel = approved
    ? approvers.length > 0
      ? `Approved by ${approvers.join(", ")}`
      : "Approved"
    : changesRequested
      ? "Changes requested"
      : approvalRequired
        ? "Review required"
        : reviewers.size > 0
          ? // Keep the policy line: a repo with no review requirement still
            // reads "Not required", with the review count alongside it.
            `Not required · ${reviewers.size} review${reviewers.size === 1 ? "" : "s"}`
          : "Not required";
  const approvalTone: Tone = approved
    ? "success"
    : changesRequested
      ? "danger"
      : approvalRequired
        ? "warning"
        : "muted";

  // A merged or closed PR is read-only history: the outcome card replaces
  // the verdict banner (no Checks/Reviews/Comments verdict columns, which
  // describe what is still actionable), and the timeline below is the
  // history, expanded on demand.
  const settled = !!prInfo && !isLivePr(prInfo);

  // When GitHub requires no review, an empty "Approvals: Not required" column
  // is just noise — show Checks + Comments instead. Reviews submitted without
  // a required-review policy (e.g. an approving review on a repo that doesn't
  // gate merges) still earn the column, since there's a reviewer to list.
  const showApprovals = reviewDecision !== "" || reviewers.size > 0;

  // Whether to draw a Checks column. `checksKnown` is the honest evidence for
  // a *count* ("3/3 passed"), but before any fetch answers the column draws a
  // placeholder value and isn't expandable — the verdict card above is still
  // a skeleton too. Drawing nothing until a fetch lands made the column pop
  // in on first open (and hid it entirely for a repo with no CI, whose fetch
  // is empty but settled). Only a merged/closed PR loses the column, since
  // nothing refetches its checks and nothing there is actionable. If the
  // checks column is expanded and its fetch somehow hasn't answered yet, the
  // list below is placeholder rows rather than "No checks reported yet.", or
  // an unfetched list would claim the repo has no CI.
  const showChecks = checksKnown || (!!prInfo && isLivePr(prInfo));
  // Whether the third column (whichever of these it is) is still a
  // placeholder rather than a value. Used for the grid's column count so
  // every column the PR could have is reserved while its value is on the way.
  const showCommentsPlaceholder = !details && detailsState === "fetching";
  // The Reviews column's placeholder: for the same span — while the details
  // are on their way — the column the PR could have is drawn, so the grid is
  // already three columns wide when the review verdict lands. `showApprovals`
  // turns the real column on once a verdict exists.
  const showReviewsPlaceholder = showCommentsPlaceholder;

  const threads = details?.review_threads ?? [];
  // Every issue comment / review body counts once, and every message in a
  // review thread (root finding + replies) counts too — the same total the
  // timeline renders: comment cards, bare review lines and thread cards.
  const commentCount =
    comments.reduce(
      (count, comment) => count + Number(!!comment.body.trim()),
      0,
    ) + threads.reduce((count, thread) => count + thread.comments.length, 0);

  // The review-thread read can fail on its own while the rest of the PR's
  // details arrived (description, comments, reviews): say so in the timeline
  // instead of rendering an empty list as "no inline comments". A partial
  // list (hit the page cap) gets its own note.
  const threadsError = details?.review_threads_error ?? null;
  const threadsCapped = details?.review_threads_capped ?? false;

  // The Comments column's detail counts a *known* answer only: before this
  // PR's details land, or when their fetch failed, an empty list is not
  // "0 comments" — say which it is instead. Only drawn for a live PR (the
  // summary card is skipped for a settled one, whose outcome card replaces
  // the verdict columns).
  //
  // A fetch on its way is a placeholder value (`showCommentsPlaceholder`)
  // rather than "Loading…"; once `detailsState` says nothing is coming any
  // more (the sidebar poll parked a failed retry, or the record was answered
  // and is simply not shown), the column stops promising a load that will
  // never happen. The caption above reads the same state. When only the
  // thread read failed (the rest of the details are here), the count still
  // counts what did load and the timeline says the threads are missing.
  const commentsCount = details
    ? String(commentCount)
    : detailsState === "failed"
      ? "Couldn't load"
      : null;
  // Whether to draw a Comments column at all: one for a known count or a
  // failed details read, plus (while the fetch is on its way) a placeholder
  // column standing in for the count that hasn't arrived.
  const showComments = commentsCount !== null || showCommentsPlaceholder;
  // `showReviewsPlaceholder` is the Approvals column's placeholder (only
  // while the details are being fetched); a known review decision already
  // turns `showApprovals` on. Every column the PR could have is drawn during
  // loading so the grid doesn't reflow from two columns to three when the
  // details land.
  const columnCount =
    Number(showChecks) +
    Number(showComments) +
    Number(showApprovals || showReviewsPlaceholder);

  // Unknown checks count too: the coarse poll knows the PR before the live
  // fetch settles, and a verdict banner with no Checks column under it reads
  // as "this PR has no checks" rather than "they're still loading".
  const showSummary = !!details || !!prInfo || checksKnown;
  // `showCommentsPlaceholder` (`!details && detailsState === "fetching"`) is
  // also what gates the description and timeline skeletons: the details are
  // on their way, so their shapes are reserved rather than a caption
  // promising a load. A settled PR's outcome card is drawn from `prInfo`
  // alone, so it never waits on details for its verdict.
  //
  // The verdict banner is still a placeholder when details are on their way
  // and nothing has answered yet: no check summary from either source, and no
  // polled failure or review verdict to state over it. (A polled pending
  // count gives a truthful "Checks in progress" headline, and a status-carried
  // `REVIEW_REQUIRED` gives "Approval required" — both are honest before the
  // details land.) Tied to the details fetch: once it failed there is nothing
  // coming, so the fallback "Open pull request" verdict and subtitle state
  // the failure instead of a permanent skeleton.
  const verdictPending =
    showCommentsPlaceholder &&
    !checksKnown &&
    !checksRunning &&
    failedSummary === 0 &&
    !approvalRequired;

  // The merge outcome, from the same details answer as the timeline: "Merged
  // into main by X, 2 days ago" and the merge commit. Each piece is optional
  // (an older record has none of them), so the sentence degrades to what is
  // known rather than inventing a destination or actor.
  const mergedInto = details?.base_ref || null;
  const mergedBy = details?.merged_by || null;
  const mergedAt = details?.merged_at ?? "";
  const mergeCommit = details?.merge_commit ?? "";
  const mergedWhen = mergedAt ? ago(mergedAt).replace(/^ · /, "") : "";
  const timeline = details ? buildPrTimeline(details) : [];
  // `gh` asks GitHub for the first 100 commits and doesn't page, so a list
  // that long may be missing the newest ones (see `DETAILS_FIELDS`).
  const commitsCapped = (details?.commits?.length ?? 0) >= GH_COMMIT_LIMIT;
  // The settled history starts collapsed — a merged PR reads as done at a
  // glance, its timeline one click away. Keyed by the worktree, the PR number
  // and its merge/open time so a toggle doesn't carry over to a different
  // worktree that happens to reuse the same id and PR number (a removed and
  // re-created feature), or to a re-merged PR.
  const historyKey = `${id}:${prInfo?.number ?? ""}:${mergedAt}:${details?.created_at ?? ""}`;
  const [historyOpenKey, setHistoryOpenKey] = useState<string | null>(null);
  const historyOpen = historyOpenKey === historyKey;
  // Where the PR stands now, closing an open PR's timeline: the checks on its
  // head commit. A settled PR instead ends in its outcome entry (`outcomeLine`).
  const headSha = prInfo?.version?.slice(0, 7);
  const nowLine =
    details && isLivePr(prInfo) && checksKnown && checksSummary.total > 0 ? (
      <TimelineLine
        marker={
          <TimelineMarker tone={checksTone} dashed>
            {checksRunning && failedCount === 0 ? (
              <LassoSpinner className="size-3.5" />
            ) : failedCount > 0 ? (
              <CircleX size={13} />
            ) : (
              <CircleCheck size={13} />
            )}
          </TimelineMarker>
        }
      >
        <span className="text-muted">Now · </span>
        <span className={TONE_TEXT[checksTone]}>
          {failedCount > 0
            ? `${failedCount} of ${checksSummary.total} checks failed`
            : `${passedCount}/${checksSummary.total} checks passed`}
        </span>
        {headSha && <span className="text-muted"> on {headSha}</span>}
      </TimelineLine>
    ) : null;
  // A settled PR's timeline ends with what ended it — "Merged into main by X,
  // 2 days ago" (or "Closed") rather than a Now marker, which would read as
  // still in motion. The card at the top says the same thing; this row is the
  // timeline's closing entry.
  const outcomeLine =
    settled && prInfo ? (
      <TimelineLine
        marker={
          <TimelineMarker tone={merged ? "success" : "muted"}>
            {merged ? <GitPullRequest size={13} /> : <CircleSlash size={13} />}
          </TimelineMarker>
        }
      >
        {merged ? (
          <>
            <span className={TONE_TEXT.success}>Merged</span>
            {mergedInto && (
              <span className="text-muted"> into {mergedInto}</span>
            )}
            {mergedBy && (
              <span className="text-muted">
                {" "}
                by <span className="text-text">{mergedBy}</span>
              </span>
            )}
            {mergedWhen && (
              <span className="text-muted">{` · ${mergedWhen}`}</span>
            )}
          </>
        ) : (
          <span className="text-muted">{headline}</span>
        )}
      </TimelineLine>
    ) : null;

  // No PR and GitHub is the reason: say so instead of drawing an empty "Pull
  // request" shell whose checks column sits on "Loading…" with no fetch behind
  // it. This pane is reachable without a PR when the tab's GitHub notice sent
  // the user here (see `TabBar`), or when a PR vanished under an open tab.
  //
  // Keyed on `prInfo` alone, not `showSummary`: with `gh` missing, `pr_checks`
  // *succeeds* with an empty list, which is a perfectly good "the PR has no
  // checks" answer for a PR that doesn't exist. `refreshing` keeps a
  // just-pressed Refresh from flashing the notice before its answer lands.
  //
  // An early return (rather than a band above the shell) because everything
  // below fences off sections of a PR that isn't there: checks, comments,
  // review — none of them have anything to say. It shares the pane's scrolling
  // container, so the notice sits where the PR would have.
  if (githubWhy && !prInfo && !refreshing) {
    return (
      <div className="pr-pane h-full min-h-0 overflow-y-auto">
        <GithubUnavailable cap={githubWhy} />
      </div>
    );
  }

  return (
    <div className="pr-pane h-full min-h-0 overflow-y-auto">
      {paneError && (
        // Sticky, so a failure stays in sight however far down the timeline
        // you've scrolled (the failing check is usually near the bottom).
        <div className="sticky top-0 z-10">
          <PaneErrorBanner
            error={paneError}
            onRetry={retryFor(paneError)}
            onDismiss={() => clearPaneError("pr", id)}
          />
        </div>
      )}
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-6 py-6">
        {/* The title column wraps on its own, so a long title takes a second
            line beside the actions instead of pushing them onto a row of
            their own. The heading and its badges are inline so the badge
            follows the last word, wherever the title breaks. */}
        <header className="flex items-start gap-3 border-b border-border pb-4">
          <div className="min-w-0 flex-1 text-xl leading-tight">
            {detailsState === "ready" && details ? (
              <h2 className="inline font-semibold">
                {details.title}
                {prInfo && <NumberAndBadge info={prInfo} />}
              </h2>
            ) : prInfo ? (
              // A PR that exists, whose title hasn't arrived. Never "Loading…":
              // the number and status are already known, and the title's slot
              // keeps its height with a placeholder bar while the details are
              // on their way. When the fetch failed there is no placeholder to
              // draw — the neutral "Pull request" heading plus the caption
              // below is the recoverable state. A merged/closed PR's history
              // is owed exactly like an open PR's, so it reads the same here.
              <h2 className="inline font-semibold">
                {detailsState === "fetching" ? (
                  <SkeletonLine
                    width="16rem"
                    className="mr-2 inline-block h-6 max-w-[60%] align-middle"
                  />
                ) : (
                  "Pull request"
                )}
                <NumberAndBadge info={prInfo} />
              </h2>
            ) : (
              // Nothing to title: a confirmed "no PR" (the tab isn't offered
              // then, but it can be open past the PR disappearing) or nothing
              // heard yet. Neutral, like the rest of the pane's empty states.
              <h2 className="inline font-semibold">Pull request</h2>
            )}
            {showChecksRunningChip && (
              <span className="ml-3 inline-flex items-center gap-1.5 align-middle text-sub text-warning">
                <LassoSpinner className="size-3.5" />
                Checks running
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {prInfo?.is_draft && !settled && (
              <Button
                variant="ghost"
                className="px-3 py-1.5 text-sub"
                disabled={markingReady}
                onClick={() => markPrReady(wt)}
              >
                {markingReady ? "Marking ready…" : "Ready for review"}
              </Button>
            )}
            <Tooltip label="Refresh">
              <Button
                variant="ghost"
                square
                aria-label="Refresh"
                onClick={() => {
                  failures.current = 0;
                  refresh({ force: true });
                }}
                disabled={refreshing}
              >
                {refreshing ? (
                  <Loader2 size={14} className="animate-spin text-muted" />
                ) : (
                  <RefreshCw size={14} />
                )}
              </Button>
            </Tooltip>
            {prInfo && (
              <Button
                className="gap-1.5 px-3 py-1.5 text-sub"
                onClick={() => openUrl(prInfo.url)}
              >
                Open on GitHub
                <ArrowUpRight size={14} />
              </Button>
            )}
          </div>
        </header>

        {refreshError && (
          <p className="warn text-base">
            Couldn't refresh. Check your connection or `gh` auth and try again.
            {refreshErrorDetail && (
              <>
                {" "}
                <span className="text-muted">({refreshErrorDetail})</span>
              </>
            )}
          </p>
        )}

        {settled && prInfo && (
          <section className="overflow-hidden rounded-md border border-border bg-surface">
            {/* The outcome, not a verdict: what happened, where, by whom,
                when. No Checks/Reviews/Comments columns — those describe
                what is still actionable, and a merged/closed PR has nothing
                left for them to gate. */}
            <div className="flex items-center gap-2.5 px-4 py-3.5">
              <div className="min-w-0 flex-1">
                {/* The status icon leads the headline, and the lines below
                    are indented to start under the headline text (the icon's
                    `size-4` box + `gap-1` = `pl-5`). */}
                <div className="flex items-center gap-1 text-base font-semibold">
                  <span
                    className={clsx(
                      "flex size-4 shrink-0 items-center justify-center",
                      toneIconClass,
                    )}
                  >
                    <SummaryIcon size={16} aria-hidden="true" />
                  </span>
                  {headline}
                </div>
                <div className="pl-5">
                  {merged ? (
                    <div className="text-sub text-muted">
                      Merged{mergedInto && ` into ${mergedInto}`}
                      {mergedBy && (
                        <>
                          {" "}
                          by <span className="text-text">{mergedBy}</span>
                        </>
                      )}
                      {mergedWhen && `, ${mergedWhen}`}
                      {mergeCommit && (
                        <>
                          {" · "}
                          <code className={styles.sha}>
                            {mergeCommit.slice(0, 7)}
                          </code>
                        </>
                      )}
                    </div>
                  ) : (
                    <div className="text-sub text-muted">{subtitle}</div>
                  )}
                  <div className="mt-0.5 text-sub text-muted">
                    Read-only history.
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {showSummary && !settled && (
          <section className="overflow-hidden rounded-md border border-border bg-surface">
            <div className="flex items-center gap-2.5 px-4 py-3.5">
              <span className={clsx("shrink-0", toneIconClass)}>
                {verdictPending ? (
                  <span
                    aria-hidden
                    className="block size-[18px] rounded-full bg-surface-2"
                  />
                ) : tone === "warning" && checksSummary.pending > 0 ? (
                  <LassoSpinner className="size-[18px]" />
                ) : (
                  <SummaryIcon size={18} />
                )}
              </span>
              {verdictPending ? (
                // Nothing is known yet — neither the PR's checks nor whether a
                // review gates it — so there is no honest verdict to state:
                // shape the slot instead of claiming "Loading checks…".
                <SkeletonGroup className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
                  <SkeletonLine width="9rem" />
                  <SkeletonLine width="15rem" />
                </SkeletonGroup>
              ) : (
                <div className="min-w-0 flex-1">
                  <div className="text-base font-semibold">{headline}</div>
                  <div className="text-sub text-muted">{subtitle}</div>
                </div>
              )}
            </div>

            {/* Only the stats this PR has anything to say in. A PR with none
                — a poll-only record, say — gets no stat row at all rather
                than an empty one. While the details are loading every column
                the PR could have is drawn with a placeholder value, so the
                grid doesn't reflow when its count or label arrives. */}
            {columnCount > 0 && (
              <div
                className={clsx(
                  "grid grid-cols-1 divide-y divide-border border-t border-border sm:divide-x sm:divide-y-0",
                  columnCount === 3
                    ? "sm:grid-cols-3"
                    : columnCount === 2
                      ? "sm:grid-cols-2"
                      : "",
                )}
              >
                {showChecks && (
                  <StatButton
                    label="Checks"
                    value={
                      checksKnown ? (
                        checksColumn
                      ) : (
                        <SkeletonLine width="4.5rem" />
                      )
                    }
                    tone={checksKnown ? checksTone : "muted"}
                    ariaLabel="Checks"
                    expanded={checksKnown ? checksListOpen : undefined}
                    disabled={!checksKnown}
                    icon={
                      checksKnown ? (
                        checksListOpen ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )
                      ) : undefined
                    }
                    onClick={() => setChecksOpen((open) => !open)}
                  />
                )}

                {(showApprovals || showReviewsPlaceholder) && (
                  <StatButton
                    label="Reviews"
                    value={
                      details ? approvalLabel : <SkeletonLine width="5.5rem" />
                    }
                    tone={details ? approvalTone : "muted"}
                    ariaLabel="Reviews"
                    expanded={details ? approvalsOpen : undefined}
                    disabled={!details}
                    icon={
                      details ? (
                        approvalsOpen ? (
                          <ChevronDown size={14} />
                        ) : (
                          <ChevronRight size={14} />
                        )
                      ) : undefined
                    }
                    onClick={() => setApprovalsOpen((open) => !open)}
                  />
                )}

                {showComments && (
                  <StatButton
                    label="Comments"
                    value={
                      details ? (
                        commentsCount
                      ) : showCommentsPlaceholder ? (
                        <SkeletonLine width="3.5rem" />
                      ) : (
                        commentsCount
                      )
                    }
                    tone={details ? "text" : "muted"}
                    ariaLabel="Comments"
                    icon={<ArrowDown size={14} />}
                    onClick={() =>
                      timelineRef.current?.scrollIntoView({
                        behavior: "smooth",
                        block: "start",
                      })
                    }
                  />
                )}
              </div>
            )}

            {checksListOpen && (
              <section
                aria-label="Check runs"
                className="max-h-96 overflow-y-auto border-t border-border px-2 py-2"
              >
                {CHECK_GROUPS.map((group) => (
                  <CheckGroup
                    key={group.label}
                    wt={wt}
                    label={group.label}
                    checks={checkList.filter((c) =>
                      group.buckets.includes(c.bucket),
                    )}
                  />
                ))}
                {total === 0 && (
                  <p className="px-4 py-6 text-center text-sub text-muted">
                    No checks reported yet.
                  </p>
                )}
              </section>
            )}

            {approvalsOpen && (
              <section
                aria-label="Reviewers"
                className="max-h-96 overflow-y-auto border-t border-border px-2 py-2"
              >
                {reviewers.size === 0 ? (
                  <p className="px-4 py-6 text-center text-sub text-muted">
                    No reviews yet.
                  </p>
                ) : (
                  [...reviewers.values()].map((review) => (
                    <ReviewRow
                      key={review.author}
                      review={review}
                      prUrl={prInfo?.url}
                    />
                  ))
                )}
              </section>
            )}
          </section>
        )}

        {details ? (
          <DescriptionCard body={details.body} wt={wt} />
        ) : showCommentsPlaceholder ? (
          // The details are on their way: reserve the description's shape
          // rather than announcing "Loading the description…" and then having
          // the card pop in over the heading when it arrives.
          <DescriptionSkeleton />
        ) : (
          // No description card to show: say why, rather than draw an empty
          // one. Only the failure state gets a line now — the loading state
          // is the skeleton above. With no PR, or a confirmed "no PR"
          // (`descriptionCaption` is null for those), there is nothing owed
          // and the summary above is the whole story.
          descriptionCaption && (
            <p className="text-sub text-muted">{descriptionCaption}</p>
          )
        )}

        <section
          ref={timelineRef}
          className="mt-1 flex scroll-mt-4 flex-col gap-3"
          aria-label="Timeline"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold">Timeline</h3>
            {details &&
              !settled &&
              (comments.length > 0 || threads.length > 0) && (
                <Button
                  variant="ghost"
                  className="px-3 py-1.5 text-sub"
                  onClick={() =>
                    void addCommentsToChat(wt, [
                      ...comments,
                      ...threads.flatMap(reviewThreadComments),
                    ])
                  }
                >
                  Add all comments to chat
                </Button>
              )}
          </div>
          {/* Only a known answer can be drawn. Until the details land (or
              once their fetch failed) an empty timeline is "not heard yet",
              not "nothing happened". With no PR at all there is nothing owed,
              so this stays silent. */}
          {details ? (
            settled ? (
              // Settled history: collapsed behind a count so the pane reads
              // as done at a glance; expanded, the timeline runs below and
              // closes with the outcome (merged/closed) in place of a Now
              // marker. No "Add to chat" actions here — reading the record is
              // the point; it is not a to-do list. The outcome card at the
              // top is always visible.
              <>
                <Button
                  variant="ghost"
                  className="self-start px-0 py-0 text-sub"
                  aria-expanded={historyOpen}
                  onClick={() =>
                    setHistoryOpenKey(historyOpen ? null : historyKey)
                  }
                >
                  <ChevronRight
                    size={14}
                    className={clsx(
                      "transition-transform",
                      historyOpen && "rotate-90",
                    )}
                  />
                  {historyOpen ? "Hide" : "Show"} history ({timeline.length}{" "}
                  event{timeline.length === 1 ? "" : "s"})
                </Button>
                {historyOpen && (timeline.length > 0 || outcomeLine) && (
                  <div className="relative">
                    <span
                      aria-hidden
                      className="absolute top-3 bottom-3 left-[11px] w-0.5 bg-border"
                    />
                    <ol className="relative flex flex-col gap-4">
                      {timeline.map((item) => (
                        <TimelineEntry
                          key={timelineKey(item)}
                          item={item}
                          wt={wt}
                          readOnly
                        />
                      ))}
                      {outcomeLine}
                    </ol>
                  </div>
                )}
                {commitsCapped && historyOpen && (
                  <p className="text-sub text-muted">
                    GitHub lists only this pull request's first{" "}
                    {GH_COMMIT_LIMIT} commits, so later ones aren't shown.
                  </p>
                )}
              </>
            ) : (
              <>
                {/* Said even when a Now line follows: the old list said "No
                    comments yet." here, and a lone Now line reads as a
                    timeline that failed to draw. */}
                {timeline.length === 0 && (
                  <p className="text-sub text-muted">No activity yet.</p>
                )}
                {(threadsError || threadsCapped) && (
                  <p className="text-sub text-muted">
                    {threadsError
                      ? `Couldn't load review threads${threadsError ? ` (${threadsError})` : ""}. The inline review conversations are missing.`
                      : `Showing the first ${details.review_threads?.length ?? 0} review threads; there are more on GitHub.`}
                  </p>
                )}
                {(timeline.length > 0 || nowLine) && (
                  <div className="relative">
                    <span
                      aria-hidden
                      className="absolute top-3 bottom-3 left-[11px] w-0.5 bg-border"
                    />
                    <ol className="relative flex flex-col gap-4">
                      {timeline.map((item) => (
                        <TimelineEntry
                          key={timelineKey(item)}
                          item={item}
                          wt={wt}
                        />
                      ))}
                      {nowLine}
                    </ol>
                  </div>
                )}
                {commitsCapped && (
                  <p className="text-sub text-muted">
                    GitHub lists only this pull request's first{" "}
                    {GH_COMMIT_LIMIT} commits, so later ones aren't shown.
                  </p>
                )}
              </>
            )
          ) : showCommentsPlaceholder ? (
            <TimelineSkeleton />
          ) : detailsCaption ? (
            <p className="text-sub text-muted">{detailsCaption}</p>
          ) : null}
        </section>
      </div>
    </div>
  );
}
