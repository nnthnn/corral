import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import * as files from "./files";
import { forgetFileLoads } from "./files";
import {
  initWorktreeWatch,
  openFileTouched,
  queueOpenFileReload,
  RELOAD_DEBOUNCE_MS,
  reloadOpenFile,
  resetQueuedReloads,
} from "./worktree-watch-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./changes", () => ({ loadChanges: vi.fn(async () => {}) }));
// Review comments are beside the point here (and would consume this suite's
// `invoke` queue); their own test covers the refresh.
vi.mock("./review", () => ({ refreshReviewFindings: vi.fn() }));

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

/** One watcher-driven reload, driven to completion through the queue's timer
 * (the reload itself is the direct call; the retry it may queue is timed). */
async function runReload() {
  await reloadOpenFile(wt, "src/a.ts");
  await vi.advanceTimersByTimeAsync(RELOAD_DEBOUNCE_MS + 1);
}

function textReads(): number {
  return vi
    .mocked(invoke)
    .mock.calls.filter(([cmd]) => cmd === "read_worktree_file").length;
}

beforeEach(() => {
  resetQueuedReloads();
  useStore.setState(useStore.getInitialState());
  useStore.setState({
    selectedId: "corral/hulling",
    fileTab: { path: "src/a.ts", body: "preview" },
  });
  vi.mocked(invoke).mockReset();
  forgetFileLoads();
});

afterEach(() => {
  resetQueuedReloads();
  vi.useRealTimers();
});

describe("reloadOpenFile (DEV-14)", () => {
  it("re-reads the open file", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "fresh" } : null,
    );
    await reloadOpenFile(wt, "src/a.ts");
    expect(textReads()).toBe(1);
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "fresh",
    });
  });

  it("does nothing when the file isn't the open one", async () => {
    useStore.setState({ fileTab: { path: "src/other.ts", body: "preview" } });
    await reloadOpenFile(wt, "src/a.ts");
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("the watcher's queued reload (DEV-14)", () => {
  it("reads the file once after the debounce, not once per event", async () => {
    vi.useFakeTimers();
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "x" } : null,
    );
    // A save loop fires several events inside the debounce.
    for (let i = 0; i < 5; i++) queueOpenFileReload(wt, "src/a.ts");
    await vi.advanceTimersByTimeAsync(1499);
    expect(textReads()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(textReads()).toBe(1);
  });

  it("re-queues when its read raced the very next load", async () => {
    // Whether a superseded reload schedules another is the contract between
    // `reloadFileView`'s answer and this queue; assert on the queue itself
    // with the answer stubbed. The sequence arithmetic behind the answer is
    // covered in files.test.ts.
    //
    // The spies answer synchronously and fake timers are installed before the
    // first reload, so only the queue's own timer under test can add a call;
    // per-test timers are discarded in `afterEach`.
    vi.useFakeTimers();
    const reloadSpy = vi.spyOn(files, "reloadFileView");
    const loadSpy = vi.spyOn(files, "currentFileLoad");
    reloadSpy.mockResolvedValue({ before: 3, applied: true });

    // Our read landed: nothing to retry.
    await runReload();
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Superseded by exactly one newer load (`before + 1`) — the one whose read
    // raced ours, which may predate the disk change: exactly one retry, which
    // itself lands (the mock settles back to `applied: true`).
    reloadSpy
      .mockResolvedValueOnce({ before: 3, applied: false })
      .mockResolvedValue({ before: 3, applied: true });
    loadSpy.mockReturnValue(4);
    await runReload();
    expect(reloadSpy).toHaveBeenCalledTimes(3);
    // …and it does not keep chaining once the reload lands.
    await vi.advanceTimersByTimeAsync(RELOAD_DEBOUNCE_MS * 3);
    expect(reloadSpy).toHaveBeenCalledTimes(3);

    reloadSpy.mockRestore();
    loadSpy.mockRestore();
  });
});

/** A worktree the store knows about, so the watcher can find it by id. */
function selected() {
  useStore.setState({
    selectedId: "corral/hulling",
    worktrees: [wt],
  });
}

/** Run `initWorktreeWatch` against a fake event bus and hand the test the
 * handler the backend would call. The handler's promise is returned so a test
 * can await whatever work it kicked off. */
async function fire(payload: {
  project: string;
  feature: string;
  git_changed: boolean;
  paths?: string[];
}) {
  type Handler = (e: { payload: typeof payload }) => void;
  let handler: Handler | null = null;
  vi.mocked(listen).mockImplementation(((name: unknown, cb: unknown) => {
    if (name === "worktree-changed") handler = cb as Handler;
    return Promise.resolve(() => {});
  }) as never);
  await initWorktreeWatch();
  if (!handler) throw new Error("initWorktreeWatch never subscribed");
  // TypeScript's control-flow analysis can't see the assignment inside the
  // mocked callback, hence the cast.
  return (handler as Handler | null)?.({ payload });
}

describe("initWorktreeWatch (DEV-14)", () => {
  it("ignores events for a worktree that isn't selected", async () => {
    // The watcher is per worktree, but a switch can race its emission: the
    // event must not reload the file whose tab is open for a *different*
    // worktree. Driven through the real debounce, so the reload would have
    // run (and read) by now if the guard were missing — an assertion taken
    // before the timer fires passes either way.
    vi.useFakeTimers();
    selected();
    useStore.setState({ selectedId: "corral/other" });
    await fire({ project: "corral", feature: "hulling", git_changed: false });
    await vi.advanceTimersByTimeAsync(1500);
    expect(textReads()).toBe(0);
  });

  it("ignores a selected id nobody knows about", async () => {
    useStore.setState({ selectedId: "corral/hulling", worktrees: [] });
    await fire({ project: "corral", feature: "hulling", git_changed: false });
    expect(invoke).not.toHaveBeenCalledWith(
      "refresh_worktree_status",
      expect.anything(),
    );
  });

  it("queues a reload of the open file for the selected worktree", async () => {
    vi.useFakeTimers();
    selected();
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "x" } : null,
    );
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "x" } : null,
    );
    // Await what the handler kicked off — the reload is real work, not a
    // timer, and only its *queueing* is debounced.
    await fire({ project: "corral", feature: "hulling", git_changed: false });
    await vi.advanceTimersByTimeAsync(1500);
    expect(textReads()).toBe(1);
  });

  it("doesn't read a file when none is open", async () => {
    vi.useFakeTimers();
    selected();
    useStore.setState({ fileTab: null });
    await fire({ project: "corral", feature: "hulling", git_changed: false });
    await vi.advanceTimersByTimeAsync(1500);
    expect(textReads()).toBe(0);
  });

  it("leaves the open file alone when the burst touched a different path", async () => {
    // An agent saving other files must not re-fetch (and re-render) the
    // diff/preview the user is reading — and must not switch back to it.
    vi.useFakeTimers();
    selected();
    useStore.setState({ activeTab: "agent" });
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "x" } : null,
    );
    await fire({
      project: "corral",
      feature: "hulling",
      git_changed: false,
      paths: ["src/other.ts"],
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(textReads()).toBe(0);
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("reloads the open file in place when the burst touches it, without switching tabs", async () => {
    vi.useFakeTimers();
    selected();
    useStore.setState({ activeTab: "agent" });
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "fresh" } : null,
    );
    await fire({
      project: "corral",
      feature: "hulling",
      git_changed: false,
      paths: ["src/a.ts"],
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(textReads()).toBe(1);
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "fresh",
    });
    // The user stays on the Agent tab they moved to.
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("reloads the open file when git metadata changed, even without its path", async () => {
    // A commit/checkout can change what the open file's diff is against.
    vi.useFakeTimers();
    selected();
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "fresh" } : null,
    );
    await fire({
      project: "corral",
      feature: "hulling",
      git_changed: true,
      paths: [],
    });
    await vi.advanceTimersByTimeAsync(1500);
    expect(textReads()).toBe(1);
  });

  it("refreshes the worktree status only for git-metadata changes", async () => {
    // Commits move the merge/PR button; plain file edits don't, and the
    // status scan is expensive enough not to run on every save.
    selected();
    vi.mocked(invoke).mockResolvedValue(null);
    await fire({ project: "corral", feature: "hulling", git_changed: true });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("refresh_worktree_status", {
        project: "corral",
        feature: "hulling",
      }),
    );

    vi.mocked(invoke).mockClear();
    await fire({ project: "corral", feature: "hulling", git_changed: false });
    expect(invoke).not.toHaveBeenCalledWith(
      "refresh_worktree_status",
      expect.anything(),
    );
  });
});

describe("openFileTouched", () => {
  it("is true for the open file's own path", () => {
    expect(openFileTouched("src/a.ts", ["src/a.ts"], false)).toBe(true);
  });

  it("is false for an unrelated path", () => {
    expect(openFileTouched("src/a.ts", ["src/b.ts"], false)).toBe(false);
  });

  it("is true for git metadata changes, whatever the paths", () => {
    expect(openFileTouched("src/a.ts", [], true)).toBe(true);
    expect(openFileTouched("src/a.ts", ["src/b.ts"], true)).toBe(true);
  });

  it("matches despite a case mismatch or a leading ./", () => {
    expect(openFileTouched("src/A.ts", ["src/a.ts"], false)).toBe(true);
    expect(openFileTouched("src/a.ts", ["./src/a.ts"], false)).toBe(true);
    expect(openFileTouched("./src/a.ts", ["src/a.ts"], false)).toBe(true);
  });

  it("is true when the payload carries no path list at all", () => {
    // Older backend: fall back to the old always-reload behavior.
    expect(openFileTouched("src/a.ts", undefined, false)).toBe(true);
  });
});
