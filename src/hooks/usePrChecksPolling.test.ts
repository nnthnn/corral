import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as checks from "../lib/checks";
import * as pr from "../lib/pr";
import { statusOnlyRead } from "../lib/pr";
import { useStore } from "../store";
import type { CheckRun, PrDetails, PrInfo, Worktree } from "../types";
import { usePrChecksPolling } from "./usePrChecksPolling";

vi.mock("../lib/checks", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/checks")>("../lib/checks");
  return { ...actual, fetchPrChecks: vi.fn() };
});

// The poll refreshes the record through `syncPr`, the one PR fetch, so that's
// what stands in for "the details fetch" here: `mockSync` decides what the
// next `syncPr` resolves with, and the fake stores a record the way the real
// one does, since the hook decides whether to retry by re-reading the store.
vi.mock("../lib/pr", async () => {
  const actual = await vi.importActual<typeof import("../lib/pr")>("../lib/pr");
  return { ...actual, syncPr: vi.fn() };
});

const wt: Worktree = {
  project: "corral",
  feature: "hulling",
  slug: "hulling",
  branch: "feat/hulling",
  path: "/path",
  status: null,
  has_resumable_session: false,
  note: "",
};

const pendingCheck: CheckRun = {
  name: "build",
  workflow: "ci.yml",
  bucket: "pending",
  url: "https://x/1",
};
const passCheck: CheckRun = { ...pendingCheck, bucket: "pass" };

const prInfo = (number: number): PrInfo => ({
  number,
  url: `https://x/pr/${number}`,
  state: "open",
  is_draft: false,
  version: null,
  review_decision: "",
});

const prDetails = (number: number): PrDetails => ({
  number,
  title: "t",
  body: "b",
  author: "octocat",
  head_sha: "sha-1",
  review_decision: "REVIEW_REQUIRED",
  comments: [],
  reviews: [],
});

/** A record whose status is answered but whose details aren't — the state the
 * hook retries. */
const detailsMissing = (number: number) => ({
  read: statusOnlyRead(prInfo(number)),
});

/** A record with both halves, as one `gh pr view` returns them. */
const detailsPresent = (number: number) => ({
  read: { info: prInfo(number), details: prDetails(number) },
});

/** Makes `syncPr` answer as if it read PR #7 — with or without details — and
 * record the result the way the real one does. The hook decides whether to
 * retry by re-reading the store, so a fake that only resolves would leave a
 * stale record there and hide the difference between "failed" and "someone
 * else already fetched it". */
function syncReturning(details: boolean) {
  vi.mocked(pr.syncPr).mockImplementation((worktree) => {
    const key = `${worktree.project}/${worktree.feature}`;
    const info = prInfo(7);
    const prByWtId = new Map(useStore.getState().prByWtId);
    prByWtId.set(key, details ? detailsPresent(7) : detailsMissing(7));
    useStore.setState({ prByWtId });
    return Promise.resolve({ info, details, stored: true, wantDetails: true });
  });
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(checks.fetchPrChecks).mockReset();
  vi.mocked(pr.syncPr).mockReset();
  syncReturning(true);
  vi.useFakeTimers();
});

afterEach(async () => {
  // Let any outstanding fake `syncPr` settle *before* real timers return, so
  // its `.then` doesn't run against the next test's store.
  await act(async () => {});
  vi.useRealTimers();
});

describe("usePrChecksPolling", () => {
  it("does nothing when there's no PR open", () => {
    renderHook(() => usePrChecksPolling(wt, false));
    expect(checks.fetchPrChecks).not.toHaveBeenCalled();
  });

  it("does not restart polling when the worktree object changes identity but not id", () => {
    // A store refresh (fs watcher, status poll, commit) rebuilds the worktree
    // object. That must not tear the effect down and refetch `gh` checks.
    const { rerender } = renderHook(
      ({ worktree }: { worktree: Worktree }) =>
        usePrChecksPolling(worktree, true),
      { initialProps: { worktree: wt } },
    );
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);

    rerender({ worktree: { ...wt } });
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
  });

  it("fetches immediately once, then polls while checks are pending", () => {
    renderHook(() => usePrChecksPolling(wt, true));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);

    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    act(() => vi.advanceTimersByTime(12_000));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(2);
  });

  it("retries a record whose details are missing, then stops once they land", async () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", detailsMissing(7)]]),
    });
    renderHook(() => usePrChecksPolling(wt, true));
    expect(pr.syncPr).toHaveBeenCalledTimes(1);

    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    // Let the mount fetch settle before the tick: a poll never issues a
    // second sync while one is outstanding.
    await act(async () => {});
    // The shared fake succeeds, so simulate what the real fetch would have
    // stored — still no details for #7.
    useStore.setState({
      prByWtId: new Map([["corral/hulling", detailsMissing(7)]]),
    });
    act(() => vi.advanceTimersByTime(12_000));
    // Still missing, so the poll asked again too.
    expect(pr.syncPr).toHaveBeenCalledTimes(2);

    useStore.setState({
      prByWtId: new Map([["corral/hulling", detailsPresent(7)]]),
    });
    act(() => vi.advanceTimersByTime(12_000));
    // The details are in, so the retry stops.
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
  });

  it("stops asking once a read answers with a PR, details included", async () => {
    // DEV-80: the old writer issued two `gh` calls, and GitHub's eventual
    // consistency could make the details call answer "no PR" for one the
    // status call had just named — a pair the store could never reconcile, so
    // the retry ran forever. One read answers both halves together, so a
    // record with details is settled and nothing more is owed.
    useStore.setState({
      prByWtId: new Map([["corral/hulling", detailsPresent(7)]]),
    });
    renderHook(() => usePrChecksPolling(wt, true));
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    await act(async () => {});
    act(() => vi.advanceTimersByTime(12_000 * 3));
    await act(async () => {});
    expect(pr.syncPr).not.toHaveBeenCalled();
  });

  it("retries details the poll knows about before any live status has landed", () => {
    // No live record yet, but `wt.pr_state` says there's a PR — the pane has
    // something to render, so its details are worth fetching.
    renderHook(() => usePrChecksPolling({ ...wt, pr_state: prInfo(9) }, true));
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
  });

  it("does not fetch details for a confirmed 'no PR'", () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: null }]]),
    });
    renderHook(() => usePrChecksPolling(wt, true));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
    expect(pr.syncPr).not.toHaveBeenCalled();
  });

  it("backs off a read that keeps failing instead of one per tick", async () => {
    // `prDetailsMissing` keeps saying "missing" for a PR whose read errors, so
    // without the backoff a `gh` auth failure would cost a `gh` call every
    // poll tick — for the whole two-minute empty-grace window and beyond.
    useStore.setState({
      prByWtId: new Map([["corral/hulling", detailsMissing(7)]]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    syncReturning(false);
    renderHook(() => usePrChecksPolling(wt, true));
    expect(pr.syncPr).toHaveBeenCalledTimes(1);

    // The mount fetch's failure only lands on the next microtask, so flush it
    // before the park can take effect on the first interval tick.
    await act(async () => {});
    // The failure parks the retry for five ticks, and each tick decrements
    // the park, so nothing is retried inside that window.
    act(() => vi.advanceTimersByTime(12_000 * 5));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    // The sixth tick is due again, so it retries (and fails again).
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
  });

  it("doesn't park the retry when the answer was dropped by a newer sync", async () => {
    // A dropped write means someone else's newer sync owns this worktree; if
    // that one is still fetching, its answer is coming. Parking on the dropped
    // one would delay the real retry by `FAILED_DETAILS_BACKOFF_TICKS`.
    useStore.setState({
      prByWtId: new Map([["corral/hulling", detailsMissing(7)]]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    vi.mocked(pr.syncPr).mockResolvedValue({
      info: prInfo(7),
      details: false,
      stored: false,
      wantDetails: true,
    });
    renderHook(() => usePrChecksPolling(wt, true));
    await act(async () => {});
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    // No park, so every tick retries (a parked one would sit at 2 here).
    expect(pr.syncPr).toHaveBeenCalledTimes(3);
  });

  it("clears the details backoff once a read succeeds", async () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", detailsMissing(7)]]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    // The mount read fails; the retry five ticks later succeeds. From then on
    // the park is clear, so a later gap would be retried promptly rather than
    // carrying the old delay.
    let attempts = 0;
    vi.mocked(pr.syncPr).mockImplementation(() => {
      attempts++;
      return Promise.resolve({
        info: prInfo(7),
        details: attempts > 1,
        stored: true,
        wantDetails: true,
      });
    });
    renderHook(() => usePrChecksPolling(wt, true));
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    await act(async () => {});

    act(() => vi.advanceTimersByTime(12_000 * 5));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    // The sixth tick is due, and this attempt succeeds — which clears the park.
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
    // From here the retry is un-parked, so the very next tick asks again
    // rather than waiting out another five.
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(3);
  });

  it("fetches a merged PR's history once and never retries it", async () => {
    // A settled PR is immutable. The hook's job for it is one details read;
    // once that lands it is marked `<number>:resolved`, and however long the
    // checks stay pending, no further `gh pr view` is issued for it.
    const mergedInfo: PrInfo = { ...prInfo(7), state: "merged" };
    // A status-only record for the merged PR: nothing fetched yet.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(mergedInfo) }],
      ]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    // What the real `syncPr` writes for a details-capable read of it.
    vi.mocked(pr.syncPr).mockImplementation((worktree) => {
      const key = `${worktree.project}/${worktree.feature}`;
      const prByWtId = new Map(useStore.getState().prByWtId);
      prByWtId.set(key, {
        read: { info: mergedInfo, details: prDetails(7) },
        pendingFor: "7:resolved",
      });
      useStore.setState({ prByWtId });
      return Promise.resolve({
        info: mergedInfo,
        details: true,
        stored: true,
        wantDetails: true,
      });
    });
    renderHook(() => usePrChecksPolling(wt, true));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    // Many ticks later — checks still pending, so the interval keeps firing —
    // the history is never re-asked for.
    act(() => vi.advanceTimersByTime(12_000 * 10));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
  });

  it("stops polling once every check is resolved", async () => {
    renderHook(() => usePrChecksPolling(wt, true));
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
    });
    act(() => vi.advanceTimersByTime(60_000));
    // The first tick has to wait out the mount fetch's outstanding `syncPr`
    // (it's already asking), so flush that resolution before asserting.
    await act(async () => {});
    // Only the one immediate fetch from mount — the poll saw an already-
    // resolved check and cleared itself instead of fetching again.
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
  });

  it("keeps polling on an empty check list while within the grace window", () => {
    renderHook(() => usePrChecksPolling(wt, true));
    // checksByWtId has no entry for this wt at all — an empty/missing list.
    act(() => vi.advanceTimersByTime(12_000));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(12_000));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(3);
    act(() => vi.advanceTimersByTime(12_000));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(4);
  });

  it("stops polling on an empty check list once the grace window elapses", () => {
    renderHook(() => usePrChecksPolling(wt, true));
    // Advance to just past the 120s grace window (10 poll ticks of 12s).
    act(() => vi.advanceTimersByTime(120_000));
    const callsAtGraceEnd = vi.mocked(checks.fetchPrChecks).mock.calls.length;
    // The tick at exactly 120_000ms is still >= EMPTY_GRACE_MS since startedAt,
    // so it should have stopped by now. Advancing further should not fetch again.
    act(() => vi.advanceTimersByTime(24_000));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(callsAtGraceEnd);
  });
});
