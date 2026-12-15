import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type { Worktree } from "../types";
import * as data from "./data";
import * as toasts from "./toasts";
import {
  askAgentToPreparePullRequest,
  createWorktree,
  fetchPrStatus,
  focusFirstProjectCreate,
  mergeWorktree,
  openDeleteDialog,
  openRenameDialog,
  rebaseWorktree,
  toggleGroup,
} from "./worktrees";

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

const session = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  id: "corral/hulling",
  project: "corral",
  feature: "hulling",
  running: true,
  exit_code: null,
  killed: false,
  waiting: true,
  last_summary: null,
  ...overrides,
});

/** `AppState.github` for `project` — one answer plus the project it is about. */
function ghSlot(
  state: "ready" | "unauthenticated" | "missing",
  project = "corral",
) {
  return {
    project,
    cap: {
      state,
      path: "/usr/bin/gh",
      version: "2.105.0",
      detail: state === "ready" ? "Signed in." : "Not signed in.",
      account: null,
    },
  };
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(data.loadAll).mockReset().mockResolvedValue(undefined);
});

describe("askAgentToPreparePullRequest", () => {
  function setRunningAgent(
    submitTo = vi.fn(async (_id: string, _prompt: string) => true),
  ) {
    useStore.setState({
      selectedId: "corral/hulling",
      sessions: new Map([["corral/hulling", session()]]),
      sessionMgr: { submitTo } as never,
    });
    return submitTo;
  }

  it("refuses to prepare a PR when gh is missing, and says where to fix it", async () => {
    const submitTo = setRunningAgent();
    useStore.setState({
      github: ghSlot("missing"),
    });

    await askAgentToPreparePullRequest(wt);

    // Handing this to the agent would fail at its last step, inside the
    // terminal — the user watching a push succeed and then an opaque auth
    // error (DEV-69).
    expect(submitTo).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith(
      "save_text_attachment",
      expect.anything(),
    );
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false);
    // Settings opens from the toast's action, not over the toast.
    expect(useStore.getState().settingsOpen).toBe(false);
    const [toast] = useStore.getState().toasts;
    expect(toast).toMatchObject({ kind: "error", subject: "corral/hulling" });
    toast.action?.run();
    expect(useStore.getState().settingsOpen).toBe(true);
    expect(useStore.getState().settingsSection).toBe("github");
  });

  it("still prepares a PR when gh is usable, or not yet probed", async () => {
    // An unprobed machine must not be treated as broken: the user may be
    // signing in while the agent works. (A repo with a ready gh and no
    // GitHub remote is the same arm — nothing here blocks a usable gh.)
    for (const github of [null, ghSlot("ready")]) {
      useStore.setState(useStore.getInitialState());
      const submitTo = setRunningAgent();
      useStore.setState({ github });
      vi.mocked(invoke).mockResolvedValueOnce("/tmp/pr-instructions.md");

      await askAgentToPreparePullRequest(wt);

      expect(submitTo).toHaveBeenCalled();
      expect(useStore.getState().settingsOpen).toBe(false);
    }
  });

  it("sends an attachment-backed prompt to the intended session", async () => {
    const submitTo = setRunningAgent();
    vi.mocked(invoke).mockResolvedValueOnce("/tmp/pr-instructions.md");

    await askAgentToPreparePullRequest(wt);

    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining('/tmp/pr-instructions.md"'),
    );
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: expect.stringContaining("Fetch `origin`"),
    });
  });

  it("sends push-only instructions for an update, without asking for a new PR", async () => {
    // DEV-73: "Push updates" used to send the same "create or update" prompt
    // as "Open PR", so the agent went off to open another PR. The kind is the
    // caller's decision now, and an update must never ask to create one.
    const submitTo = setRunningAgent();
    vi.mocked(invoke).mockResolvedValueOnce("/tmp/pr-instructions.md");

    await askAgentToPreparePullRequest(wt, "update");

    expect(useStore.getState().preparingPr.get("corral/hulling")?.kind).toBe(
      "update",
    );
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: expect.stringContaining("Push updates to the pull request"),
    });
    const attachment = vi
      .mocked(invoke)
      .mock.calls.find((call) => call[0] === "save_text_attachment")?.[1] as {
      text: string;
    };
    expect(attachment.text).not.toContain("Create the GitHub pull request");
    const prompt = submitTo.mock.calls[0]?.[1] as unknown as string;
    expect(prompt).toContain("do not open a new PR");
  });

  it("sends create instructions for a create, and defaults to create", async () => {
    for (const kind of [undefined, "create"] as const) {
      useStore.setState(useStore.getInitialState());
      setRunningAgent();
      vi.mocked(invoke).mockResolvedValueOnce("/tmp/pr-instructions.md");

      await askAgentToPreparePullRequest(wt, kind);

      expect(useStore.getState().preparingPr.get("corral/hulling")?.kind).toBe(
        "create",
      );
      const attachment = vi
        .mocked(invoke)
        .mock.calls.find((call) => call[0] === "save_text_attachment")?.[1] as {
        text: string;
      };
      expect(attachment.text).toContain("Create the GitHub pull request");
    }
  });

  it("does not redirect the prompt if selection changes while saving the attachment", async () => {
    let resolveAttachment: (path: string) => void = () => {};
    const submitTo = setRunningAgent();
    vi.mocked(invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAttachment = resolve as (path: string) => void;
        }),
    );

    const request = askAgentToPreparePullRequest(wt);
    useStore.setState({ selectedId: "corral/milking" });
    resolveAttachment("/tmp/pr-instructions.md");
    await request;

    expect(submitTo).not.toHaveBeenCalled();
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false);
  });

  it("ignores repeated requests while preparation is active", async () => {
    setRunningAgent();
    let resolveAttachment: (path: string) => void = () => {};
    vi.mocked(invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAttachment = resolve as (path: string) => void;
        }),
    );

    const first = askAgentToPreparePullRequest(wt);
    const second = askAgentToPreparePullRequest(wt);
    expect(invoke).toHaveBeenCalledTimes(1);
    resolveAttachment("/tmp/pr-instructions.md");
    await Promise.all([first, second]);
  });

  it("does not queue PR preparation behind an agent's current task", async () => {
    useStore.setState({
      selectedId: "corral/hulling",
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
      sessionMgr: { submitTo: vi.fn(async () => true) } as never,
    });

    await askAgentToPreparePullRequest(wt);

    expect(invoke).not.toHaveBeenCalled();
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false);
  });

  it("clears preparation when the intended terminal is unavailable", async () => {
    setRunningAgent(vi.fn(async () => false));
    vi.mocked(invoke).mockResolvedValueOnce("/tmp/pr-instructions.md");

    await askAgentToPreparePullRequest(wt);

    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false);
  });

  it("does not let an old failed submission clear a newer request", async () => {
    let resolveFirst: (sent: boolean) => void = () => {};
    const submitTo = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(true);
    setRunningAgent(submitTo);
    vi.mocked(invoke).mockResolvedValue("/tmp/pr-instructions.md");

    const first = askAgentToPreparePullRequest(wt);
    await vi.waitFor(() => expect(submitTo).toHaveBeenCalledTimes(1));
    useStore.setState({ preparingPr: new Map() });
    const second = askAgentToPreparePullRequest(wt);
    await vi.waitFor(() => expect(submitTo).toHaveBeenCalledTimes(2));

    resolveFirst(false);
    await Promise.all([first, second]);
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(true);
  });
});

describe("createWorktree", () => {
  it("creates the worktree, selects it, and reloads", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(wt);
    const result = await createWorktree("corral");
    expect(invoke).toHaveBeenCalledWith("create_worktree", {
      project: "corral",
      feature: null,
    });
    expect(useStore.getState().selectedId).toBe("corral/hulling");
    expect(data.loadAll).toHaveBeenCalled();
    expect(result).toBe(wt);
  });

  it("resets activeTab and fileTab left over from the previously selected worktree", async () => {
    useStore.setState({
      selectedId: "corral/other",
      activeTab: "pr",
      fileTab: { path: "some/file.ts" },
    });
    vi.mocked(invoke).mockResolvedValueOnce(wt);

    await createWorktree("corral");

    expect(useStore.getState().activeTab).toBe("agent");
    expect(useStore.getState().fileTab).toBeNull();
  });
});

describe("focusFirstProjectCreate", () => {
  it("targets the first project in sidebar order", () => {
    useStore.setState({
      projects: ["zeta", "corral"],
      settings: {
        ...useStore.getState().settings,
        project_order: ["corral", "zeta"],
      },
    });
    focusFirstProjectCreate();
    expect(useStore.getState().worktreeNudgeTarget).toBe("corral");
  });

  it("expands the sidebar if collapsed", () => {
    useStore.setState({
      projects: ["corral"],
      settings: { ...useStore.getState().settings, sidebar_collapsed: true },
    });
    focusFirstProjectCreate();
    expect(useStore.getState().settings.sidebar_collapsed).toBe(false);
  });

  it("does nothing when there are no projects", () => {
    useStore.setState({ projects: [] });
    focusFirstProjectCreate();
    expect(useStore.getState().worktreeNudgeTarget).toBeNull();
  });
});

describe("openDeleteDialog", () => {
  // A running agent is no obstacle: the backend stops it as part of the
  // removal, and the confirm dialog now says so, so there's no reason to make
  // the user stop it by hand first. (The kill itself is pinned by
  // `kill_session_best_effort_*` in `commands/session.rs`; that `remove_worktree`
  // calls it *before* removing is only a reading of `commands/worktrees.rs`,
  // which has no test. This test only pins that the UI no longer refuses.)
  it("opens even while the agent is still running", () => {
    useStore.setState({ sessions: new Map([["corral/hulling", session()]]) });
    openDeleteDialog(wt);
    expect(useStore.getState().deleteTarget).toBe(wt);
    expect(useStore.getState().toasts).toEqual([]);
  });

  it("opens on the row's own status, without re-reading the worktree list", () => {
    // A `loadAll()` here was a full `git status` scan on every click, and it
    // made the dialog feel dead when a removal was holding the lifecycle lock.
    useStore.setState({ worktrees: [wt] });
    openDeleteDialog(wt);
    expect(data.loadAll).not.toHaveBeenCalled();
    expect(useStore.getState().deleteTarget).toBe(wt);
  });
});

describe("openRenameDialog", () => {
  it("sets renameTarget", () => {
    openRenameDialog(wt);
    expect(useStore.getState().renameTarget).toBe(wt);
  });
});

describe("toggleGroup", () => {
  it("adds then removes a project from collapsedGroups, persisting each time", () => {
    toggleGroup("corral");
    expect(useStore.getState().collapsedGroups.has("corral")).toBe(true);
    expect(useStore.getState().settings.collapsed_groups).toEqual(["corral"]);
    toggleGroup("corral");
    expect(useStore.getState().collapsedGroups.has("corral")).toBe(false);
    expect(useStore.getState().settings.collapsed_groups).toEqual([]);
  });
});

describe("mergeWorktree", () => {
  it("merges, shows a success toast, marks justMerged, and reloads on success", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      outcome: "merged",
      pushed: true,
    });
    await mergeWorktree(wt);
    expect(invoke).toHaveBeenCalledWith("merge_worktree", {
      project: "corral",
      feature: "hulling",
    });
    const toasts = useStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe("success");
    expect(toasts[0].title).toContain("pushed");
    expect(useStore.getState().justMergedIds.has("corral/hulling")).toBe(true);
    expect(data.loadAll).toHaveBeenCalled();
  });

  it("shows a success toast without 'pushed' when not pushed", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      outcome: "merged",
      pushed: false,
    });
    await mergeWorktree(wt);
    const toasts = useStore.getState().toasts;
    expect(toasts[0].title).not.toContain("pushed");
  });

  it("surfaces a conflict as an error toast and still reloads", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ outcome: "conflict" });
    await mergeWorktree(wt);
    expect(useStore.getState().toasts).toEqual([
      expect.objectContaining({
        kind: "error",
        title: "Two of them hit the same ground",
      }),
    ]);
    expect(data.loadAll).toHaveBeenCalled();
  });

  it("surfaces not_on_base_branch with both branch names in the message", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      outcome: "not_on_base_branch",
      current: "wip",
      base: "main",
    });
    await mergeWorktree(wt);
    const [toast] = useStore.getState().toasts;
    expect(toast.title).toContain("wip");
    expect(toast.detail).toContain("main");
  });

  it("shows an error toast and still reloads when invoke rejects", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("network error"));
    await mergeWorktree(wt);
    expect(useStore.getState().toasts[0].output).toBe("network error");
    expect(data.loadAll).toHaveBeenCalled();
  });

  it("guards against double-clicking via mergingIds", async () => {
    let resolveInvoke: (v: unknown) => void = () => {};
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInvoke = resolve;
      }),
    );
    const promise = mergeWorktree(wt);
    expect(useStore.getState().mergingIds.has("corral/hulling")).toBe(true);
    resolveInvoke({ outcome: "merged", pushed: false });
    await promise;
    expect(useStore.getState().mergingIds.has("corral/hulling")).toBe(false);
  });

  it("ignores a re-entrant call while one is already in flight", async () => {
    let resolveInvoke: (v: unknown) => void = () => {};
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInvoke = resolve;
      }),
    );
    const first = mergeWorktree(wt);
    const second = mergeWorktree(wt);
    expect(invoke).toHaveBeenCalledTimes(1);
    resolveInvoke({ outcome: "merged", pushed: false });
    await Promise.all([first, second]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("rebaseWorktree", () => {
  it("rebases, shows a success toast, and reloads on success", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ outcome: "rebased" });
    await rebaseWorktree(wt);
    expect(invoke).toHaveBeenCalledWith("rebase_worktree", {
      project: "corral",
      feature: "hulling",
    });
    const toasts = useStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0].kind).toBe("success");
    expect(toasts[0].title).toContain("Rebased");
    expect(data.loadAll).toHaveBeenCalled();
  });

  it("surfaces a conflict as an error toast and still reloads", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ outcome: "conflict" });
    await rebaseWorktree(wt);
    expect(useStore.getState().toasts).toEqual([
      expect.objectContaining({
        kind: "error",
        title: "Rebase hit a conflict",
      }),
    ]);
    expect(data.loadAll).toHaveBeenCalled();
  });

  it("surfaces dirty as an error toast", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ outcome: "dirty" });
    await rebaseWorktree(wt);
    expect(useStore.getState().toasts).toEqual([
      expect.objectContaining({ kind: "info", title: "Commit or stash first" }),
    ]);
  });

  it("surfaces no_base_branch as an error toast", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ outcome: "no_base_branch" });
    await rebaseWorktree(wt);
    expect(useStore.getState().toasts).toEqual([
      expect.objectContaining({ title: "No base branch to rebase onto" }),
    ]);
  });

  it("shows an error toast and still reloads when invoke rejects", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("network error"));
    await rebaseWorktree(wt);
    expect(useStore.getState().toasts[0].output).toBe("network error");
    expect(data.loadAll).toHaveBeenCalled();
  });

  it("guards against double-clicking via rebasingIds", async () => {
    let resolveInvoke: (v: unknown) => void = () => {};
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInvoke = resolve;
      }),
    );
    const promise = rebaseWorktree(wt);
    expect(useStore.getState().rebasingIds.has("corral/hulling")).toBe(true);
    resolveInvoke({ outcome: "rebased" });
    await promise;
    expect(useStore.getState().rebasingIds.has("corral/hulling")).toBe(false);
  });

  it("ignores a re-entrant call while one is already in flight", async () => {
    let resolveInvoke: (v: unknown) => void = () => {};
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveInvoke = resolve;
      }),
    );
    const first = rebaseWorktree(wt);
    const second = rebaseWorktree(wt);
    expect(invoke).toHaveBeenCalledTimes(1);
    resolveInvoke({ outcome: "rebased" });
    await Promise.all([first, second]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("fetchPrStatus", () => {
  beforeEach(() => {
    // The live fetch only records a result for a worktree that still exists.
    useStore.setState({ worktrees: [wt] });
  });

  it("stores the fetched PR keyed by wtId", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      info: {
        number: 7,
        url: "https://github.com/x/y/pull/7",
        state: "open",
        is_draft: false,
        version: null,
        review_decision: "",
      },
      details: {
        number: 7,
        title: "t",
        body: "",
        author: "octocat",
        head_sha: "sha-1",
        review_decision: "",
        comments: [],
        reviews: [],
      },
    });
    fetchPrStatus(wt);
    await vi.waitFor(() =>
      expect(useStore.getState().prByWtId.get("corral/hulling")).toEqual({
        read: {
          info: {
            number: 7,
            url: "https://github.com/x/y/pull/7",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
          details: {
            number: 7,
            title: "t",
            body: "",
            author: "octocat",
            head_sha: "sha-1",
            review_decision: "",
            comments: [],
            reviews: [],
          },
        },
        // A status-only sync doesn't claim the version's details, so it
        // leaves no mark for a later sync to reuse.
        pendingFor: undefined,
      }),
    );
  });

  it("issues exactly one PR read — status callers never pay for a second `gh` call", async () => {
    // Selection and session events call this on every worktree switch. The
    // status and the details come from one `gh pr view` now (DEV-80), so a
    // switch costs one subprocess, and there is no second call whose answer
    // could contradict the first.
    vi.mocked(invoke).mockResolvedValue({
      info: {
        number: 7,
        url: "https://github.com/x/y/pull/7",
        state: "open",
        is_draft: false,
        version: null,
        review_decision: "",
      },
      details: {
        number: 7,
        title: "Add feature",
        body: "",
        author: "octocat",
        head_sha: "sha-1",
        review_decision: "",
        comments: [],
        reviews: [],
      },
    });
    useStore.setState({ prByWtId: new Map() });
    await fetchPrStatus(wt);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("pr_read", {
      project: "corral",
      feature: "hulling",
      details: false,
    });
  });

  it("keeps details it already had when only the status was asked for", async () => {
    const cached = {
      number: 7,
      title: "Add feature",
      body: "",
      author: "octocat",
      head_sha: "sha-1",
      review_decision: "",
      comments: [],
      reviews: [],
    };
    const openInfo = {
      number: 7,
      url: "https://github.com/x/y/pull/7",
      state: "open" as const,
      is_draft: false,
      // The commit the cached details were read for: a status refresh that
      // still names it keeps them.
      version: "sha-1",
      review_decision: "",
    };
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: { info: openInfo, details: cached },
            pendingFor: "7:open:ready",
          },
        ],
      ]),
    });
    vi.mocked(invoke).mockResolvedValueOnce({
      info: { ...openInfo, state: "open" },
      details: { ...cached, title: "not stored" },
    });
    await fetchPrStatus(wt);
    // Same version, so the details on record stay — a status refresh costs no
    // surface the title it was already showing.
    expect(useStore.getState().prByWtId.get("corral/hulling")).toMatchObject({
      read: { info: { state: "open" }, details: cached },
      pendingFor: "7:open:ready",
    });
  });

  it("stores null when no PR exists yet", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    fetchPrStatus(wt);
    await vi.waitFor(() =>
      expect(
        useStore.getState().prByWtId.get("corral/hulling")?.read,
      ).toBeNull(),
    );
  });

  it("drops a result for a worktree removed while the fetch was in flight", async () => {
    // `removeWorktree` sweeps `prByWtId` so a reused project/feature
    // starts clean; a fetch that resolves afterwards must not put the entry
    // back (and the backend's `pr_status` can take seconds on a slow `gh`).
    let resolveFetch: (info: unknown) => void = () => {};
    vi.mocked(invoke).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }),
    );
    const pending = fetchPrStatus(wt);
    useStore.setState({ worktrees: [] });
    resolveFetch({
      number: 7,
      url: "https://github.com/x/y/pull/7",
      state: "merged",
      is_draft: false,
      version: null,
      review_decision: "",
    });
    await pending;
    expect(useStore.getState().prByWtId.has("corral/hulling")).toBe(false);
  });

  it("does not show an error toast when the fetch fails — this runs automatically, not from a user action", async () => {
    const showErrorSpy = vi.spyOn(toasts, "showError");
    vi.mocked(invoke).mockRejectedValueOnce(new Error("network error"));
    fetchPrStatus(wt);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    // Flush the rejected promise's microtask queue before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(showErrorSpy).not.toHaveBeenCalled();
  });
});
