import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import {
  currentFileLoad,
  forgetFileLoads,
  imageDataUrl,
  isSvgPath,
  loadDir,
  openFile,
  reloadFileView,
  svgDataUrl,
} from "./files";
import { refreshReviewFindings } from "./review";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// `loadFileView` refreshes review findings once per open (it feeds the file
// tab's comment count). Their own test covers the read; keeping it out of this
// suite stops it from consuming this suite's `invoke` queue.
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
  // Files are only ever opened for the selected worktree, and the stale guard
  // keys on that selection.
  useStore.setState({ selectedId: "corral/hulling" });
  vi.mocked(invoke).mockReset();
  // Load generations outlive a store reset (they're a module-level map), so a
  // test that opened `src/a.ts` would otherwise supersede the next one.
  forgetFileLoads();
});

describe("image helpers", () => {
  it("builds a base64 data URL from mime + data", () => {
    expect(imageDataUrl("image/png", "abc")).toBe("data:image/png;base64,abc");
  });

  it("builds a URL-encoded data URL for SVG source", () => {
    expect(svgDataUrl("<svg></svg>")).toBe(
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent("<svg></svg>")}`,
    );
  });

  it("detects .svg case-insensitively and nothing else", () => {
    expect(isSvgPath("icons/Logo.SVG")).toBe(true);
    expect(isSvgPath("logo.png")).toBe(false);
    expect(isSvgPath("svg")).toBe(false);
  });
});

describe("loadDir", () => {
  it("fetches and caches a directory listing", async () => {
    vi.mocked(invoke).mockResolvedValueOnce([
      {
        name: "main.rs",
        path: "src/main.rs",
        is_dir: false,
        is_symlink: false,
        git_state: "tracked",
      },
    ]);
    await loadDir(wt, "src");
    expect(invoke).toHaveBeenCalledWith("list_worktree_dir", {
      project: "corral",
      feature: "hulling",
      path: "src",
    });
    expect(useStore.getState().fileTree.get("corral/hulling:src")).toEqual([
      {
        name: "main.rs",
        path: "src/main.rs",
        is_dir: false,
        is_symlink: false,
        git_state: "tracked",
      },
    ]);
  });

  it("does not refetch a directory that's already cached", async () => {
    useStore.setState({
      fileTree: new Map([["corral/hulling:src", []]]),
    });
    await loadDir(wt, "src");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows an error toast on failure without caching anything", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("permission denied"));
    await loadDir(wt, "src");
    expect(useStore.getState().fileTree.has("corral/hulling:src")).toBe(false);
    expect(useStore.getState().toasts).toHaveLength(1);
  });
});

describe("openFile", () => {
  it("opens the file tab and loads content on success", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ kind: "text", text: "hi" });
    await openFile(wt, "README.md");
    expect(invoke).toHaveBeenCalledWith("read_worktree_file", {
      project: "corral",
      feature: "hulling",
      path: "README.md",
    });
    // The body is recorded on the tab so the watcher's reload can re-fetch
    // the same one instead of re-deriving it.
    expect(useStore.getState().fileTab).toEqual({
      path: "README.md",
      body: "preview",
    });
    expect(useStore.getState().activeTab).toBe("file");
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "hi",
    });
    expect(useStore.getState().fileError).toBeNull();
  });

  it("refreshes review findings when opening any body, including a preview", async () => {
    // The preview header shows a comment count, and the Files tree only ever
    // opens previews — so a preview open must refresh or that count goes stale.
    vi.mocked(invoke).mockResolvedValueOnce({ kind: "text", text: "hi" });
    await openFile(wt, "README.md", "preview");
    expect(refreshReviewFindings).toHaveBeenCalledWith(wt);
  });

  it("records an error string on failure", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("no such file"));
    await openFile(wt, "gone.txt");
    expect(useStore.getState().fileError).toBe("Error: no such file");
    expect(useStore.getState().fileContent).toBeNull();
  });

  it("ignores a stale response after a different file was opened", async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce({ kind: "text", text: "stale" })
      .mockResolvedValueOnce({ kind: "text", text: "fresh" });
    const first = openFile(wt, "first.txt");
    await openFile(wt, "second.txt");
    await first;
    expect(useStore.getState().fileTab).toEqual({
      path: "second.txt",
      body: "preview",
    });
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "fresh",
    });
  });

  it("ignores a same-path response that belongs to a different worktree", async () => {
    const other: Worktree = { ...wt, feature: "churning" };
    vi.mocked(invoke)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ kind: "text", text: "hulling" }), 0),
          ),
      )
      .mockResolvedValueOnce({ kind: "text", text: "churning" });

    const first = openFile(wt, "README.md");
    useStore.setState({ selectedId: "corral/churning" });
    await openFile(other, "README.md");
    await first;

    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "churning",
    });
  });
});

describe("reloadFileView (DEV-14)", () => {
  it("re-fetches the body the file was opened with, not a re-derived one", async () => {
    // Opened as a preview (an untracked file, say), then it changed on disk:
    // the reload must ask for the preview again. Re-deriving would consult the
    // Changes list, which may now say "modified" and flip the body under the
    // reader.
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "is_image_file") return false;
      if (cmd === "read_worktree_file") return { kind: "text", text: "one" };
      return null;
    });
    await openFile(wt, "src/a.ts", "preview");
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "one",
    });

    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "read_worktree_file") return { kind: "text", text: "two" };
      if (cmd === "file_diff") return "+two";
      return null;
    });
    await reloadFileView(wt, "src/a.ts");

    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "two",
    });
    expect(useStore.getState().diffContent).toBeNull();
    expect(invoke).toHaveBeenCalledWith("read_worktree_file", {
      project: "corral",
      feature: "hulling",
      path: "src/a.ts",
    });
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
  });

  it("reloads without switching back to the File tab", async () => {
    // The user opened a diff, then moved to the Agent tab to work. A watcher
    // reload of the open file must update the File tab in place — not make
    // it active again (which would hide the agent pane and pull focus away).
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "file_diff" ? "+old" : null,
    );
    await openFile(wt, "src/a.ts", "diff");
    useStore.setState({ activeTab: "agent" });

    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "file_diff" ? "+new" : null,
    );
    await reloadFileView(wt, "src/a.ts");

    expect(useStore.getState().activeTab).toBe("agent");
    expect(useStore.getState().diffContent).toBe("+new");
  });

  it("keeps the old content up until the new text lands", async () => {
    // Clearing the body to null while the re-read is in flight would flash
    // "Loading…" (and drop the reader's text selection) on every save; the
    // in-place reload leaves the old text on screen until the new one arrives.
    useStore.setState({ activeTab: "file" });
    vi.mocked(invoke).mockResolvedValueOnce({ kind: "text", text: "old" });
    await openFile(wt, "src/a.ts", "preview");
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "old",
    });

    let release: (v: unknown) => void = () => {};
    vi.mocked(invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }) as never,
    );
    const reload = reloadFileView(wt, "src/a.ts");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("read_worktree_file", {
        project: "corral",
        feature: "hulling",
        path: "src/a.ts",
      }),
    );
    // Still showing the old text, not blanked.
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "old",
    });
    release({ kind: "text", text: "new" });
    await reload;
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "new",
    });
  });

  it("clears the stale body and shows the error when an in-place reload fails", async () => {
    // An image/markdown/SVG preview renders from `fileContent` without
    // checking `fileError` (FilePreview.tsx's image/markdown branches), so a
    // failed reload must not leave the old body up — it would paint the old
    // file as if nothing happened.
    vi.mocked(invoke).mockResolvedValueOnce({
      kind: "image",
      mime: "image/png",
      data: "aGk=",
    });
    await openFile(wt, "logo.png", "preview");
    useStore.setState({ activeTab: "agent" });

    vi.mocked(invoke).mockRejectedValueOnce(new Error("gone"));
    await reloadFileView(wt, "logo.png");

    expect(useStore.getState().fileError).toBe("Error: gone");
    expect(useStore.getState().fileContent).toBeNull();
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("clears a previous error when a reload lands", async () => {
    useStore.setState({ fileTab: { path: "src/a.ts", body: "preview" } });
    vi.mocked(invoke).mockRejectedValueOnce(new Error("locked"));
    await reloadFileView(wt, "src/a.ts");
    expect(useStore.getState().fileError).toBe("Error: locked");

    vi.mocked(invoke).mockResolvedValueOnce({ kind: "text", text: "ok" });
    await reloadFileView(wt, "src/a.ts");
    expect(useStore.getState().fileError).toBeNull();
    expect(useStore.getState().fileContent).toEqual({
      kind: "text",
      text: "ok",
    });
  });

  it("leaves a different file open alone", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "is_image_file") return false;
      if (cmd === "read_worktree_file") return { kind: "text", text: "b" };
      return null;
    });
    await openFile(wt, "src/b.ts", "preview");
    vi.mocked(invoke).mockClear();

    // The watcher fired, but the reader has since opened another file.
    await reloadFileView(wt, "src/a.ts");
    expect(invoke).not.toHaveBeenCalled();
    expect(useStore.getState().fileTab?.path).toBe("src/b.ts");
  });
});

describe("reloadFileView's load sequence (DEV-14)", () => {
  it("reports the sequence it began at and whether its own load landed", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) =>
      cmd === "read_worktree_file" ? { kind: "text", text: "disk" } : null,
    );
    useStore.setState({ fileTab: { path: "src/a.ts", body: "preview" } });

    // Nothing competitive: applied, and the sequence advanced by one.
    const first = await reloadFileView(wt, "src/a.ts");
    expect(first).toEqual({ before: 0, applied: true });
    expect(currentFileLoad(wt, "src/a.ts")).toBe(1);

    // A load of the same file starts while this reload is fetching, and the
    // slower reload loses: `applied` false, and the sequence moved past
    // `before + 1` — the signal the watcher keys its retry on.
    let release: (v: unknown) => void = () => {};
    vi.mocked(invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }) as never,
    );
    const reload = reloadFileView(wt, "src/a.ts");
    await openFile(wt, "src/a.ts", "preview");
    release({ kind: "text", text: "stale" });
    expect(await reload).toEqual({ before: 1, applied: false });
    expect(currentFileLoad(wt, "src/a.ts")).toBe(3);
  });

  it("returns null when the file isn't the open one", async () => {
    useStore.setState({ fileTab: { path: "src/other.ts", body: "preview" } });
    expect(await reloadFileView(wt, "src/a.ts")).toBeNull();
  });
});
