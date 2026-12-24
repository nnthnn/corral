import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import {
  loadChanges,
  scheduleChangesRefresh,
  stageFile,
  unstageFile,
} from "./changes";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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

const other: Worktree = { ...wt, feature: "other" };

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.useFakeTimers();
});

describe("loadChanges", () => {
  it("stores branch_changes on success", async () => {
    useStore.setState({ selectedId: wtId(wt) });
    vi.mocked(invoke).mockResolvedValueOnce({ base: "main", files: [] });
    await loadChanges(wt);
    expect(useStore.getState().changes).toEqual({ base: "main", files: [] });
  });

  it("falls back to an empty diff on error", async () => {
    useStore.setState({ selectedId: wtId(wt) });
    vi.mocked(invoke).mockRejectedValueOnce(new Error("nope"));
    await loadChanges(wt);
    expect(useStore.getState().changes).toEqual({ base: null, files: [] });
  });

  it("ignores a stale response after the selected worktree changed", async () => {
    useStore.setState({ selectedId: wtId(wt) });
    vi.mocked(invoke).mockResolvedValueOnce({ base: "main", files: [] });
    const promise = loadChanges(wt);
    useStore.setState({ selectedId: wtId(other) });
    await promise;
    expect(useStore.getState().changes).toEqual(
      useStore.getInitialState().changes,
    );
  });
});

describe("stageFile / unstageFile", () => {
  it("stages a file and reloads the Changes pane", async () => {
    useStore.setState({ selectedId: wtId(wt) });
    vi.mocked(invoke)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ base: "main", files: [] });
    await stageFile(wt, "src/main.rs", null);
    expect(invoke).toHaveBeenNthCalledWith(1, "stage_file", {
      project: "corral",
      feature: "hulling",
      path: "src/main.rs",
      oldPath: null,
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "branch_changes", {
      project: "corral",
      feature: "hulling",
    });
  });

  it("stages a rename with its old path", async () => {
    useStore.setState({ selectedId: wtId(wt) });
    vi.mocked(invoke)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ base: "main", files: [] });
    await stageFile(wt, "src/new.rs", "src/old.rs");
    expect(invoke).toHaveBeenNthCalledWith(1, "stage_file", {
      project: "corral",
      feature: "hulling",
      path: "src/new.rs",
      oldPath: "src/old.rs",
    });
  });

  it("keeps the previous list up and rejects when the post-stage refresh fails", async () => {
    useStore.setState({
      selectedId: wtId(wt),
      changes: { base: "main", files: [] },
    });
    const before = useStore.getState().changes;
    vi.mocked(invoke)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("branch_changes blew up"));
    await expect(stageFile(wt, "src/main.rs", null)).rejects.toThrow(
      "branch_changes blew up",
    );
    // The write landed; a failed refresh must not flip the list to "Clean".
    expect(useStore.getState().changes).toBe(before);
  });

  it("unstages a file and reloads the Changes pane", async () => {
    useStore.setState({ selectedId: wtId(wt) });
    vi.mocked(invoke)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ base: "main", files: [] });
    await unstageFile(wt, "src/main.rs", null);
    expect(invoke).toHaveBeenNthCalledWith(1, "unstage_file", {
      project: "corral",
      feature: "hulling",
      path: "src/main.rs",
      oldPath: null,
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "branch_changes", {
      project: "corral",
      feature: "hulling",
    });
  });

  it("passes a rename's old path to unstage and then reloads", async () => {
    useStore.setState({ selectedId: wtId(wt) });
    vi.mocked(invoke)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ base: "main", files: [] });
    await unstageFile(wt, "src/new.rs", "src/old.rs");
    expect(invoke).toHaveBeenNthCalledWith(1, "unstage_file", {
      project: "corral",
      feature: "hulling",
      path: "src/new.rs",
      oldPath: "src/old.rs",
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "branch_changes", {
      project: "corral",
      feature: "hulling",
    });
  });
});

describe("scheduleChangesRefresh", () => {
  it("reloads changes for the current worktree after a delay", () => {
    vi.mocked(invoke).mockResolvedValue({ base: null, files: [] });
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    scheduleChangesRefresh();
    vi.advanceTimersByTime(1600);
    expect(invoke).toHaveBeenCalledWith("branch_changes", {
      project: "corral",
      feature: "hulling",
    });
  });
});
