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
  fetchPrChecks,
  fetchPrDetails,
  mergePr,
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

describe("mergePr", () => {
  it("guards against a double-invoke while already merging", async () => {
    useStore.setState({ mergingPrIds: new Set(["corral/hulling"]) });
    await mergePr(wt);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("calls merge_pr, reloads on success, and clears the in-flight guard", async () => {
    const merged: MergePrResult = { outcome: "merged" };
    vi.mocked(invoke).mockResolvedValueOnce(merged);
    // The forced post-merge sync answers "no PR" — all this test cares about
    // is the merge call itself.
    vi.mocked(invoke).mockResolvedValue(null);
    await mergePr(wt);
    expect(invoke).toHaveBeenCalledWith("merge_pr", {
      project: "corral",
      feature: "hulling",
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
    await mergePr(wt);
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
    await expect(mergePr(wt)).resolves.toBeUndefined();
    expect(useStore.getState().mergingPrIds.has("corral/hulling")).toBe(false);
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

  it("includes inline findings and their locations when sending reviews", async () => {
    const submitTo = vi.fn(async () => true);
    useStore.setState({ sessionMgr: { submitTo } as never });
    await addCommentsToChat(wt, [
      {
        id: "review:1",
        author: "cursor",
        body: "Found one issue",
        created_at: "2026-07-15T00:00:00Z",
        url: "https://x/review",
        review_state: "COMMENTED",
        inline_comments: [
          {
            id: "https://x/inline",
            author: "cursor[bot]",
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
        ],
      },
    ]);
    expect(submitTo).toHaveBeenCalledTimes(1);
    const [, text] = submitTo.mock.calls[0] as unknown as [string, string];
    expect(text).toContain("Found one issue");
    expect(text).toContain(
      "src/auth.ts:311 (outdated base diff)\nGitHub comment: https://x/inline\n\nCheck signup routing",
    );
  });
});
