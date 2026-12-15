import { invoke } from "@tauri-apps/api/core";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { DeleteDialog } from "./DeleteDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const wt: Worktree = {
  project: "corral",
  feature: "hulling",
  slug: "hulling",
  branch: "feat/hulling",
  path: "/path/hulling",
  status: {
    branch: "feat/hulling",
    ahead: 2,
    behind: 0,
    staged: 1,
    modified: 1,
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
  },
  has_resumable_session: false,
  note: "",
};

/** A live `SessionInfo` for `wt`'s key, in the shape the store holds. */
function liveSession(): SessionInfo {
  return {
    id: "corral/hulling",
    project: "corral",
    feature: "hulling",
    running: true,
    exit_code: null,
    killed: false,
    waiting: false,
    last_summary: null,
  };
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("DeleteDialog", () => {
  it("shows the target's identity, path, and dirty/ahead warnings", () => {
    useStore.setState({ deleteTarget: wt });
    render(<DeleteDialog />);
    expect(screen.getByText("hulling")).toBeInTheDocument();
    expect(screen.getByText("/path/hulling")).toBeInTheDocument();
    expect(screen.getByText(/2 uncommitted changes in it/)).toBeInTheDocument();
    // `git branch -d` decides whether the branch goes; the dialog says so
    // rather than predicting it.
    expect(screen.getByRole("checkbox")).toBeInTheDocument();
    expect(
      screen.getByText(/Git deletes it only if it's fully merged/),
    ).toBeInTheDocument();
  });

  it("warns that a running agent will be stopped", () => {
    useStore.setState({
      deleteTarget: wt,
      sessions: new Map([["corral/hulling", liveSession()]]),
    });
    render(<DeleteDialog />);
    expect(
      screen.getByText(/Its running agent, which is stopped first/),
    ).toBeInTheDocument();
  });

  it("says nothing about an agent when none is running", () => {
    useStore.setState({ deleteTarget: wt });
    render(<DeleteDialog />);
    expect(screen.queryByText(/stopped first/)).not.toBeInTheDocument();
  });

  it("drops the warning when the agent stops while the dialog is open", () => {
    useStore.setState({
      deleteTarget: wt,
      sessions: new Map([["corral/hulling", liveSession()]]),
    });
    render(<DeleteDialog />);
    expect(screen.getByText(/stopped first/)).toBeInTheDocument();
    act(() => {
      useStore.setState({ sessions: new Map() });
    });
    expect(screen.queryByText(/stopped first/)).not.toBeInTheDocument();
  });

  // The other direction: the agent starting after the dialog opened must bring
  // the warning in. Together with the test above, these pin the warning as a
  // function of current session state rather than of whatever was true when the
  // target was set — which is what the selector is there for.
  it("adds the warning when the agent starts while the dialog is open", () => {
    useStore.setState({ deleteTarget: wt });
    render(<DeleteDialog />);
    expect(screen.queryByText(/stopped first/)).not.toBeInTheDocument();
    act(() => {
      useStore.setState({
        sessions: new Map([["corral/hulling", liveSession()]]),
      });
    });
    expect(screen.getByText(/stopped first/)).toBeInTheDocument();
  });

  it("says a leftover directory is not a worktree, with no branch to delete", () => {
    const leftover: Worktree = {
      ...wt,
      status: null,
      status_error: "git failed: fatal: not a git repository",
    };
    useStore.setState({ deleteTarget: leftover });
    render(<DeleteDialog />);
    expect(
      screen.getByText(/so this only deletes the folder/),
    ).toBeInTheDocument();
    // Nothing to show: there is no branch for this folder, and no AHEAD /
    // uncommitted warnings to give.
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText("feat/hulling")).not.toBeInTheDocument();
    expect(screen.queryByText(/uncommitted/)).not.toBeInTheDocument();
  });

  it("closes immediately on submit, while the backend is still deleting", () => {
    useStore.setState({ deleteTarget: wt, worktrees: [wt] });
    // Never resolves: the backend is still working in the background.
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(() => {}));
    render(<DeleteDialog />);
    fireEvent.click(screen.getByText("Remove"));
    expect(useStore.getState().deleteTarget).toBeNull();
    expect(useStore.getState().removingIds.has("corral/hulling")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("remove_worktree", {
      project: "corral",
      feature: "hulling",
      deleteBranch: true,
    });
  });

  it("removes the worktree locally without a reload, cleaning up its session state", async () => {
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      sessions: new Map([
        [
          "corral/hulling",
          {
            id: "corral/hulling",
            project: "corral",
            feature: "hulling",
            running: false,
            exit_code: 0,
            killed: false,
            waiting: true,
            last_summary: null,
          },
        ],
      ]),
      selectedId: "corral/hulling",
    });
    vi.mocked(invoke).mockResolvedValueOnce(undefined); // remove_worktree
    render(<DeleteDialog />);
    fireEvent.click(screen.getByText("Remove"));
    expect(useStore.getState().deleteTarget).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    await waitFor(() =>
      expect(useStore.getState().sessions.has("corral/hulling")).toBe(false),
    );
    expect(useStore.getState().worktrees).toEqual([]);
    expect(useStore.getState().selectedId).toBeNull();
    // No `loadAll` follow-up: neither list_sessions nor list_worktrees ran.
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("respects unchecking 'also delete branch'", () => {
    useStore.setState({
      deleteTarget: wt,
      settings: {
        ...useStore.getState().settings,
        delete_branch_default: true,
      },
    });
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    render(<DeleteDialog />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByText("Remove"));
    expect(invoke).toHaveBeenCalledWith("remove_worktree", {
      project: "corral",
      feature: "hulling",
      deleteBranch: false,
    });
  });

  it("uses the default delete-branch setting for remove_worktree", () => {
    useStore.setState({
      deleteTarget: wt,
      settings: {
        ...useStore.getState().settings,
        delete_branch_default: true,
      },
    });
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    render(<DeleteDialog />);
    expect(screen.getByRole("checkbox")).toBeChecked();
    fireEvent.click(screen.getByText("Remove"));
    expect(invoke).toHaveBeenCalledWith("remove_worktree", {
      project: "corral",
      feature: "hulling",
      deleteBranch: true,
    });
  });

  it("says a deleted branch goes on origin too, closing an open PR, and lists what else is cleared", () => {
    const pushed: Worktree = {
      ...wt,
      title: "Hulling Grain",
      note: "check the sieve",
      has_resumable_session: true,
      pr_state: {
        number: 71,
        url: "u",
        state: "open",
        is_draft: false,
        version: null,
        review_decision: "",
      } as never,
      status: {
        ...(wt.status as NonNullable<Worktree["status"]>),
        has_remote: true,
      },
    };
    useStore.setState({
      deleteTarget: pushed,
      settings: {
        ...useStore.getState().settings,
        pinned_worktrees: ["corral/hulling"],
      },
    });
    render(<DeleteDialog />);
    const removed = screen.getByRole("region", { name: "Removed" });
    expect(removed).toHaveTextContent(
      "Corral deletes it on origin only if git deleted it here.",
    );
    expect(removed).toHaveTextContent("That closes PR #71.");
    expect(removed).toHaveTextContent(
      "Its notes, title, pin and saved agent session",
    );
    expect(screen.getByRole("region", { name: "Kept" })).toHaveTextContent(
      "PR #71 on GitHub",
    );
  });

  it("asks a leftover folder's removal with the default branch setting, as before", () => {
    const leftover: Worktree = {
      ...wt,
      status: null,
      status_error: "git failed: fatal: not a git repository",
    };
    useStore.setState({
      deleteTarget: leftover,
      worktrees: [leftover],
      settings: {
        ...useStore.getState().settings,
        delete_branch_default: true,
      },
    });
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(() => {}));
    render(<DeleteDialog />);
    fireEvent.click(screen.getByText("Remove"));
    // The backend only drops an orphaned branch it proves nothing uses.
    expect(invoke).toHaveBeenCalledWith("remove_worktree", {
      project: "corral",
      feature: "hulling",
      deleteBranch: true,
    });
  });

  it("cancels without calling remove_worktree", () => {
    useStore.setState({ deleteTarget: wt });
    render(<DeleteDialog />);
    fireEvent.click(screen.getByText("Cancel"));
    expect(useStore.getState().deleteTarget).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  // The dead-button bug: a row whose removal is already in flight stays in the
  // sidebar for the collapse window, so its dialog can be reopened and its
  // Remove clicked again. That second confirm hits `removeWorktree`'s
  // already-claimed guard — which must still dismiss the dialog, or the click
  // does visibly nothing until the first removal happens to finish.
  it("closes on a re-confirm of a worktree already being removed", () => {
    useStore.setState({
      deleteTarget: wt,
      worktrees: [wt],
      removingIds: new Set(["corral/hulling"]),
    });
    render(<DeleteDialog />);
    fireEvent.click(screen.getByText("Remove"));
    expect(useStore.getState().deleteTarget).toBeNull();
    // The first call owns the removal; this one must not fire a second one.
    expect(invoke).not.toHaveBeenCalled();
  });

  it("surfaces a failed removal as a toast once the row has come back", async () => {
    useStore.setState({ deleteTarget: wt, worktrees: [wt] });
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "remove_worktree") throw new Error("boom");
      if (cmd === "list_worktrees") return [wt];
      return undefined;
    });
    render(<DeleteDialog />);
    fireEvent.click(screen.getByText("Remove"));
    // The dialog is gone either way — the user moved on.
    expect(useStore.getState().deleteTarget).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    await waitFor(() =>
      expect(useStore.getState().toasts).toContainEqual(
        expect.objectContaining({ kind: "error", output: "boom" }),
      ),
    );
    // And the row is back, not exiting.
    expect(useStore.getState().worktrees).toEqual([wt]);
    expect(useStore.getState().removingIds.has("corral/hulling")).toBe(false);
    expect(useStore.getState().rowResurrection.has("corral/hulling")).toBe(
      true,
    );
  });
});
