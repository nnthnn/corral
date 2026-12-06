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

/** Resolves the one PR answer a surface should render — "is there a PR?", "is
 * it merged?", "what's its title?", "does the PR tab show?" — from a worktree
 * and the store's record map. Every PR-reading surface goes through this, so
 * they cannot disagree.
 *
 * Precedence: a live record for this id wins outright, *including* a
 * confirmed `null`, so a stale poll can't resurrect a PR that's gone; only a
 * worktree with no record this app-run falls back to `wt.pr_state`.
 *
 * Details are exposed only when `details.number === info?.number`, so a
 * title/review decision/comments can never describe a different PR than the
 * status beside it. Callers never compare numbers themselves.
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
      details:
        entry.details && entry.details.number === info?.number
          ? entry.details
          : null,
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
