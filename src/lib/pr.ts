import { useStore } from "../store";
import type { PrDetails, PrInfo, PrRead, Worktree } from "../types";
import { wtId } from "../utils";
import { invoke } from "./tauri";

/** What to key a record by, derived the same way every surface derives it. */
export function prKey(wt: Pick<Worktree, "project" | "feature">): string {
  return `${wt.project}/${wt.feature}`;
}

/** Whether this app-run has a live answer for `wt`'s PR — a record `syncPr`
 * actually wrote, including a confirmed `null` ("asked, and there is no PR").
 *
 * Deliberately *not* `resolvePr(...).known`: that is `true` for the coarse
 * background poll's `wt.pr_state` too, and the poll can be minutes old while
 * the read is failing (no GitHub remote, `gh` not authenticated, offline —
 * all indistinguishable from "no PR" to `syncPr`, which writes nothing). A
 * surface deciding between "there is no PR" and "I don't know yet" must use
 * this: the poll's answer is stale evidence, not a live one (DEV-81). */
export function prRecordKnown(
  wt: Pick<Worktree, "project" | "feature">,
  prByWtId: Map<string, PrEntry>,
): boolean {
  return prByWtId.has(prKey(wt));
}

/** Whether a merge verdict may be taken from the coarse poll: no PR record
 * this app-run (none at all, or one that names no PR — a read that answered
 * `null` or failed leaves a gap about *which* PR, not evidence against a
 * merge) and `wt.pr_state` reporting a merge. One-way and
 * non-destructive — `git branch -d` refuses an unmerged branch — and often the
 * only evidence there is: `syncSelectedWorktree` never asks `gh` without a
 * remote, and one whose read keeps failing (unauthenticated, offline)
 * never gets a useful record either.
 *
 * The second half of `settledPrInfo`, named so a caller that must *not* wait
 * for a record (removable-but-not-yet-confirmed) can ask the poll question
 * without restating the state string. A poll-reported *open* PR is not this:
 * it can hide a merge that already happened. */
export function pollSaysMerged(
  wt: Pick<Worktree, "project" | "feature" | "pr_state">,
  prByWtId: Map<string, PrEntry>,
): boolean {
  // A record that *names* a PR is the live answer and outranks the poll. A
  // record that names none (`null`) is a gap, so the poll still gets a say.
  const entry = prByWtId.get(prKey(wt));
  if (entry?.read) return false;
  return wt.pr_state?.state === "merged";
}

/** The `PrInfo` a "finished worktree" *removal* decision may use for `wt` —
 * the one rule `MergeButton`'s remove arm and `RebaseButton` share, so they
 * can't disagree about whether a worktree is done.
 *
 * A PR the record names wins outright. Otherwise the poll's merge, if it
 * reports one (`pollSaysMerged`), keeps a finished worktree showing "Remove"
 * rather than inviting an agent to start on it again.
 *
 * Only those two callers may use the poll fallback, and only because being
 * wrong is free there: `git branch -d` refuses an unmerged branch, and a
 * rebase on a finished worktree is hidden by `isMergeComplete` either way.
 * A surface that *tells* the user a worktree is done (`Detail`'s "Merged into
 * main.") reads the live record's `read.info` directly instead — even
 * `resolvePr` falls back to `pr_state`, and a stale poll would strand that
 * caption on a claim nothing this app-run has confirmed.
 *
 * Every other action needs a live record (`prRecordKnown`): a poll-reported
 * *open* PR can hide a merge that already happened, so it is not evidence to
 * act on. `null` here means "no PR worth acting on", not "there is no PR" —
 * callers still decide whether to wait (`Checking PR…`) or say nothing. */
export function settledPrInfo(
  wt: Pick<Worktree, "project" | "feature" | "pr_state">,
  prByWtId: Map<string, PrEntry>,
): PrInfo | null {
  const live = prByWtId.get(prKey(wt))?.read?.info ?? null;
  if (live) return live;
  return pollSaysMerged(wt, prByWtId) ? (wt.pr_state ?? null) : null;
}

/** Whether a `PrInfo` says its PR is still current — true unless the PR is
 * merged or closed. `is_draft` doesn't matter here: a draft is still live, and
 * only the version check (`detailsKey`) cares whether it's a draft. There is
 * nothing left for a concurrent fetch to answer once a PR is resolved, the
 * details included. */
export function isLivePr(info: PrInfo | null): info is PrInfo {
  return !!info && info.state !== "merged" && info.state !== "closed";
}

/** The key `PrEntry.pendingFor` records — the identity of one *version* of a
 * PR: its number, its state, and whether it's a draft.
 *
 * Kept to the fields that genuinely *invalidate* an answer: the number (a
 * closed PR replaced by a new one), the state (a reopen resets the review
 * decision and review list), and `is_draft` ("mark ready for review" —
 * `gh pr ready` — keeps number and state while flipping it).
 *
 * The head commit is deliberately **not** in here (DEV-84). A push moves it
 * without changing anything the answer says, and GitHub only dismisses
 * approvals on a push when the repository enables "dismiss stale approvals"
 * *and* the push changes code:
 * <https://docs.github.com/en/pull-requests/collaborating-with-your-team/about-pull-request-reviews>.
 * A message-only amend or a no-op rebase keeps the approval while moving the
 * sha, so keying on it would throw away a valid approval and show "Review
 * required" over a PR GitHub still considers approved — and leaving the key
 * alone costs nothing, because the one verdict a push can change is re-read on
 * every sync: `read_pr_status` asks for `headRefOid`/`reviewDecision` with the
 * status fields, and `syncPr` re-pairs that fresh status with any retained
 * details.
 *
 * Built here and nowhere else: `syncPr` records this mark, and
 * `prDetailsMissing` compares against it. */
export function detailsKey(info: PrInfo): string | undefined {
  if (!isLivePr(info)) return undefined;
  return `${info.number}:${info.state}:${info.is_draft ? "draft" : "ready"}`;
}

/** Whether a status-only sync may carry a record's `details` forward into
 * `fresh`'s version — the one "may these two halves still be shown together?"
 * predicate `syncPr` uses, so a status refresh can't cost a surface a title it
 * was already showing, and can't marry one version's title to another's
 * status.
 *
 * What it checks:
 * - the details are real (`hasDetails`) and name the same PR number (the
 *   record was one `gh pr view`, so a mismatch can only be a record assembled
 *   by hand — cheap, and the last guard against showing one PR's body beside
 *   another's);
 * - the *version* is unchanged by `detailsKey`: number, state and draft flag.
 *   A reopen or `gh pr ready` resets what the answer says, so those details
 *   must be re-read rather than kept.
 *
 * What it deliberately does **not** check is the head commit. GitHub only
 * dismisses approvals on a code-changing push in a repo with stale-approval
 * dismissal enabled, so a moved head is not evidence that the answer changed
 * (see `detailsKey`); and the one verdict a push *can* change is re-read on
 * every sync regardless, because `read_pr_status` asks for
 * `headRefOid`/`reviewDecision` and `syncPr` re-pairs that fresh `info` with
 * the retained details. Dropping the body on a moved head would blank the
 * title/body for a second `gh` round-trip and briefly show "Loading…" over a
 * PR whose prose did not change.
 *
 * A resolved (merged/closed) `fresh` keeps nothing: `resolvePr` withholds its
 * details anyway and nothing is owed for it. */
export function detailsAreCurrent(
  entry: PrEntry | undefined,
  fresh: PrInfo,
): boolean {
  const read = entry?.read;
  if (!read) return false;
  if (!isLivePr(fresh) || !isLivePr(read.info)) return false;
  if (read.info.number !== fresh.number || read.details.number !== fresh.number)
    return false;
  return detailsKey(read.info) === detailsKey(fresh);
}

/** Everything this app-run knows about one worktree's PR, keyed like `wtId`
 * in `AppState.prByWtId`. There is exactly one record per worktree, and
 * exactly one writer: `syncPr` below issues one `pr_read` and stores its
 * answer, so every surface reads the same thing.
 *
 * `read` is that answer — a `PrRead` pairing a `PrInfo` with the details of
 * the *same* `gh pr view` — or a confirmed `null` ("asked, there is no PR").
 * The pairing is why the two halves can no longer contradict each other: the
 * backend reads both in one request (see `corral_core::pr::read_pr`), so a
 * status naming PR #42 can't sit beside a details answer saying "no pull
 * requests found", which is what left DEV-80's retry loop unable to settle.
 * Never build a `PrRead` by hand outside tests: go through `syncPr`.
 *
 * Keeping details across a refresh needs no special case any more — the one
 * read *is* the refresh. What still needs care is *which version* of the PR
 * they describe, which is `pendingFor`'s job. */
export interface PrEntry {
  /** The last answer for this worktree — `null` is a confirmed "no PR". */
  read: PrRead | null;
  /** Which version of the PR has already been answered — "nothing more to ask
   * `gh` for this version" — as `detailsKey`. Absent until a sync answers.
   *
   * Written by a details-capable sync (`syncPr` with `details: true`), which
   * reads the title/body/comments/review decision for the version it names.
   * Carried forward by a status-only sync only when it *keeps* those details
   * (`detailsAreCurrent`) — and, since a kept record re-pairs the fresh status
   * half with those details, a push that moved the head commit still carries
   * the mark: the fresh `reviewDecision` is GitHub's answer for the new
   * commit, so no re-read is owed. A status-only sync that has nothing to keep
   * leaves the mark off, so `prDetailsMissing` still asks for these.
   *
   * This is what stops `usePrChecksPolling` from re-asking for details it
   * already has: a reopen resets the review decision and `gh pr ready` flips
   * `is_draft`, and both change the key. A push does not — see `detailsKey`
   * (DEV-84). `force` never consults it. */
  pendingFor?: string;
}

/** Where a resolved `info` came from. */
export type PrOrigin = "live" | "poll" | "none";

/** One worktree's PR as every surface should see it — see `resolvePr`. */
export interface ResolvedPr {
  /** The PR currently open for this worktree: the live record when this
   * app-run has one (including a confirmed `null`), else the coarse poll's
   * `wt.pr_state`, else `null`. May be `null` even when `known` — a
   * confirmed "there is no PR" — and may be a merged or closed PR. */
  info: PrInfo | null;
  /** `info`'s details — only when `info` is still live (`isLivePr`). They
   * always belong to `info` by construction, since one `gh pr view` produced
   * both, but a title/body/review decision never stands beside a PR that is
   * already resolved.
   * `null` means "not available", which is also what a confirmed "no PR" and
   * "not fetched yet" both look like here. */
  details: PrDetails | null;
  /** Whether `info` is an answer rather than the absence of one: a live fetch
   * ran, or the poll knew. False only when nothing has been heard yet, so
   * `info === null && known` is a confirmed "there is no PR". */
  known: boolean;
  /** Which of those answered. */
  source: PrOrigin;
}

/** A record that answered the status but carries no details to show — the
 * "there is a PR, its title/body aren't in hand yet" form. The placeholder
 * details are the empty-title shape `hasDetails` withholds, so everything that
 * reads a record treats this as status-only. `head_sha` and `review_decision`
 * are the status's own (a status read asks for both), so the placeholder stays
 * honest about which commit it describes and which verdict applies to it.
 * Exported for tests and fixtures; `syncPr` never has to build one, because the
 * backend's one read answers both halves and a caller that only wants the
 * status simply doesn't ask for details to be stored. */
export function statusOnlyRead(info: PrInfo): PrRead {
  return {
    info,
    details: {
      number: info.number,
      head_sha: info.version,
      title: "",
      body: "",
      author: "",
      review_decision: info.review_decision,
      comments: [],
      reviews: [],
    },
  };
}

/** Whether a record carries a usable title/body/comments block — i.e. whether
 * it was read with details at all, rather than being the placeholder above.
 * An empty title is the one thing GitHub never sends for a real PR, so it is
 * what marks the placeholder. */
export function hasDetails(read: PrRead | null): read is PrRead {
  return !!read && read.details.title !== "";
}

/** Whether a record's details may be shown — the one rule `resolvePr` uses to
 * decide what to expose, and `prDetailsMissing` uses to decide whether the PR
 * pane is still owed anything. Kept in one function so the two can't
 * disagree.
 *
 * The halves already belong together, so there is no number to compare. What
 * is left is whether the PR is still live: a merged or closed PR's
 * title/description/comments/review decision are what *drove* that outcome,
 * and hanging them beside "Merged" invites acting on a review decision for a
 * head commit GitHub has already merged. A status-only record has no details
 * to show yet. */
function detailsMatch(
  read: PrRead | null,
): read is PrRead & { details: PrRead["details"] } {
  return (
    !!read &&
    isLivePr(read.info) &&
    hasDetails(read) &&
    // Both halves come from one `gh pr view`, so this can only fail on a
    // record assembled by hand — but it is cheap, and it is the last guard
    // against showing one PR's title beside another's.
    read.details.number === read.info.number
  );
}

/** Whether the details a surface can actually *use* are still missing — i.e.
 * `resolvePr` would render a PR whose details `resolvePr` withholds. This is
 * the gate every "should I (re)fetch the details?" decision must use, not
 * "is there a record": a status-only record is truthy but has nothing to
 * show, so gating on it would leave the pane on "Loading…" with nothing left
 * to retry it.
 *
 * "Is there a PR at all" follows `resolvePr` exactly: a live record wins,
 * including a confirmed `null`, and only a worktree with no record this
 * app-run falls back to `wt.pr_state`. Both are true here too:
 * - a confirmed "no PR" needs no details, so this is `false`;
 * - a worktree known *only* from the poll's `pr_state` (no live record yet)
 *   still counts as having a PR, so this is `true` — the PR tab can open from
 *   poll data alone, and its title/body/comments are worth reading then
 *   rather than waiting for `selectWorktree`'s live status fetch to land.
 * - a merged or closed PR needs no details either: `resolvePr` withholds
 *   them, and there is no verdict left to load — `false`.
 *
 * `false` once any answer for this version of the PR has landed:
 * `PrEntry.pendingFor` records the versions a details-capable sync has
 * answered, and the mark is only dropped when the PR's version changes — a new
 * number, a new head commit (a push), a new state, or draft ↔ ready. A
 * status-only sync that kept nothing leaves the mark off, so it can't park a
 * fetch it never made.
 *
 * This says "the details are missing", not "fetch again right now": callers
 * with a timer (see `usePrChecksPolling`) must also back off on repeated
 * failure, or a read that keeps erroring would cost one `gh pr view` per
 * tick. */
export function prDetailsMissing(
  wt: Pick<Worktree, "project" | "feature" | "pr_state">,
  prByWtId: Map<string, PrEntry>,
): boolean {
  const entry = prByWtId.get(prKey(wt));
  if (entry) {
    const read = entry.read;
    if (!read || !isLivePr(read.info)) return false;
    // This version of the PR has already been answered to a details-capable
    // caller, and asking again would only repeat it: the mark is written by a
    // sync that read the details (`syncPr`), so a record carrying it is
    // current by construction. It is dropped the moment the PR's version
    // changes — a new number, a new head commit (a push), a new state, or
    // draft ↔ ready — or a status-only sync keeps details for a *different*
    // version.
    //
    // Checked on the mark alone, not on `hasDetails(read)`: the record a
    // status-only sync keeps carries a real title *and* the mark, so gating on
    // "no details to show" would never fire for the one form `syncPr` writes,
    // and `prDetailsMissing` would say "missing" forever — a permanent
    // "Loading…" in the pane plus one `gh pr view` every backoff window.
    if (entry.pendingFor === detailsKey(read.info)) return false;
    return !detailsMatch(read);
  }
  return isLivePr(wt.pr_state ?? null);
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
 * Details are exposed only when `detailsMatch(entry.read)` — the record was
 * read with them and the PR is still live — so a title/review
 * decision/comments never stand beside "Merged" as if still actionable.
 * Callers never decide this themselves.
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
    return {
      info: entry.read?.info ?? null,
      details: detailsMatch(entry.read) ? entry.read.details : null,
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

/** What one `syncPr` learned, and whether its answer was actually stored. */
export interface PrSyncResult {
  /** The read's status (`null` = confirmed no PR), or `undefined` when the
   * call failed — in which case nothing at all was written. */
  info: PrInfo | null | undefined;
  /** Whether there is nothing left for a retrying caller (`usePrChecksPolling`)
   * to do: usable details for a live `info`, or a resolved PR (merged/closed)
   * that is owed none.
   *
   * `false` for "no PR", a status-only record, a status-only record whose
   * version was already answered, and a *failed* read — which is what callers
   * that retry point at the store afterwards instead. A failed read is
   * deliberately not "answered": it must stay retriable, or a `gh` hiccup
   * would leave the pane on a title that never arrives. */
  details: boolean;
  /** Whether this sync *asked* for the details at all — `syncPr`'s
   * `details: false`. A status-only sync can end `details: false` without
   * anything having failed, which is the difference the PR pane needs: a
   * joined status-only result is "still coming", not "couldn't load".
   *
   * This matters because a non-forced `syncPr` *joins* an identical one
   * already in flight (see `inFlight`), so a pane opening its tab can receive
   * a status-only caller's answer. Reporting that as a failure would put
   * "Check your connection" over a fetch that is running normally. */
  wantDetails: boolean;
  /** Whether this sync's answer reached the store. `false` when the worktree
   * is gone or a newer sync (or a forced refresh) started first — see the
   * generation guard on `syncPr`. */
  stored: boolean;
}

/** Per-worktree sequence number: every `syncPr` call takes the next one for
 * its worktree when it starts, and only writes while it is still the newest.
 * Module-local rather than a store field — it's bookkeeping for the writer,
 * nothing a surface renders, and it must not churn `prByWtId` subscribers.
 *
 * This is what keeps a slow, non-forced poll from clobbering a forced
 * post-mutation refresh: a poll started before `mergePr`'s refresh resolves
 * with its *pre-merge* answer, but its generation is already stale by
 * then, so the write is dropped and the merged record stands. */
const generations = new Map<string, number>();

/** The most recent sync started for each worktree, so two callers asking for
 * the same thing at the same time (an event-driven `fetchPrStatus` and the
 * mount fetch, say) share one pair of `gh` calls instead of racing. Cleared
 * when the sync settles, so a later call always starts a fresh one. */
const inFlight = new Map<string, Promise<PrSyncResult>>();

/** Starts a new generation for `id` and returns it. Any sync still in flight
 * for this worktree — and anything it would have written — is now obsolete. */
export function beginPrGeneration(id: string): number {
  const generation = (generations.get(id) ?? 0) + 1;
  generations.set(id, generation);
  return generation;
}

/** Renames a worktree between its two ids, carrying both the PR record and
 * its in-flight generation state across. The record has to move with it: the
 * map is keyed by `project/feature`, so without this a rename reads as "this
 * worktree has no PR record" and the PR tab vanishes until the next fetch.
 * Carrying the generation forward (rather than leaving the old id's counter
 * behind) keeps a fetch that was in flight across the rename from writing
 * under the old key. */
export function movePrState(from: string, to: string): void {
  const generation = generations.get(from);
  if (generation !== undefined) {
    generations.delete(from);
    generations.set(to, Math.max(generation, generations.get(to) ?? 0));
  }
  // A sync in flight for the old id must not be shared with the new one
  // either: it was issued for a record keyed `from`.
  inFlight.delete(from);
  const s = useStore.getState();
  const entry = s.prByWtId.get(from);
  if (!entry) return;
  const prByWtId = new Map(s.prByWtId);
  prByWtId.delete(from);
  prByWtId.set(to, entry);
  useStore.setState({ prByWtId });
}

/** Forgets everything about a worktree's PR — its record and its generation.
 * Called from `removeWorktree`'s sweep, so a worktree later reusing the same
 * `project/feature` starts from nothing and a fetch still in flight for the
 * removed one is stale rather than authoritative. */
export function forgetPrState(id: string): void {
  generations.delete(id);
  inFlight.delete(id);
  const s = useStore.getState();
  if (!s.prByWtId.has(id)) return;
  const prByWtId = new Map(s.prByWtId);
  prByWtId.delete(id);
  useStore.setState({ prByWtId });
}

/** The one writer of `prByWtId`: refreshes `wt`'s PR and stores the result.
 *
 * Issues exactly one `pr_read`, which the backend answers with one `gh pr
 * view`: the status *and* the details, from the same request. That is the
 * whole point — two separate calls could disagree while GitHub catches up
 * (one naming a PR, the other answering "no pull requests found"), and no
 * amount of retrying can reconcile a pair that contradicts itself.
 *
 * `force: true` is the same single call. It differs only in not joining an
 * identical sync already in flight, and in never treating what's on record as
 * an answer, for reads that follow a mutation (`mergePr`, `markPrReady`)
 * where a cached record is exactly what's out of date.
 *
 * `details: false` is for callers that only need "is there a PR, and is it
 * open/draft/merged" — worktree selection and session events — where the PR
 * tab may never be opened. One read costs the same either way, so what this
 * skips is *storing* details it didn't ask for: the record keeps the details
 * it already had when they were read for this same PR version (so a status
 * refresh can't cost a surface a title it was already showing), and otherwise
 * stores a status-only record whose details `prDetailsMissing` will ask for
 * when something actually renders the tab. `force` and `details: false` don't
 * combine: `details: false` wins.
 *
 * A sync identical to the one already in flight for this worktree *joins*
 * it (see `inFlight`) instead of starting a second `gh` call. Two callers
 * asking for the same thing at once are one question, and letting both run
 * only made the slower one obsolete.
 *
 * Every write is guarded by a per-worktree generation (see `generations`):
 * starting a sync makes every earlier one for the same worktree obsolete, so
 * whichever started last decides, regardless of which resolves first. A
 * result is also dropped when a successful worktree listing no longer has the
 * id. A failed read never touches the record (the caller decides whether to
 * retry — `usePrChecksPolling` backs off), so it can't turn into a `gh` storm
 * or a wiped-out PR.
 *
 * Fire-and-forget by default. Callers MAY await it; it resolves with
 * `PrSyncResult` rather than rejecting, like `fetchPrChecks`.
 *
 * This lives here rather than beside the other `checks.ts` fetches because
 * it writes the record that `resolvePr`/`prDetailsMissing` above define, and
 * it depends on exactly those two rules. */
export function syncPr(
  wt: Worktree,
  opts: { force?: boolean; details?: boolean } = {},
): Promise<PrSyncResult> {
  const id = prKey(wt);
  const force = opts.force ?? false;
  const wantDetails = opts.details ?? true;
  // A forced read is never shared: it exists to replace what is cached at the
  // moment it's issued, and joining an earlier non-forced sync would hand it
  // back that stale answer.
  //
  // `details` doesn't split the in-flight key either. A details-capable caller
  // that joins a status-only read gets `wantDetails: false` back and does not
  // store its answer as a details one — see `PrPane`'s `stillComing` — so the
  // only cost is that the pane captions it as "still loading" and the polling
  // hook fetches the details a tick later. Splitting the key would instead
  // fire two `gh` fetches at the same moment for the same PR, which is the
  // thing `inFlight` is here to prevent.
  const shared = !force && inFlight.get(id);
  if (shared) return shared;

  const generation = beginPrGeneration(id);

  /** Stores this sync's answer unless a newer one owns the worktree now, or
   * the worktree is gone. Never throws: a fire-and-forget caller must not get
   * a rejected promise out of an ordinary store write. */
  const store = (entry: PrEntry): boolean => {
    try {
      if (generations.get(id) !== generation) return false;
      // A failed `loadAll()` (offline, a git hiccup) leaves the last good
      // worktree list in place; only a *successful* listing that no longer
      // contains the id means the worktree is really gone.
      if (
        useStore.getState().loadError === null &&
        !useStore.getState().worktrees.some((w) => wtId(w) === id)
      ) {
        return false;
      }
      const prByWtId = new Map(useStore.getState().prByWtId);
      prByWtId.set(id, entry);
      useStore.setState({ prByWtId });
      return true;
    } catch (err) {
      console.error("syncPr store failed:", err);
      return false;
    }
  };

  // The record *now* — not the one present when this sync started: another
  // sync can land while this one's read is in flight, and its fresher details
  // must not be replaced by a stale copy or dropped by a status-only write.
  const cachedEntry = () => useStore.getState().prByWtId.get(id);

  const pending = invoke("pr_read", {
    project: wt.project,
    feature: wt.feature,
    // A status-only caller asks `gh` for the shorter field list as well as
    // declining to *store* the details: `selectWorktree` and session events
    // run on every switch, and a full `gh pr view` there is exactly the cost
    // `details: false` exists to avoid.
    details: wantDetails,
  })
    .then(
      (fresh: PrRead | null): PrSyncResult => {
        // No PR: nothing to reconcile, and no details or version to keep.
        if (!fresh) {
          const stored = store({ read: null });
          return { info: null, details: false, wantDetails, stored };
        }
        const key = detailsKey(fresh.info);
        const cached = cachedEntry();
        // A status-only caller doesn't own the details half, so the record
        // keeps the details already stored when they still describe *this*
        // version of the PR rather than adopting the ones this read happened
        // to carry (which are what a status-only sync explicitly didn't ask
        // to store). "This version" is `detailsAreCurrent`: same number, same
        // state and draft flag — a reopen or `gh pr ready` resets what the
        // answer says. A push is deliberately not a new version (see
        // `detailsKey`), and the verdict it might change travels with the
        // status half, which this read just fetched.
        const kept: PrRead | undefined =
          !wantDetails &&
          hasDetails(cached?.read ?? null) &&
          detailsAreCurrent(cached, fresh.info)
            ? (cached?.read ?? undefined)
            : undefined;
        // `kept` re-pairs the fresh status with the retained body/comments, so
        // the record's `info` — and with it the head commit and the review
        // decision every surface reads — is always the one just fetched.
        const read: PrRead = kept
          ? { info: fresh.info, details: kept.details }
          : fresh;
        // Which version this record's details describe.
        //
        // A details-capable read answers the version it just read, so it
        // carries that version's mark. A status-only read keeps the mark it
        // found *only* alongside details it also kept — that pair is the
        // cached answer `prDetailsMissing` must stop retrying — and otherwise
        // carries no mark at all. Writing the fresh version's mark on a
        // status-only record would claim an answer it didn't ask for, and
        // since `pendingFor` now means "this version is answered", that would
        // park the details fetch forever on a status-only record.
        //
        // `detailsKey` omits the head commit (a push moves it without
        // invalidating the answer — see there), so the mark `cached` carried
        // is still the right mark for `fresh` when the other three fields
        // match; `detailsAreCurrent` has established exactly that.
        //
        // A resolved (merged/closed) PR has no `key`, so neither write applies;
        // it is owed no details either way (`prDetailsMissing` short-circuits).
        const pendingFor = wantDetails
          ? key
          : kept
            ? (cached?.pendingFor ?? key)
            : undefined;
        // A record that only answered the status has nothing to *show*, so
        // it is not "done" for a retrying caller; `prDetailsMissing` decides
        // from the mark above whether asking again is worth it. A resolved
        // (merged/closed) PR is owed nothing at all: there is no verdict left
        // to load, and `resolvePr` withholds whatever was read for it.
        const settled = detailsMatch(read) || !isLivePr(fresh.info);
        const stored = store({ read, pendingFor });
        return { info: read.info, details: settled, wantDetails, stored };
      },
      (err) => {
        // A failed read says nothing about the PR, so the record is left
        // exactly as it was — not overwritten, not cleared.
        console.error("syncPr failed:", err);
        return { info: undefined, details: false, wantDetails, stored: false };
      },
    )
    .catch((err) => {
      // Defensive: nothing in the chain above is expected to reject, but a
      // fire-and-forget caller must never get one.
      console.error("syncPr failed:", err);
      return { info: undefined, details: false, wantDetails, stored: false };
    })
    // Only the sync that currently owns `inFlight` may clear it: an older
    // one settling late would otherwise drop the entry a newer caller shares.
    .finally(() => {
      if (inFlight.get(id) === pending) inFlight.delete(id);
    });

  if (!force) inFlight.set(id, pending);
  return pending;
}
