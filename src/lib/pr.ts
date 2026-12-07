import { useStore } from "../store";
import type { PrDetails, PrInfo, Worktree } from "../types";
import { wtId } from "../utils";
import { invoke } from "./tauri";

/** What to key a record by, derived the same way every surface derives it. */
export function prKey(wt: Pick<Worktree, "project" | "feature">): string {
  return `${wt.project}/${wt.feature}`;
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
   * (`details.number === info.number`), never another PR's.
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
 * forced read (`syncPr(wt, { force: true })`) re-reads details regardless. A
 * `null` `info` (confirmed "no PR") matches nothing, so its details — if any
 * survived a status refresh — are withheld and never re-fetched. */
function detailsMatch(
  info: PrInfo | null,
  details: PrDetails | null,
): details is PrDetails {
  return !!details && !!info && details.number === info.number;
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
 *   fetched details' `number`/`state` equal that live status's.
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
 * they name the same PR the status does — so a title/review
 * decision/comments can never describe a different PR than the status beside
 * it. Callers never compare numbers themselves.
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
  /** Whether this sync ended up with usable details for `info` (fetched just
   * now, or reused from a cache that still matched). `false` for "no PR", a
   * failed details fetch, and a dropped write — which is what callers that
   * retry (`usePrChecksPolling`) point at the store afterwards instead. */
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
 * Issues `pr_status`, then `pr_details` — but only when the cached details
 * don't already describe the status it just got (see `detailsMatch`). That
 * second call is what a PR's title/body/comments come from, and it's the
 * expensive one, so a record that still matches costs one `gh` call, not two:
 * reopening the PR tab, switching worktrees and the background poll all reuse
 * it, and only a changed PR costs another `gh pr view`.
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

  // Whatever details are in the record *now* — not the ones present when this
  // sync started: another sync can land while this one's `pr_status` is in
  // flight, and its fresher details must not be replaced by a stale copy or
  // dropped by a status-only write.
  const cachedDetails = () =>
    useStore.getState().prByWtId.get(id)?.details ?? null;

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
        // Nothing to fetch for a confirmed "no PR" — `detailsMatch` says the
        // same, so there's no second rule here. A status-only call leaves the
        // retained details alone (mismatched or not: `resolvePr` withholds a
        // mismatched one, and the next details-capable sync replaces it).
        if (info && wantDetails && (force || !details)) {
          try {
            const fresh: PrDetails | null = await invoke("pr_details", {
              project: wt.project,
              feature: wt.feature,
            });
            // A `null` answer ("no PR yet") is a success, not a failure: keep
            // the retained details rather than dropping a title we already
            // had, and let `detailsMatch` decide whether they're usable.
            if (fresh) details = fresh;
          } catch (err) {
            console.error("syncPr details failed:", err);
          }
        }
        // A status-only call doesn't own the details half, so it carries
        // whatever is retained now (possibly fetched by a sync that has
        // already landed) instead of a copy read before that write.
        const retained = wantDetails ? details : cachedDetails();
        const stored = store({ info, details: retained });
        return { info, details: !!retained, stored };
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
