import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGlobalShortcuts } from "../hooks/useGlobalShortcuts";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { FileViewer } from "./FileViewer";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// `openDiff` refreshes findings alongside its fetch; the mock is what keeps
// that read out of this suite's `invoke` queue.
vi.mock("../lib/review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/review")>()),
  refreshReviewFindings: vi.fn(),
}));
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
    expect(screen.getByText("Couldn't load the diff")).toBeInTheDocument();
    expect(screen.getByText("not found")).toBeInTheDocument();
  });

  const twoHunks = [
    "diff --git a/src/main.rs b/src/main.rs",
    "index 3f2a1c9..8be04d2 100644",
    "--- a/src/main.rs",
    "+++ b/src/main.rs",
    "@@ -42,3 +42,3 @@ fn main() {",
    "   let id = wt_id();",
    "-  let running = run.get(id).running;",
    "+  let running = is_running(run.get(id));",
    "   let unread = 1;",
    "@@ -120,2 +120,3 @@ fn pr_mark() {",
    "   let title = 1;",
    "+  let merged = 2;",
    "   return;",
  ].join("\n");

  it("summarizes the file in the header and drops git's header lines", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: twoHunks,
    });
    const { container } = render(<FileViewer />);
    expect(screen.getByText("Modified")).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
    expect(screen.getByText("−1")).toBeInTheDocument();
    expect(container.textContent).not.toContain("diff --git");
    expect(container.textContent).not.toContain("index 3f2a1c9");
    expect(container.textContent).not.toContain("@@");
  });

  it("bands each change, folds what's left out between them, and counts changes", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: twoHunks,
    });
    const { container } = render(<FileViewer />);
    const bands = [...container.querySelectorAll(".diff-hunk")];
    expect(
      bands.map((b) => b.querySelector(".diff-hunk-range")?.textContent),
    ).toEqual(["Lines 42–44", "Lines 120–122"]);
    expect(bands[0]).toHaveTextContent("fn main() {");
    expect(bands[1]).toHaveTextContent("Change 2 of 2");
    // 41 lines before the first hunk, and 120 − (42 + 3) = 75 between them.
    const folds = [...container.querySelectorAll(".diff-fold")].map(
      (f) => f.textContent,
    );
    expect(folds).toEqual(["41 unchanged lines", "75 unchanged lines"]);
    expect(
      screen.getByText("Change 1 of 2", { selector: "[aria-live]" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next change" }));
    expect(
      screen.getByText("Change 2 of 2", { selector: "[aria-live]" }),
    ).toBeInTheDocument();
  });

  it("numbers both sides and marks the words that changed", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: twoHunks,
    });
    const { container } = render(<FileViewer />);
    const del = container.querySelector(".diff-line.del");
    const add = container.querySelector(".diff-line.add");
    // Old side numbered on a deletion, new side on an addition.
    expect(del?.querySelector("button.diff-lineno")).toHaveTextContent("43");
    expect(add?.querySelector("button.diff-lineno")).toHaveTextContent("43");
    // Context carries both numbers.
    const ctx = container.querySelector(".diff-line.ctx");
    expect(ctx?.querySelector(".diff-lineno.old")).toHaveTextContent("42");
    expect(ctx?.querySelector("button.diff-lineno")).toHaveTextContent("42");
    // Only the rewritten part is marked, on both lines.
    // The mark can be split around syntax tokens; together it's the change.
    const marked = (el: Element | null) =>
      [...(el?.querySelectorAll(".diff-word") ?? [])]
        .map((w) => w.textContent)
        .join("");
    expect(marked(del)).toBe("run.get(id).running");
    expect(marked(add)).toBe("is_running(run.get(id))");
  });

  it("pairs an uneven rewrite as far as it goes", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: [
        "@@ -1,3 +1,2 @@",
        "-let a = old_a();",
        "-let b = old_b();",
        "-let c = 3;",
        "+let a = new_a();",
        "+let b = new_b();",
      ].join("\n"),
    });
    const { container } = render(<FileViewer />);
    const words = [...container.querySelectorAll(".diff-word")].map(
      (w) => w.textContent,
    );
    expect(words).toEqual(["old", "old", "new", "new"]);
  });

  it("steps changes with n/p, but not while a modal is open", () => {
    useStore.setState({
      activeTab: "file",
      fileTab: { path: "src/main.rs" },
      diffContent: twoHunks,
    });
    render(<FileViewer />);
    const counter = () =>
      screen.getByText(/^Change \d of 2$/, { selector: "[aria-live]" });
    fireEvent.keyDown(window, { key: "n" });
    expect(counter()).toHaveTextContent("Change 2 of 2");
    act(() => useStore.setState({ paletteOpen: true }));
    fireEvent.keyDown(window, { key: "p" });
    expect(counter()).toHaveTextContent("Change 2 of 2");
    act(() => useStore.setState({ paletteOpen: false }));
    fireEvent.keyDown(window, { key: "p" });
    expect(counter()).toHaveTextContent("Change 1 of 2");
  });

  it("steps the text size from the header, within bounds", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: twoHunks,
      settings: { ...useStore.getState().settings, diff_font_size: 31 },
    });
    render(<FileViewer />);
    const larger = screen.getByRole("button", { name: "Larger text" });
    fireEvent.click(larger);
    expect(useStore.getState().settings.diff_font_size).toBe(32);
    fireEvent.click(larger);
    expect(useStore.getState().settings.diff_font_size).toBe(32);
    fireEvent.click(screen.getByRole("button", { name: "Smaller text" }));
    expect(useStore.getState().settings.diff_font_size).toBe(31);
  });

  it("pairs rewritten lines by likeness, not position", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      diffContent: [
        "@@ -1,2 +1,3 @@",
        "-let alpha = old_alpha();",
        "-let beta = old_beta();",
        "+// a brand new comment line",
        "+let alpha = new_alpha();",
        "+let beta = new_beta();",
      ].join("\n"),
    });
    const { container } = render(<FileViewer />);
    const adds = [...container.querySelectorAll(".diff-line.add")];
    // The inserted comment has no partner, so nothing on it is marked; the
    // two rewritten lines pair with their own old versions.
    expect(adds[0].querySelector(".diff-word")).toBeNull();
    const marked = (el: Element) =>
      [...el.querySelectorAll(".diff-word")].map((w) => w.textContent).join("");
    expect(marked(adds[1])).toBe("new");
    expect(marked(adds[2])).toBe("new");
  });

  it("says when a large diff has its colours off, and turns them on", () => {
    const big = ["@@ -1,3001 +1,3001 @@"];
    for (let i = 0; i < 3001; i++) big.push(` const x${i} = ${i};`);
    useStore.setState({
      fileTab: { path: "src/main.ts" },
      diffContent: big.join("\n"),
    });
    const { container } = render(<FileViewer />);
    expect(screen.getByText(/Large diff: 3,002 lines/)).toBeInTheDocument();
    expect(container.querySelector(".hljs-keyword")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Turn colours on" }));
    expect(screen.queryByText(/Large diff/)).not.toBeInTheDocument();
    expect(container.querySelector(".hljs-keyword")).not.toBeNull();
    // Highlighting 3,000 lines is slow under a loaded full-suite run.
  }, 20_000);

  it("says an empty diff has no changes left, without line tools", () => {
    useStore.setState({ fileTab: { path: "src/main.rs" }, diffContent: "" });
    render(<FileViewer />);
    expect(screen.getByText("No changes left")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Changed lines only" }),
    ).not.toBeInTheDocument();
  });

  it("says a binary file changed instead of showing an empty diff", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "logo.png" },
      diffContent:
        "diff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ",
    });
    render(<FileViewer />);
    expect(screen.getByText("Binary file changed")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open file" }),
    ).toBeInTheDocument();
  });

  it("offers a new file as a plain file", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/new.rs" },
      diffContent:
        "diff --git a/src/new.rs b/src/new.rs\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.rs\n@@ -0,0 +1,2 @@\n+a\n+b",
    });
    const { container } = render(<FileViewer />);
    expect(screen.getByText("New file")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Show as file" }),
    ).toBeInTheDocument();
    // Nothing was left out of a new file.
    expect(container.querySelector(".diff-fold")).toBeNull();
  });

  it("badges the open file with its review-comment count", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,1 +1,1 @@\n+changed",
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "src/main.rs",
              line: 1,
              severity: "should-fix",
              title: "a",
              body: "",
            },
            {
              path: "src/main.rs",
              line: 1,
              severity: "fixed",
              title: "b",
              body: "",
            },
            { path: "other.ts", line: 1, severity: "", title: "c", body: "" },
          ],
        ],
      ]),
    });
    render(<FileViewer />);
    // Two on this file (both on line 1), not the third from another file.
    expect(screen.getByText("2 comments")).toBeInTheDocument();
  });

  it("shows no comment badge when the file has no findings", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,1 +1,1 @@\n+changed",
      reviewFindings: new Map([["corral/hulling", []]]),
    });
    render(<FileViewer />);
    expect(screen.queryByText(/^\d+ comments?$/)).not.toBeInTheDocument();
  });

  it("hides a dismissed finding and drops the jump controls with it", () => {
    const finding = {
      path: "src/main.rs",
      line: 1,
      severity: "should-fix" as const,
      title: "Off by one",
      body: "",
    };
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,1 +1,1 @@\n+changed",
      reviewFindings: new Map([["corral/hulling", [finding]]]),
      dismissedFindings: new Map([
        ["corral/hulling", new Set(["src/main.rs:1:Off by one:0"])],
      ]),
    });
    const { container } = render(<FileViewer />);
    expect(container.querySelector(".diff-finding")).toBeNull();
    // Badge and jump buttons are gone: nothing left to jump to.
    expect(
      screen.queryByRole("button", { name: "Next comment" }),
    ).not.toBeInTheDocument();
  });

  it("shows no comment affordance over a preview with no findings", () => {
    useStore.setState({
      fileTab: { path: "README.md" },
      selectedId: "corral/hulling",
      fileContent: { kind: "text", text: "# hi" },
      reviewFindings: new Map([["corral/hulling", []]]),
    });
    render(<FileViewer />);
    expect(screen.queryByText(/^\d+ comments?$/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Show diff with review comments" }),
    ).not.toBeInTheDocument();
  });

  it("shows a preview's comment count with a way to open the diff", async () => {
    // A preview renders no comment rows, so jump buttons there would promise
    // jumps that go nowhere. But the comments still exist — a file opened from
    // the Files tree always previews — so the count stays, and the way to read
    // them is an explicit "Show diff" instead of prev/next.
    useStore.setState({
      fileTab: { path: "README.md" },
      selectedId: "corral/hulling",
      worktrees: [wt],
      fileContent: { kind: "text", text: "# hi" },
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "README.md",
              line: 1,
              severity: "should-fix",
              title: "t",
              body: "",
            },
          ],
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation(
      (async () => "--- a/README.md\n+++ b/README.md\n") as never,
    );
    render(<FileViewer />);
    expect(screen.getByText("1 comment")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Next comment" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Show diff with review comments" }),
    );
    await vi.waitFor(() => {
      expect(useStore.getState().diffContent).toContain("+++ b/README.md");
    });
  });

  it("shows jump-to-comment controls when the file has findings", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,2 +1,2 @@\n context\n+added line",
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "src/main.rs",
              line: 2,
              severity: "should-fix",
              title: "t",
              body: "",
            },
          ],
        ],
      ]),
    });
    render(<FileViewer />);
    expect(
      screen.getByRole("button", { name: "Previous comment" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Next comment" }),
    ).toBeInTheDocument();
  });

  it("offers Add to chat and dismiss on a comment", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,1 +1,1 @@\n+added",
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "src/main.rs",
              line: 1,
              severity: "should-fix",
              title: "t",
              body: "",
            },
          ],
        ],
      ]),
    });
    render(<FileViewer />);
    expect(
      screen.getByRole("button", { name: "Add to chat" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Dismiss comment" }),
    ).toBeInTheDocument();
  });

  it("dismisses the exact row clicked, not its same-titled sibling", async () => {
    // Two findings, same line and title, different bodies. Clicking the
    // second's dismiss must hide the second — the occurrence id has to follow
    // the row, not a shared location.
    useStore.setState({
      worktrees: [wt],
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,1 +1,1 @@\n+x",
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "src/main.rs",
              line: 1,
              severity: "should-fix",
              title: "T",
              body: "first",
            },
            {
              path: "src/main.rs",
              line: 1,
              severity: "should-fix",
              title: "T",
              body: "second",
            },
          ],
        ],
      ]),
    });
    const { container } = render(<FileViewer />);
    const rows = container.querySelectorAll(".diff-finding");
    expect(rows).toHaveLength(2);
    const ids = [...rows].map((r) => r.getAttribute("data-finding-id"));
    expect(new Set(ids).size).toBe(2);
    // Clicking the second row's dismiss records the second id — proving the
    // row carries the id it dismisses (the pre-fix bug dismissed the first).
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const dismissButtons = screen.getAllByRole("button", {
      name: "Dismiss comment",
    });
    expect(dismissButtons).toHaveLength(2);
    act(() => {
      fireEvent.click(dismissButtons[1]);
    });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("dismiss_review_finding", {
        project: "corral",
        feature: "hulling",
        id: ids[1],
      }),
    );
  });

  it("orders file-level findings by severity, not title", () => {
    // Orphan (line 0) findings with no diff row: a blocking one must not be
    // buried under an alphabetically-earlier note.
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,1 +1,1 @@\n+x",
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "src/main.rs",
              line: 0,
              severity: "note",
              title: "Aaa note",
              body: "",
            },
            {
              path: "src/main.rs",
              line: 0,
              severity: "blocking",
              title: "Zzz blocking",
              body: "",
            },
          ],
        ],
      ]),
    });
    const { container } = render(<FileViewer />);
    const orphanRows = container.querySelectorAll(
      ".diff-findings-orphans .diff-finding",
    );
    expect(orphanRows).toHaveLength(2);
    // Blocking first despite sorting last alphabetically.
    expect(orphanRows[0].textContent).toContain("Zzz blocking");
  });

  it("renders a published finding inline under its line", () => {
    // A hunk starting at new-side line 1, with the finding on line 2.
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,2 +1,2 @@\n context\n+added line",
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "src/main.rs",
              line: 2,
              severity: "should-fix",
              title: "Off by one",
              body: "This skips the last element.",
            },
          ],
        ],
      ]),
    });
    const { container } = render(<FileViewer />);
    const finding = container.querySelector(".diff-finding.fix");
    expect(finding).not.toBeNull();
    expect(finding?.textContent).toContain("Off by one");
    expect(finding?.textContent).toContain("skips the last element");
    // It sits under the added line (new-side line 2), not the file top.
    const rows = container.querySelectorAll(".diff-row");
    const lastRow = rows[rows.length - 1];
    expect(lastRow?.textContent).toContain("added line");
    expect(lastRow?.querySelector(".diff-finding")).not.toBeNull();
  });

  it("shows findings for a line the diff doesn't render instead of dropping them", () => {
    useStore.setState({
      fileTab: { path: "src/main.rs" },
      selectedId: "corral/hulling",
      diffContent: "@@ -1,1 +1,1 @@\n+changed",
      reviewFindings: new Map([
        [
          "corral/hulling",
          [
            {
              path: "src/main.rs",
              line: 99,
              severity: "blocking",
              title: "Elsewhere",
              body: "",
            },
          ],
        ],
      ]),
    });
    const { container } = render(<FileViewer />);
    const orphans = container.querySelector(".diff-findings-orphans");
    expect(orphans?.textContent).toContain("Elsewhere");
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

    fireEvent.click(screen.getByRole("button", { name: "Changed lines only" }));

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
    fireEvent.click(screen.getByRole("button", { name: "Changed lines only" }));
    expect(screen.getByText("No changed lines to show.")).toBeInTheDocument();
  });

  it("has no file prev/next buttons — the Changes list is the navigation", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/main.rs" },
      diffContent: "@@ -1,1 +1,1 @@\n+changed",
      changes: {
        base: "main",
        files: [
          {
            path: "src/main.rs",
            status: "modified",
            old_path: null,
            staged: false,
            index_state: "unstaged" as const,
            sync_state: "uncommitted",
            dirty: true,
            added: 1,
            removed: 0,
          },
        ],
      },
    });
    render(<FileViewer />);
    expect(screen.queryByRole("button", { name: /changed file/ })).toBeNull();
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

  describe("comment navigation", () => {
    // j/k step between this file's review comments, not between files —
    // file-to-file navigation is clicking a row in the Changes pane.
    function selectWithComments() {
      useStore.setState({
        worktrees: [wt],
        selectedId: "corral/hulling",
        activeTab: "file",
        fileTab: { path: "src/main.rs" },
        diffContent: "@@ -1,4 +1,4 @@\n a\n+b\n c\n+d",
        reviewFindings: new Map([
          [
            "corral/hulling",
            [
              {
                path: "src/main.rs",
                line: 2,
                severity: "should-fix",
                title: "one",
                body: "",
              },
              {
                path: "src/main.rs",
                line: 4,
                severity: "question",
                title: "two",
                body: "",
              },
            ],
          ],
        ]),
      });
    }

    it("j moves the jump cursor to the first comment", async () => {
      selectWithComments();
      const { container } = render(<FileViewer />);
      // Nothing is flashed before the first jump.
      expect(container.querySelector(".diff-finding.flash")).toBeNull();
      fireEvent.keyDown(window, { key: "j" });
      // The jump lands on (and flashes) the first comment's row — proving the
      // handler actually does something, not just that it doesn't load a file.
      await vi.waitFor(() => {
        const flashed = container.querySelector(".diff-finding.flash");
        expect(flashed).not.toBeNull();
        expect(flashed?.textContent).toContain("one");
      });
    });

    it("leaves the arrow keys to the diff body's own scrolling", () => {
      // Binding ↓/↑ to comment jumps stole normal scrolling from any file
      // with a comment. Only j/k step comments now — proved by the event not
      // being default-prevented. (Asserting merely "no file_diff" would pass
      // with the old binding too, since jumping never loaded a file.)
      selectWithComments();
      render(<FileViewer />);
      const down = new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(down);
      const up = new KeyboardEvent("keydown", {
        key: "ArrowUp",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(up);
      expect(down.defaultPrevented).toBe(false);
      expect(up.defaultPrevented).toBe(false);
    });

    it("prevents default on j/k so the diff doesn't also scroll", () => {
      selectWithComments();
      render(<FileViewer />);
      const j = new KeyboardEvent("keydown", {
        key: "j",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(j);
      expect(j.defaultPrevented).toBe(true);
    });

    it("ignores j/k typed into an input", () => {
      selectWithComments();
      render(<FileViewer />);
      // Opening the diff reads the worktree's copy for the folds; only what
      // the keystroke does counts here.
      vi.mocked(invoke).mockClear();
      const input = document.createElement("input");
      document.body.appendChild(input);
      fireEvent.keyDown(input, { key: "j" });
      expect(invoke).not.toHaveBeenCalled();
      input.remove();
    });
  });
});

describe("FileViewer find-in-file (DEV-83)", () => {
  function openWithDiff(content: string) {
    useStore.setState({
      activeTab: "file",
      fileTab: { path: "src/main.rs" },
      diffContent: content,
    });
    return render(<FileViewer />);
  }

  function pressCmdF() {
    fireEvent.keyDown(window, { key: "f", metaKey: true });
  }

  it("opens on Cmd/Ctrl+F and types a query, highlighting matches", () => {
    openWithDiff("+alpha beta\n-gamma alpha\n+delta");
    expect(screen.queryByLabelText("Find in file")).not.toBeInTheDocument();

    pressCmdF();
    const input = screen.getByLabelText("Find in file");
    fireEvent.change(input, { target: { value: "alpha" } });

    // Two matching lines, and the count reads 1-based.
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    const marks = document.querySelectorAll("mark.find-hit");
    expect(marks.length).toBe(2);
    expect(marks[0].textContent).toBe("alpha");
  });

  it("steps through matches with Enter and wraps", () => {
    openWithDiff("+one\n+one\n+one");
    pressCmdF();
    const input = screen.getByLabelText("Find in file");
    fireEvent.change(input, { target: { value: "one" } });
    expect(screen.getByText("1 of 3")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("2 of 3")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    // Shift+Enter from the first wraps to the last.
    expect(screen.getByText("3 of 3")).toBeInTheDocument();
  });

  it("reports No results and marks nothing for a miss", () => {
    openWithDiff("+alpha");
    pressCmdF();
    fireEvent.change(screen.getByLabelText("Find in file"), {
      target: { value: "zzz" },
    });
    expect(screen.getByText("No results")).toBeInTheDocument();
    expect(document.querySelectorAll("mark.find-hit").length).toBe(0);
  });

  it("Escape closes the bar without closing the File tab", () => {
    openWithDiff("+alpha");
    pressCmdF();
    const input = screen.getByLabelText("Find in file");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("Find in file")).not.toBeInTheDocument();
    // The tab is still on File — the app-wide Escape would have closed it.
    expect(useStore.getState().activeTab).toBe("file");
  });

  it("Escape with the real global shortcuts mounted closes only the bar", () => {
    // The bug this guards: `useGlobalShortcuts` binds Escape on `document`,
    // which fires *before* React's synthetic `onKeyDown` — so the bar has to
    // claim Escape rather than rely on `stopPropagation`. Mounting the real
    // hook is what makes this assertion able to fail (the test above, without
    // it, structurally cannot).
    function Harness() {
      useGlobalShortcuts();
      return <FileViewer />;
    }
    useStore.setState({
      activeTab: "file",
      fileTab: { path: "src/main.rs" },
      diffContent: "+alpha",
    });
    render(<Harness />);
    pressCmdF();
    fireEvent.keyDown(screen.getByLabelText("Find in file"), {
      key: "Escape",
    });
    expect(screen.queryByLabelText("Find in file")).not.toBeInTheDocument();
    expect(useStore.getState().activeTab).toBe("file");

    // And once the bar is gone, Escape closes the tab again — the claim is
    // released on unmount, not left stuck on.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(useStore.getState().activeTab).not.toBe("file");
  });

  it("scrolling follows the active match in a preview body too", async () => {
    // A text preview renders its own `<pre>`, not the diff one — the scroller
    // has to cover both or stepping moves the counter but not the view.
    const scrollIntoView = vi.fn();
    // jsdom has no scrollIntoView at all.
    Element.prototype.scrollIntoView = scrollIntoView;
    useStore.setState({
      activeTab: "file",
      fileTab: { path: "notes.txt" },
      fileContent: { kind: "text", text: "one\ntwo one\nthree" },
    });
    render(<FileViewer />);
    pressCmdF();
    const input = screen.getByLabelText("Find in file");
    fireEvent.change(input, { target: { value: "one" } });
    scrollIntoView.mockClear();

    fireEvent.keyDown(input, { key: "Enter" });
    // The scroll is deferred a frame; let it run.
    await act(
      () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    // The second match's line is scrolled to, wherever it lives in the tree.
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("marks the active match in a preview body", () => {
    useStore.setState({
      activeTab: "file",
      fileTab: { path: "notes.txt" },
      fileContent: { kind: "text", text: "alpha\nbeta alpha" },
    });
    const { container } = render(<FileViewer />);
    pressCmdF();
    fireEvent.change(screen.getByLabelText("Find in file"), {
      target: { value: "alpha" },
    });
    expect(container.querySelectorAll("mark.find-hit").length).toBe(2);
  });

  it("doesn't open over a rendered markdown body, which has no searchable lines", () => {
    // Preview (not Source) draws prose, so a counter over the raw markdown
    // would report matches the user can't see.
    useStore.setState({
      activeTab: "file",
      fileTab: { path: "README.md" },
      fileContent: { kind: "text", text: "# Title\nalpha" },
    });
    render(<FileViewer />);
    pressCmdF();
    expect(screen.queryByLabelText("Find in file")).not.toBeInTheDocument();
  });

  it("opens seeded with a one-line selection", () => {
    openWithDiff("+alpha beta");
    const body = document.querySelector(".diff-body");
    expect(body).not.toBeNull();
    const range = document.createRange();
    const textNode = body?.querySelector(".diff-line.add")?.lastChild;
    if (textNode) {
      range.selectNodeContents(textNode);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
    }

    pressCmdF();
    expect(screen.getByLabelText("Find in file")).toHaveValue("alpha beta");
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    window.getSelection()?.removeAllRanges();
  });

  it("closes the bar when a Source view flips back to a rendered preview", () => {
    // Source has lines and Preview doesn't; the bar must not stay open
    // reporting matches over prose it can't mark.
    useStore.setState({
      activeTab: "file",
      fileTab: { path: "README.md" },
      fileContent: { kind: "text", text: "# Title\nalpha" },
    });
    render(<FileViewer />);
    // Start in Source.
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    pressCmdF();
    expect(screen.getByLabelText("Find in file")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.queryByLabelText("Find in file")).not.toBeInTheDocument();
  });

  it("does nothing on Cmd+F while another tab is active", () => {
    useStore.setState({
      activeTab: "agent",
      fileTab: { path: "src/main.rs" },
      diffContent: "+alpha",
    });
    render(<FileViewer />);
    pressCmdF();
    expect(screen.queryByLabelText("Find in file")).not.toBeInTheDocument();
  });
});

describe("FileViewer folds and split view", () => {
  // A 30-line file, "l1" … "l30", with line 12 rewritten.
  const copyText = `${Array.from({ length: 30 }, (_, i) =>
    i === 11 ? "twelve" : `l${i + 1}`,
  ).join("\n")}\n`;
  const diff = [
    "@@ -9,7 +9,7 @@",
    " l9",
    " l10",
    " l11",
    "-l12",
    "+twelve",
    " l13",
    " l14",
    " l15",
  ].join("\n");

  function open(
    opts: { copy?: string; split?: boolean; content?: string } = {},
  ) {
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === "read_worktree_file"
        ? { kind: "text", text: opts.copy ?? copyText }
        : undefined,
    );
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      activeTab: "file",
      fileTab: { path: "src/main.rs" },
      diffContent: opts.content ?? diff,
      settings: {
        ...useStore.getState().settings,
        diff_split: opts.split ?? false,
      },
    });
    return render(<FileViewer />);
  }

  const lineNumbers = (container: HTMLElement) =>
    [...container.querySelectorAll(".diff-line.shown")].map(
      (el) => el.querySelector("button.diff-lineno")?.textContent,
    );

  it("opens a fold shorter than a step all at once", async () => {
    const { container } = open();
    // Lines 1–8, above the first change.
    const all = await screen.findByRole("button", { name: "Show all 8" });
    expect(screen.getByText("8 unchanged lines")).toBeInTheDocument();
    fireEvent.click(all);
    expect(lineNumbers(container)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
    ]);
    expect(screen.queryByText("8 unchanged lines")).not.toBeInTheDocument();
  });

  it("opens the first fold only toward the change below it", async () => {
    // The same change, eight lines further down: lines 1–16 are folded.
    const lines = copyText.split("\n");
    const shifted = `${[...Array.from({ length: 8 }, (_, i) => `x${i}`), ...lines].join("\n")}`;
    const { container } = open({
      copy: shifted,
      content: diff.replace("@@ -9,7 +9,7 @@", "@@ -17,7 +17,7 @@"),
    });
    const up = await screen.findByRole("button", {
      name: "Show 10 more lines above the change below",
    });
    // Nothing above it to grow down from.
    const first = container.querySelector(".diff-fold");
    expect(first?.textContent).toContain("16 unchanged lines");
    expect(first?.querySelectorAll("button")).toHaveLength(2);
    fireEvent.click(up);
    expect(lineNumbers(container)).toEqual(
      Array.from({ length: 10 }, (_, i) => String(7 + i)),
    );
    expect(screen.getByText("6 unchanged lines")).toBeInTheDocument();
  });

  it("folds the lines after the last change, opening toward it", async () => {
    const { container } = open();
    expect(
      await screen.findByText("15 lines more to the end"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Show 10 more lines below the change above",
      }),
    );
    expect(lineNumbers(container)).toEqual(
      Array.from({ length: 10 }, (_, i) => String(16 + i)),
    );
    expect(screen.getByText("5 lines more to the end")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show all 5" }));
    expect(screen.queryByText(/more to the end/)).not.toBeInTheDocument();
    expect(lineNumbers(container)).toHaveLength(15);
  });

  it("reads git's trailing newline as no line at all", async () => {
    const { container } = open({ content: `${diff}\n` });
    // No blank line 16 after the change, and the copy still matches.
    expect(
      await screen.findByText("15 lines more to the end"),
    ).toBeInTheDocument();
    const numbers = [...container.querySelectorAll("button.diff-lineno")].map(
      (b) => b.textContent,
    );
    expect(numbers[numbers.length - 1]).toBe("15");
  });

  it("leaves the folds as counts when the copy has moved on since the diff", async () => {
    open({ copy: copyText.replace("l13", "thirteen") });
    expect(screen.getByText("8 unchanged lines")).toBeInTheDocument();
    // Let the read land, then check nothing offers to open.
    await act(async () => {});
    expect(
      screen.queryByRole("button", { name: /more lines/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/more to the end/)).not.toBeInTheDocument();
  });

  it("sets a deletion beside the line that replaced it in split view", async () => {
    const { container } = open({ split: true });
    await screen.findByText("15 lines more to the end");
    const pair = [...container.querySelectorAll(".diff-split")].find((row) =>
      row.querySelector(".diff-line.del"),
    );
    expect(pair?.querySelector(".diff-line.del")?.textContent).toContain("l12");
    expect(pair?.querySelector(".diff-line.add")?.textContent).toContain(
      "twelve",
    );
    // A context line sits on both sides, numbered on each.
    const ctx = container.querySelector(".diff-split");
    expect(ctx?.querySelectorAll(".diff-line.ctx")).toHaveLength(2);
  });

  it("doesn't let one file's copy open another's folds", async () => {
    const { container } = open();
    await screen.findByText("15 lines more to the end");
    // Same diff text, different file, whose own read hasn't landed.
    vi.mocked(invoke).mockImplementation(() => new Promise(() => {}));
    act(() => useStore.setState({ fileTab: { path: "src/other.rs" } }));
    expect(screen.queryByText(/more to the end/)).not.toBeInTheDocument();
    expect(screen.getByText("8 unchanged lines")).toBeInTheDocument();
    // An end fold can't be placed without a copy that matches.
    expect(container.querySelector(".diff-fold-btn")).toBeNull();
  });

  it("closes the folds when a reloaded diff no longer matches the copy", async () => {
    // First the copy read refuses (the file moved on); then the diff
    // reloads to the same shape with a different line.
    open({ copy: copyText.replace("l13", "thirteen") });
    await act(async () => {});
    act(() =>
      useStore.setState({
        diffContent: diff.replace(" l13", " thirteen"),
      }),
    );
    expect(screen.getByText("8 unchanged lines")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /more lines/ }),
    ).not.toBeInTheDocument();
  });

  it("marks the active match on the pair's row in split view", () => {
    const { container } = open({ split: true });
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    fireEvent.change(screen.getByLabelText("Find in file"), {
      target: { value: "twelve" },
    });
    const row = container.querySelector(".diff-row.find-current");
    expect(row?.querySelector(".diff-split .diff-line.add mark")).toBeTruthy();
  });

  it("copies only the worktree number in split view, or a deletion's base one", async () => {
    const { container } = open({ split: true });
    await screen.findByText("15 lines more to the end");
    const pair = [...container.querySelectorAll(".diff-split")].find((row) =>
      row.querySelector(".diff-line.del"),
    );
    const del = pair?.querySelector(".diff-line.del");
    expect(del?.querySelectorAll("button.diff-lineno").length).toBe(1);
    expect(
      del?.querySelector("button.diff-lineno")?.getAttribute("aria-label"),
    ).toContain(":12");
    // Only the worktree's number copies on the addition; the base side is
    // bare text, as in the unified gutter.
    const add = pair?.querySelector(".diff-line.add");
    expect(add?.querySelectorAll("button.diff-lineno")).toHaveLength(1);
    // A context line copies on the right, not on the left.
    const left = container.querySelector(".diff-split .diff-line.ctx");
    const right = container.querySelectorAll(".diff-split .diff-line.ctx")[1];
    expect(left?.querySelectorAll("button.diff-lineno")).toHaveLength(0);
    expect(right?.querySelectorAll("button.diff-lineno")).toHaveLength(1);
  });

  it("pads the short side of an uneven run", () => {
    const { container } = open({
      split: true,
      content: "@@ -1,2 +1,3 @@\n a\n-b\n+B\n+C",
    });
    expect(container.querySelectorAll(".diff-line.pad")).toHaveLength(1);
  });

  it("switches layout from the toolbar, for every file", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Split" }));
    expect(useStore.getState().settings.diff_split).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Unified" }));
    expect(useStore.getState().settings.diff_split).toBe(false);
  });

  it("shows unified in a pane too narrow for two columns, and says so", () => {
    const Original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private cb: ResizeObserverCallback) {}
      observe() {
        this.cb(
          [{ contentRect: { width: 600 } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { container } = open({ split: true });
      expect(container.querySelector(".diff-split")).toBeNull();
      expect(screen.getByRole("button", { name: "Split" })).toBeDisabled();
      // Still chosen: a wider pane splits again.
      expect(useStore.getState().settings.diff_split).toBe(true);
    } finally {
      globalThis.ResizeObserver = Original;
    }
  });
});
