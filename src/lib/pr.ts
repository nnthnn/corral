import type { PrDetails, PrInfo, Worktree } from "../types";

/** What to key a record by, derived the same way every surface derives it. */
export function prKey(wt: Pick<Worktree, "project" | "feature">): string {
  return `${wt.project}/${wt.feature}`;
}

/** Everything this app-run knows about one worktree's PR, keyed like `wtId`
 * in `AppState.prByWtId`. There is exactly one record per worktree, and each
 * half has exactly one writer (`fetchPrStatus` in `lib/worktrees.ts`,
 * `fetchPrDetails` in `lib/checks.ts`), so every surface reads the same pair
 * of answers.
 *
 * `info` is `pr_status`'s answer: a `PrInfo`, or a confirmed `null` ("asked,
 * there is no PR"). It is the PR the other half is matched against.
 * `details` is `pr_details`'s answer and carries its own `number` precisely
 * so this record can tell whether it describes `info` — a branch can close a
 * PR and open a new one, and nothing stops a details fetch from landing after
 * that. Never pair `info` with `details` by hand: go through `resolvePr`. */
export interface PrEntry {
  /** `pr_status`'s answer, including a confirmed `null` for "no PR". */
  info: PrInfo | null;
  /** `pr_details`'s cached answer — title/body/comments for whichever PR it
   * was fetched for (`details.number` names it). Retained even when it's
   * stale, because details are only fetched opportunistically (see
   * `usePrChecksPolling`); `resolvePr` is what withholds a mismatched one. */
  details: PrDetails | null;
}

/** Where a resolved `info` came from. */
export type PrOrigin = "live" | "poll" | "none";

/** One worktree's PR as every surface should see it — see `resolvePr`. */
export interface ResolvedPr {
  /** The PR currently open for this worktree: the live record when this
   * app-run has one (including a confirmed `null`), else the coarse poll's
   * `wt.pr_state`, else `null`. */
  info: PrInfo | null;
  /** `info`'s details — only when they belong to `info`
   * (`details.number === info.number`), never another PR's. `null` means "not
   * available", which is also what a confirmed "no PR" and "not fetched yet"
   * both look like here. */
  details: PrDetails | null;
  /** Whether `info` is an answer rather than the absence of one: a live fetch
   * ran, or the poll knew. False only when nothing has been heard yet, so
   * `info === null && known` is a confirmed "there is no PR". */
  known: boolean;
  /** Which of those answered. */
  source: PrOrigin;
}

/** Whether `details` actually describe `info` — the one rule `resolvePr` uses
 * to decide what to expose and `prDetailsMissing` uses to decide whether a
 * fetch is still owed, kept in one place so the two can never disagree. A
 * `null` `info` (confirmed "no PR") matches nothing, so its details — if any
 * survived a status refresh — are withheld and never re-fetched. */
function detailsMatch(
  info: PrInfo | null,
  details: PrDetails | null,
): details is PrDetails {
  return !!details && details.number === info?.number;
}

/** Whether the details a surface can actually *use* are still missing — i.e.
 * `resolvePr` would render a PR whose details `resolvePr` itself withholds.
 * This is the gate every "should I (re)fetch the details?" decision must use,
 * not `.details` on the raw record: a retained stale record (details for a PR
 * the branch has since closed/replaced) is truthy but unusable, so gating on
 * it would stop the retry forever and leave the pane on "Loading…" — exactly
 * the case the number check exists for.
 *
 * "Is there a PR at all" follows `resolvePr` exactly: a live record wins,
 * including a confirmed `null`, and only a worktree with no record this
 * app-run falls back to `wt.pr_state`. Both are true here too:
 * - a confirmed "no PR" needs no details, so this is `false`;
 * - a worktree known *only* from the poll's `pr_state` (no live record yet)
 *   still counts as having a PR, so this is `true` — the PR tab can open from
 *   poll data alone, and its title/body/comments are worth fetching then
 *   rather than waiting for `selectWorktree`'s live status fetch to land. The
 *   numberless `pr_state` can't prove a match, so `resolvePr` still withholds
 *   any details until a live `info` arrives; the retry just stops once the
 *   fetched details' `number` equals that live status's number.
 *
 * This says "the details are missing", not "fetch again right now": callers
 * with a timer (see `usePrChecksPolling`) must back off on repeated failure
 * or a permanently mismatched PR would cost one `gh pr view` per tick. */
export function prDetailsMissing(
  wt: Pick<Worktree, "project" | "feature" | "pr_state">,
  prByWtId: Map<string, PrEntry>,
): boolean {
  const entry = prByWtId.get(prKey(wt));
  if (entry) {
    return !!entry.info && !detailsMatch(entry.info, entry.details);
  }
  return !!wt.pr_state;
}

/** Resolves the one PR answer a surface should render — "is there a PR?", "is
 * it merged?", "what's its title?", "does the PR tab show?" — from a worktree
 * and the store's record map. Every PR-reading surface goes through this, so
 * they cannot disagree.
 *
 * Precedence: a live record for this id wins outright, *including* a
 * confirmed `null`, so a stale poll can't resurrect a PR that's gone; only a
 * worktree with no record this app-run falls back to `wt.pr_state`.
 *
 * Details are exposed only when `detailsMatch(info, entry.details)` — i.e.
 * `details.number === info.number` — so a title/review decision/comments can
 * never describe a different PR than the status beside it. Callers never
 * compare numbers themselves.
 *
 * IMPORTANT: this returns a **fresh object every call**. Never call it inside
 * a zustand selector — zustand compares selector results with `Object.is`, so
 * it would re-fire on every store write (including each streamed chunk of
 * terminal output), and a selector deriving a value from it can loop.
 * Subscribe to `prByWtId` (whose identity changes only when a record is
 * written) or to a primitive, and call `resolvePr` during render instead. */
export function resolvePr(
  wt: Pick<Worktree, "project" | "feature" | "pr_state">,
  prByWtId: Map<string, PrEntry>,
): ResolvedPr {
  const entry = prByWtId.get(prKey(wt));
  if (entry) {
    const info = entry.info ?? null;
    return {
      info,
      details: detailsMatch(info, entry.details) ? entry.details : null,
      known: true,
      source: "live",
    };
  }
  const polled = wt.pr_state ?? null;
  return {
    info: polled,
    details: null,
    known: polled !== null,
    source: polled ? "poll" : "none",
  };
}
