import { afterEach, describe, expect, it, vi } from "vitest";
import type { Worktree } from "../types";
import {
  queueOpenFileReload,
  resetQueuedReloads,
} from "./worktree-watch-events";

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

afterEach(() => {
  resetQueuedReloads();
  vi.useRealTimers();
});

describe("queueOpenFileReload (DEV-14)", () => {
  it("coalesces a burst of watcher events into one trailing reload", () => {
    // An agent saving repeatedly fires several events within the debounce;
    // each must restart the timer, not schedule another refetch.
    vi.useFakeTimers();
    const run = vi.fn(async () => {});
    for (let i = 0; i < 5; i++) queueOpenFileReload(wt, "src/a.ts", run);
    vi.advanceTimersByTime(1499);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(wt, "src/a.ts");
  });

  it("keeps a different file's pending reload alive", () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {});
    queueOpenFileReload(wt, "src/a.ts", run);
    queueOpenFileReload(wt, "src/b.ts", run);
    vi.advanceTimersByTime(1500);
    expect(run.mock.calls).toEqual([
      [wt, "src/a.ts"],
      [wt, "src/b.ts"],
    ]);
  });
});
