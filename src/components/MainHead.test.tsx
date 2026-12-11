import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubSlot } from "../store";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { MainHead } from "./MainHead";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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
  // worktree has an open PR) resolve instead of throwing on a bare
  // `undefined` return — individual tests still override via
  // mockResolvedValueOnce/mockResolvedValue for the calls they assert on.
  vi.mocked(invoke).mockResolvedValue(undefined);
});

describe("MainHead", () => {
  it("renders nothing when no worktree is selected", () => {
    const { container } = render(<MainHead />);
    expect(container.querySelector(".crumb")).toBeNull();
  });

  it("shows a changes-pane toggle even when no worktree is selected", async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<MainHead />);
    fireEvent.click(
      screen.getByRole("button", { name: "Toggle changes pane" }),
    );
    expect(useStore.getState().settings.changes_collapsed).toBe(true);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("save_settings", expect.anything()),
    );
  });

  it("shows a sidebar toggle even when no worktree is selected, and toggles sidebar_collapsed", async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);
    render(<MainHead />);
    fireEvent.click(screen.getByRole("button", { name: "Toggle sidebar" }));
    expect(useStore.getState().settings.sidebar_collapsed).toBe(true);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("save_settings", expect.anything()),
    );
  });

  it("shows the crumb and Start button for a selected idle worktree, without the raw branch name", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    expect(screen.getByText("hulling")).toBeInTheDocument();
    expect(screen.queryByText("feat/hulling")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start agent" }),
    ).toBeInTheDocument();
  });

  it("shows the title instead of the slug when a title is set", () => {
    useStore.setState({
      worktrees: [
        {
          ...wt,
          title: "Fix Login Timeout",
          slug: "fix-login-timeout",
        },
      ],
      selectedId: "corral/hulling",
    });
    render(<MainHead />);
    expect(screen.getByText("Fix Login Timeout")).toBeInTheDocument();
  });

  it("starts the agent on click", async () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    vi.mocked(invoke).mockResolvedValueOnce({
      id: "corral/hulling",
      project: "corral",
      feature: "hulling",
      running: true,
      exit_code: null,
      killed: false,
      waiting: true,
      last_summary: null,
    });
    render(<MainHead />);
    fireEvent.click(screen.getByRole("button", { name: "Start agent" }));
    expect(invoke).toHaveBeenCalledWith("start_session", {
      project: "corral",
      feature: "hulling",
      fresh: false,
    });
  });

  it("shows Stop instead of Start when the session is running", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      sessions: new Map([
        [
          "corral/hulling",
          {
            id: "corral/hulling",
            project: "corral",
            feature: "hulling",
            running: true,
            exit_code: null,
            killed: false,
            waiting: true,
            last_summary: null,
          },
        ],
      ]),
    });
    render(<MainHead />);
    expect(
      screen.getByRole("button", { name: "Stop agent" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Start agent" }),
    ).not.toBeInTheDocument();
  });

  it("shows the Start/Resume button again a short while after stopping, even without the pointer ever leaving it", async () => {
    // Regression test: suppressStart used to clear only on `onMouseLeave`,
    // which left the button invisible forever if that event never fired —
    // the only escape was switching worktrees and back.
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      sessions: new Map([
        [
          "corral/hulling",
          {
            id: "corral/hulling",
            project: "corral",
            feature: "hulling",
            running: true,
            exit_code: null,
            killed: false,
            waiting: true,
            last_summary: null,
          },
        ],
      ]),
    });
    vi.useFakeTimers();
    try {
      render(<MainHead />);
      expect(
        screen.getByRole("button", { name: "Stop agent" }),
      ).toBeInTheDocument();

      act(() => {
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
                killed: true,
                waiting: false,
                last_summary: null,
              },
            ],
          ]),
        });
      });
      // Immediately after stopping, the real Start/Resume button is
      // suppressed (an invisible disabled placeholder sits in its place).
      expect(
        screen.queryByRole("button", { name: "Start agent" }),
      ).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      // No mouseleave ever fired — the timer alone must clear it.
      expect(
        screen.getByRole("button", { name: "Start agent" }),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Rename, Remove, New session, Zed, and Shell as icon-only buttons with tooltips", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    expect(
      screen.getByRole("button", { name: "Rename worktree" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Remove worktree" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "New session" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open in Zed" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open terminal" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Rename")).not.toBeInTheDocument();
    expect(screen.queryByText("Remove")).not.toBeInTheDocument();
    expect(screen.queryByText("New session")).not.toBeInTheDocument();
    expect(screen.queryByText("Zed")).not.toBeInTheDocument();
    expect(screen.queryByText("Shell")).not.toBeInTheDocument();
  });

  it("starts checks polling for an open PR known only from the poll's pr_state", async () => {
    useStore.setState({
      worktrees: [
        {
          ...wt,
          pr_state: {
            number: 7,
            url: "https://x",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        },
      ],
      selectedId: "corral/hulling",
    });
    render(<MainHead />);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("pr_checks", {
        project: "corral",
        feature: "hulling",
      }),
    );
  });
});

describe("MainHead GitHub warning", () => {
  const remoteWt: Worktree = {
    ...wt,
    status: { has_remote: true } as Worktree["status"],
  };

  /** `AppState.github` holds one answer plus the project it describes. */
  function slot(
    state: "ready" | "missing" | "unauthenticated" | "broken" | "no_remote",
    project: string | null = "corral",
  ): GithubSlot {
    return {
      project,
      cap: {
        state,
        path: "/usr/bin/gh",
        version: "2.105.0",
        detail: state === "ready" ? "Signed in." : "Not signed in.",
        account: state === "ready" ? "octocat" : null,
      },
    };
  }

  it("warns in the worktree's own chrome when gh can't be used, and offers the fix", () => {
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      github: slot("unauthenticated"),
    });
    render(<MainHead />);
    fireEvent.click(
      screen.getByRole("button", { name: /GitHub CLI not signed in/ }),
    );
    // The explanation lives in the PR pane — reachable only by setting the
    // tab, since no PR means no PR tab.
    expect(useStore.getState().activeTab).toBe("pr");
    fireEvent.click(screen.getByText("Configure"));
    expect(useStore.getState().settingsOpen).toBe(true);
    expect(useStore.getState().settingsSection).toBe("github");
  });

  it("says nothing for a usable gh", () => {
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      github: slot("ready"),
    });
    const { container } = render(<MainHead />);
    expect(container.querySelector('[title*="GitHub"]')).toBeNull();
  });

  it("does not describe this worktree with another project's verdict", () => {
    // A probe for `backend` can settle after the user moved to `corral`;
    // showing its "not signed in" over corral would be a lie about a repo
    // nothing has asked about yet.
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      github: slot("unauthenticated", "backend"),
    });
    const { container } = render(<MainHead />);
    expect(container.querySelector('[title*="GitHub"]')).toBeNull();
  });

  it("ignores the machine-wide answer too — it says nothing about this repo", () => {
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      github: slot("unauthenticated", null),
    });
    const { container } = render(<MainHead />);
    expect(container.querySelector('[title*="GitHub"]')).toBeNull();
  });
});

describe("MainHead PR state badge (DEV-29)", () => {
  function pr(state: "open" | "merged" | "closed", draft = false) {
    return {
      number: 56,
      url: "https://github.com/nnthnn/corral/pull/56",
      state,
      is_draft: draft,
      version: null,
      review_decision: "",
    };
  }

  function selectWith(prState: ReturnType<typeof pr>) {
    useStore.setState({
      worktrees: [{ ...wt, pr_state: prState }],
      selectedId: "corral/hulling",
    });
    return render(<MainHead />);
  }

  it("shows a Merged badge beside the branch name", () => {
    const { container } = selectWith(pr("merged"));
    expect(container.querySelector(".pr-status-badge.merged")).not.toBeNull();
    expect(screen.getByText("Merged")).toBeInTheDocument();
  });

  it("shows Draft, not Open, for a draft PR", () => {
    const { container } = selectWith(pr("open", true));
    expect(container.querySelector(".pr-status-badge.draft")).not.toBeNull();
    expect(screen.getByText("Draft")).toBeInTheDocument();
  });

  it("renders no badge for a worktree without a PR", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    const { container } = render(<MainHead />);
    expect(container.querySelector(".pr-status-badge")).toBeNull();
  });
});
