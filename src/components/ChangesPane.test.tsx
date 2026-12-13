import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { ChangesPane, changeGroup, groupLabel } from "./ChangesPane";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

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
  vi.mocked(openUrl).mockReset();
});

describe("ChangesPane", () => {
  describe("Code review action", () => {
    const workWt: Worktree = {
      ...wt,
      status: {
        branch: "feat/hulling",
        ahead: 0,
        behind: 0,
        staged: 1,
        modified: 0,
        untracked: 0,
        added: 5,
        removed: 1,
        conflicts: 0,
        commits_ahead_of_base: 1,
        merged_into_base: false,
        conflicts_with_base: false,
        has_remote: false,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 5,
        base_removed: 1,
      },
    };
    const runningSession = {
      id: "corral/hulling",
      project: "corral",
      feature: "hulling",
      running: true,
      exit_code: null,
      killed: false,
      waiting: true,
      last_summary: null,
    };

    it("offers a Review button when the branch has work and the agent runs", () => {
      useStore.setState({
        worktrees: [workWt],
        selectedId: "corral/hulling",
        changes: { base: "main", files: [] },
        sessions: new Map([["corral/hulling", runningSession]]),
        sessionMgr: { submitTo: vi.fn() } as never,
      });
      render(<ChangesPane />);
      expect(screen.getByRole("button", { name: /Review/ })).toBeEnabled();
    });

    it("is disabled only while the request is in flight", () => {
      useStore.setState({
        worktrees: [workWt],
        selectedId: "corral/hulling",
        changes: { base: "main", files: [] },
        reviewingIds: new Set(["corral/hulling"]),
      });
      render(<ChangesPane />);
      expect(screen.getByRole("button", { name: /Review/ })).toBeDisabled();
    });

    it("flags a changed file that has review comments", () => {
      useStore.setState({
        worktrees: [workWt],
        selectedId: "corral/hulling",
        changes: {
          base: "main",
          files: [
            {
              path: "src/cli.rs",
              status: "modified",
              old_path: null,
              staged: false,
              sync_state: "uncommitted",
              dirty: true,
              added: 3,
              removed: 1,
            },
            {
              path: "README.md",
              status: "modified",
              old_path: null,
              staged: false,
              sync_state: "uncommitted",
              dirty: true,
              added: 1,
              removed: 1,
            },
          ],
        },
        reviewFindings: new Map([
          [
            "corral/hulling",
            [
              {
                path: "src/cli.rs",
                line: 1,
                severity: "should-fix",
                title: "t",
                body: "",
              },
            ],
          ],
        ]),
      });
      const { container } = render(<ChangesPane />);
      const flagged = container.querySelectorAll(".change-comments");
      // Only src/cli.rs is flagged, not README.md.
      expect(flagged).toHaveLength(1);
      expect(screen.getByLabelText("1 review comment")).toBeInTheDocument();
      // The count is shown, not just a marker.
      expect(flagged[0].textContent).toBe("1");
      // The marker must NOT live in the hover-revealed widget slot (which
      // fades out on hover) — it stays visible so a commented file is
      // spotted without hovering each row.
      expect(flagged[0].closest(".group-hover\\:opacity-0")).toBeNull();
    });

    it("hides itself when the branch has no work to review", () => {
      useStore.setState({
        worktrees: [wt],
        selectedId: "corral/hulling",
        changes: { base: "main", files: [] },
        sessions: new Map([["corral/hulling", runningSession]]),
      });
      render(<ChangesPane />);
      expect(
        screen.queryByRole("button", { name: /Review/ }),
      ).not.toBeInTheDocument();
    });

    it("asks the agent to review on click", async () => {
      const submitTo = vi.fn(async () => true);
      useStore.setState({
        worktrees: [workWt],
        selectedId: "corral/hulling",
        changes: { base: "main", files: [] },
        sessions: new Map([["corral/hulling", runningSession]]),
        sessionMgr: { submitTo } as never,
      });
      vi.mocked(invoke).mockImplementation(async (cmd: string) => {
        if (cmd === "review_scope")
          return { base: "main", merge_base: null, files: [] };
        if (cmd === "save_text_attachment") return "/tmp/review.md";
        return undefined;
      });
      render(<ChangesPane />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Review/ }));
      });
      expect(invoke).toHaveBeenCalledWith("review_scope", {
        project: "corral",
        feature: "hulling",
      });
      expect(submitTo).toHaveBeenCalled();
    });
  });

  it("shows nothing when no worktree is selected", () => {
    render(<ChangesPane />);
    expect(
      screen.queryByText("Clean. Nothing to show."),
    ).not.toBeInTheDocument();
  });

  it("shows a clean-tree message when there are no changed files", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    render(<ChangesPane />);
    expect(screen.getByText("Clean. Nothing to show.")).toBeInTheDocument();
    expect(screen.getByText("vs main")).toBeInTheDocument();
  });

  it("badges the Changes tab with the changed-file count", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
          {
            path: "src/lib.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 1,
            removed: 0,
          },
        ],
      },
    });
    render(<ChangesPane />);
    expect(screen.getByText("Changes").closest("button")?.textContent).toBe(
      "Changes2",
    );
  });

  it("renders a row per changed file and opens its diff on click", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    vi.mocked(invoke).mockImplementation((async (cmd: string) =>
      cmd === "is_image_file" ? false : "diff content") as never);
    render(<ChangesPane />);
    expect(screen.getByTitle("src/main.rs")).toBeInTheDocument();
    fireEvent.click(screen.getByText("main.rs"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("file_diff", {
        project: "corral",
        feature: "hulling",
        path: "src/main.rs",
      }),
    );
  });

  it("highlights the row of the file open in the Diff tab", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
          {
            path: "src/lib.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 1,
            removed: 0,
          },
        ],
      },
    });
    vi.mocked(invoke).mockImplementation((async (cmd: string) =>
      cmd === "is_image_file" ? false : "diff content") as never);
    render(<ChangesPane />);
    fireEvent.click(screen.getByText("lib.rs"));
    await vi.waitFor(() =>
      expect(screen.getByText("lib.rs").closest(".change")).toHaveAttribute(
        "aria-current",
        "true",
      ),
    );
    expect(screen.getByText("main.rs").closest(".change")).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("opens an image row as a preview and keeps the Changes panel", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "docs/logo.png",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 0,
            removed: 0,
          },
        ],
      },
    });
    vi.mocked(invoke).mockImplementation((async (cmd: string) => {
      if (cmd === "is_image_file") return true;
      if (cmd === "read_worktree_file")
        return { kind: "image", mime: "image/png", data: "aGk=" };
      if (cmd === "list_worktree_dir") return [];
      throw new Error(`unexpected ${cmd}`);
    }) as never);
    render(<ChangesPane />);
    fireEvent.click(screen.getByText("logo.png"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("read_worktree_file", {
        project: "corral",
        feature: "hulling",
        path: "docs/logo.png",
      }),
    );
    // No text diff is asked for — the preview is the whole point.
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
    expect(useStore.getState().activeTab).toBe("file");
    expect(useStore.getState().fileTab).toEqual({ path: "docs/logo.png" });
    // One file tab now serves both bodies, so there's no tab swap — the row
    // the user clicked stays the marked one in the list they clicked it in.
    expect(useStore.getState().changesPanelTab).toBe("changes");
  });

  it("opens the diff when clicking the trailing added/removed stat", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    vi.mocked(invoke).mockImplementation((async (cmd: string) =>
      cmd === "is_image_file" ? false : "diff content") as never);
    render(<ChangesPane />);
    // The header also shows a +3 total, so scope to the row's own stat.
    fireEvent.click(
      within(document.querySelector(".changes-list") as HTMLElement).getByText(
        "+3",
      ),
    );
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("file_diff", {
        project: "corral",
        feature: "hulling",
        path: "src/main.rs",
      }),
    );
  });

  it("copies the file path without opening the diff", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    fireEvent.click(
      screen.getByRole("button", { name: "Copy path: src/main.rs" }),
    );
    expect(writeText).toHaveBeenCalledWith("src/main.rs");
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
  });

  it("opens a copy-path menu with relative and full options", async () => {
    const rootWt: Worktree = {
      ...wt,
      path: "/Users/me/corral/corral/hulling",
    };
    useStore.setState({
      worktrees: [rootWt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    fireEvent.click(
      screen.getByRole("button", { name: "Copy path options: src/main.rs" }),
    );

    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("Relative path")).toBeInTheDocument();
    expect(within(menu).getByText("Full path")).toBeInTheDocument();
    expect(within(menu).queryByText("Project path")).not.toBeInTheDocument();

    fireEvent.click(within(menu).getByText("Full path"));
    expect(writeText).toHaveBeenCalledWith(
      "/Users/me/corral/corral/hulling/src/main.rs",
    );
    // Picking from the menu must not open the row's diff either.
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("discards a file only after an inline confirmation", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<ChangesPane />);

    fireEvent.click(
      screen.getByRole("button", { name: "Discard changes: src/main.rs" }),
    );
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith("revert_file", expect.anything());
    // Clicking discard opens the confirmation in the row instead — it must
    // not also open the file's diff, which the row's own click handler does.
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());

    fireEvent.click(screen.getByText("Discard"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("revert_file", {
        project: "corral",
        feature: "hulling",
        path: "src/main.rs",
        oldPath: null,
      }),
    );
  });

  it("closes an open discard confirmation when the worktree changes", () => {
    const other: Worktree = { ...wt, feature: "churning" };
    useStore.setState({
      worktrees: [wt, other],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    fireEvent.click(
      screen.getByRole("button", { name: "Discard changes: src/main.rs" }),
    );
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();

    act(() => useStore.setState({ selectedId: "corral/churning" }));

    expect(screen.queryByText("Discard changes?")).not.toBeInTheDocument();
  });

  it("does not offer discard for a file with no uncommitted changes", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "pushed",
            dirty: false,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    expect(
      screen.queryByRole("button", { name: "Discard changes: src/main.rs" }),
    ).not.toBeInTheDocument();
  });

  it("offers discard for a pushed file that has local edits", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "pushed",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    expect(
      screen.getByRole("button", { name: "Discard changes: src/main.rs" }),
    ).toBeInTheDocument();
  });

  it("does not offer discard on a merged worktree", () => {
    useStore.setState({
      worktrees: [
        {
          ...wt,
          status: {
            branch: "feat/hulling",
            ahead: 0,
            behind: 0,
            staged: 0,
            modified: 0,
            untracked: 0,
            added: 3,
            removed: 1,
            conflicts: 0,
            commits_ahead_of_base: 3,
            merged_into_base: false,
            conflicts_with_base: true,
            has_remote: true,
            last_commit_message: "",
            last_commit_time: 0,
            base_added: 3,
            base_removed: 1,
          },
        },
      ],
      selectedId: "corral/hulling",
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              number: 102,
              url: "https://example.com/pr/102",
              state: "merged",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "pushed",
            dirty: false,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    // The work has landed: discarding a local edit could only lose work, and
    // copying/diffing stay available.
    expect(
      screen.queryByRole("button", { name: "Discard changes: src/main.rs" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy path: src/main.rs" }),
    ).toBeInTheDocument();
  });

  it("still offers discard when a merged PR has post-merge edits", () => {
    // A dirty tree vetoes "merged", so the pane isn't read-only: those edits
    // aren't in the branch (or the merged PR), and Discard is the only way to
    // get rid of them.
    useStore.setState({
      worktrees: [
        {
          ...wt,
          status: {
            branch: "feat/hulling",
            ahead: 0,
            behind: 0,
            staged: 0,
            modified: 1,
            untracked: 0,
            added: 3,
            removed: 1,
            conflicts: 0,
            commits_ahead_of_base: 3,
            merged_into_base: false,
            conflicts_with_base: false,
            has_remote: true,
            last_commit_message: "",
            last_commit_time: 0,
            base_added: 3,
            base_removed: 1,
          },
        },
      ],
      selectedId: "corral/hulling",
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              number: 102,
              url: "https://example.com/pr/102",
              state: "merged",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "pushed",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    expect(
      screen.getByRole("button", { name: "Discard changes: src/main.rs" }),
    ).toBeInTheDocument();
  });

  it("closes an open discard prompt when the branch becomes merged", () => {
    useStore.setState({
      worktrees: [
        {
          ...wt,
          status: {
            branch: "feat/hulling",
            ahead: 0,
            behind: 0,
            staged: 0,
            modified: 0,
            untracked: 0,
            added: 3,
            removed: 1,
            conflicts: 0,
            commits_ahead_of_base: 3,
            merged_into_base: false,
            conflicts_with_base: false,
            has_remote: true,
            last_commit_message: "",
            last_commit_time: 0,
            base_added: 3,
            base_removed: 1,
          },
        },
      ],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "pushed",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    fireEvent.click(
      screen.getByRole("button", { name: "Discard changes: src/main.rs" }),
    );
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();

    act(() =>
      useStore.setState({
        prByWtId: new Map([
          [
            "corral/hulling",
            {
              read: statusOnlyRead({
                number: 102,
                url: "https://example.com/pr/102",
                state: "merged",
                is_draft: false,
                version: null,
                review_decision: "",
              }),
            },
          ],
        ]),
      }),
    );

    expect(screen.queryByText("Discard changes?")).not.toBeInTheDocument();
  });

  it("summarizes total added/removed lines across all files", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "pushed",
            dirty: false,
            added: 3,
            removed: 1,
          },
          {
            path: "src/lib.rs",
            status: "modified",
            old_path: null,
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 1,
            removed: 0,
          },
        ],
      },
    });
    render(<ChangesPane />);
    // 3 + 1 added across both files; the header total is distinct from the
    // per-row stats (which show +3, +1).
    expect(screen.getByText("+4")).toBeInTheDocument();
    // removed total is 1 — same value as the first row's own stat.
    expect(screen.getAllByText("-1")).toHaveLength(2);
    expect(
      screen.getByTitle(
        "Total lines changed across 2 files vs main, committed and uncommitted",
      ),
    ).toBeInTheDocument();
  });

  it("leads with a Conflicts group and marks the conflicted row", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "conflict",
            old_path: null,
            staged: true,
            sync_state: "uncommitted",
            dirty: true,
            added: 3,
            removed: 1,
          },
        ],
      },
    });
    render(<ChangesPane />);
    const group = screen.getByRole("region", { name: "Conflicts" });
    expect(
      within(group).getByText("Resolve before continuing."),
    ).toBeInTheDocument();
    expect(
      within(group).getByLabelText("Merge conflict: resolve before continuing"),
    ).toBeInTheDocument();
  });

  it("shows old → new filenames for a same-directory rename, with the shared dir shown once", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/components/new.tsx",
            status: "renamed",
            old_path: "src/components/old.tsx",
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 0,
            removed: 0,
          },
        ],
      },
    });
    render(<ChangesPane />);
    expect(
      screen.getByTitle("src/components/old.tsx → src/components/new.tsx"),
    ).toBeInTheDocument();
    expect(screen.getByText("old.tsx")).toBeInTheDocument();
    expect(screen.getByText("new.tsx")).toBeInTheDocument();
    // The shared directory should appear exactly once, not repeated.
    expect(screen.getAllByText("src/components/")).toHaveLength(1);
  });

  it("falls back to full old/new paths when the directory itself changed", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          {
            path: "src/utils/newHelpers.ts",
            status: "renamed",
            old_path: "src/lib/oldutils.ts",
            staged: false,
            sync_state: "uncommitted",
            dirty: true,
            added: 0,
            removed: 0,
          },
        ],
      },
    });
    render(<ChangesPane />);
    expect(screen.getByText("src/lib/oldutils.ts")).toBeInTheDocument();
    expect(screen.getByText("src/utils/newHelpers.ts")).toBeInTheDocument();
  });

  it("renders a resize handle when not collapsed", () => {
    render(<ChangesPane />);
    expect(
      screen.getByTestId("resize-handle-changes_width"),
    ).toBeInTheDocument();
  });

  it("hides the resize handle when collapsed", () => {
    useStore.setState((s) => ({
      settings: { ...s.settings, changes_collapsed: true },
    }));
    render(<ChangesPane />);
    expect(
      screen.queryByTestId("resize-handle-changes_width"),
    ).not.toBeInTheDocument();
  });

  it("defaults to the Changes view", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    render(<ChangesPane />);
    expect(screen.getByText("Clean. Nothing to show.")).toBeInTheDocument();
  });

  it("switches to the Files view and loads the root listing on click", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    vi.mocked(invoke).mockResolvedValueOnce([
      {
        name: "README.md",
        path: "README.md",
        is_dir: false,
        is_symlink: false,
        git_state: "tracked",
      },
    ]);
    render(<ChangesPane />);
    fireEvent.click(screen.getByText("Files"));
    expect(useStore.getState().changesPanelTab).toBe("files");
    expect(invoke).toHaveBeenCalledWith("list_worktree_dir", {
      project: "corral",
      feature: "hulling",
      path: "",
    });
  });

  it("switching back to Changes hides the file tree", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
      changesPanelTab: "files",
      fileTree: new Map([["corral/hulling:", []]]),
    });
    render(<ChangesPane />);
    fireEvent.click(screen.getByText("Changes"));
    expect(useStore.getState().changesPanelTab).toBe("changes");
    expect(screen.getByText("Clean. Nothing to show.")).toBeInTheDocument();
  });
});

describe("ChangesPane PR button", () => {
  const openPrInfo = {
    number: 7,
    url: "https://github.com/x/y/pull/7",
    state: "open" as const,
    is_draft: false,
    version: null,
    review_decision: "",
  };

  it("shows no PR button when the worktree has no known PR", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    render(<ChangesPane />);
    expect(screen.queryByText(/^PR #/)).not.toBeInTheDocument();
  });

  it("shows a button labeled with the PR number once a PR exists", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<ChangesPane />);
    expect(screen.getByText("PR #7")).toBeInTheDocument();
  });

  it("opens the PR tab on click", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      activeTab: "agent",
      changes: { base: "main", files: [] },
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<ChangesPane />);
    fireEvent.click(screen.getByText("PR #7"));
    expect(useStore.getState().activeTab).toBe("pr");
  });

  it("shows an open-in-browser link next to the PR button", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<ChangesPane />);
    expect(
      screen.getByRole("button", { name: "Open PR in browser" }),
    ).toBeInTheDocument();
  });

  it("opens the PR url in the browser from the link", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<ChangesPane />);
    fireEvent.click(screen.getByRole("button", { name: "Open PR in browser" }));
    expect(vi.mocked(openUrl)).toHaveBeenCalledWith(openPrInfo.url);
  });

  it("shows no open-in-browser link without a PR", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    render(<ChangesPane />);
    expect(
      screen.queryByRole("button", { name: "Open PR in browser" }),
    ).not.toBeInTheDocument();
  });

  it("puts the actions first, the blocked-checks note under them, and the PR links on the summary row", () => {
    const remoteWt: Worktree = {
      ...wt,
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
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
      checksByWtId: new Map([
        [
          "corral/hulling",
          [
            {
              name: "build",
              workflow: "ci.yml",
              bucket: "pending",
              url: "https://x/1",
            },
          ],
        ],
      ]),
    });
    render(<ChangesPane />);
    const header = document.querySelector(".changes-actions");
    expect(header).not.toBeNull();
    const rows = Array.from(header?.children ?? []);
    expect(rows).toHaveLength(2);
    expect(rows[0].className).toContain("changes-action-buttons");
    expect(rows[1].className).toContain("changes-action-note");
    // The note is read in full on its own line, not truncated between buttons.
    expect(rows[1].textContent).toBe("Waiting on checks…");
    // The PR's links moved down to the summary row.
    expect(header?.textContent).not.toContain("PR #7");
    const summary = document.querySelector(".changes-summary");
    expect(
      summary?.querySelector(".changes-pr-controls")?.textContent,
    ).toContain("PR #7");
  });

  const file = (
    path: string,
    sync_state: "uncommitted" | "committed" | "pushed",
    dirty: boolean,
  ) => ({
    path,
    status: "modified" as const,
    old_path: null,
    staged: false,
    sync_state,
    dirty,
    added: 1,
    removed: 0,
  });

  it("groups files by what is left to do with them, in that order", () => {
    const remoteWt: Worktree = {
      ...wt,
      status: {
        branch: "feat/hulling",
        ahead: 0,
        behind: 0,
        staged: 0,
        modified: 1,
        untracked: 0,
        added: 0,
        removed: 0,
        conflicts: 0,
        commits_ahead_of_base: 2,
        merged_into_base: false,
        conflicts_with_base: false,
        has_remote: true,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          file("a/pushed.rs", "pushed", false),
          file("a/local.rs", "committed", false),
          file("a/new.rs", "uncommitted", true),
          // Pushed, then edited again: the edits are what's left to commit.
          file("a/edited.rs", "pushed", true),
        ],
      },
    });
    render(<ChangesPane />);
    const groups = screen
      .getAllByRole("region")
      .map((g) => g.getAttribute("aria-label"));
    expect(groups).toEqual(["Uncommitted", "Not pushed", "Pushed"]);
    const uncommitted = screen.getByRole("region", { name: "Uncommitted" });
    expect(within(uncommitted).getByText("new.rs")).toBeInTheDocument();
    expect(within(uncommitted).getByText("edited.rs")).toBeInTheDocument();
    expect(
      within(screen.getByRole("region", { name: "Not pushed" })).getByText(
        "local.rs",
      ),
    ).toBeInTheDocument();
  });

  it("marks an uncommitted file that also has unpushed commits, listing it once", () => {
    const remoteWt: Worktree = {
      ...wt,
      status: {
        branch: "feat/hulling",
        ahead: 1,
        behind: 0,
        staged: 0,
        modified: 1,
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
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          file("a/both.rs", "committed", true),
          file("a/fresh.rs", "uncommitted", true),
        ],
      },
    });
    render(<ChangesPane />);
    expect(screen.getAllByText("both.rs")).toHaveLength(1);
    const uncommitted = screen.getByRole("region", { name: "Uncommitted" });
    expect(
      within(uncommitted).getAllByLabelText(
        "Also has commits that aren't pushed yet",
      ),
    ).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Not pushed" })).toBeNull();
  });

  it("calls committed files Committed when there is no remote to push to", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [file("a/local.rs", "committed", false)],
      },
    });
    render(<ChangesPane />);
    expect(
      screen.getByRole("region", { name: "Committed" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Not pushed" })).toBeNull();
  });

  it("shows the file name before its folder", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [file("src/components/Detail.tsx", "uncommitted", true)],
      },
    });
    render(<ChangesPane />);
    const row = screen.getByTitle("src/components/Detail.tsx");
    expect(row.textContent).toBe("Detail.tsxsrc/components");
  });

  it("never truncates the folder a same-named file lives in", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          file("something/else/route/a/get.py", "uncommitted", true),
          file("something/else/route/b/get.py", "uncommitted", true),
        ],
      },
    });
    render(<ChangesPane />);
    // The parent folder is its own span, and the part before it
    // ("something/else/route/") gives way first: it shrinks twenty times
    // faster, so the parent only truncates once the head is gone.
    for (const parent of ["a", "b"]) {
      const row = screen.getByTitle(`something/else/route/${parent}/get.py`);
      const parentSpan = within(row).getByText(parent);
      const headSpan = within(row).getByText("something/else/route/");
      expect(headSpan.className).toContain("shrink-[20]");
      expect(parentSpan.className).not.toContain("shrink-[20]");
    }
  });

  it("puts the summary on its own row, never in the tab row", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      changes: {
        base: "main",
        files: [
          file("a.rs", "uncommitted", true),
          file("b.rs", "pushed", false),
        ],
      },
    });
    render(<ChangesPane />);
    const summary = document.querySelector(".changes-summary");
    expect(summary?.textContent).toContain("vs main");
    expect(
      document.querySelector(".changes-panel-tabs")?.textContent,
    ).not.toContain("vs main");
  });
});

describe("changeGroup", () => {
  const f = (
    status: "modified" | "conflict",
    sync_state: "uncommitted" | "committed" | "pushed",
    dirty: boolean,
  ) => ({
    path: "a.rs",
    status,
    old_path: null,
    staged: false,
    sync_state,
    dirty,
    added: 1,
    removed: 0,
  });

  it.each([
    // A conflict wins over everything, dirty or not.
    ["conflict", "uncommitted", true, "conflict"],
    ["conflict", "pushed", false, "conflict"],
    // New edits beat the committed copy's state.
    ["modified", "pushed", true, "uncommitted"],
    ["modified", "committed", true, "uncommitted"],
    ["modified", "uncommitted", true, "uncommitted"],
    // Clean files go by their committed copy.
    ["modified", "committed", false, "unpushed"],
    ["modified", "pushed", false, "pushed"],
  ] as const)("%s / %s / dirty=%s → %s", (status, sync, dirty, group) => {
    expect(changeGroup(f(status, sync, dirty))).toBe(group);
  });

  it("names the unpushed group by whether there is a remote, not by moving files", () => {
    // Classification never looks at the remote; only the label does.
    expect(groupLabel("unpushed", true)).toBe("Not pushed");
    expect(groupLabel("unpushed", false)).toBe("Committed");
    expect(groupLabel("pushed", false)).toBe("Pushed");
  });
});
