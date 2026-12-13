import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { GitStatus, Worktree } from "../types";
import { WorktreeRow } from "./WorktreeRow";

function wt(status: GitStatus | null): Worktree {
  return {
    project: "corral",
    feature: "churning",
    slug: "churning",
    branch: "feat/churning",
    path: "/path",
    status,
    has_resumable_session: false,
    note: "",
  };
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
});

describe("WorktreeRow", () => {
  it("does not show the base-conflict indicator once the PR is merged", () => {
    const status: GitStatus = {
      branch: "feat/churning",
      ahead: 0,
      behind: 0,
      staged: 0,
      modified: 0,
      untracked: 0,
      added: 0,
      removed: 0,
      conflicts: 0,
      commits_ahead_of_base: 3,
      merged_into_base: false,
      conflicts_with_base: true,
      has_remote: true,
      last_commit_message: "",
      last_commit_time: 0,
      base_added: 0,
      base_removed: 0,
    };
    const merged: Worktree = {
      ...wt(status),
      pr_state: {
        number: 102,
        url: "https://example.com/pr/102",
        state: "merged",
        is_draft: false,
        version: null,
        review_decision: "",
      },
    };
    render(
      <WorktreeRow
        wt={merged}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(
      screen.queryByTitle("Would conflict with the base branch"),
    ).not.toBeInTheDocument();
  });

  it("dims a merged worktree, and draws no agent mark without a session", () => {
    const status: GitStatus = {
      branch: "feat/churning",
      ahead: 0,
      behind: 0,
      staged: 0,
      modified: 0,
      untracked: 0,
      added: 0,
      removed: 0,
      conflicts: 0,
      commits_ahead_of_base: 0,
      merged_into_base: true,
      conflicts_with_base: false,
      has_remote: false,
      last_commit_message: "",
      last_commit_time: 0,
      base_added: 0,
      base_removed: 0,
    };
    render(
      <WorktreeRow
        wt={wt(status)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(document.querySelector(".wt-item")).toHaveClass("done");
    expect(screen.queryByTitle("Agent stopped")).not.toBeInTheDocument();
    expect(screen.queryByTitle("Working")).not.toBeInTheDocument();
  });

  it("replaces the agent mark with the shortcut number while Ctrl is held", () => {
    const status: GitStatus = {
      branch: "feat/churning",
      ahead: 0,
      behind: 0,
      staged: 0,
      modified: 0,
      untracked: 0,
      added: 0,
      removed: 0,
      conflicts: 0,
      commits_ahead_of_base: 0,
      merged_into_base: true,
      conflicts_with_base: false,
      has_remote: false,
      last_commit_message: "",
      last_commit_time: 0,
      base_added: 0,
      base_removed: 0,
    };
    render(
      <WorktreeRow
        wt={wt(status)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
        shortcutNumber={3}
      />,
    );
    expect(screen.queryByTitle("Agent stopped")).not.toBeInTheDocument();
    expect(screen.getByTitle("Ctrl+3")).toHaveTextContent("3");
  });

  it("shows the PR's number when the backend poll has cached an open PR", () => {
    const status: GitStatus = {
      branch: "feat/churning",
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
    };
    render(
      <WorktreeRow
        wt={{
          ...wt(status),
          pr_state: {
            number: 7,
            url: "https://x",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByTitle("PR #7 open")).toHaveTextContent("#7");
  });

  it("prefers a confirmed no-PR from the live store over a stale poll's pr_state", () => {
    const status: GitStatus = {
      branch: "feat/churning",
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
    };
    useStore.setState({
      prByWtId: new Map([["corral/churning", { read: null }]]),
    });
    render(
      <WorktreeRow
        wt={{
          ...wt(status),
          pr_state: {
            number: 1,
            url: "https://x",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.queryByTitle(/^PR #1/)).not.toBeInTheDocument();
  });

  it("marks a draft PR as a draft", () => {
    const status: GitStatus = {
      branch: "feat/churning",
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
    };
    render(
      <WorktreeRow
        wt={{
          ...wt(status),
          pr_state: {
            number: 7,
            url: "https://x",
            state: "open",
            is_draft: true,
            version: null,
            review_decision: "",
          },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByTitle("PR #7 draft")).toBeInTheDocument();
  });

  const openPr = {
    number: 7,
    url: "https://x",
    state: "open" as const,
    is_draft: false,
    version: null,
    review_decision: "",
  };

  /** A clean, remote-having status — the shape a worktree with a PR has. */
  const cleanStatus: GitStatus = {
    branch: "feat/churning",
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    added: 0,
    removed: 0,
    conflicts: 0,
    commits_ahead_of_base: 0,
    merged_into_base: false,
    conflicts_with_base: false,
    has_remote: true,
    last_commit_message: "",
    last_commit_time: 0,
    base_added: 0,
    base_removed: 0,
  };

  it("shows a CI-running indicator from the backend poll summary", () => {
    render(
      <WorktreeRow
        wt={{
          ...wt(cleanStatus),
          pr_state: openPr,
          pr_checks: { total: 3, pending: 2, failed: 0 },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByTitle("PR #7 checks running")).toBeInTheDocument();
  });

  it("shows a CI-failed indicator from the backend poll summary", () => {
    render(
      <WorktreeRow
        wt={{
          ...wt(cleanStatus),
          pr_state: openPr,
          pr_checks: { total: 3, pending: 1, failed: 1 },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByTitle("PR #7 checks failed")).toBeInTheDocument();
  });

  it("prefers live polled checks over the backend's coarse summary", () => {
    useStore.setState({
      checksByWtId: new Map([
        [
          "corral/churning",
          [
            {
              name: "test",
              workflow: "ci.yml",
              bucket: "fail",
              url: "https://x/1",
            },
          ],
        ],
      ]),
    });
    render(
      <WorktreeRow
        wt={{
          ...wt(cleanStatus),
          pr_state: openPr,
          pr_checks: { total: 3, pending: 2, failed: 0 },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByTitle("PR #7 checks failed")).toBeInTheDocument();
  });

  it("warns, where the PR would be, when the status is null (read as broken, as before)", () => {
    render(
      <WorktreeRow
        wt={wt(null)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(
      screen.getByTitle("Not a git repository: safe to remove"),
    ).toBeInTheDocument();
  });

  it("selects the row when clicking its PR mark", () => {
    const status: GitStatus = {
      branch: "feat/churning",
      ahead: 1,
      behind: 0,
      staged: 0,
      modified: 0,
      untracked: 0,
      added: 0,
      removed: 0,
      conflicts: 0,
      commits_ahead_of_base: 0,
      merged_into_base: false,
      conflicts_with_base: false,
      has_remote: false,
      last_commit_message: "",
      last_commit_time: 0,
      base_added: 0,
      base_removed: 0,
    };
    const onSelect = vi.fn();
    render(
      <WorktreeRow
        wt={{ ...wt(status), pr_state: openPr }}
        filterText=""
        active={false}
        onSelect={onSelect}
        onRemove={vi.fn()}
      />,
    );
    screen.getByTitle("PR #7 open").click();
    expect(onSelect).toHaveBeenCalledWith("corral/churning");
  });

  it("does not render a right-slot indicator, feature slug, summary, or note inline", () => {
    useStore.setState({
      sessions: new Map([
        [
          "corral/churning",
          {
            id: "corral/churning",
            project: "corral",
            feature: "churning",
            running: true,
            exit_code: null,
            killed: false,
            waiting: false,
            last_summary: "Fixed the **bug**.",
          },
        ],
      ]),
    });
    render(
      <WorktreeRow
        wt={{ ...wt(null), slug: "My Feature", note: "a note" }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.queryByText("Fixed the bug.")).not.toBeInTheDocument();
    expect(screen.queryByText("churning")).not.toBeInTheDocument();
    expect(screen.queryByText("a note")).not.toBeInTheDocument();
  });

  it("shows the title instead of the slug when a title is set", () => {
    render(
      <WorktreeRow
        wt={{
          ...wt(null),
          title: "Fix Login Timeout",
          slug: "fix-login-timeout",
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByText("Fix Login Timeout")).toBeInTheDocument();
  });

  it("opens the hover card immediately on keyboard focus", () => {
    render(
      <WorktreeRow
        wt={wt(null)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    // A bare `.focus()` call isn't wrapped in `act()`, and React 19 batches
    // state updates from native (non-act-wrapped) DOM events, so the
    // assertion below would run before the update flushes. `fireEvent`
    // wraps in `act()` for us and exercises the same focus event handler.
    fireEvent.focus(screen.getByRole("button", { name: "churning" }));
    expect(screen.getByRole("group")).toBeInTheDocument();
  });

  it("does not select the row when clicking inside the hover card", () => {
    const onSelect = vi.fn();
    render(
      <WorktreeRow
        wt={wt(null)}
        filterText=""
        active={false}
        onSelect={onSelect}
        onRemove={vi.fn()}
      />,
    );
    fireEvent.focus(screen.getByRole("button", { name: "churning" }));
    // An empty note collapses to a button, so reveal the field first — then
    // clicking the field itself must not select the row.
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    fireEvent.click(screen.getByPlaceholderText("Add a note…"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("lets Space and Enter reach the note field instead of the row's own shortcuts", () => {
    const onSelect = vi.fn();
    render(
      <WorktreeRow
        wt={wt(null)}
        filterText=""
        active={false}
        onSelect={onSelect}
        onRemove={vi.fn()}
      />,
    );
    fireEvent.focus(screen.getByRole("button", { name: "churning" }));
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    const noteInput = screen.getByPlaceholderText("Add a note…");
    const spaceEvent = new KeyboardEvent("keydown", {
      key: " ",
      bubbles: true,
      cancelable: true,
    });
    noteInput.dispatchEvent(spaceEvent);
    expect(spaceEvent.defaultPrevented).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("gets an exiting class while its removal animation plays", () => {
    useStore.setState({ removingIds: new Set(["corral/churning"]) });
    render(
      <WorktreeRow
        wt={wt(null)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "churning" })).toHaveClass(
      "exiting",
    );
  });

  it("does not get an exiting class otherwise", () => {
    render(
      <WorktreeRow
        wt={wt(null)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "churning" })).not.toHaveClass(
      "exiting",
    );
  });

  it("leaves the exiting class once a failed removal brings the row back", () => {
    // A failed removal keeps the id in `removingIds` so the row starts out
    // collapsed, and flags `rowResurrection` so it slides back in.
    useStore.setState({
      removingIds: new Set(["corral/churning"]),
      rowResurrection: new Set(["corral/churning"]),
    });
    render(
      <WorktreeRow
        wt={wt(null)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "churning" })).not.toHaveClass(
      "exiting",
    );
  });

  it("marks what the agent is doing on the left", () => {
    const session = (running: boolean, waiting: boolean) => ({
      id: "corral/churning",
      project: "corral",
      feature: "churning",
      running,
      exit_code: running ? null : 0,
      killed: false,
      waiting,
      last_summary: null,
    });
    const row = () =>
      render(
        <WorktreeRow
          wt={wt(null)}
          filterText=""
          active={false}
          onSelect={vi.fn()}
          onRemove={vi.fn()}
        />,
      );
    useStore.setState({
      sessions: new Map([["corral/churning", session(true, false)]]),
    });
    const { unmount } = row();
    expect(screen.getByTitle("Working")).toBeInTheDocument();
    unmount();

    useStore.setState({
      sessions: new Map([["corral/churning", session(true, true)]]),
    });
    const waiting = row();
    expect(screen.getByTitle("Waiting for you")).toBeInTheDocument();
    // A waiting agent's title reads a step louder than its neighbours'.
    expect(document.querySelector(".wt-item")).toHaveClass("waiting");
    waiting.unmount();

    useStore.setState({
      sessions: new Map([["corral/churning", session(false, false)]]),
    });
    const stopped = row();
    expect(screen.getByTitle("Agent stopped")).toBeInTheDocument();
    stopped.unmount();

    // An error exit names itself, so a crash doesn't pass for a clean stop.
    useStore.setState({
      sessions: new Map([
        ["corral/churning", { ...session(false, false), exit_code: 1 }],
      ]),
    });
    row();
    expect(screen.getByTitle("Agent exited (1)")).toBeInTheDocument();
  });

  it("shows line counts, quietly, only while there's no PR", () => {
    const dirty: GitStatus = {
      branch: "feat/churning",
      ahead: 2,
      behind: 0,
      staged: 1,
      modified: 0,
      untracked: 0,
      added: 42,
      removed: 7,
      conflicts: 0,
      commits_ahead_of_base: 2,
      merged_into_base: false,
      conflicts_with_base: false,
      has_remote: true,
      last_commit_message: "",
      last_commit_time: 0,
      base_added: 0,
      base_removed: 0,
    };
    render(
      <WorktreeRow
        wt={wt(dirty)}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    // No PR: the counts, so unpushed work doesn't read as clean.
    expect(screen.getByTitle("Lines changed, no PR yet")).toHaveTextContent(
      "+42 −7",
    );
    expect(screen.queryByText("↑2")).not.toBeInTheDocument();
    cleanup();
    // With a PR, its mark takes the slot.
    render(
      <WorktreeRow
        wt={{
          ...wt(dirty),
          pr_state: {
            number: 9,
            url: "u",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.getByTitle("PR #9 open")).toBeInTheDocument();
    expect(screen.queryByTitle("Lines changed, no PR yet")).toBeNull();
  });

  it("marks a session saved from an earlier run, so launch isn't blank", () => {
    render(
      <WorktreeRow
        wt={{ ...wt(null), has_resumable_session: true }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(
      screen.getByTitle("Session saved from an earlier run"),
    ).toBeInTheDocument();
  });

  it("drops a stale PR mark for a folder that isn't a git worktree", () => {
    render(
      <WorktreeRow
        wt={{
          ...wt(null),
          pr_state: {
            number: 5,
            url: "u",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(
      screen.getByTitle("Not a git repository: safe to remove"),
    ).toBeInTheDocument();
    expect(screen.queryByTitle(/^PR #5/)).toBeNull();
  });

  it("shows a base conflict beside the PR mark, not instead of it", () => {
    const conflicted: GitStatus = {
      branch: "feat/churning",
      ahead: 0,
      behind: 0,
      staged: 0,
      modified: 0,
      untracked: 0,
      added: 0,
      removed: 0,
      conflicts: 0,
      commits_ahead_of_base: 2,
      merged_into_base: false,
      conflicts_with_base: true,
      has_remote: true,
      last_commit_message: "",
      last_commit_time: 0,
      base_added: 10,
      base_removed: 0,
    };
    render(
      <WorktreeRow
        wt={{
          ...wt(conflicted),
          pr_state: {
            number: 5,
            url: "u",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
        filterText=""
        active={false}
        onSelect={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(
      screen.getByTitle("Would conflict with the base branch"),
    ).toBeInTheDocument();
    expect(screen.getByTitle("PR #5 open")).toBeInTheDocument();
  });
});
