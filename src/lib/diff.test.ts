import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { ChangedFile, Worktree } from "../types";
import { canStepFiles, openDiff, openFileView, stepDiff } from "./diff";
import { viewFor } from "./files";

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
    expect(useStore.getState().fileTab).toEqual({ path: "src/main.rs" });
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
    expect(useStore.getState().fileTab).toEqual({ path: "src/second.rs" });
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

  it("steps over an image via its preview body instead of a diff", async () => {
    vi.mocked(invoke).mockImplementation((async (cmd: string) => {
      if (cmd === "is_image_file") return true;
      if (cmd === "read_worktree_file")
        return { kind: "image", mime: "image/png", data: "aGk=" };
      throw new Error(`unexpected ${cmd}`);
    }) as never);
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      activeTab: "file",
      fileTab: { path: "a.rs" },
      changes: {
        base: "main",
        files: [
          { path: "a.rs", status: "modified" },
          { path: "logo.png", status: "modified" },
        ] as never,
      },
    });
    stepDiff(1);
    await vi.waitFor(() =>
      expect(useStore.getState().fileContent).toMatchObject({ kind: "image" }),
    );
    expect(useStore.getState().fileTab).toEqual({ path: "logo.png" });
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
    // The tab stays the same tab all the way through the walk.
    expect(useStore.getState().activeTab).toBe("file");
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
      expect(useStore.getState().fileTab).toEqual({ path: "a.rs" });
      await openFileView(wt, path);
      resolveFirst(true);
      await first;

      expect(useStore.getState().fileTab).toEqual({ path });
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
    expect(s.fileTab).toEqual({ path: "docs/logo.png" });
    expect(s.activeTab).toBe("file");
    expect(s.fileContent).toEqual({
      kind: "image",
      mime: "image/png",
      data: "aGk=",
    });
  });
});

describe("canStepFiles", () => {
  const changes = { files: [{ path: "src/main.rs" }] };

  it("is true for a file in the Changes list", () => {
    expect(canStepFiles(changes, "src/main.rs")).toBe(true);
  });

  it("is false for a file only reachable from the Files tree", () => {
    expect(canStepFiles(changes, "README.md")).toBe(false);
    expect(canStepFiles(null, "README.md")).toBe(false);
  });
});

describe("viewFor", () => {
  const changes = {
    files: [
      { path: "src/main.rs", status: "modified" },
      { path: "logo.png", status: "modified" },
      { path: "new.txt", status: "untracked" },
    ],
  };

  it("diffs a changed text file", () => {
    expect(viewFor(changes, "src/main.rs", false)).toBe("diff");
  });

  it("previews a changed image", () => {
    expect(viewFor(changes, "logo.png", true)).toBe("preview");
  });

  it("previews a brand-new untracked file", () => {
    expect(viewFor(changes, "new.txt", false)).toBe("preview");
  });

  it("diffs a file that isn't in the changes list, rather than guessing", () => {
    // Usually a Files-tree file (nothing to diff), but against a base that
    // doesn't exist `file_diff` falls back to HEAD → working tree, so
    // "not listed" can't mean "preview". `file_diff` decides.
    expect(viewFor(changes, "README.md", false)).toBe("diff");
  });

  it("diffs a text file while the changes list is still loading", () => {
    // "Not loaded" is not "unchanged": a modified file opened in this window
    // must still get its diff.
    expect(viewFor(null, "src/main.rs", false)).toBe("diff");
  });

  it("previews an image even before the changes list loads", () => {
    expect(viewFor(null, "logo.png", true)).toBe("preview");
  });
});

describe("stepDiff", () => {
  const files: ChangedFile[] = [
    {
      path: "a.rs",
      status: "modified",
      old_path: null,
      staged: false,
      sync_state: "uncommitted",
      dirty: true,
      added: 1,
      removed: 0,
    },
    {
      path: "b.rs",
      status: "modified",
      old_path: null,
      staged: false,
      sync_state: "uncommitted",
      dirty: true,
      added: 1,
      removed: 0,
    },
    {
      path: "c.rs",
      status: "modified",
      old_path: null,
      staged: false,
      sync_state: "uncommitted",
      dirty: true,
      added: 1,
      removed: 0,
    },
  ];

  function select(diffPath: string) {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      activeTab: "file",
      fileTab: { path: diffPath },
      changes: { base: "main", files: [...files] },
    });
  }

  beforeEach(() => {
    // `openDiff` asks `is_image_file` first; these files aren't images.
    vi.mocked(invoke).mockImplementation((async (cmd: string) =>
      cmd === "is_image_file" ? false : undefined) as never);
  });

  it("opens the next file in the changes list", async () => {
    select("b.rs");
    stepDiff(1);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("file_diff", {
        project: "corral",
        feature: "hulling",
        path: "c.rs",
      }),
    );
  });

  it("opens the previous file in the changes list", async () => {
    select("b.rs");
    stepDiff(-1);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("file_diff", {
        project: "corral",
        feature: "hulling",
        path: "a.rs",
      }),
    );
  });

  it("does nothing when the open file isn't in the changes list", () => {
    // Opened from the Files tree: no neighbours, so no silent jump to the
    // list's first entry.
    select("README.md");
    stepDiff(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does nothing past the ends", () => {
    select("c.rs");
    stepDiff(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does nothing when the diff tab is not active", () => {
    select("b.rs");
    useStore.setState({ activeTab: "agent" });
    stepDiff(1);
    expect(invoke).not.toHaveBeenCalled();
  });
});
