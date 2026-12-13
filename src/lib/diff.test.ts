import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { openDiff, openFileView } from "./diff";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// Review comments are beside the point here (and would consume this suite's
// `invoke` mock queue); their own test covers the refresh.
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

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  // Diffs are only ever opened for the selected worktree, and the stale
  // guard keys on that selection.
  useStore.setState({ selectedId: "corral/hulling" });
  vi.mocked(invoke).mockReset();
});

describe("openDiff", () => {
  it("opens the diff tab and loads content on success", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(
      "--- a/src/main.rs\n+++ b/src/main.rs\n",
    );
    await openDiff(wt, "src/main.rs");
    expect(invoke).toHaveBeenCalledWith("file_diff", {
      project: "corral",
      feature: "hulling",
      path: "src/main.rs",
    });
    expect(useStore.getState().fileTab).toEqual({
      path: "src/main.rs",
      body: "diff",
    });
    expect(useStore.getState().activeTab).toBe("file");
    expect(useStore.getState().diffContent).toContain("+++ b/src/main.rs");
    expect(useStore.getState().diffError).toBeNull();
  });

  it("records an error string on failure", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("no such file"));
    await openDiff(wt, "src/gone.rs");
    expect(useStore.getState().diffError).toBe("Error: no such file");
    expect(useStore.getState().diffContent).toBeNull();
  });

  it("ignores a stale response after a different file was opened", async () => {
    // Each open asks `is_image_file`, then `file_diff` (see `isImage`).
    vi.mocked(invoke).mockImplementation((async (
      cmd: string,
      args: {
        path: string;
      },
    ) =>
      cmd === "is_image_file"
        ? false
        : args.path === "src/first.rs"
          ? "stale diff content"
          : "fresh diff content") as never);
    const first = openDiff(wt, "src/first.rs");
    await openDiff(wt, "src/second.rs");
    await first;
    expect(useStore.getState().fileTab).toEqual({
      path: "src/second.rs",
      body: "diff",
    });
    expect(useStore.getState().diffContent).toBe("fresh diff content");
  });

  it("ignores a same-path response that belongs to a different worktree", async () => {
    const other: Worktree = { ...wt, feature: "churning" };
    // The first (slow) fetch belongs to hulling; by the time it resolves we've
    // switched to churning and opened that worktree's same-named file.
    vi.mocked(invoke).mockImplementation((async (
      cmd: string,
      args: { feature: string },
    ) => {
      if (cmd === "is_image_file") return false;
      if (args.feature === "hulling") {
        return new Promise((resolve) =>
          setTimeout(() => resolve("hulling diff"), 0),
        );
      }
      return "churning diff";
    }) as never);

    const first = openDiff(wt, "src/main.rs");
    useStore.setState({ selectedId: "corral/churning" });
    await openDiff(other, "src/main.rs");
    await first;

    expect(useStore.getState().diffContent).toBe("churning diff");
  });

  it.each(["b.rs", "a.rs"])(
    "ignores an earlier image check after opening %s",
    async (path) => {
      let resolveFirst: (isImage: boolean) => void = () => {};
      vi.mocked(invoke)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce("fresh diff");

      const first = openFileView(wt, "a.rs");
      // Still resolving its image check, so the body isn't decided yet —
      // `auto` says so, and a reload in this window re-derives it.
      expect(useStore.getState().fileTab).toEqual({ path: "a.rs" });
      await openFileView(wt, path);
      resolveFirst(true);
      await first;

      expect(useStore.getState().fileTab).toEqual({ path, body: "diff" });
      expect(useStore.getState().diffContent).toBe("fresh diff");
      expect(invoke).not.toHaveBeenCalledWith(
        "read_worktree_file",
        expect.anything(),
      );
    },
  );

  it("opens an image's preview body instead of a diff", async () => {
    vi.mocked(invoke).mockImplementation((async (cmd: string) => {
      if (cmd === "is_image_file") return true;
      if (cmd === "read_worktree_file")
        return { kind: "image", mime: "image/png", data: "aGk=" };
      throw new Error(`unexpected ${cmd}`);
    }) as never);
    await openFileView(wt, "docs/logo.png");
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
    expect(invoke).toHaveBeenCalledWith("read_worktree_file", {
      project: "corral",
      feature: "hulling",
      path: "docs/logo.png",
    });
    const s = useStore.getState();
    expect(s.fileTab).toEqual({ path: "docs/logo.png", body: "preview" });
    expect(s.activeTab).toBe("file");
    expect(s.fileContent).toEqual({
      kind: "image",
      mime: "image/png",
      data: "aGk=",
    });
  });
});
