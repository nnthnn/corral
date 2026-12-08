import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import * as worktrees from "../lib/worktrees";
import { useStore } from "../store";
import type { GitStatus, PrInfo, Worktree } from "../types";
import { RebaseButton, rebaseButtonState } from "./RebaseButton";

vi.mock("../lib/worktrees", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/worktrees")>(
      "../lib/worktrees",
    );
  return {
    ...actual,
    rebaseWorktree: vi.fn(),
    askClaudeToRebase: vi.fn().mockResolvedValue(undefined),
  };
});

function wtWith(status: Partial<GitStatus> | null): Worktree {
  return {
    project: "p",
    feature: "f",
    slug: "f",
    branch: "feat/f",
    path: "/tmp/f",
    has_resumable_session: false,
    note: "",
    status: status && {
      branch: "feat/f",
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
      has_remote: false,
      last_commit_message: "",
      last_commit_time: 0,
      base_added: 0,
      base_removed: 0,
      ...status,
    },
  };
}

describe("rebaseButtonState", () => {
  it("is hidden when there's no status", () => {
    expect(rebaseButtonState(wtWith(null))).toEqual({ kind: "hidden" });
  });

  it("is hidden when there's no conflict", () => {
    expect(rebaseButtonState(wtWith({ conflicts_with_base: false }))).toEqual({
      kind: "hidden",
    });
  });

  it("shows a note when there's a conflict but the worktree is dirty", () => {
    expect(
      rebaseButtonState(wtWith({ conflicts_with_base: true, modified: 1 })),
    ).toEqual({
      kind: "note",
      text: "Uncommitted changes",
    });
  });

  it("offers to rebase when there's a conflict and the worktree is clean", () => {
    expect(rebaseButtonState(wtWith({ conflicts_with_base: true }))).toEqual({
      kind: "rebase",
    });
  });

  it("is hidden once the branch is merged, even while it still conflicts", () => {
    // The merged check lives inside `rebaseButtonState`, so callers that don't
    // thread `prInfo`/`justMerged` through still get it for a squash merge the
    // local ancestry check can see.
    expect(
      rebaseButtonState(
        wtWith({ conflicts_with_base: true, merged_into_base: true }),
      ),
    ).toEqual({ kind: "hidden" });
    // …and with the caller's live PR/justMerged, for a squash merge it can't.
    expect(
      rebaseButtonState(
        wtWith({ conflicts_with_base: true, has_remote: true }),
        {
          number: 1,
          url: "https://github.com/x/y/pull/1",
          state: "merged",
          is_draft: false,
          version: null,
          review_decision: "",
        },
        false,
      ),
    ).toEqual({ kind: "hidden" });
    expect(
      rebaseButtonState(wtWith({ conflicts_with_base: true }), null, true),
    ).toEqual({ kind: "hidden" });
  });

  it("keeps offering a rebase when a merged PR has post-merge edits", () => {
    // Dirty vetoes "merged" (same rule as `isMergeComplete`), so the fix for
    // "work landed after the merge is still work" reaches this button too.
    expect(
      rebaseButtonState(
        wtWith({ conflicts_with_base: true, has_remote: true, modified: 1 }),
        {
          number: 1,
          url: "https://github.com/x/y/pull/1",
          state: "merged",
          is_draft: false,
          version: null,
          review_decision: "",
        },
        false,
      ),
    ).toEqual({ kind: "note", text: "Uncommitted changes" });
  });
});

describe("RebaseButton", () => {
  beforeEach(() => {
    useStore.setState(useStore.getInitialState());
    // The rendered button only acts on a known PR record (DEV-81); these
    // cases are about the rebase itself, so give it a live "no PR" answer.
    useStore.setState({
      prByWtId: new Map([["p/f", { read: null }]]),
    });
    vi.mocked(worktrees.rebaseWorktree).mockReset();
    vi.mocked(worktrees.askClaudeToRebase)
      .mockReset()
      .mockResolvedValue(undefined);
  });

  it("defaults to direct mode, calling rebaseWorktree", () => {
    render(<RebaseButton wt={wtWith({ conflicts_with_base: true })} />);
    fireEvent.click(screen.getByText("Rebase"));
    expect(worktrees.rebaseWorktree).toHaveBeenCalled();
    expect(worktrees.askClaudeToRebase).not.toHaveBeenCalled();
  });

  it("shows a note instead of a button when the worktree is dirty", () => {
    render(
      <RebaseButton wt={wtWith({ conflicts_with_base: true, modified: 1 })} />,
    );
    expect(screen.getByText("Uncommitted changes")).toBeInTheDocument();
    expect(screen.queryByText("Rebase")).not.toBeInTheDocument();
  });

  it("in chat mode, asks Claude to rebase instead of rebasing directly", () => {
    const wt = wtWith({ conflicts_with_base: true });
    render(<RebaseButton wt={wt} mode="chat" base="main" />);
    fireEvent.click(screen.getByText("Rebase"));
    expect(worktrees.askClaudeToRebase).toHaveBeenCalledWith(wt, "main");
    expect(worktrees.rebaseWorktree).not.toHaveBeenCalled();
  });

  it("in chat mode without a detected base, is disabled", () => {
    render(
      <RebaseButton
        wt={wtWith({ conflicts_with_base: true })}
        mode="chat"
        base={null}
      />,
    );
    expect(screen.getByText("Rebase")).toBeDisabled();
  });

  it("hides the button when a squash-merged PR is known, even though the branch still conflicts", () => {
    const prInfo: PrInfo = {
      number: 12,
      url: "https://github.com/o/r/pull/12",
      state: "merged",
      is_draft: false,
      version: null,
      review_decision: "",
    };
    useStore.setState({
      prByWtId: new Map([["p/f", { read: statusOnlyRead(prInfo) }]]),
    });
    render(
      <RebaseButton
        wt={wtWith({
          conflicts_with_base: true,
          commits_ahead_of_base: 3,
          has_remote: true,
        })}
        mode="chat"
        base="main"
      />,
    );
    expect(screen.queryByText("Rebase")).not.toBeInTheDocument();
  });

  it("still offers a rebase while the PR is open", () => {
    const prInfo: PrInfo = {
      number: 12,
      url: "https://github.com/o/r/pull/12",
      state: "open",
      is_draft: false,
      version: null,
      review_decision: "",
    };
    useStore.setState({
      prByWtId: new Map([["p/f", { read: statusOnlyRead(prInfo) }]]),
    });
    render(
      <RebaseButton
        wt={wtWith({ conflicts_with_base: true, has_remote: true })}
        mode="chat"
        base="main"
      />,
    );
    expect(screen.getByText("Rebase")).toBeInTheDocument();
  });

  it("hides the button when local ancestry says the branch is merged", () => {
    render(
      <RebaseButton
        wt={wtWith({ conflicts_with_base: true, merged_into_base: true })}
      />,
    );
    expect(screen.queryByText("Rebase")).not.toBeInTheDocument();
  });

  it("hides the button until the PR record is known, even for a conflict", () => {
    // DEV-81: with no record this app-run, `prInfo` is at best the coarse
    // poll's stale answer, and a squash-merged PR it still calls "open" would
    // invite a rebase onto the base the branch already landed in. The local
    // merged check still works without the record (previous test); this one
    // is a branch local ancestry can't settle.
    useStore.setState({ prByWtId: new Map() });
    render(
      <RebaseButton
        wt={wtWith({ conflicts_with_base: true, has_remote: true })}
        mode="chat"
      />,
    );
    expect(screen.queryByText("Rebase")).not.toBeInTheDocument();
  });

  it("hides the button for a poll-reported merge with no record", () => {
    // Same one-way evidence `MergeButton`/`Detail` honour: a merged PR has
    // nothing left to rebase, and a local-only worktree never gets a record.
    // This one hides via the state rule (`isMergeComplete`), not the gate.
    useStore.setState({ prByWtId: new Map() });
    render(
      <RebaseButton
        wt={{
          ...wtWith({ conflicts_with_base: true, has_remote: true }),
          pr_state: {
            number: 12,
            url: "https://github.com/o/r/pull/12",
            state: "merged",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
        mode="chat"
      />,
    );
    expect(screen.queryByText("Rebase")).not.toBeInTheDocument();
  });

  it("stays hidden while the PR record is still unknown", () => {
    // The gate at the top of `RebaseButton`, not `rebaseButtonState`: with no
    // live record and no poll-reported merge there is nothing to decide from,
    // so the button waits for `syncPr` rather than acting on a poll-reported
    // open PR that could hide a merge (DEV-81). Pinned here because the
    // decision moved out of the pure state function, where the rest of this
    // suite looks for it — a future "why is this hidden?" should find it.
    useStore.setState({ prByWtId: new Map() });
    render(
      <RebaseButton
        wt={wtWith({ conflicts_with_base: true, has_remote: true })}
        mode="chat"
      />,
    );
    expect(screen.queryByText("Rebase")).not.toBeInTheDocument();
  });
});
