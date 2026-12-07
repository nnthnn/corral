import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { PrDetails, PrInfo, Worktree } from "../types";
import {
  pollSaysMerged,
  prDetailsMissing,
  resolvePr,
  settledPrInfo,
  syncPr,
} from "./pr";
import { invoke } from "./tauri";

vi.mock("./tauri", () => ({ invoke: vi.fn() }));

function worktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    project: "corral",
    feature: "churning",
    slug: "churning",
    branch: "feat/churning",
    path: "/path",
    status: null,
    has_resumable_session: false,
    note: "",
    ...overrides,
  };
}

function pr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    number: 7,
    url: "https://github.com/x/y/pull/7",
    state: "open",
    is_draft: false,
    ...overrides,
  };
}

function details(number: number, title = "Add feature"): PrDetails {
  return {
    number,
    title,
    body: "",
    author: "octocat",
    review_decision: "",
    comments: [],
    reviews: [],
  };
}

describe("resolvePr", () => {
  it("prefers the live record, including a confirmed 'no PR', over the poll", () => {
    const wt = worktree({ pr_state: pr({ number: 7 }) });
    expect(
      resolvePr(
        wt,
        new Map([["corral/churning", { info: null, details: null }]]),
      ).info,
    ).toBeNull();
    expect(
      resolvePr(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 9 }), details: null }],
        ]),
      ).info,
    ).toEqual(pr({ number: 9 }));
  });

  it("falls back to the coarse poll's pr_state when no live record exists", () => {
    const wt = worktree({ pr_state: pr({ number: 7 }) });
    const polled = resolvePr(wt, new Map());
    expect(polled.info).toEqual(pr({ number: 7 }));
    expect(polled.known).toBe(true);
    expect(polled.source).toBe("poll");
    expect(polled.details).toBeNull();
  });

  it("distinguishes 'nothing heard yet' from a confirmed 'no PR'", () => {
    const unknown = resolvePr(worktree(), new Map());
    expect(unknown).toMatchObject({ info: null, known: false, source: "none" });

    const none = resolvePr(
      worktree({ pr_state: pr() }),
      new Map([["corral/churning", { info: null, details: null }]]),
    );
    expect(none).toMatchObject({ info: null, known: true, source: "live" });
  });

  it("exposes details only when they describe the current PR", () => {
    const wt = worktree();
    const matching = resolvePr(
      wt,
      new Map([
        ["corral/churning", { info: pr({ number: 7 }), details: details(7) }],
      ]),
    );
    expect(matching.details).toEqual(details(7));

    // The branch closed PR #7 and opened #9; details for #7 must not leak.
    const stale = resolvePr(
      wt,
      new Map([
        ["corral/churning", { info: pr({ number: 9 }), details: details(7) }],
      ]),
    );
    expect(stale.info).toEqual(pr({ number: 9 }));
    expect(stale.details).toBeNull();
  });

  it("returns a fresh object each call, so it must never be a selector", () => {
    const wt = worktree({ pr_state: pr() });
    const map = new Map();
    expect(resolvePr(wt, map)).not.toBe(resolvePr(wt, map));
  });
});

describe("pollSaysMerged", () => {
  const merged = pr({ state: "merged" });

  it("is true when there is no record and the poll reports a merge", () => {
    // The local-only / `gh`-keeps-failing case: nothing else can say the
    // worktree is done, so this is the only way it stays removable.
    expect(pollSaysMerged(worktree({ pr_state: merged }), new Map())).toBe(
      true,
    );
  });

  it("is true when the record exists but names no PR", () => {
    // A record whose `info` is null is a gap about *which* PR, not evidence
    // against a merge the poll reported.
    expect(
      pollSaysMerged(
        worktree({ pr_state: merged }),
        new Map([["corral/churning", { info: null, details: null }]]),
      ),
    ).toBe(true);
  });

  it("is false once the record names a PR, even a merged one", () => {
    // The record is the live answer; the poll doesn't get to second-guess it
    // (a reopened PR the poll still calls merged is not "poll-says-merged").
    expect(
      pollSaysMerged(
        worktree({ pr_state: merged }),
        new Map([["corral/churning", { info: pr(), details: null }]]),
      ),
    ).toBe(false);
  });

  it("is false for a poll-reported open or closed PR", () => {
    // Only a merge is one-way enough to trust without a record.
    expect(pollSaysMerged(worktree({ pr_state: pr() }), new Map())).toBe(false);
    expect(
      pollSaysMerged(
        worktree({ pr_state: pr({ state: "closed" }) }),
        new Map(),
      ),
    ).toBe(false);
    expect(pollSaysMerged(worktree(), new Map())).toBe(false);
  });
});

describe("settledPrInfo", () => {
  const wt = worktree();

  it("passes the live record through, whatever state it reports", () => {
    for (const state of ["open", "closed", "merged"] as const) {
      const info = pr({ state });
      expect(
        settledPrInfo(
          wt,
          new Map([["corral/churning", { info, details: null }]]),
        ),
      ).toBe(info);
    }
    // …including a confirmed "no PR", which is an answer, not a gap.
    expect(
      settledPrInfo(
        wt,
        new Map([["corral/churning", { info: null, details: null }]]),
      ),
    ).toBeNull();
  });

  it("honours a poll-reported merge when no record exists", () => {
    // The case that has no other recovery: a local-only worktree never gets a
    // record (`syncSelectedWorktree` doesn't ask `gh` without a remote), and a
    // failing `pr_status` writes nothing. Without this the finished worktree
    // keeps offering "Launch" for the whole app-run.
    const merged = pr({ state: "merged" });
    expect(settledPrInfo(worktree({ pr_state: merged }), new Map())).toBe(
      merged,
    );
  });

  it("honours a poll-reported merge even when a record names no PR", () => {
    // A record that exists but doesn't name a PR — a `pr_status` that answered
    // `null`, or one whose details failed — is a gap about *which* PR, not
    // evidence against a merge the poll reported. Treating presence alone as
    // "an answer" sent the finished worktree back to "No agent in this pen."
    const merged = pr({ state: "merged" });
    expect(
      settledPrInfo(
        worktree({ pr_state: merged }),
        new Map([["corral/churning", { info: null, details: null }]]),
      ),
    ).toBe(merged);
  });

  it("does not honour a poll-reported open or closed PR without a record", () => {
    // "open" could hide a merge that already happened; "closed" says nothing
    // about removal. Both wait for the record (DEV-81).
    expect(settledPrInfo(worktree({ pr_state: pr() }), new Map())).toBeNull();
    expect(
      settledPrInfo(worktree({ pr_state: pr({ state: "closed" }) }), new Map()),
    ).toBeNull();
  });

  it("prefers the live record over a poll-reported merge", () => {
    // A reopened PR the poll still calls merged: once the record answers
    // "open", the worktree is not finished and says so.
    const open = pr();
    expect(
      settledPrInfo(
        worktree({ pr_state: pr({ state: "merged" }) }),
        new Map([["corral/churning", { info: open, details: null }]]),
      ),
    ).toBe(open);
  });
});

describe("prDetailsMissing", () => {
  it("is false for a confirmed 'no PR' and for nothing-heard-yet", () => {
    const entry = new Map([["corral/churning", { info: null, details: null }]]);
    expect(prDetailsMissing(worktree(), entry)).toBe(false);
    expect(prDetailsMissing(worktree(), new Map())).toBe(false);
  });

  it("is false for a merged or closed PR, whose details are never shown", () => {
    for (const state of ["merged", "closed"] as const) {
      expect(
        prDetailsMissing(
          worktree(),
          new Map([
            ["corral/churning", { info: pr({ state }), details: null }],
          ]),
        ),
      ).toBe(false);
      // …including when the poll is the only source.
      expect(
        prDetailsMissing(worktree({ pr_state: pr({ state }) }), new Map()),
      ).toBe(false);
    }
  });

  it("is true when details are absent or describe another PR", () => {
    const wt = worktree();
    expect(
      prDetailsMissing(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 7 }), details: null }],
        ]),
      ),
    ).toBe(true);
    // The regression: a retained record for #7 while #9 is open is truthy on
    // the raw field, but `resolvePr` withholds it, so it must count as missing.
    expect(
      prDetailsMissing(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 9 }), details: details(7) }],
        ]),
      ),
    ).toBe(true);
    expect(
      prDetailsMissing(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 9 }), details: details(9) }],
        ]),
      ),
    ).toBe(false);
  });

  it("uses the poll's PR only when there is no live record", () => {
    // A poll-only PR still counts as "there is a PR", so its details are worth
    // fetching — the pane can render from `pr_state` alone. This matches the
    // behaviour `usePrChecksPolling` relies on; the doc comment historically
    // claimed otherwise.
    expect(prDetailsMissing(worktree({ pr_state: pr() }), new Map())).toBe(
      true,
    );
    // A live confirmed "no PR" beats a stale poll, so there's nothing to fetch.
    expect(
      prDetailsMissing(
        worktree({ pr_state: pr() }),
        new Map([["corral/churning", { info: null, details: null }]]),
      ),
    ).toBe(false);
  });
});

describe("syncPr", () => {
  const wt = worktree();

  /** What `invoke` answers per command, in call order, with a deferred for
   * whichever calls a test wants to hold open. */
  function mockInvoke(answers: {
    status?: () => Promise<PrInfo | null>;
    details?: () => Promise<PrDetails | null>;
  }) {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "pr_status") {
        return (answers.status ?? (() => Promise.resolve(pr())))() as never;
      }
      if (cmd === "pr_details") {
        return (
          answers.details ?? (() => Promise.resolve(details(7)))
        )() as never;
      }
      throw new Error(`unexpected command ${cmd}`);
    });
  }

  /** A promise plus the handles to settle it later. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const calls = (cmd: string) =>
    vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd).length;

  beforeEach(() => {
    useStore.setState(useStore.getInitialState());
    useStore.setState({ worktrees: [wt] });
    vi.mocked(invoke).mockReset();
  });

  it("issues status then details in order and stores them as one record", async () => {
    const order: string[] = [];
    mockInvoke({
      status: () => {
        order.push("status");
        return Promise.resolve(pr());
      },
      details: () => {
        order.push("details");
        return Promise.resolve(details(7));
      },
    });
    const result = await syncPr(wt);
    expect(order).toEqual(["status", "details"]);
    expect(result).toEqual({ info: pr(), details: true, stored: true });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      info: pr(),
      details: details(7),
      // The version these details answered for, so a later sync knows not to
      // ask `gh` again until the PR changes.
      pendingFor: "7:open:ready",
    });
  });

  it("does not re-fetch details for a cached record that still describes the PR", async () => {
    // The whole point of the cache: reopening the tab or switching back to
    // this worktree costs `pr_status` only, not a second `gh pr view`.
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { info: pr(), details: details(7) }],
      ]),
    });
    mockInvoke({});
    const result = await syncPr(wt);
    expect(calls("pr_status")).toBe(1);
    expect(calls("pr_details")).toBe(0);
    expect(result.details).toBe(true);
  });

  it("re-fetches details that belong to a different PR", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { info: pr({ number: 9 }), details: details(7) }],
      ]),
    });
    mockInvoke({ status: () => Promise.resolve(pr({ number: 9 })) });
    await syncPr(wt);
    expect(calls("pr_details")).toBe(1);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.details,
    ).toEqual(details(7));
  });

  it("does not fetch details for a confirmed 'no PR'", async () => {
    mockInvoke({ status: () => Promise.resolve(null) });
    await syncPr(wt);
    expect(calls("pr_details")).toBe(0);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.info,
    ).toBeNull();
  });

  it("a forced sync issues both calls even for a matching, cached record", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { info: pr(), details: details(7) }],
      ]),
    });
    mockInvoke({
      status: () => Promise.resolve(pr({ is_draft: true })),
      details: () => Promise.resolve(details(7, "Fresh title")),
    });
    await syncPr(wt, { force: true });
    expect(calls("pr_status")).toBe(1);
    expect(calls("pr_details")).toBe(1);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.details?.title,
    ).toBe("Fresh title");
  });

  it("withholds details once the PR is merged, and pays for no gh pr view", async () => {
    // The PR merged: `pr_status` reports it, but a title/description/review
    // decision beside "Merged" reads as a PR still awaiting action — those
    // details are what *drove* the merge for a head GitHub has already
    // merged. `resolvePr` withholds them and the poll stops owing them, so
    // the sync neither keeps showing them nor pays for a fresh `gh pr view`.
    const open = {
      info: pr(),
      details: details(7),
      pendingFor: "7:open:ready",
    };
    useStore.setState({ prByWtId: new Map([["corral/churning", open]]) });
    mockInvoke({ status: () => Promise.resolve(pr({ state: "merged" })) });
    const result = await syncPr(wt);
    // Nothing to report as usable for a resolved PR, and nothing to retry.
    expect(result.details).toBe(false);
    expect(calls("pr_details")).toBe(0);
    expect(resolvePr(wt, useStore.getState().prByWtId).details).toBeNull();
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(false);
  });

  it("keeps the record when the status fetch fails, and never rejects", async () => {
    const record = { info: pr(), details: details(7) };
    useStore.setState({ prByWtId: new Map([["corral/churning", record]]) });
    mockInvoke({ status: () => Promise.reject(new Error("gh not authed")) });
    await expect(syncPr(wt)).resolves.toEqual({
      info: undefined,
      details: false,
      stored: false,
    });
    // Still the good record — not cleared, not overwritten.
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual(record);
  });

  it("keeps a failed details fetch's record usable and reports it so a poll can back off", async () => {
    mockInvoke({ details: () => Promise.reject(new Error("rate limited")) });
    const result = await syncPr(wt);
    expect(result.details).toBe(false);
    // The status still landed; the retained (null) details are simply absent.
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      info: pr(),
      details: null,
    });
  });

  it("retains details when a later details fetch answers null", async () => {
    // No status change here (same number, same state), so the only way to
    // reach `pr_details` is a forced read — GitHub answering "nothing" for a
    // PR it can't see right now must not throw away a title we already had.
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { info: pr(), details: details(7) }],
      ]),
    });
    mockInvoke({ details: () => Promise.resolve(null) });
    await syncPr(wt, { force: true });
    expect(calls("pr_details")).toBe(1);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.details,
    ).toEqual(details(7));
  });

  it("stops asking for details after a 'nothing' answer, and counts it as an answer", async () => {
    // DEV-80: `pr_status` names a PR, `pr_details` keeps succeeding with
    // `null` (GitHub's transient "no pull requests found"). Every later sync
    // must reuse that answer instead of paying for another `gh pr view`.
    mockInvoke({ details: () => Promise.resolve(null) });
    const first = await syncPr(wt);
    expect(calls("pr_details")).toBe(1);
    // An answer, not a failure: a `false` here reads as "retry me" to every
    // caller that backs off, which is the storm this prevents.
    expect(first.details).toBe(true);
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      info: pr(),
      details: null,
      pendingFor: "7:open:ready",
    });
    // The mark is what stops the poll: the details are not "missing" any
    // more, they were asked for and there are none. A second sync asks about
    // the status but not the details.
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(false);
    await syncPr(wt);
    expect(calls("pr_status")).toBe(2);
    expect(calls("pr_details")).toBe(1);
  });

  it("asks for details again once a draft PR is marked ready (same number and state)", async () => {
    // `gh pr ready` flips only `is_draft`; number and state stay `open`. A
    // mark keyed on number+state alone would let the draft's "nothing" answer
    // stand for the ready PR — which has a fresh review decision and list.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/churning",
          {
            info: pr({ is_draft: true }),
            details: null,
            pendingFor: "7:open:draft",
          },
        ],
      ]),
    });
    mockInvoke({ status: () => Promise.resolve(pr({ is_draft: false })) });
    await syncPr(wt);
    expect(calls("pr_details")).toBe(1);
  });

  it("a forced read asks `gh pr view` even when a 'nothing' answer is on record", async () => {
    // Refresh and the post-mutation refreshes (`mergePr`, `markPrReady`) are
    // the recovery for a `null` answer that was GitHub's transient "no pull
    // requests found" — the mark exists to stop the automatic poll, never
    // them.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/churning",
          { info: pr(), details: null, pendingFor: "7:open:ready" },
        ],
      ]),
    });
    mockInvoke({ details: () => Promise.resolve(details(7)) });
    const result = await syncPr(wt, { force: true });
    expect(calls("pr_details")).toBe(1);
    expect(result.details).toBe(true);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.details,
    ).toEqual(details(7));
  });

  it("reports a failed details fetch as not answered, even with another PR's details retained", async () => {
    // A branch that closed PR 3 and opened PR 4: the retained details are PR
    // 3's, the fetch for PR 4 errors. `details: true` here would clear the
    // poll's backoff and turn the error into a `gh pr view` every tick.
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { info: pr({ number: 3 }), details: details(3) }],
      ]),
    });
    mockInvoke({
      status: () => Promise.resolve(pr({ number: 4 })),
      details: () => Promise.reject(new Error("rate limited")),
    });
    const result = await syncPr(wt);
    expect(result.details).toBe(false);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.pendingFor,
    ).toBeUndefined();
    // …so the retry is still owed, and the next one succeeds.
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(true);
  });

  it("keeps a failed details fetch retriable rather than answered", async () => {
    // A failure must not leave a mark, or the poll would treat an error as
    // "asked and answered" and never recover on its own.
    mockInvoke({ details: () => Promise.reject(new Error("rate limited")) });
    const failed = await syncPr(wt);
    expect(failed.details).toBe(false);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.pendingFor,
    ).toBeUndefined();
    // The next sync tries again.
    mockInvoke({});
    await syncPr(wt);
    expect(calls("pr_details")).toBe(2);
  });

  it("drops the write for a worktree that no longer exists", async () => {
    useStore.setState({ worktrees: [] });
    mockInvoke({});
    const result = await syncPr(wt);
    expect(result.stored).toBe(false);
    expect(useStore.getState().prByWtId.has("corral/churning")).toBe(false);
  });

  // The race this guard exists for: a slow non-forced poll started before a
  // merge resolves afterwards with its pre-merge answer. Its generation is
  // stale by then, so the merged record stands.
  describe("generation guard", () => {
    const mergedInfo = pr({ state: "merged" });

    it("drops the older sync when the newer one resolves first", async () => {
      const slowPoll = deferred<PrInfo | null>();
      const poll: { resolve?: (v: PrInfo | null) => void } = {};
      let statusCalls = 0;
      mockInvoke({
        status: () => {
          statusCalls++;
          if (statusCalls === 1) {
            poll.resolve = slowPoll.resolve;
            return slowPoll.promise;
          }
          return Promise.resolve(mergedInfo);
        },
        details: () => Promise.resolve(details(7)),
      });

      const polled = syncPr(wt);
      const forced = syncPr(wt, { force: true });
      const forcedResult = await forced;
      expect(forcedResult.info).toEqual(mergedInfo);
      expect(useStore.getState().prByWtId.get("corral/churning")?.info).toEqual(
        mergedInfo,
      );

      // The poll finally comes back with what GitHub said *before* the merge.
      poll.resolve?.(pr());
      const polledResult = await polled;
      expect(polledResult.stored).toBe(false);
      expect(useStore.getState().prByWtId.get("corral/churning")?.info).toEqual(
        mergedInfo,
      );
    });

    it("still writes the newer sync when the older one resolves last", async () => {
      // Same interleaving, but the forced refresh is the one held open while
      // the stale poll resolves first — the stale answer must not win just
      // because it landed after a newer sync had already started.
      const slowForced = deferred<PrInfo | null>();
      let statusCalls = 0;
      mockInvoke({
        status: () => {
          statusCalls++;
          if (statusCalls === 2) return slowForced.promise;
          return Promise.resolve(pr());
        },
        details: () => Promise.resolve(details(7)),
      });

      // A poll is in flight, then a forced refresh starts on top of it.
      const polled = syncPr(wt);
      const forced = syncPr(wt, { force: true });
      await polled;
      // The stale poll got there first (it wrote), but the newer sync owns
      // the worktree now and decides the final record.
      slowForced.resolve(mergedInfo);
      await forced;
      expect(useStore.getState().prByWtId.get("corral/churning")?.info).toEqual(
        mergedInfo,
      );
    });

    it("gives each worktree its own generation", async () => {
      const other = worktree({ feature: "harrowing" });
      useStore.setState({ worktrees: [wt, other] });
      const slow = deferred<PrInfo | null>();
      const byFeature: Record<string, () => Promise<PrInfo | null>> = {
        churning: () => slow.promise,
        harrowing: () => Promise.resolve(pr({ number: 9 })),
      };
      // Typed off the real `invoke` (a bare `(cmd, args)` signature is too
      // narrow for `CommandMap`'s per-command args, where `feature` can be
      // null) and narrowed to the two commands a sync issues.
      const answer = (cmd: string, feature: string) =>
        cmd === "pr_status"
          ? byFeature[feature]()
          : (Promise.resolve([]) as Promise<never>);
      const mock: unknown = (cmd: string, args?: unknown) =>
        answer(
          cmd,
          (args as { feature?: string | null } | undefined)?.feature ?? "",
        );
      vi.mocked(invoke).mockImplementation(mock as typeof invoke);
      const blocked = syncPr(wt);
      await syncPr(other);
      slow.resolve(pr());
      expect((await blocked).stored).toBe(true);
      expect(useStore.getState().prByWtId.get("corral/churning")?.info).toEqual(
        pr(),
      );
    });
  });

  it("a status-only sync issues no details call and keeps what's retained", async () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/churning",
          { info: pr(), details: details(7), pendingFor: "7:open:ready" },
        ],
      ]),
    });
    mockInvoke({ details: () => Promise.resolve(details(7)) });
    const result = await syncPr(wt, { details: false });
    expect(calls("pr_status")).toBe(1);
    expect(calls("pr_details")).toBe(0);
    expect(result).toEqual({
      info: pr(),
      details: true,
      stored: true,
    });
    // A status-only sync owns neither half of the record: it keeps the
    // details it found and the answer mark beside them.
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      info: pr(),
      details: details(7),
      pendingFor: "7:open:ready",
    });
  });

  it("a status-only sync never starts a details fetch, even with nothing cached", async () => {
    mockInvoke({});
    await syncPr(wt, { details: false });
    expect(calls("pr_details")).toBe(0);
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      info: pr(),
      details: null,
    });
  });

  it("shares one in-flight sync between identical callers", async () => {
    // Two surfaces asking the same question at once (a session event and the
    // tab's mount fetch) are one question: the second joins the first instead
    // of racing it, so `gh` is asked once.
    const slow = deferred<PrInfo | null>();
    let statusCalls = 0;
    mockInvoke({
      status: () => {
        statusCalls++;
        return slow.promise;
      },
    });
    const first = syncPr(wt);
    const second = syncPr(wt, { details: false });
    slow.resolve(pr());
    const [a, b] = await Promise.all([first, second]);
    expect(statusCalls).toBe(1);
    expect(a).toBe(b);
    expect(useStore.getState().prByWtId.get("corral/churning")?.info).toEqual(
      pr(),
    );
  });

  it("lets a later call start fresh once the shared sync settles", async () => {
    mockInvoke({});
    await syncPr(wt);
    await syncPr(wt);
    expect(calls("pr_status")).toBe(2);
  });
});

describe("syncPr with a failed worktree listing", () => {
  const wt = worktree();

  beforeEach(() => {
    useStore.setState(useStore.getInitialState());
    vi.mocked(invoke).mockReset();
  });

  it("still records the answer when the last loadAll() failed", async () => {
    // `loadAll()`'s catch arm leaves the previous `worktrees` in place and
    // only sets `loadError`, so an empty list then means "offline", not
    // "removed". Dropping the write there would leave the PR pane on its
    // loading state until the next successful load.
    useStore.setState({ worktrees: [], loadError: "Couldn't round them up" });
    vi.mocked(invoke)
      .mockResolvedValueOnce(pr())
      .mockResolvedValueOnce(details(7));
    const result = await syncPr(wt);
    expect(result.stored).toBe(true);
    expect(useStore.getState().prByWtId.get("corral/churning")?.info).toEqual(
      pr(),
    );
  });

  it("still drops the answer once the worktree is really gone", async () => {
    useStore.setState({ worktrees: [], loadError: null });
    vi.mocked(invoke)
      .mockResolvedValueOnce(pr())
      .mockResolvedValueOnce(details(7));
    const result = await syncPr(wt);
    expect(result.stored).toBe(false);
    expect(useStore.getState().prByWtId.has("corral/churning")).toBe(false);
  });
});
