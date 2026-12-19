import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { CheckRun, MergePrResult, PrComment, Worktree } from "../types";
import {
  addCheckToChat,
  addCommentsToChat,
  checksAreBlocking,
  checksArePending,
  checksBlockedNote,
  fetchMergeMethods,
  fetchPrChecks,
  fetchPrDetails,
  forgetChecksState,
  forgetMergeMethods,
  getMergeMethods,
  markPrReady,
  mergeMethodsOrAll,
  mergePr,
  moveChecksState,
  moveMergeMethods,
  summarizeChecks,
} from "./checks";
import * as data from "./data";
import * as toasts from "./toasts";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./data", () => ({ loadAll: vi.fn() }));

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

const passCheck: CheckRun = {
  name: "build",
  workflow: "ci.yml",
  bucket: "pass",
  url: "https://x/1",
};
const failCheck: CheckRun = { ...passCheck, name: "test", bucket: "fail" };
const pendingCheck: CheckRun = {
  ...passCheck,
  name: "lint",
  bucket: "pending",
};
const skippingCheck: CheckRun = {
  ...passCheck,
  name: "docs",
  bucket: "skipping",
};
const cancelCheck: CheckRun = {
  ...passCheck,
  name: "deploy",
  bucket: "cancel",
};

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(data.loadAll).mockReset().mockResolvedValue(undefined);
});

describe("checksAreBlocking", () => {
  it("is false for undefined or empty", () => {
    expect(checksAreBlocking(undefined)).toBe(false);
    expect(checksAreBlocking([])).toBe(false);
  });
  it("is false when everything is pass or skipping", () => {
    expect(checksAreBlocking([passCheck, skippingCheck])).toBe(false);
  });
  it("is true when anything is failing", () => {
    expect(checksAreBlocking([passCheck, failCheck])).toBe(true);
  });
  it("is true when anything is still pending", () => {
    expect(checksAreBlocking([passCheck, pendingCheck])).toBe(true);
  });
});

describe("checksArePending", () => {
  it("is false for undefined, empty, or all-resolved", () => {
    expect(checksArePending(undefined)).toBe(false);
    expect(checksArePending([passCheck, failCheck])).toBe(false);
  });
  it("is true when anything is pending", () => {
    expect(checksArePending([passCheck, pendingCheck])).toBe(true);
  });
});

describe("summarizeChecks", () => {
  it("counts total, pending, and failed (fail + cancel)", () => {
    expect(
      summarizeChecks([
        passCheck,
        pendingCheck,
        pendingCheck,
        failCheck,
        cancelCheck,
        skippingCheck,
      ]),
    ).toEqual({ total: 6, pending: 2, failed: 2 });
  });

  it("is green with a zero total for an empty list", () => {
    expect(summarizeChecks([])).toEqual({ total: 0, pending: 0, failed: 0 });
  });
});

describe("checksBlockedNote", () => {
  it("says waiting only when every blocking check is still pending", () => {
    expect(checksBlockedNote([passCheck, pendingCheck])).toBe(
      "Waiting on checks…",
    );
  });
  it("reports a failure even when another check is still pending", () => {
    expect(checksBlockedNote([pendingCheck, failCheck])).toBe("Checks failed");
  });
  it("reports a cancellation distinctly from a failure", () => {
    expect(checksBlockedNote([cancelCheck, pendingCheck])).toBe(
      "Checks cancelled",
    );
  });
});

describe("fetchPrChecks", () => {
  it("fetches and caches checks by wtId, returning an awaitable promise resolving true on success", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([passCheck]);
    const result = fetchPrChecks(wt);
    expect(result).toBeInstanceOf(Promise);
    expect(await result).toBe(true);
    expect(invoke).toHaveBeenCalledWith("pr_checks", {
      project: "corral",
      feature: "hulling",
    });
    expect(useStore.getState().checksByWtId.get("corral/hulling")).toEqual([
      passCheck,
    ]);
  });

  it("does not show an error toast when the fetch fails — this runs automatically, not from a user action", async () => {
    const showErrorSpy = vi.spyOn(toasts, "showError");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("network error"));
    const result = fetchPrChecks(wt);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    // A caller that does care (e.g. `PrPane`'s manual refresh) can still
    // tell the fetch failed off the resolved value.
    expect(await result).toBe(false);
    expect(showErrorSpy).not.toHaveBeenCalled();
  });

  it("remembers why the last fetch failed and forgets it on a success", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(
      new Error("gh failed: `gh pr checks`: HTTP 429: rate limit exceeded"),
    );
    expect(await fetchPrChecks(wt)).toBe(false);
    expect(useStore.getState().checksErrors.get("corral/hulling")).toBe(
      "gh failed: `gh pr checks`: HTTP 429: rate limit exceeded",
    );

    vi.mocked(invoke).mockResolvedValueOnce([passCheck]);
    expect(await fetchPrChecks(wt)).toBe(true);
    expect(useStore.getState().checksErrors.has("corral/hulling")).toBe(false);
  });

  it("drops a fetch that resolves after the worktree was forgotten", async () => {
    // `finishRowExit` bumps the generation; a `pr_checks` still in flight for
    // the removed id must not repopulate its caches when it finally lands.
    let resolve!: (checks: CheckRun[]) => void;
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise<CheckRun[]>((res) => {
        resolve = res;
      }),
    );
    const pending = fetchPrChecks(wt);
    forgetChecksState("corral/hulling");
    resolve([passCheck]);
    expect(await pending).toBe(false);
    expect(useStore.getState().checksByWtId.has("corral/hulling")).toBe(false);
    expect(useStore.getState().fetchedChecksIds.has("corral/hulling")).toBe(
      false,
    );
  });

  it("moves the check caches and clears the old id's in-flight call on rename", async () => {
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
      checksErrors: new Map([["corral/hulling", "rate limit"]]),
    });
    moveChecksState("corral/hulling", "corral/hoeing");
    const state = useStore.getState();
    expect(state.checksByWtId.get("corral/hoeing")).toEqual([passCheck]);
    expect(state.checksByWtId.has("corral/hulling")).toBe(false);
    expect(state.fetchedChecksIds.has("corral/hoeing")).toBe(true);
    expect(state.fetchedChecksIds.has("corral/hulling")).toBe(false);
    expect(state.checksErrors.get("corral/hoeing")).toBe("rate limit");
    expect(state.checksErrors.has("corral/hulling")).toBe(false);
  });

  it("drops a fetch already in flight for the target id when a rename lands on it", async () => {
    // A `pr_checks` started for `to` before the rename (e.g. the removed
    // worktree's row-exit hadn't fired) must not overwrite the renamed
    // worktree's cache when it settles afterwards.
    const target: Worktree = {
      ...wt,
      feature: "hoeing",
      slug: "hoeing",
      branch: "feat/hoeing",
    };
    let resolveTarget!: (checks: CheckRun[]) => void;
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise<CheckRun[]>((res) => {
        resolveTarget = res;
      }),
    );
    const targetFetch = fetchPrChecks(target);
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
    });
    moveChecksState("corral/hulling", "corral/hoeing");
    resolveTarget([failCheck]);
    expect(await targetFetch).toBe(false);
    // The carried-over list is the one that stays.
    expect(useStore.getState().checksByWtId.get("corral/hoeing")).toEqual([
      passCheck,
    ]);
    // A fresh fetch for `to` after the rename still works.
    vi.mocked(invoke).mockResolvedValueOnce([failCheck]);
    expect(await fetchPrChecks(target)).toBe(true);
    expect(useStore.getState().checksByWtId.get("corral/hoeing")).toEqual([
      failCheck,
    ]);
  });

  it("shares one in-flight fetch between callers asking for the same worktree", async () => {
    // The polling hook and the PR pane's auto-retry can both ask at once;
    // they are one question and must not spawn two `gh pr checks`.
    let resolve!: (checks: CheckRun[]) => void;
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise<CheckRun[]>((res) => {
        resolve = res;
      }),
    );
    const first = fetchPrChecks(wt);
    const second = fetchPrChecks(wt);
    expect(second).toBe(first);
    resolve([passCheck]);
    expect(await first).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    // Once it settles, a later call starts a fresh fetch.
    vi.mocked(invoke).mockResolvedValueOnce([passCheck]);
    await fetchPrChecks(wt);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});

describe("fetchPrDetails", () => {
  // A thin wrapper over `syncPr` (lib/pr.ts), so its status goes first.
  const prInfo = {
    number: 7,
    url: "https://github.com/x/y/pull/7",
    state: "open" as const,
    is_draft: false,
    version: "sha-1",
    review_decision: "",
  };

  beforeEach(() => {
    // Like `fetchPrStatus`, a live fetch only records a result for a worktree
    // that still exists.
    useStore.setState({ worktrees: [wt] });
  });

  it("fetches and caches PR details by wtId, returning an awaitable promise resolving true on success", async () => {
    const details = {
      number: 7,
      title: "t",
      body: "b",
      author: "octocat",
      head_sha: "sha-1",
      review_decision: "REVIEW_REQUIRED",
      comments: [],
      reviews: [],
    };
    vi.mocked(invoke).mockResolvedValueOnce({ info: prInfo, details });
    const result = fetchPrDetails(wt);
    expect(result).toBeInstanceOf(Promise);
    expect(await result).toBe(true);
    expect(useStore.getState().prByWtId.get("corral/hulling")).toEqual({
      read: { info: prInfo, details },
      // Which version of the PR these details answered for.
      pendingFor: "7:open:ready",
    });
  });

  it("drops the result for a worktree that no longer exists, so a reused id can't inherit it", async () => {
    // `removeWorktree`'s `finishRowExit` forgets the record; a fetch still in
    // flight for the removed id must not write its entry back. Same invariant
    // `fetchPrStatus` documents.
    vi.mocked(invoke).mockResolvedValueOnce({
      info: prInfo,
      details: {
        number: 7,
        title: "old branch's PR",
        body: "",
        author: "octocat",
        head_sha: "sha-1",
        review_decision: "",
        comments: [],
        reviews: [],
      },
    });
    useStore.setState({ worktrees: [] });
    // A dropped write is not a success: the retry loop must not treat it as
    // one (the worktree is gone anyway).
    expect(await fetchPrDetails(wt)).toBe(false);
    expect(useStore.getState().prByWtId.has("corral/hulling")).toBe(false);
  });

  it("treats a null result (no PR yet) as success without caching anything", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    const result = fetchPrDetails(wt);
    expect(await result).toBe(true);
    // No second `gh pr view` for a confirmed "no PR".
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(useStore.getState().prByWtId.get("corral/hulling")).toEqual({
      read: null,
    });
  });

  it("does not show an error toast when the fetch fails — this runs automatically, not from a user action", async () => {
    const showErrorSpy = vi.spyOn(toasts, "showError");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("network error"));
    const result = fetchPrDetails(wt);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    // A caller that does care (e.g. `PrPane`'s manual refresh) can still
    // tell the fetch failed off the resolved value.
    expect(await result).toBe(false);
    expect(showErrorSpy).not.toHaveBeenCalled();
  });
});

describe("fetchMergeMethods", () => {
  it("returns the allowed set and caches it per worktree", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(["squash", "rebase"]);
    await expect(fetchMergeMethods(wt)).resolves.toEqual(["squash", "rebase"]);
    expect(invoke).toHaveBeenCalledWith("merge_methods", {
      project: "corral",
      feature: "hulling",
    });
    expect(getMergeMethods("corral/hulling")).toEqual(["squash", "rebase"]);
    // Second call is served from the cache with no new invoke.
    await expect(fetchMergeMethods(wt)).resolves.toEqual(["squash", "rebase"]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("keeps an empty allowed list as a real answer", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([]);
    await expect(fetchMergeMethods(wt)).resolves.toEqual([]);
    expect(getMergeMethods("corral/hulling")).toEqual([]);
    // Cached as known-empty (not absent), so callers don't re-fetch.
    await fetchMergeMethods(wt);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("resolves undefined on rejection and doesn't cache it", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("gh failed"));
    await expect(fetchMergeMethods(wt)).resolves.toBeUndefined();
    expect(getMergeMethods("corral/hulling")).toBeUndefined();
    vi.mocked(invoke).mockResolvedValueOnce(["merge"]);
    await expect(fetchMergeMethods(wt)).resolves.toEqual(["merge"]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("falls back to all three methods via mergeMethodsOrAll", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("gh failed"));
    await fetchMergeMethods(wt);
    expect(mergeMethodsOrAll(undefined)).toEqual(["merge", "squash", "rebase"]);
    expect(mergeMethodsOrAll([])).toEqual([]);
    expect(mergeMethodsOrAll(["rebase"])).toEqual(["rebase"]);
  });

  it("doesn't cache a lookup that resolves after forgetMergeMethods", async () => {
    let resolve: (v: string[]) => void = () => {};
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise<string[]>((r) => {
        resolve = r;
      }),
    );
    const pending = fetchMergeMethods(wt);
    forgetMergeMethods("corral/hulling");
    resolve(["squash"]);
    await pending;
    expect(getMergeMethods("corral/hulling")).toBeUndefined();
  });

  it("moves the cached set across a rename", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(["squash"]);
    await fetchMergeMethods(wt);
    moveMergeMethods("corral/hulling", "corral/hoeing");
    expect(getMergeMethods("corral/hulling")).toBeUndefined();
    expect(getMergeMethods("corral/hoeing")).toEqual(["squash"]);
  });
});

describe("mergePr", () => {
  it("guards against a double-invoke while already merging", async () => {
    useStore.setState({ mergingPrIds: new Set(["corral/hulling"]) });
    await mergePr(wt, "merge");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("calls merge_pr, reloads on success, and clears the in-flight guard", async () => {
    const merged: MergePrResult = { outcome: "merged" };
    vi.mocked(invoke).mockResolvedValueOnce(merged);
    // The forced post-merge sync answers "no PR" — all this test cares about
    // is the merge call itself.
    vi.mocked(invoke).mockResolvedValue(null);
    await mergePr(wt, "squash");
    expect(invoke).toHaveBeenCalledWith("merge_pr", {
      project: "corral",
      feature: "hulling",
      method: "squash",
    });
    expect(useStore.getState().mergingPrIds.has("corral/hulling")).toBe(false);
    expect(data.loadAll).toHaveBeenCalled();
  });

  it("re-reads the PR with a forced sync afterwards, even though the cached record looks current", async () => {
    // Nothing about the cached record says "out of date" — it still says
    // `open` — so only a forced read asks GitHub again.
    const open = {
      number: 7,
      url: "https://x/pr/7",
      state: "open" as const,
      is_draft: false,
      version: null,
      review_decision: "",
    };
    const details = {
      number: 7,
      title: "t",
      body: "",
      author: "octocat",
      head_sha: "sha-1",
      review_decision: "",
      comments: [],
      reviews: [],
    };
    useStore.setState({
      worktrees: [wt],
      prByWtId: new Map([
        ["corral/hulling", { read: { info: open, details } }],
      ]),
    });
    vi.mocked(invoke)
      .mockResolvedValueOnce({ outcome: "merged" })
      .mockResolvedValueOnce({
        info: { ...open, state: "merged" },
        details,
      });
    await mergePr(wt, "merge");
    // `merge_pr`, then the forced `pr_read` — status and details in one call,
    // where this used to cost `pr_status` plus `pr_details`.
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(
      useStore.getState().prByWtId.get("corral/hulling")?.read?.info.state,
    ).toBe("merged");
  });

  it("surfaces a rejection without throwing", async () => {
    const rejected: MergePrResult = {
      outcome: "rejected",
      reason: "required check missing",
    };
    vi.mocked(invoke).mockResolvedValueOnce(rejected);
    vi.mocked(invoke).mockResolvedValue(null);
    await expect(mergePr(wt, "merge")).resolves.toBeUndefined();
    expect(useStore.getState().mergingPrIds.has("corral/hulling")).toBe(false);
  });
});

describe("PR action failures, shown in their pane", () => {
  const inView = () =>
    useStore.setState({
      selectedId: "corral/hulling",
      activeTab: "pr",
      settings: { ...useStore.getState().settings, changes_collapsed: false },
    });
  const paneErrors = () => useStore.getState().paneErrors.get("corral/hulling");

  it("puts a failed merge under Merge, with a retry for the same method", async () => {
    inView();
    vi.mocked(invoke).mockRejectedValueOnce("gh: network down");
    vi.mocked(invoke).mockResolvedValue(null);
    await mergePr(wt, "squash");
    expect(paneErrors()?.changes).toEqual({
      kind: "error",
      title: "Couldn't merge the PR",
      output: "gh: network down",
      retry: "merge",
      target: "squash",
    });
    // On screen, so no toast on top of it.
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("shows GitHub's refusal with its reason and no retry", async () => {
    inView();
    const refused: MergePrResult = {
      outcome: "rejected",
      reason: "Required checks are failing",
    };
    vi.mocked(invoke).mockResolvedValueOnce(refused);
    vi.mocked(invoke).mockResolvedValue(null);
    await mergePr(wt, "merge");
    expect(paneErrors()?.changes).toEqual({
      kind: "error",
      title: "GitHub didn't merge the PR",
      detail: "Required checks are failing",
    });
  });

  it("clears the last failure when merging again", async () => {
    inView();
    vi.mocked(invoke).mockRejectedValueOnce("down");
    vi.mocked(invoke).mockResolvedValue(null);
    await mergePr(wt, "merge");
    expect(paneErrors()?.changes).toBeDefined();
    vi.mocked(invoke).mockResolvedValueOnce({ outcome: "merged" });
    await mergePr(wt, "merge");
    expect(paneErrors()?.changes).toBeUndefined();
  });

  it("toasts a failed merge started with the Changes pane collapsed, with a way to it", async () => {
    useStore.setState({
      selectedId: "corral/hulling",
      settings: { ...useStore.getState().settings, changes_collapsed: true },
    });
    vi.mocked(invoke).mockRejectedValueOnce("down");
    vi.mocked(invoke).mockResolvedValue(null);
    await mergePr(wt, "merge");
    const [toast] = useStore.getState().toasts;
    expect(toast).toMatchObject({
      title: "Couldn't merge the PR",
      subject: "corral/hulling",
    });
    expect(toast.action?.label).toBe("Show Changes");
  });

  it("puts a failed Ready for review in the PR pane", async () => {
    inView();
    vi.mocked(invoke).mockRejectedValueOnce("gh: 502");
    vi.mocked(invoke).mockResolvedValue(null);
    await markPrReady(wt);
    expect(paneErrors()?.pr).toMatchObject({
      title: "Couldn't mark the PR ready",
      retry: "ready",
    });
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("puts a failed log fetch in the PR pane, naming the check by URL", async () => {
    inView();
    vi.mocked(invoke).mockRejectedValueOnce("gh: timeout");
    await addCheckToChat(wt, failCheck);
    expect(paneErrors()?.pr).toMatchObject({
      title: "Couldn't fetch the failing log",
      retry: "checkLog",
      target: failCheck.url,
    });
  });
});

describe("addCheckToChat", () => {
  it("sends to the worktree's agent by id, so a hidden terminal still gets it", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce("log")
      .mockResolvedValueOnce("/tmp/a.txt");
    // Only `submitTo`: on the PR tab the terminal has no active id.
    const submitTo = vi.fn(async () => true);
    useStore.setState({ sessionMgr: { submitTo } as never, activeTab: "pr" });
    await addCheckToChat(wt, failCheck);
    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining("/tmp/a.txt"),
    );
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("says to start the agent when there's none to send to", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce("log")
      .mockResolvedValueOnce("/tmp/a.txt");
    useStore.setState({
      sessionMgr: { submitTo: vi.fn(async () => false) } as never,
    });
    await addCheckToChat(wt, failCheck);
    expect(useStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "info", title: "Start the agent first" }),
    ]);
  });

  it("fetches the failing log, attaches it as a file, and pastes a prompt referencing it", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce("line1\nline2")
      .mockResolvedValueOnce("/tmp/corral-attach-1.txt");
    const submitTo = vi.fn(async () => true);
    useStore.setState({
      sessionMgr: { submitTo } as never,
      activeTab: "pr",
    });
    await addCheckToChat(wt, failCheck);
    expect(invoke).toHaveBeenCalledWith("check_log", {
      project: "corral",
      feature: "hulling",
      checkUrl: failCheck.url,
    });
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: "line1\nline2",
    });
    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining('Check "test" failed on this branch'),
    );
    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining("/tmp/corral-attach-1.txt"),
    );
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("falls back to pasting the log inline if the attachment write fails", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce("line1\nline2")
      .mockRejectedValueOnce(new Error("disk full"));
    const submitTo = vi.fn(async () => true);
    useStore.setState({
      sessionMgr: { submitTo } as never,
      activeTab: "pr",
    });
    await addCheckToChat(wt, failCheck);
    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining("line1\nline2"),
    );
    expect(useStore.getState().activeTab).toBe("agent");
  });
});

describe("addCommentsToChat", () => {
  it("does nothing for an empty list", async () => {
    const submitTo = vi.fn(async () => true);
    useStore.setState({
      sessionMgr: { submitTo } as never,
      activeTab: "pr",
    });
    await addCommentsToChat(wt, []);
    expect(submitTo).not.toHaveBeenCalled();
    expect(useStore.getState().activeTab).toBe("pr");
  });

  it("pastes a single comment with an instruction prefix", async () => {
    const submitTo = vi.fn(async () => true);
    useStore.setState({
      sessionMgr: { submitTo } as never,
      activeTab: "pr",
    });
    const comment: PrComment = {
      id: "https://x/c1",
      author: "github-actions",
      body: "CI note",
      created_at: "2026-07-15T00:00:00Z",
      url: "https://x/c1",
      review_state: "",
    };
    await addCommentsToChat(wt, [comment]);
    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining("PR comment from github-actions"),
    );
    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining("CI note"),
    );
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("concatenates multiple comments into one paste", async () => {
    const submitTo = vi.fn(async () => true);
    useStore.setState({ sessionMgr: { submitTo } as never });
    const comments: PrComment[] = [
      {
        id: "https://x/1",
        author: "alice",
        body: "first",
        created_at: "2026-07-15T00:00:00Z",
        url: "https://x/1",
        review_state: "",
      },
      {
        id: "https://x/2",
        author: "bob",
        body: "second",
        created_at: "2026-07-15T00:01:00Z",
        url: "https://x/2",
        review_state: "",
      },
    ];
    await addCommentsToChat(wt, comments);
    expect(submitTo).toHaveBeenCalledTimes(1);
    const [, text] = submitTo.mock.calls[0] as unknown as [string, string];
    expect(text).toContain("alice");
    expect(text).toContain("first");
    expect(text).toContain("bob");
    expect(text).toContain("second");
  });

  it("includes each thread comment's location when sending findings", async () => {
    const submitTo = vi.fn(async () => true);
    useStore.setState({ sessionMgr: { submitTo } as never });
    await addCommentsToChat(wt, [
      {
        id: "PRRC_1",
        author: "cursor",
        body: "Check signup routing",
        created_at: "2026-07-15T00:00:00Z",
        url: "https://x/inline",
        review_state: "",
        location: {
          path: "src/auth.ts",
          line: 311,
          base_side: true,
          outdated: true,
        },
      },
    ]);
    expect(submitTo).toHaveBeenCalledTimes(1);
    const [, text] = submitTo.mock.calls[0] as unknown as [string, string];
    expect(text).toContain(
      "src/auth.ts:311 (outdated base diff)\nGitHub comment: https://x/inline\n\nCheck signup routing",
    );
  });
});
