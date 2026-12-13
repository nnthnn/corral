import { invoke } from "@tauri-apps/api/core";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { FileTree } from "./FileTree";
import styles from "./FileTree.module.css";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// Opening a file now refreshes review findings for every body, so a tree click
// would consume this suite's `invoke` queue with its two reads.
vi.mock("../lib/review", () => ({ refreshReviewFindings: vi.fn() }));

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
  useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
});

describe("FileTree", () => {
  it("renders nothing when no worktree is selected", () => {
    useStore.setState({ selectedId: null });
    const { container } = render(<FileTree />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a loading indicator until the root listing is cached", () => {
    render(<FileTree />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });

  it("renders cached root entries, dirs and files", () => {
    useStore.setState({
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "src",
              path: "src",
              is_dir: true,
              is_symlink: false,
              git_state: "tracked",
            },
            {
              name: "README.md",
              path: "README.md",
              is_dir: false,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
      ]),
    });
    render(<FileTree />);
    expect(screen.getByText("src")).toBeInTheDocument();
    expect(screen.getByText("README.md")).toBeInTheDocument();
  });

  it("colors every entry by git state, with the state in its tooltip", () => {
    useStore.setState({
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "a.txt",
              path: "a.txt",
              is_dir: false,
              is_symlink: false,
              git_state: "tracked",
            },
            {
              name: "b.txt",
              path: "b.txt",
              is_dir: false,
              is_symlink: false,
              git_state: "untracked",
            },
            {
              name: "c.log",
              path: "c.log",
              is_dir: false,
              is_symlink: false,
              git_state: "ignored",
            },
          ],
        ],
      ]),
    });
    render(<FileTree />);
    expect(
      screen
        .getByText("a.txt")
        .closest(".file-row")
        ?.querySelector(`.${styles.tracked}`),
    ).not.toBeNull();
    expect(
      screen
        .getByText("b.txt")
        .closest(".file-row")
        ?.querySelector(`.${styles.untracked}`),
    ).not.toBeNull();
    expect(
      screen
        .getByText("c.log")
        .closest(".file-row")
        ?.querySelector(`.${styles.ignored}`),
    ).not.toBeNull();
    // Color is the only encoding: no dot marker beside the name.
    expect(document.querySelector(`.${styles.mark}`)).toBeNull();
    // The state class sits on the entry's content element, so the icon *and*
    // the name inherit one color. (Unit tests get class-name proxies, so this
    // asserts placement, not the computed color.)
    expect(screen.getByText("a.txt").parentElement?.className).toContain(
      styles.tracked,
    );
    // Tracked rows say nothing; the not-in-git ones explain their color.
    expect(screen.getByText("a.txt").closest(".file-row")).not.toHaveAttribute(
      "title",
    );
    expect(screen.getByText("b.txt").closest(".file-row")).toHaveAttribute(
      "title",
      "Untracked — not in git yet",
    );
    expect(screen.getByText("c.log").closest(".file-row")).toHaveAttribute(
      "title",
      "Ignored by git",
    );
  });

  it("renders a symlink as an inert link, never loading its target", () => {
    useStore.setState({
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "dirlink",
              path: "dirlink",
              is_dir: false,
              is_symlink: true,
              git_state: "tracked",
            },
          ],
        ],
      ]),
    });
    render(<FileTree />);
    const row = screen.getByText("dirlink").closest(".file-row") as HTMLElement;
    expect(screen.getByText("dirlink").className).toContain(styles.symlinkName);
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveAttribute("tabindex", "-1");
    expect(row).toHaveAttribute(
      "title",
      "dirlink — symlink (open through your editor)",
    );

    // Neither expands (no directory listing) nor opens a preview.
    fireEvent.click(row);
    expect(useStore.getState().fileTab).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(
      "list_worktree_dir",
      expect.objectContaining({ path: "dirlink" }),
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "read_worktree_file",
      expect.anything(),
    );
  });

  it("opens a clicked file's contents, not its diff, even when modified", async () => {
    useStore.setState({
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "main.rs",
              path: "src/main.rs",
              is_dir: false,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
      ]),
      // A modified tracked file: this click must still land the contents, not
      // a diff, however the worktree's changes look.
      changes: {
        base: "main",
        files: [{ path: "src/main.rs", status: "modified" }],
      } as never,
    });
    vi.mocked(invoke).mockResolvedValueOnce({
      kind: "text",
      text: "fn main() {}",
    });
    render(<FileTree />);
    fireEvent.click(screen.getByText("main.rs"));
    await vi.waitFor(() => {
      expect(useStore.getState().fileContent).toEqual({
        kind: "text",
        text: "fn main() {}",
      });
    });
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
  });

  it("fetches a directory's listing on first expand", () => {
    useStore.setState({
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "src",
              path: "src",
              is_dir: true,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
      ]),
    });
    vi.mocked(invoke).mockResolvedValueOnce([
      {
        name: "main.rs",
        path: "src/main.rs",
        is_dir: false,
        is_symlink: false,
        git_state: "tracked",
      },
    ]);
    render(<FileTree />);
    fireEvent.click(screen.getByText("src"));
    expect(invoke).toHaveBeenCalledWith("list_worktree_dir", {
      project: "corral",
      feature: "hulling",
      path: "src",
    });
  });

  it("does not refetch an already-cached directory on re-expand", () => {
    useStore.setState({
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "src",
              path: "src",
              is_dir: true,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
        [
          "corral/hulling:src",
          [
            {
              name: "main.rs",
              path: "src/main.rs",
              is_dir: false,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
      ]),
    });
    render(<FileTree />);
    fireEvent.click(screen.getByText("src"));
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByText("main.rs")).toBeInTheDocument();
  });

  it("collapses an expanded directory on second click", () => {
    useStore.setState({
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "src",
              path: "src",
              is_dir: true,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
        [
          "corral/hulling:src",
          [
            {
              name: "main.rs",
              path: "src/main.rs",
              is_dir: false,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
      ]),
    });
    render(<FileTree />);
    fireEvent.click(screen.getByText("src"));
    expect(screen.getByText("main.rs")).toBeInTheDocument();
    fireEvent.click(screen.getByText("src"));
    expect(screen.queryByText("main.rs")).not.toBeInTheDocument();
  });

  it("opens the contents of a file that isn't in the Changes list", async () => {
    useStore.setState({
      changes: { base: "main", files: [] },
      fileTree: new Map([
        [
          "corral/hulling:",
          [
            {
              name: "README.md",
              path: "README.md",
              is_dir: false,
              is_symlink: false,
              git_state: "tracked",
            },
          ],
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation((async () => ({
      kind: "text",
      text: "# hi",
    })) as never);
    render(<FileTree />);
    fireEvent.click(screen.getByText("README.md"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("read_worktree_file", {
        project: "corral",
        feature: "hulling",
        path: "README.md",
      }),
    );
    // Never a diff: the tree is a file browser, and only the Changes list
    // opens diffs.
    expect(invoke).not.toHaveBeenCalledWith("file_diff", expect.anything());
    expect(useStore.getState().fileTab).toEqual({
      path: "README.md",
      body: "preview",
    });
    expect(useStore.getState().activeTab).toBe("file");
  });
});
