import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { PrDetails, PrInfo, PrRead, Worktree } from "../types";
import {
  detailsAreCurrent,
  forgetPrState,
  movePrState,
  pollSaysMerged,
  prDetailsFetching,
  prDetailsMissing,
  prParkedKey,
  resolvePr,
  settledPrInfo,
  statusOnlyRead,
  syncPr,
  syncPrTracked,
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
    version: "sha-1",
    review_decision: "",
    ...overrides,
  };
}

/** One `gh pr view` answer: the status and its details together, which is the
 * shape the backend returns and the only shape a record holds. */
function read(overrides: Partial<PrInfo> = {}, title = "Add feature"): PrRead {
  const info = pr(overrides);
  // `gh pr view` reports the head commit on both halves of one answer. Keep
  // the fixture honest; a test that wants an answer without `headRefOid` still
  // overrides `details.head_sha`.
  const d = { ...details(info.number, title), head_sha: info.version };
  return { info, details: d };
}

function details(number: number, title = "Add feature"): PrDetails {
  return {
    number,
    title,
    body: "",
    author: "octocat",
    head_sha: "sha-1",
    review_decision: "",
    comments: [],
    reviews: [],
  };
}

describe("resolvePr", () => {
  it("prefers the live record, including a confirmed 'no PR', over the poll", () => {
    const wt = worktree({ pr_state: pr({ number: 7 }) });
    expect(
      resolvePr(wt, new Map([["corral/churning", { read: null }]])).info,
    ).toBeNull();
    expect(
      resolvePr(
        wt,
        new Map([
          ["corral/churning", { read: statusOnlyRead(pr({ number: 9 })) }],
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
      new Map([["corral/churning", { read: null }]]),
    );
    expect(none).toMatchObject({ info: null, known: true, source: "live" });
  });

  it("exposes the details that came with the status", () => {
    const wt = worktree();
    const matching = resolvePr(
      wt,
      new Map([["corral/churning", { read: read({ number: 7 }) }]]),
    );
    expect(matching.details).toEqual(details(7));
  });

  it("exposes a settled PR's details as history, but still withholds a status-only record's", () => {
    const wt = worktree();
    // A merged PR keeps its details: the pane shows them read-only as the
    // record of what happened (outcome first, no actionable chrome).
    const merged = resolvePr(
      wt,
      new Map([["corral/churning", { read: read({ state: "merged" }) }]]),
    );
    expect(merged.info).toEqual(pr({ state: "merged" }));
    expect(merged.details).toEqual(details(7));

    const statusOnly = resolvePr(
      wt,
      new Map([["corral/churning", { read: statusOnlyRead(pr()) }]]),
    );
    expect(statusOnly.info).toEqual(pr());
    expect(statusOnly.details).toBeNull();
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
        new Map([["corral/churning", { read: null }]]),
      ),
    ).toBe(true);
  });

  it("is false once the record names a PR, even a merged one", () => {
    // The record is the live answer; the poll doesn't get to second-guess it
    // (a reopened PR the poll still calls merged is not "poll-says-merged").
    expect(
      pollSaysMerged(
        worktree({ pr_state: merged }),
        new Map([["corral/churning", { read: statusOnlyRead(pr()) }]]),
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
          new Map([
            ["corral/churning", { read: { info, details: details(7) } }],
          ]),
        ),
      ).toBe(info);
    }
    // …including a confirmed "no PR", which is an answer, not a gap.
    expect(
      settledPrInfo(wt, new Map([["corral/churning", { read: null }]])),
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
        new Map([["corral/churning", { read: null }]]),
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
        new Map([
          ["corral/churning", { read: { info: open, details: details(7) } }],
        ]),
      ),
    ).toBe(open);
  });
});

describe("prDetailsMissing", () => {
  it("is false for a confirmed 'no PR' and for nothing-heard-yet", () => {
    const entry = new Map([["corral/churning", { read: null }]]);
    expect(prDetailsMissing(worktree(), entry)).toBe(false);
    expect(prDetailsMissing(worktree(), new Map())).toBe(false);
  });

  it("owes a merged or closed PR its history exactly once, like any other version", () => {
    for (const state of ["merged", "closed"] as const) {
      // A record with real details is answered — nothing more to ask.
      expect(
        prDetailsMissing(
          worktree(),
          new Map([["corral/churning", { read: read({ state }) }]]),
        ),
      ).toBe(false);
      // A status-only record (or the poll alone) is still owed the history.
      expect(
        prDetailsMissing(
          worktree(),
          new Map([
            ["corral/churning", { read: statusOnlyRead(pr({ state })) }],
          ]),
        ),
      ).toBe(true);
      expect(
        prDetailsMissing(worktree({ pr_state: pr({ state }) }), new Map()),
      ).toBe(true);
      // A details-capable sync marks the settled version answered under
      // `<number>:resolved`, so even a record without details is not asked again.
      expect(
        prDetailsMissing(
          worktree(),
          new Map([
            [
              "corral/churning",
              {
                read: statusOnlyRead(pr({ state })),
                pendingFor: "7:resolved",
              },
            ],
          ]),
        ),
      ).toBe(false);
    }
  });

  it("is true for a status-only record, and false once the details land", () => {
    const wt = worktree();
    expect(
      prDetailsMissing(
        wt,
        new Map([
          ["corral/churning", { read: statusOnlyRead(pr({ number: 7 })) }],
        ]),
      ),
    ).toBe(true);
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
        new Map([["corral/churning", { read: null }]]),
      ),
    ).toBe(false);
  });

  it("stops asking once a details-capable sync answered this version", () => {
    // The record a details-capable sync writes: a real title *and* the mark
    // for the version it read. It is the answer the poll was waiting for, so
    // asking again would only repeat it.
    const answered = {
      read: read(),
      pendingFor: "7:open:ready",
    };
    expect(
      prDetailsMissing(worktree(), new Map([["corral/churning", answered]])),
    ).toBe(false);
  });

  it("stops asking for details a status-only sync kept for this version", () => {
    // The record a status-only sync writes when it *keeps* details it already
    // had: a real title, and the mark for the version they were read for. It
    // is the answer the poll was waiting for, so asking again would only
    // repeat it.
    //
    // Gating the park on `hasDetails(read)` — "no details to show" — never
    // fired for this shape, because a kept record has a title by definition.
    // The fixture's two halves name different PRs, which is *synthetic*:
    // `syncPr` can't write that (both halves come from one `gh pr view`) and
    // `resolvePr` withholds such a record's details. The rule pinned here is
    // `prDetailsMissing`'s — "a record carrying this version's mark is answered,
    // whatever the pane can show of it" — not anything a user can reach
    // (DEV-84 review, Finding 2).
    const kept = {
      read: { info: pr(), details: { ...details(7), number: 8 } },
      pendingFor: "7:open:ready",
    };
    expect(
      prDetailsMissing(worktree(), new Map([["corral/churning", kept]])),
    ).toBe(false);
  });

  it("treats a draft → ready toggle as a different version", () => {
    // `gh pr ready` keeps the number, the state and the head commit, and flips
    // only `is_draft`. `detailsKey` counts that as a new version, so this has
    // to as well — otherwise `syncPr` keeps a draft's details for the ready PR
    // and the two rules disagree. The old code relied on `syncPr` double-checking
    // this separately; nothing does now.
    const draft = {
      read: read({ is_draft: true }),
      pendingFor: "7:open:draft",
    };
    expect(detailsAreCurrent(draft, pr({ is_draft: false }))).toBe(false);
    expect(detailsAreCurrent(draft, pr({ is_draft: true }))).toBe(true);
  });

  it("treats an unknown head commit as no evidence, not a mismatch", () => {
    // A `gh` that omits `headRefOid` says nothing about which commit the
    // details describe — there is nothing to contradict them, so they may be
    // kept. The version fields (`detailsKey`) are still checked above, so an
    // unverifiable commit can't excuse a reopen or a draft → ready toggle.
    const bothAbsent = {
      read: { info: pr(), details: { ...details(7), head_sha: null } },
    };
    expect(detailsAreCurrent(bothAbsent, pr())).toBe(true);
  });
});

describe("syncPr", () => {
  const wt = worktree();

  /** What `pr_read` answers, or a deferred for tests that hold it open. */
  function mockInvoke(answer?: () => Promise<PrRead | null>) {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "pr_read") {
        return (answer ?? (() => Promise.resolve(read())))() as never;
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

  it("reads status and details in one call and stores them as one record", async () => {
    const answer = read();
    mockInvoke(() => Promise.resolve(answer));
    const result = await syncPr(wt);
    expect(calls("pr_read")).toBe(1);
    expect(result).toEqual({
      info: pr(),
      details: true,
      stored: true,
      wantDetails: true,
    });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: answer,
      // The version these details answered for, so a later sync knows not to
      // treat a status-only refresh as covering it.
      pendingFor: "7:open:ready",
    });
  });

  it("stores a confirmed 'no PR' as an answer with no details", async () => {
    mockInvoke(() => Promise.resolve(null));
    const result = await syncPr(wt);
    expect(result).toEqual({
      info: null,
      details: false,
      stored: true,
      wantDetails: true,
    });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: null,
    });
  });

  it("a forced read takes its own answer instead of joining the one in flight", async () => {
    const slow = deferred<PrRead | null>();
    const fresh = read({ is_draft: true }, "Fresh title");
    let reads = 0;
    mockInvoke(() => {
      reads++;
      return reads === 1 ? slow.promise : Promise.resolve(fresh);
    });
    const polled = syncPr(wt);
    const forced = syncPr(wt, { force: true });
    await forced;
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.read?.details.title,
    ).toBe("Fresh title");
    // The older read resolves afterwards; its generation is stale, so it
    // doesn't overwrite the forced answer (see the generation guard below).
    slow.resolve(read());
    await polled;
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.read?.details.title,
    ).toBe("Fresh title");
  });

  it("keeps a merged PR's details as read-only history and marks it answered once", async () => {
    // The PR merged: its history (description, timeline, who merged it) is
    // what the pane shows read-only. It is fetched and stored like any other
    // version, marked `<number>:resolved` so the poll never asks again.
    const open = { read: read(), pendingFor: "7:open:ready" };
    useStore.setState({ prByWtId: new Map([["corral/churning", open]]) });
    const merged = read({ state: "merged" });
    mockInvoke(() => Promise.resolve(merged));
    const result = await syncPr(wt);
    expect(result.details).toBe(true);
    expect(resolvePr(wt, useStore.getState().prByWtId).details).toEqual(
      details(7),
    );
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(false);
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: merged,
      pendingFor: "7:resolved",
    });
  });

  it("keeps the record when the read fails, and never rejects", async () => {
    const record = { read: read(), pendingFor: "7:open:ready" };
    useStore.setState({ prByWtId: new Map([["corral/churning", record]]) });
    mockInvoke(() => Promise.reject(new Error("gh not authed")));
    await expect(syncPr(wt)).resolves.toEqual({
      info: undefined,
      details: false,
      stored: false,
      wantDetails: true,
      error: "gh not authed",
    });
    // Still the good record — not cleared, not overwritten.
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual(record);
  });

  it("reports a failed read's reason as one shortened line", async () => {
    // `gh` errors can span lines (the hint blocks `gh` prints) and can be
    // long; the pane's banner only needs the first line, capped.
    mockInvoke(() =>
      Promise.reject(
        new Error(
          'gh failed: `gh pr view`: Post "https://api.github.com/graphql": TLS handshake timeout\nhint: retry later',
        ),
      ),
    );
    const result = await syncPr(wt);
    expect(result.error).toBe(
      'gh failed: `gh pr view`: Post "https://api.github.com/graphql": TLS handshake timeout',
    );
    expect(result.info).toBeUndefined();
  });

  it("never asks GitHub twice, so the status and details can't disagree", async () => {
    // DEV-80: the old writer issued `pr_status` and then `pr_details`, and
    // GitHub's eventual consistency let the second answer "no PR" about a PR
    // the first had just named. One request is the fix; this pins it.
    mockInvoke();
    await syncPr(wt);
    await syncPr(wt, { force: true });
    const commands = vi.mocked(invoke).mock.calls.map(([c]) => c);
    expect(new Set(commands)).toEqual(new Set(["pr_read"]));
  });

  it("asks for details again once a draft PR is marked ready (same number and state)", async () => {
    // `gh pr ready` flips only `is_draft`; number and state stay `open`. A PR
    // whose details were never stored (a status-only sync) must be re-read
    // for the ready version, whose review decision and list are fresh.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/churning",
          {
            read: statusOnlyRead(pr({ is_draft: true, version: "sha-draft" })),
            pendingFor: "7:open:draft",
          },
        ],
      ]),
    });
    // The version moved, so the stored answer doesn't cover it.
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(false);
    mockInvoke(() => Promise.resolve(read({ is_draft: false })));
    const result = await syncPr(wt);
    expect(result.details).toBe(true);
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: read(),
      pendingFor: "7:open:ready",
    });
  });

  it("a forced read re-reads even when a status-only answer is on record", async () => {
    // Refresh and the post-mutation refreshes (`mergePr`, `markPrReady`) are
    // the recovery for a record that never got its details — the mark only
    // governs the automatic poll.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/churning",
          { read: statusOnlyRead(pr()), pendingFor: "7:open:ready" },
        ],
      ]),
    });
    mockInvoke(() => Promise.resolve(read()));
    const result = await syncPr(wt, { force: true });
    expect(calls("pr_read")).toBe(1);
    expect(result.details).toBe(true);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.read?.details,
    ).toEqual(details(7));
  });

  it("keeps a failed read retriable rather than answered", async () => {
    // A failure must not leave a mark, or the poll would treat an error as
    // "asked and answered" and never recover on its own.
    mockInvoke(() => Promise.reject(new Error("rate limited")));
    const failed = await syncPr(wt);
    expect(failed.details).toBe(false);
    expect(useStore.getState().prByWtId.has("corral/churning")).toBe(false);
  });

  it("drops the write for a worktree that no longer exists", async () => {
    useStore.setState({ worktrees: [] });
    mockInvoke();
    const result = await syncPr(wt);
    expect(result.stored).toBe(false);
    expect(useStore.getState().prByWtId.has("corral/churning")).toBe(false);
  });

  // The race this guard exists for: a slow non-forced poll started before a
  // merge resolves afterwards with its pre-merge answer. Its generation is
  // stale by then, so the merged record stands.
  describe("generation guard", () => {
    const merged = read({ state: "merged" });

    it("drops the older sync when the newer one resolves first", async () => {
      const slowPoll = deferred<PrRead | null>();
      let reads = 0;
      mockInvoke(() => {
        reads++;
        if (reads === 1) return slowPoll.promise;
        return Promise.resolve(merged);
      });

      const polled = syncPr(wt);
      const forced = syncPr(wt, { force: true });
      const forcedResult = await forced;
      expect(forcedResult.info).toEqual(merged.info);
      expect(
        useStore.getState().prByWtId.get("corral/churning")?.read?.info,
      ).toEqual(merged.info);

      // The poll finally comes back with what GitHub said *before* the merge.
      slowPoll.resolve(read());
      const polledResult = await polled;
      expect(polledResult.stored).toBe(false);
      expect(
        useStore.getState().prByWtId.get("corral/churning")?.read?.info,
      ).toEqual(merged.info);
    });

    it("still writes the newer sync when the older one resolves last", async () => {
      const slowForced = deferred<PrRead | null>();
      let reads = 0;
      mockInvoke(() => {
        reads++;
        if (reads === 2) return slowForced.promise;
        return Promise.resolve(read());
      });

      const polled = syncPr(wt);
      const forced = syncPr(wt, { force: true });
      await polled;
      slowForced.resolve(merged);
      await forced;
      expect(
        useStore.getState().prByWtId.get("corral/churning")?.read?.info,
      ).toEqual(merged.info);
    });

    it("gives each worktree its own generation", async () => {
      const other = worktree({ feature: "harrowing" });
      useStore.setState({ worktrees: [wt, other] });
      const slow = deferred<PrRead | null>();
      const byFeature: Record<string, () => Promise<PrRead | null>> = {
        churning: () => slow.promise,
        harrowing: () => Promise.resolve(read({ number: 9 })),
      };
      const answer = (cmd: string, feature: string) => {
        if (cmd !== "pr_read") throw new Error(`unexpected command ${cmd}`);
        return byFeature[feature]();
      };
      const mock: unknown = (cmd: string, args?: unknown) =>
        answer(
          cmd,
          (args as { feature?: string | null } | undefined)?.feature ?? "",
        );
      vi.mocked(invoke).mockImplementation(mock as typeof invoke);
      const blocked = syncPr(wt);
      await syncPr(other);
      slow.resolve(read());
      expect((await blocked).stored).toBe(true);
      expect(
        useStore.getState().prByWtId.get("corral/churning")?.read?.info,
      ).toEqual(pr());
    });
  });

  it("takes a push's fresh review decision from the status half, not the kept body", async () => {
    // DEV-84's scenario: an approval is given, then a code-changing push
    // dismisses it GitHub-side. A status-only sync (selection, session
    // events) must not leave the pre-push "APPROVED" on screen.
    //
    // The push doesn't invalidate the *details* (GitHub only dismisses on a
    // code-changing push in a repo with stale-approval dismissal configured —
    // see `detailsKey`), so the title/body are kept. But `read_pr_status` asks
    // for `headRefOid` *and* `reviewDecision`, so `syncPr` re-pairs the fresh
    // status with them: the record's `review_decision` is GitHub's verdict for
    // the new commit, and the mark stays (nothing is owed a re-read).
    const approved = read({ version: "sha-1" });
    approved.details.review_decision = "APPROVED";
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { read: approved, pendingFor: "7:open:ready" }],
      ]),
    });
    // The status-only answer a push produces: new head, dismissed approval,
    // blank details (the read didn't ask for them). The verdict rides the
    // **status** half — `PrInfo.review_decision` — or no surface could see it.
    const pushed = {
      info: pr({ version: "sha-2", review_decision: "REVIEW_REQUIRED" }),
      details: details(7),
    };
    pushed.details.title = "";
    pushed.details.head_sha = null;
    mockInvoke(() => Promise.resolve(pushed));

    const result = await syncPr(wt, { details: false });

    expect(result).toEqual({
      info: pr({ version: "sha-2", review_decision: "REVIEW_REQUIRED" }),
      details: true,
      stored: true,
      wantDetails: false,
    });
    const record = useStore.getState().prByWtId.get("corral/churning");
    // The body survives a push that didn't dismiss the review (a no-op rebase,
    // a message-only amend), re-paired with the *new* commit…
    expect(record?.read?.details.title).toBe("Add feature");
    expect(record?.read?.info.version).toBe("sha-2");
    expect(record?.pendingFor).toBe("7:open:ready");
    // …and the verdict every surface reads is the status's, so a MergeButton
    // never sees the old approval: `resolvePr` exposes it on `info`.
    const resolved = resolvePr(wt, useStore.getState().prByWtId);
    expect(resolved.info?.version).toBe("sha-2");
    expect(resolved.info?.review_decision).toBe("REVIEW_REQUIRED");
  });

  it("a status-only sync keeps details it already had for the same PR version", async () => {
    // `selectWorktree` only sorts into passed/merged; it doesn't render the
    // PR. The details it isn't asking to own shouldn't be dropped from the
    // record meanwhile — and one read can't improve them anyway.
    const previous = read();
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { read: previous, pendingFor: "7:open:ready" }],
      ]),
    });
    mockInvoke(() => Promise.resolve(read({}, "Fresh title")));
    const result = await syncPr(wt, { details: false });
    expect(result).toEqual({
      info: pr(),
      details: true,
      stored: true,
      wantDetails: false,
    });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: { info: pr(), details: previous.details },
      pendingFor: "7:open:ready",
    });
  });

  it("a status-only sync doesn't keep details it can't tie to the PR number", async () => {
    // A record whose halves name different PRs is not one `gh pr view`'s
    // answer — "no evidence" for the body it holds, so the details are not
    // carried forward. Better to store what the status-only read answered than
    // to keep a body nobody can tie to this PR.
    const previous = read({ version: "sha-1" });
    // The halves disagree — a record assembled by hand, never one `syncPr`
    // would write, which is precisely why the guard exists.
    previous.details = { ...previous.details, number: 8 };
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { read: previous, pendingFor: "7:open:ready" }],
      ]),
    });
    const answer = read({ version: "sha-2" });
    answer.details = { ...details(7, "Fresh title"), head_sha: null };
    mockInvoke(() => Promise.resolve(answer));
    await syncPr(wt, { details: false });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: answer,
      pendingFor: undefined,
    });
  });

  it("keeps a body across a push GitHub didn't treat as invalidating the review", async () => {
    // DEV-84's other direction: a message-only amend or a no-op rebase moves
    // `headRefOid` without dismissing the approval. Dropping the details here
    // would blank the title/body for a second `gh` round-trip and — worse —
    // leave the split-second record with no details at all, which reads as
    // "Loading…" over a PR that only changed a commit message.
    const previous = read({ version: "sha-1" });
    previous.details.review_decision = "APPROVED";
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { read: previous, pendingFor: "7:open:ready" }],
      ]),
    });
    const amended = read({ version: "sha-2" });
    amended.details = { ...details(7), title: "", head_sha: null };
    amended.details.review_decision = "APPROVED";
    mockInvoke(() => Promise.resolve(amended));
    await syncPr(wt, { details: false });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: { info: pr({ version: "sha-2" }), details: previous.details },
      pendingFor: "7:open:ready",
    });
  });

  it("a status-only sync into a new PR version stores what it read", async () => {
    // `gh pr ready`: same number, same state, fresh draft flag. The kept
    // details were read for the draft, so they must not stand for this one.
    const previous = read({ is_draft: true });
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { read: previous, pendingFor: "7:open:draft" }],
      ]),
    });
    const ready = read();
    mockInvoke(() => Promise.resolve(ready));
    await syncPr(wt, { details: false });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: ready,
      pendingFor: undefined,
    });
  });

  it("a status-only sync that resolves the PR stores the history it read, unmarked until a details-capable read answers", async () => {
    const previous = read();
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { read: previous, pendingFor: "7:open:ready" }],
      ]),
    });
    const merged = read({ state: "merged" });
    mockInvoke(() => Promise.resolve(merged));
    const result = await syncPr(wt, { details: false });
    // A status-only read of the now-merged PR keeps the retained history
    // (same number, so it is still this PR's timeline) re-paired with the
    // fresh status — the body is not blanked by the status-only placeholder.
    // The record keeps the mark it carried: this version's details are on
    // record, so the poll's details-capable read (if it happens first) just
    // confirms `<number>:resolved`.
    expect(result).toEqual({
      info: pr({ state: "merged" }),
      details: true,
      stored: true,
      wantDetails: false,
    });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: { info: pr({ state: "merged" }), details: previous.details },
      pendingFor: "7:open:ready",
    });
    // The retained details are this PR's history, so nothing is missing —
    // the record is answered for the poll (once the hook's details-capable
    // read lands it is marked `7:resolved`).
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(false);
  });

  it("a status-only sync that carries a settled PR's history when nothing was retained stores it", async () => {
    const merged = read({ state: "merged" });
    mockInvoke(() => Promise.resolve(merged));
    const result = await syncPr(wt, { details: false });
    expect(result).toEqual({
      info: pr({ state: "merged" }),
      details: true,
      stored: true,
      wantDetails: false,
    });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: merged,
      pendingFor: undefined,
    });
  });

  it("a details-capable sync of a merged PR marks it answered for good", async () => {
    const merged = read({ state: "merged" });
    mockInvoke(() => Promise.resolve(merged));
    await syncPr(wt);
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: merged,
      pendingFor: "7:resolved",
    });
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(false);
  });

  it("a status-only sync of a settled PR keeps the cached history instead of a placeholder", async () => {
    // A status-only read of an immutable merged PR comes back with the blank
    // details placeholder. When the record already holds this same PR's
    // history, it is kept rather than blanking the timeline the pane shows.
    const previous = read({ state: "merged" });
    useStore.setState({
      prByWtId: new Map([
        ["corral/churning", { read: previous, pendingFor: "7:resolved" }],
      ]),
    });
    const statusOnly = statusOnlyRead(pr({ state: "merged" }));
    mockInvoke(() => Promise.resolve(statusOnly));
    const result = await syncPr(wt, { details: false });
    expect(result.details).toBe(true);
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: { info: statusOnly.info, details: previous.details },
      pendingFor: "7:resolved",
    });
    expect(resolvePr(wt, useStore.getState().prByWtId).details).toEqual(
      details(7),
    );
  });

  it("a status-only sync with nothing retained stores what the one read answered", async () => {
    // The backend answers both halves whatever the caller asked for, and with
    // no older details to prefer there is nothing to withhold: the record is
    // complete, so the PR tab can open without another `gh` call.
    const answer = read();
    mockInvoke(() => Promise.resolve(answer));
    const result = await syncPr(wt, { details: false });
    expect(result).toEqual({
      info: pr(),
      details: true,
      stored: true,
      wantDetails: false,
    });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: answer,
      pendingFor: undefined,
    });
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(false);
  });

  it("a status-only sync that read no details asks for them rather than parking", async () => {
    // What `selectWorktree` gets from a `details: false` read: the status
    // fields only, so the details half is the blank placeholder. The record
    // must not carry this version's mark — it didn't answer for it — or the
    // poll would never ask, and the pane would sit on "Loading…" forever.
    const statusOnly: PrRead = {
      info: pr(),
      details: { ...details(7), title: "", head_sha: null, author: "" },
    };
    mockInvoke(() => Promise.resolve(statusOnly));
    const result = await syncPr(wt, { details: false });
    // Status-only is not a "settled" answer for a retrying caller.
    expect(result).toEqual({
      info: pr(),
      details: false,
      stored: true,
      wantDetails: false,
    });
    expect(useStore.getState().prByWtId.get("corral/churning")).toEqual({
      read: statusOnly,
      pendingFor: undefined,
    });
    // …so the poll's next tick is allowed to fetch the details.
    expect(prDetailsMissing(wt, useStore.getState().prByWtId)).toBe(true);
  });

  it("asks `gh` for the status fields only when details weren't wanted", async () => {
    // The per-switch status refresh must stay the cheap `gh` call it was
    // before the two reads were merged into one command.
    mockInvoke(() => Promise.resolve(read()));
    await syncPr(wt, { details: false });
    expect(invoke).toHaveBeenCalledWith("pr_read", {
      project: "corral",
      feature: "churning",
      details: false,
    });
    vi.mocked(invoke).mockClear();
    await syncPr(wt);
    expect(invoke).toHaveBeenCalledWith("pr_read", {
      project: "corral",
      feature: "churning",
      details: true,
    });
  });

  it("shares one in-flight read between callers that want the same thing", async () => {
    const slow = deferred<PrRead | null>();
    mockInvoke(() => slow.promise);
    const first = syncPr(wt);
    const second = syncPr(wt);
    slow.resolve(read());
    const [a, b] = await Promise.all([first, second]);
    expect(calls("pr_read")).toBe(1);
    expect(a).toBe(b);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.read?.info,
    ).toEqual(pr());
  });

  it("does not make a details-capable caller join a status-only read", async () => {
    // Joining would hand the pane a `wantDetails: false` answer — the one
    // shape that makes the pane sit on "Loading…" until the polling hook's
    // own tick, which is up to 12s — and it would leave the coverage sync
    // taking a generation the pane's own write then invalidates. The two
    // callers ask different questions, so they get different `gh` calls.
    const slow = deferred<PrRead | null>();
    mockInvoke(() => slow.promise);
    const statusOnly = syncPr(wt, { details: false });
    const withDetails = syncPr(wt);
    expect(withDetails).not.toBe(statusOnly);
    // A second status-only caller still shares with the first: one question.
    const anotherStatusOnly = syncPr(wt, { details: false });
    expect(anotherStatusOnly).toBe(statusOnly);
    slow.resolve(read());
    await Promise.all([statusOnly, withDetails, anotherStatusOnly]);
    expect(calls("pr_read")).toBe(2);
  });

  it("lets a status-only caller join a details read in flight", async () => {
    // The reverse direction is free: the in-flight read holds everything the
    // status caller needs, and its `syncPr` keeps the details for this version
    // for itself, so nothing is lost by sharing.
    const slow = deferred<PrRead | null>();
    mockInvoke(() => slow.promise);
    const withDetails = syncPr(wt);
    const statusOnly = syncPr(wt, { details: false });
    expect(statusOnly).toBe(withDetails);
    slow.resolve(read());
    await Promise.all([withDetails, statusOnly]);
    expect(calls("pr_read")).toBe(1);
  });

  it("lets a later call start fresh once the shared sync settles", async () => {
    mockInvoke();
    await syncPr(wt);
    await syncPr(wt);
    expect(calls("pr_read")).toBe(2);
  });
});

describe("prDetailsFetching", () => {
  /** A PR only known from the poll: no live record, so `prDetailsMissing`
   * says a fetch would help (the PR tab can open from `pr_state` alone). */
  const pollOnly = (): ReturnType<typeof worktree> =>
    worktree({
      pr_state: {
        number: 7,
        url: "https://github.com/x/y/pull/7",
        state: "open",
        is_draft: false,
        version: "sha-1",
        review_decision: "",
      },
    });
  const idle = { pollParked: false, refreshSettled: false };

  // Plain values only: the store isn't involved, so the module-level record
  // map is the whole input.
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("is idle when nothing is owed", () => {
    // A record that answered this version owes nothing.
    const answered = new Map([
      ["corral/churning", { read: read(), pendingFor: "7:open:ready" }],
    ]);
    expect(prDetailsFetching(worktree(), answered, new Set(), idle)).toBe(
      "idle",
    );
    // Nothing heard at all owes nothing either.
    expect(prDetailsFetching(worktree(), new Map(), new Set(), idle)).toBe(
      "idle",
    );
  });

  it("is idle for a record whose halves can't be paired", () => {
    // A re-read would write the same disagreeing answer, so nothing is coming.
    const mismatched = new Map([
      [
        "corral/churning",
        { read: { info: pr(), details: { ...details(7), number: 8 } } },
      ],
    ]);
    expect(prDetailsFetching(worktree(), mismatched, new Set(), idle)).toBe(
      "idle",
    );
  });

  it("is fetching while nothing has failed and the poll is still due", () => {
    // A poll-only PR with the poll's first attempt still outstanding.
    expect(prDetailsFetching(pollOnly(), new Map(), new Set(), idle)).toBe(
      "fetching",
    );
    const statusOnly = new Map([
      ["corral/churning", { read: statusOnlyRead(pr()) }],
    ]);
    expect({
      r: prDetailsFetching(worktree(), statusOnly, new Set(), idle),
    }).toEqual({ r: "fetching" });
  });

  it("is fetching while a writer holds the record, even with a park on it", () => {
    // A newer writer supersedes the older failure: the pane must keep waiting.
    expect(
      prDetailsFetching(pollOnly(), new Map(), new Set(["corral/churning"]), {
        pollParked: true,
        refreshSettled: true,
      }),
    ).toBe("fetching");
  });

  it("is failed once a read ended without details and nothing is running", () => {
    expect(
      prDetailsFetching(pollOnly(), new Map(), new Set(), {
        pollParked: false,
        refreshSettled: true,
      }),
    ).toBe("failed");
    expect(
      prDetailsFetching(pollOnly(), new Map(), new Set(), {
        pollParked: true,
        refreshSettled: false,
      }),
    ).toBe("failed");
  });
});

describe("movePrState", () => {
  it("moves the poll's parked failure with the record, by prefix", () => {
    // A rename changes the record's id, and the park is keyed `<id>\0<key>`.
    // Moving it by the bare id would leave the old entry behind and the new
    // one absent, so the pane would stop reading the park it earned.
    useStore.setState(useStore.getInitialState());
    const info = pr();
    const from = prParkedKey(worktree({ feature: "old" }), info);
    const to = prParkedKey(worktree({ feature: "new" }), info);
    expect(from).not.toBeNull();
    expect(to).not.toBeNull();
    useStore.setState({
      prByWtId: new Map([["corral/old", { read: read() }]]),
      prDetailsParked: new Set([from as string]),
      prDetailsRefreshing: new Set(["corral/old"]),
    });
    movePrState("corral/old", "corral/new");
    expect(useStore.getState().prDetailsParked.has(from as string)).toBe(false);
    expect(useStore.getState().prDetailsParked.has(to as string)).toBe(true);
    expect(useStore.getState().prDetailsRefreshing.has("corral/new")).toBe(
      true,
    );
  });

  it("drops a sync already in flight for the target id when a rename lands on it", async () => {
    // A `pr_read` started for `to` before the rename (e.g. the removed
    // worktree's row-exit not yet fired) must not overwrite the PR record
    // the rename just carried across.
    useStore.setState(useStore.getInitialState());
    const oldWt = worktree({ feature: "old" });
    const newWt = worktree({ feature: "new" });
    useStore.setState({
      worktrees: [oldWt, newWt],
      prByWtId: new Map([["corral/old", { read: read({ number: 7 }) }]]),
    });
    let resolveTarget!: (value: PrRead | null) => void;
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise<PrRead | null>((res) => {
        resolveTarget = res;
      }),
    );
    const targetSync = syncPr(newWt);
    movePrState("corral/old", "corral/new");
    resolveTarget(read({ number: 9 }, "Stale title"));
    await targetSync;
    // The carried-over record (PR #7) is still what's stored for `new`.
    expect(useStore.getState().prByWtId.get("corral/new")?.read?.info).toEqual(
      pr({ number: 7 }),
    );
  });

  it("forgetPrState sweeps a parked failure keyed by PR version", () => {
    // The park is keyed `<id>\0<detailsKey>`, so a sweep by bare id matches
    // nothing and a re-created worktree with the same project/feature would
    // read "Couldn't load" from a failure that belonged to the one before it.
    useStore.setState(useStore.getInitialState());
    const parked = prParkedKey(worktree(), pr()) as string;
    useStore.setState({
      prByWtId: new Map([["corral/churning", { read: read() }]]),
      prDetailsParked: new Set([parked]),
      prDetailsRefreshing: new Set(["corral/churning"]),
    });
    forgetPrState("corral/churning");
    const state = useStore.getState();
    expect(state.prDetailsParked.has(parked)).toBe(false);
    expect(state.prByWtId.has("corral/churning")).toBe(false);
    expect(state.prDetailsRefreshing.has("corral/churning")).toBe(false);
  });
});

describe("syncPrTracked", () => {
  const wt = worktree();

  function mockInvoke(answer?: () => Promise<PrRead | null>) {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "pr_read") {
        return (answer ?? (() => Promise.resolve(read())))() as never;
      }
      throw new Error(`unexpected command ${cmd}`);
    });
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const calls = (cmd: string) =>
    vi.mocked(invoke).mock.calls.filter(([c]) => c === cmd).length;

  beforeEach(() => {
    useStore.setState(useStore.getInitialState());
    useStore.setState({ worktrees: [wt] });
    vi.mocked(invoke).mockReset();
  });

  it("flags the record while its read runs, and clears it after", async () => {
    // A worktree whose PR is only known from the poll: nothing is on record,
    // so a details fetch is owed and the flag is what makes it read as
    // "fetching" rather than a parked "couldn't load".
    const polled = worktree({ pr_state: pr() });
    useStore.setState({ worktrees: [polled] });
    const slow = deferred<PrRead | null>();
    mockInvoke(() => slow.promise);
    const pending = syncPrTracked(polled);
    expect(useStore.getState().prDetailsRefreshing.has("corral/churning")).toBe(
      true,
    );
    // `prDetailsFetching` reads the flag ahead of any parked poll.
    expect(
      prDetailsFetching(
        polled,
        useStore.getState().prByWtId,
        useStore.getState().prDetailsRefreshing,
        { pollParked: true, refreshSettled: true },
      ),
    ).toBe("fetching");
    slow.resolve(read());
    await pending;
    expect(useStore.getState().prDetailsRefreshing.has("corral/churning")).toBe(
      false,
    );
  });

  it("clears the flag even when the read fails", async () => {
    mockInvoke(() => Promise.reject(new Error("gh not authed")));
    await syncPrTracked(wt, { force: true });
    expect(useStore.getState().prDetailsRefreshing.size).toBe(0);
  });

  it("keeps the flag up until the last of two concurrent tracked writers settles", async () => {
    const first = deferred<PrRead | null>();
    const second = deferred<PrRead | null>();
    vi.mocked(invoke)
      .mockImplementationOnce(() => first.promise as never)
      .mockImplementationOnce(() => second.promise as never);
    const a = syncPrTracked(wt);
    const b = syncPrTracked(wt, { force: true });
    // Both reads are issued — `syncPr`'s generation guard, not this flag,
    // decides which *write* wins — and each raises the shared flag once.
    await vi.waitFor(() => expect(calls("pr_read")).toBe(2));
    first.resolve(read());
    await a;
    // The first to settle must not clear it: the second is still running, and
    // clearing here would tell the pane nothing is coming while it is.
    expect(useStore.getState().prDetailsRefreshing.has("corral/churning")).toBe(
      true,
    );
    second.resolve(read({ state: "merged" }));
    await b;
    expect(useStore.getState().prDetailsRefreshing.size).toBe(0);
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
    vi.mocked(invoke).mockResolvedValueOnce(read());
    const result = await syncPr(wt);
    expect(result.stored).toBe(true);
    expect(
      useStore.getState().prByWtId.get("corral/churning")?.read?.info,
    ).toEqual(pr());
  });

  it("still drops the answer once the worktree is really gone", async () => {
    useStore.setState({ worktrees: [], loadError: null });
    vi.mocked(invoke).mockResolvedValueOnce(read());
    const result = await syncPr(wt);
    expect(result.stored).toBe(false);
    expect(useStore.getState().prByWtId.has("corral/churning")).toBe(false);
  });
});
