import { invoke } from "@tauri-apps/api/core";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import { askAgentToPreparePullRequest } from "../lib/worktrees";
import { useStore } from "../store";
import type { GitStatus, Worktree } from "../types";
import { MergeButton, mergeMethodFromSetting } from "./MergeButton";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// The button is only responsible for choosing which preparation kind it asks
// for; the preparation itself is covered in worktrees.test.ts.
vi.mock("../lib/worktrees", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/worktrees")>();
  return {
    ...actual,
    askAgentToPreparePullRequest: vi.fn(),
  };
});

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
  // Default fallback so background calls this suite doesn't care about
  // (e.g. usePrChecksPolling's fetchPrChecks, fired whenever a rendered
  // worktree has an open PR, and MergePrButton's merge_methods) resolve with
  // a sensible shape instead of throwing on a bare `undefined` return —
  // individual tests still override for the calls they assert on.
  vi.mocked(invoke).mockImplementation((cmd) =>
    cmd === "merge_methods"
      ? Promise.resolve(["merge", "squash", "rebase"])
      : Promise.resolve(undefined),
  );
});

const dirtyStatus: GitStatus = {
  branch: "feat/hulling",
  ahead: 0,
  behind: 0,
  staged: 1,
  modified: 0,
  untracked: 0,
  added: 0,
  removed: 0,
  conflicts: 0,
  commits_ahead_of_base: 2,
  merged_into_base: false,
  conflicts_with_base: false,
  has_remote: false,
  last_commit_message: "",
  last_commit_time: 0,
  base_added: 0,
  base_removed: 0,
};

const dirtyWt: Worktree = { ...wt, status: dirtyStatus };

const readyStatus: GitStatus = {
  ...dirtyStatus,
  staged: 0,
  commits_ahead_of_base: 2,
};

const readyWt: Worktree = { ...wt, status: readyStatus };

const mergedStatus: GitStatus = {
  ...readyStatus,
  commits_ahead_of_base: 0,
  merged_into_base: true,
};

const mergedWt: Worktree = { ...wt, status: mergedStatus };

const justMergedStatus: GitStatus = {
  ...readyStatus,
  commits_ahead_of_base: 0,
  merged_into_base: false,
};

const justMergedWt: Worktree = { ...wt, status: justMergedStatus };

describe("MergeButton merge/remove button", () => {
  it("hides the button when there's no git status", () => {
    render(<MergeButton wt={wt} />);
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("hides the button when there's nothing ahead of base", () => {
    const neverDiverged: Worktree = {
      ...wt,
      status: { ...readyStatus, commits_ahead_of_base: 0 },
    };
    render(<MergeButton wt={neverDiverged} />);
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("shows a note instead of the button when dirty but nothing ahead of base", () => {
    const dirtyNoAhead: Worktree = {
      ...wt,
      status: { ...readyStatus, commits_ahead_of_base: 0, staged: 1 },
    };
    render(<MergeButton wt={dirtyNoAhead} />);
    expect(screen.getByText("Uncommitted changes")).toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("shows a conflict note when conflicted but nothing ahead of base", () => {
    const conflictedNoAhead: Worktree = {
      ...wt,
      status: { ...readyStatus, commits_ahead_of_base: 0, conflicts: 1 },
    };
    render(<MergeButton wt={conflictedNoAhead} />);
    expect(screen.getByText("Resolve conflicts")).toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("shows a note instead of the button when dirty with commits ahead of base", () => {
    render(<MergeButton wt={dirtyWt} />);
    expect(screen.getByText("Uncommitted changes")).toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("prefers the uncommitted-changes note when both dirty and conflicted", () => {
    const dirtyConflicted: Worktree = {
      ...wt,
      status: { ...dirtyStatus, conflicts: 1 },
    };
    render(<MergeButton wt={dirtyConflicted} />);
    expect(screen.getByText("Uncommitted changes")).toBeInTheDocument();
    expect(screen.queryByText("Resolve conflicts")).not.toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("enables the button and merges on click when clean and ahead of base", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      outcome: "merged",
      pushed: false,
    });
    vi.mocked(invoke).mockResolvedValue([]);
    render(<MergeButton wt={readyWt} />);
    fireEvent.click(screen.getByText("Merge to main"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("merge_worktree", {
        project: "corral",
        feature: "hulling",
      }),
    );
  });

  it("shows a Remove button once merged_into_base is true", () => {
    render(<MergeButton wt={mergedWt} />);
    expect(screen.getByText("Remove")).toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("opens the delete dialog on click", async () => {
    vi.mocked(invoke).mockResolvedValue([]);
    render(<MergeButton wt={mergedWt} />);
    fireEvent.click(screen.getByText("Remove"));
    await vi.waitFor(() =>
      expect(useStore.getState().deleteTarget).toBe(mergedWt),
    );
  });

  it("shows Remove for the ephemeral just-merged bridge state", () => {
    useStore.setState({
      justMergedIds: new Set(["corral/hulling"]),
    });
    render(<MergeButton wt={justMergedWt} />);
    expect(screen.getByText("Remove")).toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("hides the merge-adjacent button for the same status when not in justMergedIds", () => {
    render(<MergeButton wt={justMergedWt} />);
    expect(screen.queryByText("Remove")).not.toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });
});

const remoteAheadStatus: GitStatus = {
  ...readyStatus,
  has_remote: true,
  last_commit_message: "",
  last_commit_time: 0,
  base_added: 0,
  base_removed: 0,
};
const remoteAheadWt: Worktree = { ...wt, status: remoteAheadStatus };

const remoteNoPrNoAheadWt: Worktree = {
  ...wt,
  status: { ...remoteAheadStatus, commits_ahead_of_base: 0 },
};

const remoteDirtyWt: Worktree = {
  ...wt,
  status: { ...remoteAheadStatus, staged: 1 },
};

const remoteDirtyNoPrNoAheadWt: Worktree = {
  ...wt,
  status: { ...remoteAheadStatus, commits_ahead_of_base: 0, staged: 1 },
};

const openPrInfo = {
  number: 7,
  url: "https://github.com/x/y/pull/7",
  state: "open" as const,
  is_draft: false,
  version: null,
  review_decision: "",
};

const mergedPrInfo = { ...openPrInfo, state: "merged" as const };

describe("MergeButton push+PR button (has_remote)", () => {
  // Every case here decides between "Open PR" / "Push updates" / "Merge PR",
  // which the button only offers once `syncPr` has answered for this worktree.
  // A confirmed "no PR" is a real answer ("Open PR" is right); no record at
  // all is not (see the "unknown PR record" block below).
  beforeEach(() => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: null }]]),
    });
  });

  it("hides the button when there's no PR yet and nothing ahead of base", () => {
    render(<MergeButton wt={remoteNoPrNoAheadWt} />);
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
  });

  it("shows a conflict note when clean but conflicted with no PR and nothing ahead", () => {
    const conflictedRemote: Worktree = {
      ...wt,
      status: { ...remoteAheadStatus, commits_ahead_of_base: 0, conflicts: 1 },
    };
    render(<MergeButton wt={conflictedRemote} />);
    expect(screen.getByText("Resolve conflicts")).toBeInTheDocument();
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
  });

  it("offers PR preparation when only uncommitted changes exist", () => {
    render(<MergeButton wt={remoteDirtyNoPrNoAheadWt} />);
    expect(screen.getByText("Open PR")).toBeInTheDocument();
  });

  it("shows Open PR when ahead of base with no PR yet", () => {
    render(<MergeButton wt={remoteAheadWt} />);
    expect(screen.getByText("Open PR")).toBeInTheDocument();
    expect(screen.queryByText("Merge to main")).not.toBeInTheDocument();
  });

  it("asks the active agent to prepare the PR on Open PR click", async () => {
    // The component's wiring is covered by the two click tests above; this one
    // exercises the real preparation end to end, so it bypasses the module
    // mock and calls the actual handler the button names.
    const { askAgentToPreparePullRequest: actual } =
      await vi.importActual<typeof import("../lib/worktrees")>(
        "../lib/worktrees",
      );
    vi.mocked(invoke).mockResolvedValue(undefined);
    useStore.setState({
      selectedId: "corral/hulling",
      sessions: new Map([
        ["corral/hulling", { running: true, waiting: true } as never],
      ]),
      sessionMgr: { submitTo: vi.fn(async () => true) } as never,
    });
    render(<MergeButton wt={remoteAheadWt} />);
    await actual(remoteAheadWt, "create");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
        text: expect.stringContaining("Prepare a pull request"),
      }),
    );
  });
  it("disables duplicate requests while the agent is preparing the PR", () => {
    useStore.setState({
      preparingPr: new Map([["corral/hulling", { token: 1, kind: "create" }]]),
    });
    render(<MergeButton wt={remoteAheadWt} />);
    expect(screen.getByText("Preparing PR…").closest("button")).toBeDisabled();
  });

  it("allows the agent to decide how to handle dirty changes", () => {
    render(<MergeButton wt={remoteDirtyWt} />);
    const button = screen.getByText("Open PR");
    expect(button.closest("button")).not.toBeDisabled();
  });

  it("shows Push updates once a PR is open with unpushed commits", () => {
    const unpushedWt: Worktree = {
      ...remoteAheadWt,
      status: { ...remoteAheadStatus, ahead: 1 },
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<MergeButton wt={unpushedWt} />);
    expect(screen.getByText("Push updates")).toBeInTheDocument();
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
  });

  it("asks for an update, not a create, when Push updates is clicked (DEV-73)", () => {
    // The bug was here: both buttons called the same preparation, so tapping
    // "Push updates" sent the agent off to open another PR.
    const unpushedWt: Worktree = {
      ...remoteAheadWt,
      status: { ...remoteAheadStatus, ahead: 1 },
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<MergeButton wt={unpushedWt} />);
    fireEvent.click(screen.getByText("Push updates").closest("button")!);
    expect(vi.mocked(askAgentToPreparePullRequest)).toHaveBeenCalledWith(
      unpushedWt,
      "update",
    );
  });

  it("asks for a create when Open PR is clicked", () => {
    // beforeEach seeds a confirmed "no PR" record, which is what makes "Open
    // PR" the right action; the click must ask for a create.
    render(<MergeButton wt={remoteDirtyWt} />);
    fireEvent.click(screen.getByText("Open PR").closest("button")!);
    expect(vi.mocked(askAgentToPreparePullRequest)).toHaveBeenCalledWith(
      remoteDirtyWt,
      "create",
    );
  });

  it("uses agent-driven updates instead of Merge PR when an open PR has dirty files", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<MergeButton wt={remoteDirtyWt} />);
    expect(screen.getByText("Push updates")).toBeInTheDocument();
    expect(screen.queryByText("Merge PR")).not.toBeInTheDocument();
  });

  it("shows Remove once the PR is merged", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(mergedPrInfo) }],
      ]),
    });
    render(<MergeButton wt={remoteAheadWt} />);
    expect(screen.getByText("Remove")).toBeInTheDocument();
    expect(screen.queryByText("Push updates")).not.toBeInTheDocument();
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
  });

  it("shows Remove once the live record reports the PR merged", () => {
    const mergedByPoll: Worktree = { ...remoteAheadWt, pr_state: mergedPrInfo };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(mergedPrInfo) }],
      ]),
    });
    render(<MergeButton wt={mergedByPoll} />);
    expect(screen.getByText("Remove")).toBeInTheDocument();
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
  });

  it("offers Merge PR when only the poll's pr_state reports an open PR", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<MergeButton wt={{ ...remoteAheadWt, pr_state: openPrInfo }} />);
    expect(screen.getByText("Merge PR")).toBeInTheDocument();
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
  });
});

describe("MergeButton with an unknown PR record", () => {
  // DEV-81: no record this app-run means `pr_status` hasn't answered (yet, or
  // ever — a failed `gh`, no GitHub remote). The poll's `wt.pr_state` is the
  // only "evidence", and it can be minutes stale, so none of the PR actions
  // may be offered on it: "Open PR" asks the agent to create a second PR when
  // one may exist, and "Push updates"/"Merge PR" act on a PR that may be gone.

  it("offers no PR action for an ahead branch the poll hasn't reported on", () => {
    render(<MergeButton wt={remoteAheadWt} />);
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
    expect(screen.queryByText("Push updates")).not.toBeInTheDocument();
    expect(screen.queryByText("Merge PR")).not.toBeInTheDocument();
    expect(screen.getByText("Checking PR…")).toBeInTheDocument();
  });

  it("does not trust the poll's stale open PR for 'Push updates'", () => {
    const unpushedWt: Worktree = {
      ...remoteAheadWt,
      pr_state: openPrInfo,
      status: { ...remoteAheadStatus, ahead: 1 },
    };
    render(<MergeButton wt={unpushedWt} />);
    expect(screen.queryByText("Push updates")).not.toBeInTheDocument();
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
    expect(screen.getByText("Checking PR…")).toBeInTheDocument();
  });

  it("says the PR is being checked, not 'Uncommitted changes', when only the tree is dirty", () => {
    // Dirty with nothing ahead: `prInfo` is unknown, so whether this dirty
    // tree is "Open PR" or "Push updates" depends entirely on the PR the
    // record is still fetching. The tree itself isn't the blocker there (a
    // dirty tree is fine input to either), so say what is.
    const dirtyNoAhead: Worktree = {
      ...wt,
      status: { ...remoteAheadStatus, commits_ahead_of_base: 0, staged: 1 },
    };
    render(<MergeButton wt={dirtyNoAhead} />);
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
    expect(screen.queryByText("Uncommitted changes")).not.toBeInTheDocument();
    expect(screen.getByText("Checking PR…")).toBeInTheDocument();
  });

  it("says the PR is being checked, not 'Push updates', when ahead and dirty", () => {
    // Ahead *and* dirty with an unconfirmed "open" PR: push_updates wants a
    // new commit, which a dirty tree can't make — the record in front of it is
    // what decides, so say so instead of guessing from local state.
    render(<MergeButton wt={remoteDirtyWt} />);
    expect(screen.queryByText("Push updates")).not.toBeInTheDocument();
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
    expect(screen.getByText("Checking PR…")).toBeInTheDocument();
  });

  it("still shows Remove for a PR the poll reported merged — removal is safe either way", () => {
    render(<MergeButton wt={{ ...remoteAheadWt, pr_state: mergedPrInfo }} />);
    expect(screen.getByText("Remove")).toBeInTheDocument();
    expect(screen.queryByText("Checking PR…")).not.toBeInTheDocument();
  });

  it("offers Open PR again once the record confirms there's no PR", () => {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: null }]]),
    });
    render(<MergeButton wt={remoteAheadWt} />);
    expect(screen.getByText("Open PR")).toBeInTheDocument();
    expect(screen.queryByText("Checking PR…")).not.toBeInTheDocument();
  });
});

describe("MergeButton Merge PR button (open PR, has_remote)", () => {
  // ahead: 0 (inherited from remoteAheadStatus) so mergeButtonState reaches
  // the merge_pr branch instead of push_updates, which takes priority
  // whenever there are unpushed commits.
  const openRemoteWt: Worktree = { ...wt, status: remoteAheadStatus };

  it("hides the Merge PR button and shows a waiting note while a check is pending", () => {
    useStore.setState({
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
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.queryByText("Merge PR")).not.toBeInTheDocument();
    expect(screen.getByText("Waiting on checks…")).toBeInTheDocument();
  });

  it("hides the Merge PR button and shows a failed-checks note while a check is failing", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
      checksByWtId: new Map([
        [
          "corral/hulling",
          [
            {
              name: "test",
              workflow: "ci.yml",
              bucket: "fail",
              url: "https://x/2",
            },
          ],
        ],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.queryByText("Merge PR")).not.toBeInTheDocument();
    expect(screen.getByText("Checks failed")).toBeInTheDocument();
  });

  it("reports a failure even when another required check is still pending", () => {
    useStore.setState({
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
            {
              name: "test",
              workflow: "ci.yml",
              bucket: "fail",
              url: "https://x/2",
            },
          ],
        ],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.getByText("Checks failed")).toBeInTheDocument();
    expect(screen.queryByText("Waiting on checks…")).not.toBeInTheDocument();
  });

  it("labels a cancelled check distinctly from a failure", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
      checksByWtId: new Map([
        [
          "corral/hulling",
          [
            {
              name: "deploy",
              workflow: "ci.yml",
              bucket: "cancel",
              url: "https://x/1",
            },
          ],
        ],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.getByText("Checks cancelled")).toBeInTheDocument();
  });

  it("enables Merge PR once all checks pass", () => {
    useStore.setState({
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
              bucket: "pass",
              url: "https://x/1",
            },
          ],
        ],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.getByText("Merge PR").closest("button")).not.toBeDisabled();
  });

  it("enables Merge PR when no checks are configured yet", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.getByText("Merge PR").closest("button")).not.toBeDisabled();
  });

  it("hides Merge PR and says 'Approval required' when a review is required (DEV-72)", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              ...openPrInfo,
              review_decision: "REVIEW_REQUIRED",
            }),
          },
        ],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.queryByText("Merge PR")).not.toBeInTheDocument();
    expect(screen.getByText("Approval required")).toBeInTheDocument();
  });

  it("keeps green checks from hiding the approval note (DEV-72)", () => {
    // A green CI must not resurrect Merge PR while GitHub still wants a
    // review: the review gate is independent of the check gate.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              ...openPrInfo,
              review_decision: "REVIEW_REQUIRED",
            }),
          },
        ],
      ]),
      checksByWtId: new Map([
        [
          "corral/hulling",
          [
            {
              name: "build",
              workflow: "ci.yml",
              bucket: "pass",
              url: "https://x/1",
            },
          ],
        ],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.queryByText("Merge PR")).not.toBeInTheDocument();
    expect(screen.getByText("Approval required")).toBeInTheDocument();
  });

  it("enables Merge PR once the PR is approved", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              ...openPrInfo,
              review_decision: "APPROVED",
            }),
          },
        ],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    expect(screen.getByText("Merge PR").closest("button")).not.toBeDisabled();
  });

  it("calls merge_pr on click", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    // Keyed by command name rather than call order: usePrChecksPolling's
    // background fetchPrChecks (fired on mount, since this PR is open) races
    // the click's merge_pr call, so a plain mockResolvedValueOnce queue
    // would non-deterministically hand the "merged" result to whichever
    // invoke call happens to land first.
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_pr"
        ? Promise.resolve({ outcome: "merged" })
        : Promise.resolve([]),
    );
    render(<MergeButton wt={openRemoteWt} />);
    fireEvent.click(screen.getByText("Merge PR"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("merge_pr", {
        project: "corral",
        feature: "hulling",
        method: "merge",
      }),
    );
  });

  it("merges with the last chosen method and remembers a new pick from the menu", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
      settings: { ...useStore.getState().settings, pr_merge_method: "squash" },
    });
    // "rejected" keeps the PR open so the button is still there for the menu
    // pick; all this test cares about is the `method` argument and the setting.
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_pr"
        ? Promise.resolve({ outcome: "rejected", reason: "not now" })
        : cmd === "merge_methods"
          ? Promise.resolve(["merge", "squash", "rebase"])
          : Promise.resolve([]),
    );
    render(<MergeButton wt={openRemoteWt} />);
    // Main half uses the remembered pick.
    fireEvent.click(screen.getByText("Merge PR"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("merge_pr", {
        project: "corral",
        feature: "hulling",
        method: "squash",
      }),
    );
    // Open the menu and pick Rebase: merges with it and remembers it. Wait
    // for the first merge's post-call sync to finish (button back from
    // "Merging…").
    await vi.waitFor(() =>
      expect(screen.getByText("Merge PR")).toBeInTheDocument(),
    );
    const caret = screen.getByRole("button", { name: "Choose merge method" });
    await vi.waitFor(() => expect(caret).not.toBeDisabled());
    fireEvent.click(caret);
    fireEvent.click(screen.getByRole("menuitem", { name: /Rebase/ }));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("merge_pr", {
        project: "corral",
        feature: "hulling",
        method: "rebase",
      }),
    );
    expect(useStore.getState().settings.pr_merge_method).toBe("rebase");
  });

  it("lists only the merge methods the repo allows", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_methods"
        ? Promise.resolve(["squash", "rebase"])
        : Promise.resolve(undefined),
    );
    render(<MergeButton wt={openRemoteWt} />);
    // The caret stays disabled until the allowed set lands, then the menu
    // offers only Squash/Rebase.
    const caret = screen.getByRole("button", { name: "Choose merge method" });
    expect(caret).toBeDisabled();
    await vi.waitFor(() => expect(caret).not.toBeDisabled());
    fireEvent.click(caret);
    expect(
      screen.getByRole("menuitem", { name: /Squash/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /Rebase/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /Merge commit/ }),
    ).not.toBeInTheDocument();
  });

  it("uses the first allowed method when the remembered one isn't allowed", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
      settings: { ...useStore.getState().settings, pr_merge_method: "merge" },
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_methods"
        ? Promise.resolve(["squash", "rebase"])
        : cmd === "merge_pr"
          ? Promise.resolve({ outcome: "merged" })
          : Promise.resolve(undefined),
    );
    render(<MergeButton wt={openRemoteWt} />);
    // Wait for the allowed-set lookup to land before clicking the main half.
    await vi.waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Choose merge method" }),
      ).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByText("Merge PR"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("merge_pr", {
        project: "corral",
        feature: "hulling",
        method: "squash",
      }),
    );
    // The remembered setting is left alone.
    expect(useStore.getState().settings.pr_merge_method).toBe("merge");
  });

  it("renders a plain Merge PR button when only one method is allowed", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
      settings: { ...useStore.getState().settings, pr_merge_method: "merge" },
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_methods"
        ? Promise.resolve(["rebase"])
        : cmd === "merge_pr"
          ? Promise.resolve({ outcome: "merged" })
          : Promise.resolve(undefined),
    );
    render(<MergeButton wt={openRemoteWt} />);
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Choose merge method" }),
      ).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("Merge PR"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("merge_pr", {
        project: "corral",
        feature: "hulling",
        method: "rebase",
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Choose merge method" }),
    ).not.toBeInTheDocument();
  });

  it("renders a plain button with the remembered method when none is allowed", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
      settings: { ...useStore.getState().settings, pr_merge_method: "squash" },
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_methods"
        ? Promise.resolve([])
        : cmd === "merge_pr"
          ? Promise.resolve({ outcome: "merged" })
          : Promise.resolve(undefined),
    );
    render(<MergeButton wt={openRemoteWt} />);
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Choose merge method" }),
      ).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByText("Merge PR"));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("merge_pr", {
        project: "corral",
        feature: "hulling",
        method: "squash",
      }),
    );
  });

  it("falls back to all three methods when the lookup fails", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_methods"
        ? Promise.reject(new Error("gh failed"))
        : Promise.resolve([]),
    );
    render(<MergeButton wt={openRemoteWt} />);
    // A failed lookup leaves the set unknown: all three methods are offered
    // and the caret becomes usable again.
    const caret = screen.getByRole("button", { name: "Choose merge method" });
    await vi.waitFor(() => expect(caret).not.toBeDisabled());
    fireEvent.click(caret);
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
  });

  it("shares one lookup between the Changes pane and the hover card", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    vi.mocked(invoke).mockImplementation((cmd) =>
      cmd === "merge_methods"
        ? Promise.resolve(["squash"])
        : Promise.resolve([]),
    );
    // Two mounted buttons for the same worktree (the hover card and the
    // Changes pane) share the in-flight call and its cached answer.
    render(<MergeButton wt={openRemoteWt} />);
    render(<MergeButton wt={openRemoteWt} />);
    await vi.waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Choose merge method" }),
      ).not.toBeInTheDocument(),
    );
    const mergeMethodsCalls = () =>
      vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "merge_methods")
        .length;
    expect(mergeMethodsCalls()).toBe(1);
    // Mounting a fresh button for the same worktree reuses the cached answer
    // without another gh call.
    render(<MergeButton wt={openRemoteWt} />);
    expect(mergeMethodsCalls()).toBe(1);
    expect(screen.getAllByRole("button", { name: "Merge PR" })).toHaveLength(3);
  });

  it("closes the menu when the caret is clicked again", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<MergeButton wt={openRemoteWt} />);
    const caret = screen.getByRole("button", { name: "Choose merge method" });
    await vi.waitFor(() => expect(caret).not.toBeDisabled());
    fireEvent.pointerDown(caret);
    fireEvent.click(caret);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // Second click: the dismiss listener must not eat the caret's own click.
    fireEvent.pointerDown(caret);
    fireEvent.click(caret);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("mergeMethodFromSetting", () => {
  it("falls back to merge for empty or unrecognized values", () => {
    expect(mergeMethodFromSetting("squash")).toBe("squash");
    expect(mergeMethodFromSetting("rebase")).toBe("rebase");
    expect(mergeMethodFromSetting("")).toBe("merge");
    expect(mergeMethodFromSetting(undefined)).toBe("merge");
    expect(mergeMethodFromSetting("fast-forward")).toBe("merge");
  });

  it("falls back to the first allowed method when the setting isn't allowed", () => {
    expect(mergeMethodFromSetting("merge", ["squash", "rebase"])).toBe(
      "squash",
    );
    expect(mergeMethodFromSetting("rebase", ["merge", "squash"])).toBe("merge");
    expect(mergeMethodFromSetting("squash", ["squash"])).toBe("squash");
    expect(mergeMethodFromSetting("", ["rebase", "squash"])).toBe("squash");
  });

  it("keeps the remembered pick when the repo allows no method", () => {
    expect(mergeMethodFromSetting("squash", [])).toBe("squash");
    expect(mergeMethodFromSetting("", [])).toBe("merge");
  });
});
