import { useStore } from "../store";
import type { PrDetails, PrInfo, Worktree } from "../types";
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
 * `pr_status` is failing (no GitHub remote, `gh` not authenticated, offline —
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
 * this app-run (none at all, or one that names no PR — a `pr_status` that
 * answered `null` or whose details failed leaves a gap about *which* PR, not
 * evidence against a merge) and `wt.pr_state` reporting a merge. One-way and
 * non-destructive — `git branch -d` refuses an unmerged branch — and often the
 * only evidence there is: `syncSelectedWorktree` never asks `gh` without a
 * remote, and one whose `pr_status` keeps failing (unauthenticated, offline)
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
  if (entry?.info) return false;
  return wt.pr_state?.state === "merged";
}

/** The `PrInfo` a "finished worktree" decision may use for `wt` — the one rule
 * `Detail`, `MergeButton`'s remove arm and `RebaseButton` share, so they can't
 * disagree about whether a worktree is done.
 *
 * A PR the record names wins outright. Otherwise the poll's merge, if it
 * reports one (`pollSaysMerged`), keeps a finished worktree showing "Remove"
 * rather than inviting an agent to start on it again.
 *
 * Every other action needs a live record (`prRecordKnown`): a poll-reported
 * *open* PR can hide a merge that already happened, so it is not evidence to
 * act on. `null` here means "no PR worth acting on", not "there is no PR" —
 * callers still decide whether to wait (`Checking PR…`) or say nothing. */
export function settledPrInfo(
  wt: Pick<Worktree, "project" | "feature" | "pr_state">,
  prByWtId: Map<string, PrEntry>,
): PrInfo | null {
  const live = prByWtId.get(prKey(wt))?.info ?? null;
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
 * Every `PrInfo` field that a details answer depends on has to be in here, or
 * the answer outlives the version it described: a reopen keeps the number but
 * resets the review decision and review list, and "mark ready for review"
 * (`gh pr ready`) keeps both number and state (`open`) while flipping
 * `is_draft` — the `PrInfo` fields are exactly as sparse as `detailsMatch`'s
 * comment (DEV-84) says, so this is as precise as the version check can get.
 *
 * Withheld for a resolved (merged/closed) PR: there is nothing left to fetch
 * for it, so a later sync must not read it as a cached answer worth keeping. */
function detailsKey(info: PrInfo): string | undefined {
  return isLivePr(info)
    ? `${info.number}:${info.state}:${info.is_draft ? "draft" : "ready"}`
    : undefined;
}

/** Everything this app-run knows about one worktree's PR, keyed like `wtId`
 * in `AppState.prByWtId`. There is exactly one record per worktree, and
 * exactly one writer: `syncPr` below issues both `gh` calls (`pr_status`,
 * then `pr_details` when the cached one no longer describes the PR) and
 * stores their answers together, so every surface reads the same pair.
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
  /** `pr_details`'s answer — title/body/comments for whichever PR it was
   * fetched for (`details.number` names it). Retained across status
   * refreshes even when it's stale, so a PR that briefly can't be looked up
   * doesn't lose its title; `resolvePr` is what withholds a mismatched one,
   * and `syncPr` is what decides when it's worth paying for a new one. */
  details: PrDetails | null;
  /** Which version of `info` the *last* details fetch answered for, as
   * `detailsKey` — `undefined` until one has answered for this record.
   *
   * `details` can't say this in the cases that matter. A `null` answer
   * (GitHub's transient "no pull requests found" right after a PR is
   * created, or a race with the `pr_status` call) leaves `details` null
   * while `info` names a PR, and a retained record may describe a *previous*
   * version of it (`detailsMatch` withholds a closed-then-reopened PR's old
   * review decision but cannot tell it apart from a current one). This is
   * what `syncPr` compares against before paying for another `gh pr view`:
   * same version of the PR, already answered — the answer stands, `null`
   * included, until the PR changes. `force` never consults it. The key names
   * number, state and draft flag because every one of them can change what
   * `gh pr view` would answer without changing the others; see
   * `detailsKey`. */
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
  /** `info`'s details — only when they belong to `info`, are current, and
   * `info` is still live (`details.number === info.number`, `info` not
   * merged/closed). Never another PR's, and never a title/body/review
   * decision standing beside a PR that is already resolved.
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

/** Whether `details` actually describe `info` — the one rule `resolvePr` uses
 * to decide what to expose (it withholds a mismatched pair), `prDetailsMissing`
 * uses to decide whether a details fetch is still owed, and `syncPr` uses to
 * decide whether the cached details can be reused instead of paying for
 * another `gh pr view`. Kept in one function so the three can never disagree.
 *
 * The number alone says which PR, not which *version* of it: a closed PR
 * that's reopened keeps its number but resets its review decision and review
 * list, so details cached before a reopen must not stand in for the ones
 * after. `PrDetails` carries neither a state nor a head SHA yet (see DEV-84),
 * and `PrInfo` has no shared scalar that changes on a reopen (its `url` is
 * derived from the number, and a plain "ready for review" also flips
 * `is_draft`), so there is nothing here to compare beyond the number. A
 * mismatch — a *different* PR under a new number — is still caught, and any
 * forced read (`syncPr(wt, { force: true })`) re-reads details regardless.
 *
 * A merged or closed `info` matches nothing, for the same reason `resolvePr`
 * withholds it there: the title/description/comments/review decision are what
 * *drove* that merge, and showing them beside "Merged" invites acting on a
 * review decision for a head commit GitHub has already merged. */
function detailsMatch(
  info: PrInfo | null,
  details: PrDetails | null,
): details is PrDetails {
  return (
    !!details && !!info && isLivePr(info) && details.number === info.number
  );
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
 *   any details until a live `info` arrives, and the record's `pendingFor`
 *   (below) is what stops the retry being unbounded in the meantime.
 * - a merged or closed PR needs no details either: `resolvePr` withholds
 *   them, and there is no verdict left to load — `false`.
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
    const info = entry.info;
    if (!isLivePr(info)) return false;
    // Already asked for this version of the PR, and the answer was
    // "nothing": asking again can only cost another `gh pr view` for the
    // same nothing (DEV-80). The mark is dropped the moment the PR's version
    // changes (`syncPr`) — a new number, a new state, or draft ↔ ready.
    if (entry.pendingFor === detailsKey(info)) return false;
    return !detailsMatch(info, entry.details);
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
 * Details are exposed only when `detailsMatch(info, entry.details)` — i.e.
 * they name the same PR the status does and that PR is still live — so a
 * title/review decision/comments can never describe a different PR than the
 * status beside it, nor stand beside "Merged" as if still actionable. Callers
 * never compare numbers themselves.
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
    const info = entry.info;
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

/** What one `syncPr` learned, and whether its answer was actually stored. */
export interface PrSyncResult {
  /** `pr_status`'s answer (`null` = confirmed no PR), or `undefined` when
   * that call failed — in which case nothing at all was written. */
  info: PrInfo | null | undefined;
  /** Whether there is nothing left for a retrying caller (`usePrChecksPolling`)
   * to do: usable details for `info` (fetched just now, or reused from a
   * cache that matched), or an answer of "nothing" — a `null` fetch for a
   * live PR, or a retained record that doesn't describe `info` (the question
   * was asked, and the record's `pendingFor` says not to ask again until the
   * PR changes).
   *
   * `false` for "no PR", a resolved PR, a *failed* details fetch, and a
   * dropped write — which is what callers that retry point at the store
   * afterwards instead. A failed fetch is deliberately not "answered": it
   * must stay retriable, or a `gh` hiccup would be indistinguishable from a
   * PR with no description and the poll would park on a title that never
   * arrives. */
  details: boolean;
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
 * with its *pre-merge* `pr_status`, but its generation is already stale by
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
 * Issues `pr_status`, then `pr_details` — but only when no earlier answer
 * already covers the status it just got: either cached details that still
 * describe it (see `detailsMatch`), or the same PR version already answered
 * with nothing (`pendingFor`, see `PrEntry`). That second call is what a PR's
 * title/body/comments come from, and it's the expensive one, so a record that
 * still covers it costs one `gh` call, not two: reopening the PR tab,
 * switching worktrees and the background poll all reuse it, and only a
 * changed PR costs another `gh pr view`.
 *
 * `force: true` always issues both calls and always takes a fresh details
 * answer, for reads that follow a mutation (`mergePr`, `markPrReady`) where a
 * cached record is exactly what's out of date.
 *
 * `details: false` never issues `pr_details` at all: it refreshes the status
 * and leaves whatever details were retained beside it. That's for callers
 * that only need "is there a PR, and is it open/draft/merged" — worktree
 * selection and session events — where a status is worth paying for but
 * `gh pr view` is not, and where the PR tab may never be opened. The retained
 * details are kept rather than dropped, so a status-only refresh can't cost a
 * surface a title it was already showing. `force` and `details: false` don't
 * combine: `details: false` wins.
 *
 * A sync identical to the one already in flight for this worktree *joins*
 * it (see `inFlight`) instead of starting a second pair of `gh` calls. Two
 * callers asking for the same thing at once are one question, and letting
 * both run only made the slower one obsolete.
 *
 * Every write is guarded by a per-worktree generation (see `generations`):
 * starting a sync makes every earlier one for the same worktree obsolete, so
 * whichever started last decides, regardless of which resolves first. A
 * result is also dropped when a successful worktree listing no longer has the
 * id. A failed `pr_status` never touches the record, and a failed
 * `pr_details` keeps the retained one (the caller decides whether to retry —
 * `usePrChecksPolling` backs off), so neither turns into a `gh` storm or a
 * wiped-out PR.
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
  // sync can land while this one's `pr_status` is in flight, and its fresher
  // details must not be replaced by a stale copy or dropped by a status-only
  // write.
  const cachedEntry = () => useStore.getState().prByWtId.get(id);
  const cachedDetails = () => cachedEntry()?.details ?? null;

  const pending = invoke("pr_status", {
    project: wt.project,
    feature: wt.feature,
  })
    .then(
      async (info: PrInfo | null): Promise<PrSyncResult> => {
        // The status is retained with whatever details were cached; whether
        // they still apply is `detailsMatch`'s call, made next.
        let details = detailsMatch(info, cachedDetails())
          ? cachedDetails()
          : null;
        const key = info ? detailsKey(info) : undefined;
        // An earlier answer for this same version of the PR — a `null` one
        // included — stands; asking again would only pay for the same answer.
        // The mark names the version it answered for (`detailsKey`), so a
        // changed PR (a new number, a new state like `open` → `merged` or a
        // reopen, or draft ↔ ready) misses it and goes to `gh`. A *forced*
        // read never consults it either: Refresh and the post-mutation
        // refreshes exist precisely to replace what's on record, and a `null`
        // answer may be GitHub's transient "no pull requests found" for a PR
        // that exists. A status-only call owns neither half, so it neither
        // asks nor moves the mark; it carries the record's as it is.
        const answered = !force && !!key && cachedEntry()?.pendingFor === key;
        // Nothing to fetch for a confirmed "no PR" or a resolved one — `key`
        // is `undefined` there, `detailsMatch` says the same, so there's no
        // second rule here. A status-only call leaves the retained details
        // alone (mismatched or not: `resolvePr` withholds a mismatched one,
        // and the next details-capable sync replaces it).
        let fetched = false;
        if (wantDetails && key && (force || (!details && !answered))) {
          try {
            const fresh: PrDetails | null = await invoke("pr_details", {
              project: wt.project,
              feature: wt.feature,
            });
            // A `null` answer ("no PR yet") is a success, not a failure: keep
            // the retained details rather than dropping a title we already
            // had, and let `detailsMatch` decide whether they're usable.
            if (fresh) details = fresh;
            fetched = true;
          } catch (err) {
            // Left unanswered on purpose: a failed fetch is what the caller's
            // backoff (`usePrChecksPolling`) exists to retry, and it is *not*
            // reported as `details: true` below even when earlier details
            // happened to be retained for a different PR.
            console.error("syncPr details failed:", err);
          }
        }
        // A status-only call carries whatever details are retained now
        // (possibly fetched by a sync that has already landed) instead of a
        // copy read before that write.
        const retained = wantDetails ? details : cachedDetails();
        const usable = detailsMatch(info, retained);
        // This version of the PR has an answer when this sync asked and GitHub
        // replied — a `null` one included — or when an earlier sync already
        // answered it (the mark matches and this one didn't go to `gh`). A
        // failed fetch is neither, so it leaves no mark and stays retriable
        // rather than reading as "answered" because some earlier version of
        // the PR once was.
        const answeredFor = !!key && (fetched || answered);
        const pendingFor = wantDetails
          ? answeredFor
            ? key
            : undefined
          : cachedEntry()?.pendingFor;
        const stored = store({ info, details: retained, pendingFor });
        // Usable details, or this version already answered as having none
        // (`null` for a live PR, or a retained record that doesn't describe
        // `info`): both mean the retry has nothing left to do. A failed fetch
        // is neither, so it reports `false` and the caller backs off and asks
        // again.
        return { info, details: usable || answeredFor, stored };
      },
      (err) => {
        // A failed `pr_status` says nothing about the PR, so the record is
        // left exactly as it was — not overwritten, not cleared.
        console.error("syncPr status failed:", err);
        return { info: undefined, details: false, stored: false };
      },
    )
    .catch((err) => {
      // Defensive: nothing in the chain above is expected to reject, but a
      // fire-and-forget caller must never get one.
      console.error("syncPr failed:", err);
      return { info: undefined, details: false, stored: false };
    })
    // Only the sync that currently owns `inFlight` may clear it: an older
    // one settling late would otherwise drop the entry a newer caller shares.
    .finally(() => {
      if (inFlight.get(id) === pending) inFlight.delete(id);
    });

  if (!force) inFlight.set(id, pending);
  return pending;
}
