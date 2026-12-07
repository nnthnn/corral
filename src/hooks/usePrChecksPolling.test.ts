import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as checks from "../lib/checks";
import * as pr from "../lib/pr";
import { useStore } from "../store";
import type { CheckRun, PrDetails, PrInfo, Worktree } from "../types";
import { usePrChecksPolling } from "./usePrChecksPolling";

vi.mock("../lib/checks", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/checks")>("../lib/checks");
  return { ...actual, fetchPrChecks: vi.fn() };
});

// The poll refreshes the record through `syncPr`, the one PR fetch, so that's
// what stands in for "the details fetch" here. `prInfo`/`prDetails` helpers
// below feed it: `mockSync.answers` is what the next `syncPr` resolves with.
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
});

const prDetails = (number: number): PrDetails => ({
  number,
  title: "t",
  body: "b",
  author: "octocat",
  review_decision: "REVIEW_REQUIRED",
  comments: [],
  reviews: [],
});

/** Makes `syncPr` resolve as if it fetched the details for `info` — the
 * `details` flag is what the hook's backoff reads — and record the result the
 * way the real one does. The hook decides whether to park by re-reading the
 * store, so a fake that only resolves would leave a stale `null` there and
 * hide the difference between "failed" and "someone else already fetched
 * it". */
function syncReturning(details: boolean) {
  vi.mocked(pr.syncPr).mockImplementation((worktree) => {
    const key = `${worktree.project}/${worktree.feature}`;
    // A PR number, so the fake's answer is a real PR — the hook must not park
    // the retry just because no record was written.
    const info = prInfo(7);
    // The real `syncPr` stores the status it got even when the details fetch
    // failed (`stored: true`), which is exactly what the hook's park keys on.
    const prByWtId = new Map(useStore.getState().prByWtId);
    prByWtId.set(key, {
      info,
      details: details ? prDetails(info?.number ?? 7) : null,
    });
    useStore.setState({ prByWtId });
    return Promise.resolve({ info, details, stored: true });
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

  it("retries PR details for an open PR while they're missing, then stops once they match", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(7), details: null }],
      ]),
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
    // stored — `info` still missing its details.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(7), details: null }],
      ]),
    });
    act(() => vi.advanceTimersByTime(12_000));
    // No details cached yet, so the poll retried them too.
    expect(pr.syncPr).toHaveBeenCalledTimes(2);

    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(7), details: prDetails(7) }],
      ]),
    });
    act(() => vi.advanceTimersByTime(12_000));
    // Details are now loaded, so the poll stops refreshing them.
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
  });

  it("keeps retrying details that belong to a different PR than the one open", async () => {
    // `prByWtId` retains details fetched for a PR the branch has since closed
    // and replaced (see `PrEntry`). The raw record's `details` is truthy, but
    // `resolvePr` withholds it — gating the retry on the raw field froze the
    // PR pane on "Loading…" for exactly the case the record exists to handle.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(9), details: prDetails(7) }],
      ]),
    });
    renderHook(() => usePrChecksPolling(wt, true));
    // Mount refetched them despite a truthy `.details`.
    expect(pr.syncPr).toHaveBeenCalledTimes(1);

    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    await act(async () => {});
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(9), details: prDetails(7) }],
      ]),
    });
    act(() => vi.advanceTimersByTime(12_000));
    expect(pr.syncPr).toHaveBeenCalledTimes(2);

    // Once the details describe the open PR, the retry stops.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(9), details: prDetails(9) }],
      ]),
    });
    act(() => vi.advanceTimersByTime(12_000));
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
  });

  it("retries details the poll knows about before any live status has landed", () => {
    // No live record yet, but `wt.pr_state` says there's a PR — the pane has
    // something to render, so its details are worth fetching.
    renderHook(() => usePrChecksPolling({ ...wt, pr_state: prInfo(9) }, true));
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
  });

  it("stops asking for details once GitHub has answered 'nothing' for the PR", async () => {
    // DEV-80: `pr_status` names the PR, `pr_details` keeps succeeding with
    // `null`. `prDetailsMissing` stays true (there are no details to show), so
    // the only thing that can stop this loop is the answer `syncPr` records.
    // Unbounded, it was one `gh pr view` per tick for as long as the worktree
    // stayed selected.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          { info: prInfo(7), details: null, pendingFor: "7:open:ready" },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    renderHook(() => usePrChecksPolling(wt, true));
    // The store already says "answered", so the mount doesn't ask again.
    expect(pr.syncPr).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(12_000 * 4));
    await act(async () => {});
    expect(pr.syncPr).not.toHaveBeenCalled();
    // Checks are still pending, so the check poll itself kept running.
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(5);
  });

  it("does not fetch details for a confirmed 'no PR'", () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { info: null, details: null }]]),
    });
    renderHook(() => usePrChecksPolling(wt, true));
    expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
    expect(pr.syncPr).not.toHaveBeenCalled();
  });

  it("backs off details fetches that keep failing instead of one per tick", async () => {
    // `prDetailsMissing` keeps saying "missing" for a PR whose fetch errors, so
    // without the backoff a `gh` auth failure would cost a `gh pr view` every
    // poll tick — for the whole two-minute empty-grace window and beyond.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(7), details: null }],
      ]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    syncReturning(false);
    renderHook(() => usePrChecksPolling(wt, true));
    expect(pr.syncPr).toHaveBeenCalledTimes(1);

    // The mount fetch's failure lands on the next microtask, so flush it
    // before any interval tick. A details fetch that errored still stores the
    // status it did get (with no details), so `stored` is true — the hook
    // parks on that, not on a dropped write.
    await act(async () => {});
    // The failure parks the retry for five ticks; each tick decrements the
    // park, so the first five ticks do nothing and the sixth is due. That is
    // the "don't storm `gh`" contract: one failed fetch costs one retry per
    // five intervals, not one per interval.
    act(() => vi.advanceTimersByTime(12_000 * 5));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    // The sixth tick retries (and fails again).
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
  });

  it("doesn't park the retry when the answer was dropped by a newer sync", async () => {
    // A dropped write means someone else's newer sync owns this worktree; if
    // that one is still fetching, its answer is coming. Parking on the dropped
    // one would delay the real retry by `FAILED_DETAILS_BACKOFF_TICKS`.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(7), details: null }],
      ]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    vi.mocked(pr.syncPr).mockResolvedValue({
      info: prInfo(7),
      details: false,
      stored: false,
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

  it("clears the details backoff once a fetch succeeds", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { info: prInfo(7), details: null }],
      ]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    // The mount fetch reports `details: false` (a failure), which parks the
    // retry; the retry it does get succeeds, which clears the park. From then
    // on every tick asks again, so the record's details can be replaced as
    // soon as `gh` answers.
    let attempts = 0;
    vi.mocked(pr.syncPr).mockImplementation(() => {
      attempts++;
      return Promise.resolve({
        info: prInfo(7),
        details: attempts > 1,
        stored: true,
      });
    });
    renderHook(() => usePrChecksPolling(wt, true));
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    await act(async () => {});

    // Parked for five ticks, so the sixth is the one that retries — and
    // succeeds.
    act(() => vi.advanceTimersByTime(12_000 * 5));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
    // The success cleared the park, so the next tick asks immediately.
    act(() => vi.advanceTimersByTime(12_000));
    await act(async () => {});
    expect(pr.syncPr).toHaveBeenCalledTimes(3);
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
    // resolved check and cleared itself instead of fetching again, even
    // though 60s is still well within the empty-list grace window (the
    // grace window doesn't apply here — the list isn't empty).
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
