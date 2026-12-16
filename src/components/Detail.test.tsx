import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { Detail } from "./Detail";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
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
  vi.mocked(open).mockReset();
});

describe("Detail", () => {
  it("shows the home screen when wt is null", () => {
    render(<Detail wt={null} />);
    // No worktrees yet, so the home screen is the first-launch steps.
    expect(screen.getByText("Welcome to Corral")).toBeInTheDocument();
  });

  it("opens the add-project folder picker from the empty state", async () => {
    vi.mocked(open).mockResolvedValueOnce(null);
    render(<Detail wt={null} />);
    fireEvent.click(screen.getByText("Add existing repo"));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith({ directory: true, multiple: false }),
    );
  });

  it("hides the New worktree card when there are no projects", () => {
    useStore.setState({ projects: [] });
    render(<Detail wt={null} />);
    expect(screen.queryByText("New worktree")).not.toBeInTheDocument();
  });

  it("nudges the sidebar's add button when New worktree is clicked", () => {
    useStore.setState({ projects: ["corral"] });
    render(<Detail wt={null} />);
    fireEvent.click(screen.getByText("New worktree"));
    expect(useStore.getState().worktreeNudgeTarget).toBe("corral");
  });

  it("shows the no-agent-running state and starts the agent on click", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      id: "corral/hulling",
      project: "corral",
      feature: "hulling",
      running: true,
      exit_code: null,
      killed: false,
    });
    render(<Detail wt={wt} />);
    expect(screen.getByText("No agent in this pen.")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Start agent"));
    expect(invoke).toHaveBeenCalledWith("start_session", {
      project: "corral",
      feature: "hulling",
      fresh: false,
    });
  });

  it("shows the merged state once the branch is merged into base", async () => {
    const merged: Worktree = {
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
        commits_ahead_of_base: 0,
        merged_into_base: true,
        conflicts_with_base: false,
        has_remote: false,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={merged} />);
    expect(
      screen.getByText("Merged into the base branch."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No agent in this pen.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Remove"));
    await waitFor(() => expect(useStore.getState().deleteTarget).toBeTruthy());
  });

  it("does not show the merged state when merged_into_base is true but the worktree has uncommitted edits since", () => {
    const mergedButDirty: Worktree = {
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
        commits_ahead_of_base: 0,
        merged_into_base: true,
        conflicts_with_base: false,
        has_remote: false,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={mergedButDirty} />);
    expect(
      screen.queryByText("Merged into the base branch."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("No agent in this pen.")).toBeInTheDocument();
  });

  it("shows the merged state when GitHub reports the PR merged, even with local commits still ahead", async () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              number: 3,
              url: "https://x",
              state: "merged",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    const mergedViaGithub: Worktree = {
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
        // Simulates a squash merge: local ancestry never catches up.
        commits_ahead_of_base: 3,
        merged_into_base: false,
        conflicts_with_base: false,
        has_remote: true,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={mergedViaGithub} />);
    expect(
      screen.getByText("Merged into the base branch."),
    ).toBeInTheDocument();
  });

  it("offers Remove for a poll-reported merge when no live record answers", () => {
    // DEV-81: the poll's `pr_state` can be minutes stale, so it never decides
    // whether *work* is left. Removal is the exception: `git branch -d`
    // refuses an unmerged branch, so honouring a stale "merged" costs a
    // refusal at worst. A squash merge lives here — local ancestry never
    // catches up (`merged_into_base` false, commits still ahead) and a `gh`
    // that keeps failing never writes a record — so without this the view
    // says "No agent in this pen." while the sidebar and Changes pane offer
    // Remove.
    const mergedPollOnly: Worktree = {
      ...wt,
      pr_state: {
        number: 3,
        url: "https://x",
        state: "merged",
        is_draft: false,
        version: null,
        review_decision: "",
      },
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
        // Squash merge: local ancestry never catches up.
        commits_ahead_of_base: 3,
        merged_into_base: false,
        conflicts_with_base: false,
        has_remote: true,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={mergedPollOnly} />);
    expect(
      screen.getByText("Merged into the base branch."),
    ).toBeInTheDocument();
    expect(screen.getByText("Remove")).toBeInTheDocument();
  });

  it("shows the merged state from a live record before the poll catches up", () => {
    // A live `syncPr` answer is this app-run's own evidence, so it does show
    // the finished state even when the coarse poll hasn't been refreshed: the
    // poll's `pr_state` here still says "open".
    const selected: Worktree = {
      ...wt,
      pr_state: {
        number: 3,
        url: "https://x",
        state: "open",
        is_draft: false,
        version: null,
        review_decision: "",
      },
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
        commits_ahead_of_base: 3,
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
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              number: 3,
              url: "https://x",
              state: "merged",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    render(<Detail wt={selected} />);
    expect(
      screen.getByText("Merged into the base branch."),
    ).toBeInTheDocument();
  });

  it("does not read a merged verdict from the poll's pr_state once a record says it's open", () => {
    // The inverse of the test above: once `syncPr` has answered, the live
    // record wins over the poll — a PR reopened since the poll said "merged"
    // still has work in it, so the remove affordance goes away again.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              number: 3,
              url: "https://x",
              state: "open",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    const reopenedWt: Worktree = {
      ...wt,
      pr_state: {
        number: 3,
        url: "https://x",
        state: "merged",
        is_draft: false,
        version: null,
        review_decision: "",
      },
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
        commits_ahead_of_base: 3,
        merged_into_base: false,
        conflicts_with_base: false,
        has_remote: true,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={reopenedWt} />);
    expect(
      screen.queryByText("Merged into the base branch."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("No agent in this pen.")).toBeInTheDocument();
  });

  it("shows the merged state from the poll's pr_state once the live record confirms it", () => {
    // What the poll contributes is the earlier paint; once the record
    // `syncPr` wrote says merged, this view follows it.
    const mergedViaPoll = {
      number: 3,
      url: "https://x",
      state: "merged" as const,
      is_draft: false,
      version: null,
      review_decision: "",
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(mergedViaPoll) }],
      ]),
    });
    const mergedWt: Worktree = {
      ...wt,
      pr_state: mergedViaPoll,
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
        // Squash merge: local ancestry never catches up.
        commits_ahead_of_base: 3,
        merged_into_base: false,
        conflicts_with_base: false,
        has_remote: true,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={mergedWt} />);
    expect(
      screen.getByText("Merged into the base branch."),
    ).toBeInTheDocument();
  });

  it("does not claim merged for a remote worktree that is only locally an ancestor (DEV-66)", () => {
    // The reported disagreement: a remote worktree whose branch is an ancestor
    // of base but with no PR record and no pr_state. Local ancestry alone
    // (`isFullyMerged`) said merged here, so the empty state offered Remove
    // while the header still offered Open PR / Merge PR. `isMergeComplete`
    // treats a remote worktree's GitHub PR state as the only merger, so the
    // two surfaces now agree — this one falls through to the no-agent state.
    const remoteLocallyMerged: Worktree = {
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
        commits_ahead_of_base: 0,
        merged_into_base: true,
        conflicts_with_base: false,
        has_remote: true,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={remoteLocallyMerged} />);
    expect(
      screen.queryByText("Merged into the base branch."),
    ).not.toBeInTheDocument();
    expect(screen.getByText("No agent in this pen.")).toBeInTheDocument();
  });

  it("prefers a confirmed no-PR from the live store over a stale truthy wt.pr_state", () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: null }]]),
    });
    const mergedLocallyStalePrState: Worktree = {
      ...wt,
      pr_state: {
        number: 5,
        url: "https://x",
        state: "open",
        is_draft: false,
        version: null,
        review_decision: "",
      },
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
        commits_ahead_of_base: 0,
        merged_into_base: true,
        conflicts_with_base: false,
        has_remote: false,
        last_commit_message: "",
        last_commit_time: 0,
        base_added: 0,
        base_removed: 0,
      },
    };
    render(<Detail wt={mergedLocallyStalePrState} />);
    expect(
      screen.getByText("Merged into the base branch."),
    ).toBeInTheDocument();
  });
});

describe("Detail briefing", () => {
  const status = {
    branch: "feat/hulling",
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 2,
    untracked: 1,
    added: 0,
    removed: 0,
    conflicts: 0,
    commits_ahead_of_base: 4,
    merged_into_base: false,
    conflicts_with_base: false,
    has_remote: true,
    last_commit_message: "Tighten the clamped-jump test",
    last_commit_time: Math.floor(Date.now() / 1000) - 600,
    base_added: 120,
    base_removed: 7,
  };
  const briefed: Worktree = {
    ...wt,
    title: "Fix Settings Layout",
    status,
    has_resumable_session: true,
    note: "Waiting on the WebKit check",
  };

  it("says where the work stands before resuming", () => {
    useStore.setState({
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    render(<Detail wt={briefed} />);
    expect(screen.getByText("Fix Settings Layout")).toBeInTheDocument();
    expect(screen.getByText("feat/hulling")).toBeInTheDocument();
    expect(
      screen.getByText("Tighten the clamped-jump test"),
    ).toBeInTheDocument();
    expect(screen.getByText("4 commits ahead of main")).toBeInTheDocument();
    expect(screen.getByText("3 uncommitted")).toBeInTheDocument();
    expect(screen.getByText("2 modified · 1 untracked")).toBeInTheDocument();
    expect(screen.getByText("Waiting on the WebKit check")).toBeInTheDocument();
  });

  it("leads with the agent's last activity when the session left one", () => {
    useStore.setState({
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
            last_summary: "Fixed the settle check",
          },
        ],
      ]),
    } as never);
    render(<Detail wt={briefed} />);
    expect(screen.getByText("Last activity")).toBeInTheDocument();
    expect(screen.getByText("Fixed the settle check")).toBeInTheDocument();
    expect(
      screen.queryByText("Tighten the clamped-jump test"),
    ).not.toBeInTheDocument();
  });

  it("offers a fresh session beside Resume", () => {
    vi.mocked(invoke).mockResolvedValue({
      id: "corral/hulling",
      project: "corral",
      feature: "hulling",
      running: true,
      exit_code: null,
      killed: false,
    });
    render(<Detail wt={briefed} />);
    fireEvent.click(screen.getByText("New session"));
    expect(invoke).toHaveBeenCalledWith("start_session", {
      project: "corral",
      feature: "hulling",
      fresh: true,
    });
  });

  it("has no fresh-session button when there is nothing to resume", () => {
    render(<Detail wt={{ ...briefed, has_resumable_session: false }} />);
    expect(screen.queryByText("New session")).not.toBeInTheDocument();
    expect(screen.getByText("Start agent")).toBeInTheDocument();
  });

  it("says a clean tree level with base plainly", () => {
    render(
      <Detail
        wt={{
          ...briefed,
          note: "",
          status: {
            ...status,
            modified: 0,
            untracked: 0,
            commits_ahead_of_base: 0,
            base_added: 0,
            base_removed: 0,
          },
        }}
      />,
    );
    expect(screen.getByText("Level with the base branch")).toBeInTheDocument();
    expect(screen.getByText("Nothing uncommitted")).toBeInTheDocument();
    // Level with base, the newest commit is the base's, not this branch's.
    expect(
      screen.queryByText("Tighten the clamped-jump test"),
    ).not.toBeInTheDocument();
  });

  const openPr = {
    number: 64,
    url: "https://github.com/nnthnn/corral/pull/64",
    state: "open" as const,
    is_draft: false,
    version: null,
    review_decision: "",
  };

  it("shows the live record's open PR and opens it on click", () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: statusOnlyRead(openPr) }]]),
    });
    render(<Detail wt={briefed} />);
    fireEvent.click(screen.getByText("#64"));
    expect(openUrl).toHaveBeenCalledWith(openPr.url);
  });

  it("prefers the live checks over the poll's summary", () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: statusOnlyRead(openPr) }]]),
      checksByWtId: new Map([
        [
          "corral/hulling",
          [
            { name: "a", workflow: "ci", bucket: "pass", url: "" },
            { name: "b", workflow: "ci", bucket: "pass", url: "" },
          ],
        ],
      ]),
    } as never);
    // The poll still remembers a failure the live runs no longer have.
    render(
      <Detail
        wt={{ ...briefed, pr_checks: { total: 3, pending: 0, failed: 1 } }}
      />,
    );
    expect(screen.getByText("2 checks passing")).toBeInTheDocument();
    expect(screen.queryByText(/failing/)).not.toBeInTheDocument();
  });

  it("falls back to the poll's checks summary before the live runs load", () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: statusOnlyRead(openPr) }]]),
    });
    render(
      <Detail
        wt={{ ...briefed, pr_checks: { total: 3, pending: 2, failed: 0 } }}
      />,
    );
    expect(screen.getByText("2 checks running")).toBeInTheDocument();
  });

  it("doesn't take the poll's open PR at face value before the live read answers", () => {
    // The poll can still say "open" for a PR merged since.
    render(<Detail wt={{ ...briefed, pr_state: openPr }} />);
    expect(screen.queryByText("#64")).not.toBeInTheDocument();
  });

  it("warns about conflicts with the base branch", () => {
    render(
      <Detail
        wt={{ ...briefed, status: { ...status, conflicts_with_base: true } }}
      />,
    );
    expect(
      screen.getByText("Conflicts with the base branch"),
    ).toBeInTheDocument();
  });

  it("counts in the singular and lists staged files", () => {
    render(
      <Detail
        wt={{
          ...briefed,
          status: {
            ...status,
            commits_ahead_of_base: 1,
            modified: 0,
            untracked: 0,
            staged: 2,
          },
        }}
      />,
    );
    expect(
      screen.getByText("1 commit ahead of the base branch"),
    ).toBeInTheDocument();
    expect(screen.getByText("2 staged")).toBeInTheDocument();
  });

  it("leaves a squash-merged branch's unlanded-looking work out of the merged briefing", () => {
    // Poll-only merge, the common squash case: commits still "ahead", a last
    // commit, a delta. All of it has landed, so none of it is shown, while
    // the merged PR (the reason for "merged") is.
    render(
      <Detail
        wt={{
          ...briefed,
          note: "",
          pr_state: { ...openPr, state: "merged" },
          status: { ...status, modified: 0, untracked: 0 },
        }}
      />,
    );
    expect(
      screen.getByText("Merged into the base branch."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/ahead of/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Last commit/)).not.toBeInTheDocument();
    expect(
      screen.queryByText("Tighten the clamped-jump test"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("#64")).toBeInTheDocument();
  });

  it("explains a leftover directory instead of offering to start an agent in it", async () => {
    // A row whose `status` is null is `deriveLifecycleState`'s "broken": the
    // directory is on disk but isn't a git worktree (its registration is
    // gone, e.g. a removal whose directory delete failed and put the row
    // back). The briefing's "No agent in this pen." + Start agent is advice
    // that can't work here — there's no repo to start in — so the pane says
    // what the row is, quotes git, and offers the removal that clears it.
    const leftover: Worktree = {
      ...wt,
      path: "/Users/me/corral/corral/grading",
      status: null,
      status_error:
        "git failed: `git status --porcelain=v2 --branch --untracked-files=all`: " +
        "fatal: not a git repository (or any of the parent directories): .git",
      pr_state: {
        number: 41,
        url: "https://example.com/pr/41",
        state: "merged",
        is_draft: false,
        version: null,
        review_decision: "",
      },
    };
    render(<Detail wt={leftover} />);
    expect(screen.getByText("Not a git worktree anymore.")).toBeInTheDocument();
    expect(screen.getByText(/#41/)).toBeInTheDocument();
    expect(screen.getByText(/not a git repository/)).toBeInTheDocument();
    // None of the briefing's affordances belong here.
    expect(screen.queryByText("No agent in this pen.")).not.toBeInTheDocument();
    expect(screen.queryByText("Start agent")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Remove folder"));
    await waitFor(() =>
      expect(useStore.getState().deleteTarget).toBe(leftover),
    );
  });

  it("briefs a merged worktree and offers only Remove", async () => {
    const mergedPr = { ...openPr, state: "merged" as const };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(mergedPr) }],
      ]),
      // The base's real name, once the branch-changes read has answered.
      selectedId: "corral/hulling",
      changes: { base: "main", files: [] },
    });
    // Merged is only ever claimed for a clean tree (`isMergeComplete`).
    render(
      <Detail
        wt={{ ...briefed, status: { ...status, modified: 0, untracked: 0 } }}
      />,
    );
    expect(screen.getByText("Merged into main.")).toBeInTheDocument();
    expect(screen.getByText("Fix Settings Layout")).toBeInTheDocument();
    expect(screen.getByText("#64")).toBeInTheDocument();
    // What's still to land is noise once it has landed.
    expect(screen.queryByText(/ahead of/)).not.toBeInTheDocument();
    expect(screen.queryByText("+120")).not.toBeInTheDocument();
    expect(screen.getByText("Nothing uncommitted")).toBeInTheDocument();
    expect(screen.queryByText("Resume agent")).not.toBeInTheDocument();
    expect(screen.queryByText("New session")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Remove"));
    await waitFor(() => expect(useStore.getState().deleteTarget).toBeTruthy());
  });
});
