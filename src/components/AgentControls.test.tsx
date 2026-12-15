import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { AgentControls } from "./AgentControls";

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

const runningSession = {
  id: "corral/hulling",
  project: "corral",
  feature: "hulling",
  running: true,
  exit_code: null,
  killed: false,
  waiting: true,
  last_summary: null,
};

const openPrInfo = {
  number: 7,
  url: "https://github.com/x/y/pull/7",
  state: "open" as const,
  is_draft: false,
  version: null,
  review_decision: "",
};

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
});

describe("AgentControls", () => {
  it("renders nothing when no worktree is selected", () => {
    const { container } = render(<AgentControls wt={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("offers no Start for a leftover directory with no repo", () => {
    // A leftover directory has no repo to start an agent in — the middle pane
    // offers Remove instead, and a Start button here would just fail.
    const leftover: Worktree = {
      ...wt,
      status_error: "git failed: fatal: not a git repository",
    };
    useStore.setState({ worktrees: [leftover], selectedId: "corral/hulling" });
    render(<AgentControls wt={leftover} />);
    expect(
      screen.queryByRole("button", { name: "Start agent" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "New session" }),
    ).not.toBeInTheDocument();
  });

  it("shows Start and New session for an idle worktree", () => {
    render(<AgentControls wt={wt} />);
    expect(
      screen.getByRole("button", { name: "Start agent" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "New session" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop agent" }),
    ).not.toBeInTheDocument();
  });

  it("starts the agent on click", () => {
    vi.mocked(invoke).mockResolvedValueOnce(runningSession);
    render(<AgentControls wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Start agent" }));
    expect(invoke).toHaveBeenCalledWith("start_session", {
      project: "corral",
      feature: "hulling",
      fresh: false,
    });
  });

  it("makes Start the red primary CTA by default", () => {
    render(<AgentControls wt={wt} />);
    const start = screen.getByRole("button", { name: "Start agent" });
    expect(start).toHaveClass("btn", "primary");
    expect(start).not.toHaveClass("ghost");
  });

  it("makes Resume red too", () => {
    render(<AgentControls wt={{ ...wt, has_resumable_session: true }} />);
    expect(screen.getByRole("button", { name: "Resume agent" })).toHaveClass(
      "primary",
    );
  });

  it("drops the red once the worktree is merged — same rule as the 'Merged into main.' splash", () => {
    // A PR the live record names is what makes a remote worktree "merged"
    // (`isMergeComplete`); Detail's splash reads exactly this.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          { read: statusOnlyRead({ ...openPrInfo, state: "merged" }) },
        ],
      ]),
    });
    render(
      <AgentControls
        wt={{ ...wt, status: { has_remote: true } as Worktree["status"] }}
      />,
    );
    const start = screen.getByRole("button", { name: "Start agent" });
    expect(start).toHaveClass("btn", "ghost");
    expect(start).not.toHaveClass("primary");
  });

  it("keeps the red while the branch has unmerged commits", () => {
    render(
      <AgentControls
        wt={{
          ...wt,
          status: {
            has_remote: true,
            commits_ahead_of_base: 3,
          } as Worktree["status"],
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Start agent" })).toHaveClass(
      "primary",
    );
  });

  it("repaints the active terminal", () => {
    const repaintActive = vi.fn();
    useStore.setState({ sessionMgr: { repaintActive } as never });
    render(<AgentControls wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Repaint terminal" }));
    expect(repaintActive).toHaveBeenCalled();
  });

  it("writes a terminal report when the dump button is clicked", () => {
    const dumpActive = vi.fn().mockResolvedValue("/data/terminal-dump.json");
    useStore.setState({ sessionMgr: { dumpActive } as never });
    render(<AgentControls wt={wt} />);
    fireEvent.click(
      screen.getByRole("button", { name: "Dump terminal state to a file" }),
    );
    expect(dumpActive).toHaveBeenCalled();
  });

  it("shows Stop instead of Start when the session is running", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", runningSession]]),
    });
    render(<AgentControls wt={wt} />);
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
      sessions: new Map([["corral/hulling", runningSession]]),
    });
    vi.useFakeTimers();
    try {
      render(<AgentControls wt={wt} />);
      expect(
        screen.getByRole("button", { name: "Stop agent" }),
      ).toBeInTheDocument();

      act(() => {
        useStore.setState({
          sessions: new Map([
            [
              "corral/hulling",
              {
                ...runningSession,
                running: false,
                exit_code: 0,
                killed: true,
                waiting: false,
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
});
