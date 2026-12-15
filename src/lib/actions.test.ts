import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type { PrInfo, Worktree } from "../types";
import {
  clearSelection,
  moveWorktreeState,
  removeWorktree,
  selectWorktree,
} from "./actions";
import * as data from "./data";

const bytes = (...values: number[]) => Uint8Array.from(values);

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./data", () => ({
  loadAll: vi.fn(),
}));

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

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue({ base: null, files: [] });
  vi.mocked(data.loadAll).mockReset().mockResolvedValue(undefined);
});

describe("selectWorktree", () => {
  it("selects the worktree, clears its unread flag, and loads its changes", async () => {
    useStore.setState({
      worktrees: [wt],
      unreadOutput: new Set(["corral/hulling"]),
    });
    selectWorktree("corral/hulling");
    expect(useStore.getState().selectedId).toBe("corral/hulling");
    expect(useStore.getState().unreadOutput.has("corral/hulling")).toBe(false);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("branch_changes", {
        project: "corral",
        feature: "hulling",
      }),
    );
  });

  it("closes an open diff tab, falling back to the agent tab", () => {
    useStore.setState({
      worktrees: [wt],
      fileTab: { path: "src/main.rs" },
      activeTab: "file",
    });
    selectWorktree("corral/hulling");
    expect(useStore.getState().fileTab).toBeNull();
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("keeps open tabs when re-selecting the already-selected worktree", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/main.rs" },
      activeTab: "file",
      changesPanelTab: "files",
    });
    selectWorktree("corral/hulling");
    expect(useStore.getState().fileTab).toEqual({ path: "src/main.rs" });
    expect(useStore.getState().activeTab).toBe("file");
    expect(useStore.getState().changesPanelTab).toBe("files");
  });

  it("closes an open pr tab when the newly selected worktree has no cached PR, falling back to the agent tab", () => {
    useStore.setState({
      worktrees: [wt],
      activeTab: "pr",
      prByWtId: new Map(),
    });
    selectWorktree("corral/hulling");
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("always focuses the agent tab on selection, even when the newly selected worktree has a cached PR", () => {
    const prInfo: PrInfo = {
      number: 42,
      url: "https://github.com/owner/repo/pull/42",
      state: "open",
      is_draft: false,
      version: null,
      review_decision: "",
    };
    useStore.setState({
      worktrees: [wt],
      activeTab: "pr",
      prByWtId: new Map([["corral/hulling", { read: statusOnlyRead(prInfo) }]]),
    });
    selectWorktree("corral/hulling");
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("resets the Files panel back to Changes when switching worktrees", () => {
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      worktrees: [wt, other],
      changesPanelTab: "files",
    });
    selectWorktree("corral/churning");
    expect(useStore.getState().changesPanelTab).toBe("changes");
  });

  it("clears the previous worktree's changes when switching", () => {
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      worktrees: [wt, other],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    selectWorktree("corral/churning");
    expect(useStore.getState().changes).toBeNull();
  });

  it("acknowledges a waiting session's attention cue when selected", () => {
    const session: SessionInfo = {
      id: "corral/hulling",
      project: "corral",
      feature: "hulling",
      running: true,
      exit_code: null,
      killed: false,
      waiting: true,
      last_summary: null,
    };
    useStore.setState({
      worktrees: [wt],
      sessions: new Map([["corral/hulling", session]]),
    });
    selectWorktree("corral/hulling");
    expect(useStore.getState().acknowledgedWaiting.has("corral/hulling")).toBe(
      true,
    );
  });
});

describe("selectWorktree PR status wiring", () => {
  it("fetches PR status only for a worktree with a remote", () => {
    const withRemote: Worktree = {
      project: "corral",
      feature: "hulling",
      slug: "hulling",
      branch: "feat/hulling",
      path: "/path",
      has_resumable_session: false,
      note: "",
      status: {
        branch: "feat/hulling",
        ahead: 0,
        behind: 0,
        staged: 0,
        modified: 0,
        untracked: 0,
        added: 0,
        removed: 0,
        conflicts: 0,
        commits_ahead_of_base: 1,
        merged_into_base: false,
        conflicts_with_base: false,
        has_remote: true,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    useStore.setState({ worktrees: [withRemote] });
    selectWorktree("corral/hulling");
    expect(invoke).toHaveBeenCalledWith("pr_read", {
      project: "corral",
      feature: "hulling",
      // A status caller asks `gh` for the shorter field list, not just for a
      // record that drops the details.
      details: false,
    });
  });

  it("does not fetch PR status for a worktree without a remote", () => {
    const noRemote: Worktree = {
      project: "corral",
      feature: "hulling",
      slug: "hulling",
      branch: "feat/hulling",
      path: "/path",
      has_resumable_session: false,
      note: "",
      status: null,
    };
    useStore.setState({ worktrees: [noRemote] });
    selectWorktree("corral/hulling");
    expect(invoke).not.toHaveBeenCalledWith("pr_read", expect.anything());
  });
});

describe("clearSelection", () => {
  it("resets selection, diff tab, and active tab", () => {
    useStore.setState({
      selectedId: "corral/hulling",
      fileTab: { path: "src/main.rs" },
      activeTab: "file",
    });
    clearSelection();
    expect(useStore.getState()).toMatchObject({
      selectedId: null,
      fileTab: null,
      activeTab: "agent",
    });
  });

  it("resets the Files panel back to Changes", () => {
    useStore.setState({ changesPanelTab: "files" });
    clearSelection();
    expect(useStore.getState().changesPanelTab).toBe("changes");
  });
});

describe("removeWorktree", () => {
  it("closes the delete dialog and starts the row exit before the backend answers", () => {
    // Never resolves: the backend is still deleting.
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(() => {}));
    useStore.setState({ deleteTarget: wt, worktrees: [wt] });
    // Deliberately not awaited — it can't settle until the invoke does.
    void removeWorktree(wt, true);
    expect(useStore.getState().deleteTarget).toBeNull();
    expect(useStore.getState().removingIds.has("corral/hulling")).toBe(true);
    expect(useStore.getState().worktrees).toEqual([wt]);
  });

  it("drops the row locally as soon as the backend has confirmed the removal", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt, other],
      selectedId: "corral/churning",
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(0);
      // Collapsed, but still mounted — the animation owns the removal window.
      expect(useStore.getState().removingIds.has("corral/hulling")).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      await promise;
      // The other worktree is untouched; only the removed row is gone.
      expect(useStore.getState().worktrees).toEqual([other]);
      expect(useStore.getState().toasts).toContainEqual(
        expect.objectContaining({
          kind: "success",
          title: "Cleared out hulling",
        }),
      );
      // No reload: the only backend call is the removal itself.
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("unpins a removed worktree, but not one whose removal failed", async () => {
    const pinned = (ids: string[]) =>
      useStore.setState({
        settings: { ...useStore.getState().settings, pinned_worktrees: ids },
      });
    vi.useFakeTimers();
    try {
      pinned(["other/x", "corral/hulling"]);
      vi.mocked(invoke).mockResolvedValueOnce(undefined);
      useStore.setState({ worktrees: [wt] });
      const ok = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(200);
      await ok;
      expect(useStore.getState().settings.pinned_worktrees).toEqual([
        "other/x",
      ]);

      pinned(["corral/hulling"]);
      vi.mocked(invoke).mockRejectedValueOnce(new Error("locked"));
      useStore.setState({ worktrees: [wt], removingIds: new Set() });
      const failed = removeWorktree(wt, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(200);
      await failed;
      expect(useStore.getState().settings.pinned_worktrees).toEqual([
        "corral/hulling",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when git kept the branch it was asked to delete", async () => {
    vi.mocked(invoke).mockResolvedValueOnce("feat/hulling");
    useStore.setState({ worktrees: [wt] });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(200);
      await promise;
      expect(useStore.getState().toasts).toEqual([
        expect.objectContaining({
          kind: "warning",
          title: "Cleared out hulling",
          detail: "Git kept the branch feat/hulling.",
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a second call for a row that is already being removed", async () => {
    // Both calls would otherwise plan the same worktree on the backend; the
    // second's `prepare_removal` fails with "not found" and its row would be
    // resurrected over the first one's success.
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
    useStore.setState({ deleteTarget: wt, worktrees: [wt] });
    void removeWorktree(wt, true);
    void removeWorktree(wt, true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("drops the row without waiting for a slow backend", async () => {
    // The deletion is background cleanup: a row confirmed while another
    // removal is queued must still leave the sidebar on its own timer.
    let resolveInvoke: () => void = () => {};
    vi.mocked(invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInvoke = () => resolve(undefined);
        }),
    );
    useStore.setState({ deleteTarget: wt, worktrees: [wt] });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(200);
      // Backend still working, but the row is gone.
      expect(useStore.getState().worktrees).toEqual([]);
      expect(useStore.getState().removingIds.has("corral/hulling")).toBe(false);
      resolveInvoke();
      await vi.advanceTimersByTimeAsync(0);
      await promise;
      expect(useStore.getState().worktrees).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the removed worktree's session state", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      sessions: new Map([
        [
          "corral/hulling",
          {
            id: "corral/hulling",
            project: "corral",
            feature: "hulling",
            running: false,
            exit_code: 0,
            killed: false,
            waiting: false,
            last_summary: null,
          },
        ],
      ]),
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(200);
      await promise;
      expect(useStore.getState().sessions.has("corral/hulling")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears PR preparation when removing a worktree", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      preparingPr: new Map([["corral/hulling", { token: 1, kind: "create" }]]),
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(200);
      await promise;
      expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears cached PR info and checks for the removed worktree", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const prInfo: PrInfo = {
      number: 42,
      url: "https://github.com/owner/repo/pull/42",
      state: "open",
      is_draft: false,
      version: null,
      review_decision: "",
    };
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      prByWtId: new Map([["corral/hulling", { read: statusOnlyRead(prInfo) }]]),
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(200);
      await promise;
      expect(useStore.getState().prByWtId.has("corral/hulling")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweeps every other id-keyed cache, so a reused project/feature starts clean", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const state = (running: boolean) => ({
      output: bytes(),
      running,
      exit_code: null,
    });
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      checksByWtId: new Map([["corral/hulling", []]]),
      provisioning: new Map([["corral/hulling", state(false)]]),
      run: new Map([["corral/hulling", state(true)]]),
      rebasingIds: new Set(["corral/hulling"]),
      startingIds: new Set(["corral/hulling"]),
      mergingPrIds: new Set(["corral/hulling"]),
      markingPrReadyIds: new Set(["corral/hulling"]),
      notifiedWaiting: new Set(["corral/hulling"]),
      acknowledgedWaiting: new Set(["corral/hulling"]),
      fileTree: new Map([
        ["corral/hulling:", []],
        ["corral/hulling:src", []],
        ["corral/other:", []],
      ]),
      expandedDirs: new Set(["corral/hulling:", "corral/other:"]),
      closedChangeDirs: new Map([
        ["corral/hulling", new Set(["pushed:src"])],
        ["corral/other", new Set(["pushed:docs"])],
      ]),
      paneErrors: new Map([
        ["corral/hulling", { run: { kind: "error", title: "x" } }],
        ["corral/other", { run: { kind: "error", title: "y" } }],
      ]),
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      await vi.advanceTimersByTimeAsync(200);
      await promise;
      const after = useStore.getState();
      expect(after.checksByWtId.has("corral/hulling")).toBe(false);
      expect(after.provisioning.has("corral/hulling")).toBe(false);
      expect(after.run.has("corral/hulling")).toBe(false);
      expect(after.rebasingIds.has("corral/hulling")).toBe(false);
      expect(after.startingIds.has("corral/hulling")).toBe(false);
      expect(after.mergingPrIds.has("corral/hulling")).toBe(false);
      expect(after.markingPrReadyIds.has("corral/hulling")).toBe(false);
      expect(after.notifiedWaiting.has("corral/hulling")).toBe(false);
      expect(after.acknowledgedWaiting.has("corral/hulling")).toBe(false);
      // The Files tree is keyed `<wtId>:<path>`, so it needs a prefix sweep —
      // and the other worktree's entries must survive it.
      expect([...after.fileTree.keys()]).toEqual(["corral/other:"]);
      expect([...after.expandedDirs]).toEqual(["corral/other:"]);
      expect([...after.closedChangeDirs.keys()]).toEqual(["corral/other"]);
      expect([...after.paneErrors.keys()]).toEqual(["corral/other"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves focus to the next worktree before the backend is even asked", () => {
    // Never resolves: the backend hasn't finished (or started) deleting.
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(() => {}));
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      deleteTarget: wt,
      selectedId: "corral/hulling",
      worktrees: [wt, other],
      projects: ["corral"],
      fileTab: { path: "src/main.ts" },
      activeTab: "file",
    });
    void removeWorktree(wt, true);
    // Focused synchronously — the panes must never render a worktree whose
    // files are about to be deleted underneath them.
    expect(useStore.getState().selectedId).toBe("corral/churning");
    // And the doomed worktree's open Diff/File tab is closed with it.
    expect(useStore.getState().fileTab).toBeNull();
    expect(useStore.getState().activeTab).toBe("agent");
    expect(useStore.getState().reselectFlash).toBe(false);
  });

  it("falls back to the homepage when the removed worktree was the only one", () => {
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(() => {}));
    useStore.setState({
      deleteTarget: wt,
      selectedId: "corral/hulling",
      worktrees: [wt],
    });
    void removeWorktree(wt, true);
    expect(useStore.getState().selectedId).toBeNull();
  });

  // Dismissing the dialog is the helper's job, not its caller's, and it must
  // not depend on this call actually owning the removal: a confirm on a row
  // whose removal is already in flight returns early, and leaving
  // `deleteTarget` set there is what made the button look dead.
  it("dismisses the dialog even when the removal is already claimed", () => {
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      removingIds: new Set(["corral/hulling"]),
    });
    void removeWorktree(wt, true);
    expect(useStore.getState().deleteTarget).toBeNull();
    // The first call owns the removal — no second backend request.
    expect(invoke).not.toHaveBeenCalledWith(
      "remove_worktree",
      expect.anything(),
    );
  });

  it("leaves an unrelated selection alone", () => {
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(() => {}));
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      selectedId: "corral/other",
    });
    void removeWorktree(wt, true);
    expect(useStore.getState().selectedId).toBe("corral/other");
    expect(useStore.getState().reselectFlash).toBe(false);
  });

  // The reported repro: delete A, focus moves to B, then delete B while A's
  // removal is *still in flight*. B is a different id, so the already-claimed
  // guard is not what stops it — this pins that the second removal actually
  // reaches the backend and clears the dialog.
  it("removes the next worktree while the previous removal is still in flight", async () => {
    const pending: Array<() => void> = [];
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "remove_worktree") {
        return new Promise<void>((resolve) => pending.push(resolve));
      }
      return Promise.resolve({ base: null, files: [] });
    });
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt, other],
      selectedId: "corral/hulling",
      projects: ["corral"],
    });
    vi.useFakeTimers();
    try {
      void removeWorktree(wt, true);
      // Focus moved to B, and A's backend call has not answered yet.
      expect(useStore.getState().selectedId).toBe("corral/churning");
      expect(pending).toHaveLength(1);

      useStore.setState({ deleteTarget: other });
      void removeWorktree(other, true);
      expect(useStore.getState().deleteTarget).toBeNull();
      expect(
        vi.mocked(invoke).mock.calls.filter(([c]) => c === "remove_worktree"),
      ).toHaveLength(2);
      expect(useStore.getState().removingIds.has("corral/churning")).toBe(true);

      pending.forEach((resolve) => {
        resolve();
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(useStore.getState().worktrees).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects only after the exit animation, puts the row back, and touches nothing else when the backend fails", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("boom"));
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      selectedId: "corral/hulling",
      sessions: new Map([
        [
          "corral/hulling",
          {
            id: "corral/hulling",
            project: "corral",
            feature: "hulling",
            running: false,
            exit_code: 0,
            killed: false,
            waiting: true,
            last_summary: null,
          },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", []]]),
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      const settled = vi.fn();
      void promise.catch(settled);
      // The rejection waits for the row to finish collapsing, so the error
      // toast lands with the row coming back, not before it.
      await vi.advanceTimersByTimeAsync(199);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).rejects.toThrow("boom");
      const after = useStore.getState();
      // The row is back and no longer exiting, so its collapse transition
      // plays in reverse.
      expect(after.worktrees).toEqual([wt]);
      expect(after.removingIds.has("corral/hulling")).toBe(false);
      expect(after.rowResurrection.has("corral/hulling")).toBe(true);
      // Focus came back too — the user never actually left it.
      expect(after.selectedId).toBe("corral/hulling");
      // Its swept state is *not* restored — the backend removed nothing, but
      // the local copies were dropped when the row left the sidebar, so the
      // owning list (`loadAll`) is what repopulates them.
      expect(after.sessions.has("corral/hulling")).toBe(false);
      expect(after.checksByWtId.has("corral/hulling")).toBe(false);
      // No `list_worktrees` here: the row is re-inserted from the object the
      // caller passed, so the sidebar isn't left short.
      // (The other calls are whatever `selectWorktree` asks for: the
      // details-only PR read, `watch_worktree`, `branch_changes`.)
      // for: the details-only PR read, `watch_worktree`, `branch_changes`.)
      expect(
        vi.mocked(invoke).mock.calls.filter(([c]) => c === "list_worktrees"),
      ).toHaveLength(0);
      expect(
        vi.mocked(invoke).mock.calls.filter(([c]) => c === "remove_worktree"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves focus on the user's own choice when a removal fails after they moved on", async () => {
    let rejectInvoke: (err: Error) => void = () => {};
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "remove_worktree") {
        return new Promise((_resolve, reject) => {
          rejectInvoke = (err) => reject(err);
        });
      }
      return Promise.resolve({ base: null, files: [] });
    });
    const other: Worktree = { ...wt, feature: "churning" };
    // A third worktree, so "moved on" means a pick that isn't the one the
    // removal made.
    const third: Worktree = { ...wt, feature: "weeding" };
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt, other, third],
      selectedId: "corral/hulling",
      projects: ["corral"],
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      const settled = promise.then(
        () => null,
        (err) => err as unknown,
      );
      // The removal moved focus to "churning"; the user then deliberately
      // picks "weeding".
      expect(useStore.getState().selectedId).toBe("corral/churning");
      selectWorktree("corral/weeding");
      rejectInvoke(new Error("boom"));
      await vi.advanceTimersByTimeAsync(200);
      expect(String(await settled)).toContain("boom");
      // The row is back, but focus stays where the user put it.
      expect(useStore.getState().rowResurrection.has("corral/hulling")).toBe(
        true,
      );
      expect(useStore.getState().selectedId).toBe("corral/weeding");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns focus to a failed removal's worktree when the user is still where it left them", async () => {
    let rejectInvoke: (err: Error) => void = () => {};
    vi.mocked(invoke).mockImplementation((cmd) => {
      if (cmd === "remove_worktree") {
        return new Promise((_resolve, reject) => {
          rejectInvoke = (err) => reject(err);
        });
      }
      return Promise.resolve({ base: null, files: [] });
    });
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt, other],
      selectedId: "corral/hulling",
      projects: ["corral"],
    });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      const settled = promise.then(
        () => null,
        (err) => err as unknown,
      );
      // Removal moved focus to the only other worktree; nobody touches it.
      expect(useStore.getState().selectedId).toBe("corral/churning");
      rejectInvoke(new Error("boom"));
      await vi.advanceTimersByTimeAsync(200);
      await settled;
      // The worktree is still there, so the user goes back to it.
      expect(useStore.getState().rowResurrection.has("corral/hulling")).toBe(
        true,
      );
      expect(useStore.getState().selectedId).toBe("corral/hulling");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never moves focus onto a worktree that is itself being removed", () => {
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      deleteTarget: wt,
      selectedId: "corral/hulling",
      worktrees: [wt, other],
      projects: ["corral"],
      // "churning" is already on its way out.
      removingIds: new Set(["corral/churning"]),
    });
    void removeWorktree(wt, true);
    // Nothing left to show, so the homepage.
    expect(useStore.getState().selectedId).toBeNull();
  });

  it("puts the row back when a failure arrives after the animation has played", async () => {
    let rejectInvoke: (err: Error) => void = () => {};
    vi.mocked(invoke).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectInvoke = (err) => reject(err);
        }),
    );
    useStore.setState({ deleteTarget: wt, worktrees: [wt] });
    vi.useFakeTimers();
    try {
      const promise = removeWorktree(wt, true);
      // Attach the assertion now so the rejection isn't unhandled while the
      // fake timers advance.
      const rejection = expect(promise).rejects.toThrow("boom");
      await vi.advanceTimersByTimeAsync(5000);
      // Gone already: the row left on its own timer, not on the backend.
      expect(useStore.getState().worktrees).toEqual([]);
      rejectInvoke(new Error("boom"));
      await vi.advanceTimersByTimeAsync(0);
      await rejection;
      const after = useStore.getState();
      expect(after.worktrees).toEqual([wt]);
      expect(after.removingIds.has("corral/hulling")).toBe(false);
      expect(after.rowResurrection.has("corral/hulling")).toBe(true);
      expect(
        vi.mocked(invoke).mock.calls.filter(([c]) => c === "list_worktrees"),
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("moveWorktreeState", () => {
  it("keeps a renamed worktree's pin, in place", () => {
    useStore.setState({
      settings: {
        ...useStore.getState().settings,
        pinned_worktrees: ["other/x", "corral/hulling", "corral/b"],
      },
    });
    moveWorktreeState("corral/hulling", "corral/shucking");
    expect(useStore.getState().settings.pinned_worktrees).toEqual([
      "other/x",
      "corral/shucking",
      "corral/b",
    ]);
  });

  it("carries a renamed worktree's closed Changes folders over", () => {
    const closed = new Set(["committed:src"]);
    useStore.setState({
      closedChangeDirs: new Map([["corral/hulling", closed]]),
    });
    moveWorktreeState("corral/hulling", "corral/shucking");
    const dirs = useStore.getState().closedChangeDirs;
    expect(dirs.has("corral/hulling")).toBe(false);
    expect(dirs.get("corral/shucking")).toBe(closed);
  });

  it("carries a renamed worktree's pane errors over", () => {
    const errors = { setup: { kind: "error" as const, title: "x" } };
    useStore.setState({ paneErrors: new Map([["corral/hulling", errors]]) });
    moveWorktreeState("corral/hulling", "corral/shucking");
    const after = useStore.getState().paneErrors;
    expect(after.has("corral/hulling")).toBe(false);
    expect(after.get("corral/shucking")).toBe(errors);
  });

  it("leaves the pins alone for an unpinned worktree", () => {
    const pinned = ["other/x"];
    useStore.setState({
      settings: { ...useStore.getState().settings, pinned_worktrees: pinned },
    });
    moveWorktreeState("corral/hulling", "corral/shucking");
    expect(useStore.getState().settings.pinned_worktrees).toBe(pinned);
  });

  it("carries the check caches across the rename", () => {
    const checks = [
      { name: "build", workflow: "ci", bucket: "pass" as const, url: "u1" },
    ];
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", checks]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
      checksErrors: new Map([["corral/hulling", "rate limit"]]),
    });
    moveWorktreeState("corral/hulling", "corral/shucking");
    const state = useStore.getState();
    expect(state.checksByWtId.get("corral/shucking")).toEqual(checks);
    expect(state.checksByWtId.has("corral/hulling")).toBe(false);
    expect(state.fetchedChecksIds.has("corral/shucking")).toBe(true);
    expect(state.checksErrors.get("corral/shucking")).toBe("rate limit");
    expect(state.checksErrors.has("corral/hulling")).toBe(false);
  });
});
