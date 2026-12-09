import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as checks from "../lib/checks";
import * as pr from "../lib/pr";
import { invoke } from "../lib/tauri";
import { useStore } from "../store";
import type { PrDetails, PrInfo, Worktree } from "../types";
import { PrPane } from "./PrPane";

// The pane refreshes `pr_checks` and `syncPr` on mount; both are stubbed so
// these tests are only about what renders when GitHub is unavailable.
vi.mock("../lib/tauri", () => ({ invoke: vi.fn().mockResolvedValue([]) }));
vi.mock("../lib/checks", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/checks")>("../lib/checks");
  return { ...actual, fetchPrChecks: vi.fn() };
});
vi.mock("../lib/pr", async () => {
  const actual = await vi.importActual<typeof import("../lib/pr")>("../lib/pr");
  // The pane refreshes through `syncPrTracked`; stub it as the same mock so
  // the `syncPr` overrides in these tests describe the one fetch either way.
  const syncPr = vi.fn();
  return {
    ...actual,
    syncPr,
    syncPrTracked: (...args: Parameters<typeof actual.syncPr>) =>
      syncPr(...args),
  };
});

const PR_INFO: PrInfo = {
  number: 7,
  url: "https://x/pr/7",
  state: "open",
  is_draft: false,
  version: null,
  review_decision: "REVIEW_REQUIRED",
};

const details: PrDetails = {
  number: 7,
  title: "Add feature",
  body: "## Summary",
  author: "octocat",
  head_sha: null,
  review_decision: "REVIEW_REQUIRED",
  comments: [],
  reviews: [],
};

const wt: Worktree = {
  project: "corral",
  feature: "hulling",
  slug: "hulling",
  branch: "feat/hulling",
  path: "/path",
  status: {
    branch: "feat/hulling",
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    removed: 0,
    conflicts: 0,
    commits_ahead_of_base: 1,
    merged_into_base: false,
    conflicts_with_base: false,
    has_remote: true,
    last_commit_message: "x",
    last_commit_time: 0,
    base_added: 0,
    base_removed: 0,
    added: 0,
  },
  has_resumable_session: false,
  note: "",
};

/** Render the pane and let its mount refresh settle: the GitHub notice only
 * appears once `refreshing` is false again, and that lands in a promise
 * callback, not in the synchronous render. */
async function renderSettled() {
  const container = render(<PrPane wt={wt} />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(checks.fetchPrChecks).mockResolvedValue(true);
  vi.mocked(invoke).mockReset().mockResolvedValue([]);
  vi.mocked(pr.syncPr).mockResolvedValue({
    info: undefined,
    details: false,
    stored: false,
    wantDetails: true,
  });
});

describe("PrPane when GitHub is unavailable", () => {
  it("explains a missing gh instead of drawing an empty PR shell", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      github: {
        project: "corral",
        cap: {
          state: "missing",
          path: null,
          version: null,
          detail: "Not found on PATH. Install it from https://cli.github.com.",
          account: null,
        },
      },
    });
    await renderSettled();
    expect(screen.getByText("GitHub CLI not found")).toBeInTheDocument();
    expect(screen.getByText(/Not found on PATH/)).toBeInTheDocument();
  });

  it("sends the user to Settings' GitHub section", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      github: {
        project: "corral",
        cap: {
          state: "unauthenticated",
          path: "/usr/bin/gh",
          version: "2.105.0",
          detail:
            "Installed at /usr/bin/gh but not signed in. Run `gh auth login`.",
          account: null,
        },
      },
    });
    await renderSettled();
    fireEvent.click(screen.getByText("GitHub settings"));
    expect(useStore.getState().settingsOpen).toBe(true);
    expect(useStore.getState().settingsSection).toBe("github");
  });

  it("says nothing extra for a usable gh with no PR yet", async () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      github: {
        project: "corral",
        cap: {
          state: "ready",
          path: "/usr/bin/gh",
          version: "2.105.0",
          detail: "Signed in.",
          account: "octocat",
        },
      },
    });
    await renderSettled();
    expect(screen.queryByText("GitHub CLI not found")).not.toBeInTheDocument();
    expect(screen.queryByText("No GitHub remote")).not.toBeInTheDocument();
  });

  it("leaves a PR that exists alone, even when gh broke underneath it", async () => {
    // The record was read before gh broke; it is still what the user asked
    // for, and the refresh banner already covers its staleness.
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
      github: {
        project: "corral",
        cap: {
          state: "unauthenticated",
          path: "/usr/bin/gh",
          version: null,
          detail: "…",
          account: null,
        },
      },
    });
    await renderSettled();
    expect(
      screen.queryByText("GitHub CLI not signed in"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Add feature")).toBeInTheDocument();
  });
});
