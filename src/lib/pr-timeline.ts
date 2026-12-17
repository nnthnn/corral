import type {
  PrComment,
  PrCommit,
  PrDetails,
  PrReview,
  PrReviewThread,
} from "../types";

/** One entry in the PR pane's timeline, oldest first. */
export type TimelineItem =
  | { kind: "opened"; at: string; author: string }
  /** A run of commits with no comment or review between them. `gh` doesn't
   * say when each was *pushed*, so a run is the honest unit: what landed
   * between two conversation events. */
  | { kind: "commits"; at: string; commits: PrCommit[] }
  /** An issue comment, or a review with a body (both arrive in
   * `details.comments`; `review_state` tells them apart). */
  | { kind: "comment"; at: string; comment: PrComment }
  /** A review with nothing to read: an approval or a "changes requested"
   * submitted without a body. Shown as one line, since there's no card's
   * worth of content. */
  | { kind: "review"; at: string; review: PrReview }
  /** One inline review thread (a finding on a file/line plus its replies),
   * placed by its root comment's time. */
  | { kind: "thread"; at: string; thread: PrReviewThread };

/** Review states worth a line of their own when the review has no body. A
 * bare "commented" review with nothing in it says nothing, and `DISMISSED` is
 * the state of a review someone *else* dismissed: a line under the reviewer's
 * name would claim they did the dismissing. */
const BARE_REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED"]);

/** Ordering when two items share a timestamp: the PR opens before anything
 * happens on it, and commits come before the conversation about them. */
const KIND_RANK: Record<TimelineItem["kind"], number> = {
  opened: 0,
  commits: 1,
  review: 2,
  comment: 2,
  thread: 2,
};

/** When a thread's conversation started: its root comment, or (a thread with
 * no comments — shouldn't happen, but a record can be hand-built) "". */
export function threadRootAt(thread: PrReviewThread): string {
  return thread.comments[0]?.created_at ?? "";
}

/** Builds the timeline from one details answer: the PR opening, its commits
 * folded into runs, its comments and reviews, oldest first.
 *
 * Commits made before the PR was opened (the usual case: a branch is pushed,
 * then the PR is opened on it) are placed right after "opened", the way
 * github.com lists them, rather than above it. All timestamps are ISO 8601
 * UTC, so they compare as strings. */
export function buildPrTimeline(details: PrDetails): TimelineItem[] {
  const opened = details.created_at ?? "";
  const events: TimelineItem[] = [];
  if (opened) {
    events.push({ kind: "opened", at: opened, author: details.author });
  }
  for (const comment of details.comments) {
    events.push({ kind: "comment", at: comment.created_at, comment });
  }
  // Inline review threads — one per finding, with its replies — are their own
  // timeline entries, placed by when the thread's root comment was written.
  for (const thread of details.review_threads ?? []) {
    events.push({
      kind: "thread",
      at: threadRootAt(thread),
      thread,
    });
  }
  // A review that already has a card (a body) is in `comments` under the
  // same `review:<id>`; only the rest get a line of their own. A review
  // without an id (an older record) falls back to author and time, which the
  // backend copies verbatim from the same field.
  const reviewCards = details.comments.filter((c) => c.review_state);
  const cardIds = new Set(reviewCards.map((c) => c.id));
  const cardKeys = new Set(
    reviewCards.map((c) => `${c.author.toLowerCase()}@${c.created_at}`),
  );
  for (const review of details.reviews) {
    if (!BARE_REVIEW_STATES.has(review.state)) continue;
    const carded = review.id
      ? cardIds.has(review.id)
      : cardKeys.has(`${review.author.toLowerCase()}@${review.submitted_at}`);
    if (carded) continue;
    events.push({ kind: "review", at: review.submitted_at, review });
  }
  // Commits are placed no earlier than the opening (see above).
  for (const commit of details.commits ?? []) {
    const at =
      opened && commit.committed_at < opened ? opened : commit.committed_at;
    events.push({ kind: "commits", at, commits: [commit] });
  }

  events.sort((a, b) =>
    a.at === b.at
      ? KIND_RANK[a.kind] - KIND_RANK[b.kind]
      : a.at < b.at
        ? -1
        : 1,
  );

  // Fold neighbouring commits into one run.
  const items: TimelineItem[] = [];
  for (const event of events) {
    const last = items[items.length - 1];
    if (event.kind === "commits" && last?.kind === "commits") {
      last.commits.push(...event.commits);
    } else {
      items.push(event);
    }
  }
  return items;
}
