import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { ChangedFile, Worktree } from "../types";
import { FileViewer } from "./FileViewer";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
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
});

describe("FileViewer", () => {
  it("shows a loading indicator while diffContent is null", () => {
    useStore.setState({ fileTab: { path: "src/main.rs" } });
    render(<FileViewer />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });

  it("renders diff lines with add/remove styling", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: "+added line\n-removed line\n context line",
    });
    const { container } = render(<FileViewer />);
    const add = container.querySelector(".diff-line.add");
    const del = container.querySelector(".diff-line.del");
    expect(add).not.toBeNull();
    expect(add?.textContent).toContain("added line");
    expect(del).not.toBeNull();
    expect(del?.textContent).toContain("removed line");
  });

  it("shows the error line when diffError is set", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffError: "not found",
    });
    render(<FileViewer />);
    expect(screen.getByText("not found")).toHaveClass("err");
  });

  it("renders at the configured diff_font_size", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: " context line",
      settings: { ...useStore.getState().settings, diff_font_size: 22 },
    });
    const { container } = render(<FileViewer />);
    expect(container.querySelector("pre.diff-body")).toHaveStyle({
      fontSize: "22px",
    });
  });

  it("syntax-highlights code, keeping the add/del line class", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: "+fn main() {}\n-context line",
    });
    const { container } = render(<FileViewer />);
    const add = container.querySelector(".diff-line.add");
    // "fn" is a Rust keyword and should be wrapped in a hljs token span.
    expect(add?.querySelector(".hljs-keyword")?.textContent).toBe("fn");
  });

  it("hides unchanged lines when the toggle is on", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: "+added\n unchanged\n-removed",
    });
    const { container } = render(<FileViewer />);
    expect(container.querySelector(".diff-line.ctx")).not.toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Toggle unchanged lines" }),
    );

    expect(container.querySelector(".diff-line.ctx")).toBeNull();
    expect(container.querySelector(".diff-line.add")).not.toBeNull();
    expect(container.querySelector(".diff-line.del")).not.toBeNull();
  });

  it("shows a note when hiding unchanged lines empties the diff", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: " only context",
    });
    render(<FileViewer />);
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle unchanged lines" }),
    );
    expect(screen.getByText("No changed lines to show.")).toBeInTheDocument();
  });

  it("hides the prev/next arrows when the file isn't a Changes-list file", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "README.md" },
      fileContent: { kind: "text", text: "hi" },
      changes: { base: "main", files: [] },
    });
    render(<FileViewer />);
    expect(
      screen.queryByRole("button", { name: "Next changed file (j / ↓)" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Previous changed file (k / ↑)" }),
    ).toBeNull();
  });

  it("numbers each diff line and copies path:line on click", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: "@@ -10,3 +10,3 @@\n ctx\n-old line\n+new line\n more",
    });
    render(<FileViewer />);
    // Context takes both sides (new-side shown: 10, 11), the deletion shows
    // its old-side number, and the addition its new one.
    expect(
      screen.getByRole("button", { name: "Copy src/main.rs:10" }),
    ).toBeInTheDocument();
    // The deletion and the addition both sit on line 11 (old vs new side).
    expect(
      screen.getAllByRole("button", { name: "Copy src/main.rs:11" }),
    ).toHaveLength(2);
    fireEvent.click(
      screen.getByRole("button", { name: "Copy src/main.rs:12" }),
    );
    expect(writeText).toHaveBeenCalledWith("src/main.rs:12");
  });

  it("copies the old-side number for a pure deletion", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: "@@ -1,1 +1,0 @@\n-gone",
    });
    render(<FileViewer />);
    fireEvent.click(screen.getByRole("button", { name: "Copy src/main.rs:1" }));
    expect(writeText).toHaveBeenCalledWith("src/main.rs:1");
  });

  describe("file navigation", () => {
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

    function select(diffPath = "b.rs") {
      // Resolve `file_diff` so a successful nav updates diffContent to a
      // string (matching the real backend) rather than `undefined`, and
      // answer `is_image_file` (asked first by `openDiff`) with "not an image".
      vi.mocked(invoke).mockImplementation((async (cmd: string) =>
        cmd === "is_image_file" ? false : "diff") as never);
      useStore.setState({
        worktrees: [wt],
        selectedId: "corral/hulling",
        activeTab: "file",
        fileTab: { path: diffPath },
        changes: { base: "main", files: [...files] },
      });
    }

    it("steps to the next file on j", async () => {
      select();
      render(<FileViewer />);
      fireEvent.keyDown(window, { key: "j" });
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith("file_diff", {
          project: "corral",
          feature: "hulling",
          path: "c.rs",
        }),
      );
    });

    it("steps to the previous file on k", async () => {
      select();
      render(<FileViewer />);
      fireEvent.keyDown(window, { key: "k" });
      await vi.waitFor(() =>
        expect(invoke).toHaveBeenCalledWith("file_diff", {
          project: "corral",
          feature: "hulling",
          path: "a.rs",
        }),
      );
    });

    it("does not wrap past the ends", () => {
      select("c.rs");
      render(<FileViewer />);
      fireEvent.keyDown(window, { key: "j" });
      expect(invoke).not.toHaveBeenCalled();
    });

    it("ignores j/k typed into an input", () => {
      select();
      render(<FileViewer />);
      const input = document.createElement("input");
      document.body.appendChild(input);
      fireEvent.keyDown(input, { key: "j" });
      expect(invoke).not.toHaveBeenCalled();
      input.remove();
    });
  });
});
