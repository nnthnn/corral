import { useEffect, useRef } from "react";
import { checksArePending, fetchPrChecks } from "../lib/checks";
import { prDetailsMissing, prParkedKey, syncPr } from "../lib/pr";
import { useStore } from "../store";
import type { PrInfo, Worktree } from "../types";
import { wtId } from "../utils";

const POLL_MS = 12_000;

/** Records (or clears) "this worktree's details read failed and its retry is
 * parked", keyed by the version it failed for — `null` clears. `PrPane` reads
 * it through `prDetailsFetching` so a parked retry reads as "couldn't load"
 * rather than a "Loading…" that lasts until the hook's timer comes back. */
function setParked(
  wt: Pick<Worktree, "project" | "feature">,
  id: string,
  info: PrInfo | null,
): void {
  const parked = new Set(useStore.getState().prDetailsParked);
  // One entry per worktree: drop whatever version was parked before.
  for (const entry of [...parked]) {
    if (entry.startsWith(`${id}\u0000`)) parked.delete(entry);
  }
  const key = prParkedKey(wt, info);
  if (key !== null) parked.add(key);
  useStore.setState({ prDetailsParked: parked });
}

/** How long to keep polling on an empty check list before giving up.
 * Right after opening a PR or pushing an update, GitHub hasn't necessarily
 * registered any check runs yet — that can take anywhere from a few seconds
 * to over a minute. An empty list looks identical to "no CI configured" at
 * a glance, so we give it this grace window (10 poll intervals) to let
 * checks show up before assuming there genuinely aren't any. */
const EMPTY_GRACE_MS = 120_000;

/** Once a details fetch *fails*, don't try again for this many poll intervals.
 * `prDetailsMissing` deliberately says "missing" for a PR whose fetch keeps
 * erroring (`gh` unauthenticated, rate-limited, …) and for one whose details
 * belong to a superseded PR number, so retrying it every 12s would turn an
 * error path into a `gh pr view` storm. A success resets the backoff — only
 * the failed-fetch case needs damping, since a mismatched-but-valid result
 * still costs one call per interval and can resolve on its own. */
const FAILED_DETAILS_BACKOFF_TICKS = 5;

/** Keeps `checksByWtId` fresh for `wt` while its PR has any check still
 * pending: fetches immediately on mount, then polls on an interval that
 * clears itself once every known check has resolved. An empty check list
 * counts as "keep polling" too, but only within `EMPTY_GRACE_MS` of the
 * effect starting — long enough for GitHub to register check runs after a
 * fresh PR/push, after which an empty list is treated as "no CI configured"
 * and polling stops. A later manual refresh (see `PrPane`) is the only
 * thing that restarts polling after that point — this hook doesn't
 * re-detect new commits/runs on its own.
 *
 * It also opportunistically refreshes the PR's title/body/comments
 * (`prByWtId`'s details) on the same cadence while they're still missing, for
 * the same eventual-consistency reason: `gh pr view` can briefly report "no
 * pull requests found" for a just-created PR, and this is the only thing
 * that retries it without a manual refresh. "Missing" is `prDetailsMissing`,
 * which stops saying so the moment any answer for this PR version lands —
 * a `null` one included (`PrEntry.pendingFor`), since asking again would only
 * repeat it. A *failed* details fetch is parked for a few ticks so a
 * persistent error (`gh` unauthenticated, rate-limited) can't turn every poll
 * into an extra `gh pr view`.
 *
 * Only meant to be mounted once, for the currently active/focused
 * workspace (`MainHeadActions` renders unconditionally whenever a workspace
 * is selected) — background sidebar entries never poll. */
export function usePrChecksPolling(wt: Worktree | null, prOpen: boolean) {
  const id = wt ? wtId(wt) : null;
  // The store rebuilds each worktree object on every refresh (fs watcher,
  // status poll, commits). Depending on that identity restarted the effect —
  // and re-fired `gh pr checks`/`gh pr view` — on unrelated churn. The effect
  // only depends on `id`/`prOpen`; it reads the latest `wt` through this ref,
  // which is safe because `wt`'s project/feature/path are stable for a given
  // `id`.
  const wtRef = useRef(wt);
  wtRef.current = wt;

  useEffect(() => {
    const wt = wtRef.current;
    if (!wt || !id || !prOpen) return;
    const startedAt = Date.now();
    // Poll ticks left before a details retry may fire again. A failed fetch
    // (resolves `false`) parks it for `FAILED_DETAILS_BACKOFF_TICKS` ticks
    // instead of every tick; a success clears the park. A mismatched-but-valid
    // result resolves `true`, so it keeps retrying at the normal cadence — it
    // may fix itself as soon as the live status catches up.
    let detailsBackoff = 0;
    // Whether this hook already has a `syncPr` outstanding. See
    // `refreshDetailsIfMissing`.
    let detailsInFlight = false;
    // `prDetailsMissing`, not `.details` on the raw record: a retained record
    // for a PR the branch has since replaced is truthy but unusable, and
    // gating on it would stop this retry forever (see `prDetailsMissing`).
    //
    // No retry is issued while one is already in flight. `syncPr` would join
    // an identical call rather than duplicate it, but firing one per tick
    // against a slow `gh` would still pile up calls the store never sees, and
    // the answers would race each other. The next tick re-checks the store,
    // so nothing is lost by waiting.
    const refreshDetailsIfMissing = () => {
      if (detailsBackoff > 0) {
        detailsBackoff--;
        return;
      }
      if (detailsInFlight) return;
      if (!prDetailsMissing(wt, useStore.getState().prByWtId)) return;
      detailsInFlight = true;
      setParked(wt, id, null);
      syncPr(wt).then(({ info, details, stored }) => {
        detailsInFlight = false;
        if (details) {
          detailsBackoff = 0;
          return;
        }
        // A dropped write (`stored: false`) is not a failed fetch: a newer
        // sync owns this worktree and its answer — with details, if it got
        // them — is already in the store. Parking on that would delay the
        // retry for a PR someone else just fetched. Anything else that ended
        // without details is a fetch that errored (or a status fetch with no
        // usable record behind it), and is worth parking.
        if (stored) {
          detailsBackoff = FAILED_DETAILS_BACKOFF_TICKS;
          // Tell the PR pane nothing is coming for this version: it reads
          // `LastSync` for its own refreshes, not ours, so without this a
          // pane opened from a joined status-only read would say "Loading…"
          // for the whole park.
          setParked(wt, id, info ?? null);
        }
      });
    };
    fetchPrChecks(wt);
    refreshDetailsIfMissing();
    const interval = setInterval(() => {
      const current = useStore.getState().checksByWtId.get(id);
      const empty = !current || current.length === 0;
      const withinGrace = Date.now() - startedAt < EMPTY_GRACE_MS;
      if (!checksArePending(current) && !(empty && withinGrace)) {
        clearInterval(interval);
        // This hook was the retry for an unrefreshed PR; once it stops, the
        // pane must stop promising a fetch too. Without this a pane opened
        // after polling gave up would say "Loading…" forever. (The pane's own
        // refresh, a forced mutation read, or a reopened PR all still read as
        // fetching — `prDetailsFetching` checks those first.)
        setParked(wt, id, null);
        return;
      }
      fetchPrChecks(wt);
      refreshDetailsIfMissing();
    }, POLL_MS);
    return () => {
      clearInterval(interval);
      // Same as above for an unmount (switching worktrees switches the hook
      // instance): leaving a park behind would outlive its fetcher.
      setParked(wt, id, null);
    };
  }, [id, prOpen]);
}
