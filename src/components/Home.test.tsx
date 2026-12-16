import { open } from "@tauri-apps/plugin-dialog";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { GitStatus, Worktree } from "../types";
import { Home } from "./Home";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const status: GitStatus = {
  branch: "b",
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
  last_commit_message: "Add print sizes",
  last_commit_time: 0,
  base_added: 0,
  base_removed: 0,
};

const wt = (feature: string, over: Partial<Worktree> = {}): Worktree => ({
  project: "corral",
  feature,
  slug: feature,
  branch: `feat/${feature}`,
  path: `/p/${feature}`,
  status,
  has_resumable_session: false,
  note: "",
  ...over,
});

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(open).mockReset();
});

describe("Home", () => {
  it("lists what needs you, what's working and recent, and opens a row", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("waits"), wt("busy"), wt("quiet")],
      sessions: new Map([
        [
          "corral/waits",
          {
            id: "corral/waits",
            project: "corral",
            feature: "waits",
            running: true,
            exit_code: null,
            killed: false,
            waiting: true,
            last_summary: "Regenerate the sheets too?",
          },
        ],
        [
          "corral/busy",
          {
            id: "corral/busy",
            project: "corral",
            feature: "busy",
            running: true,
            exit_code: null,
            killed: false,
            waiting: false,
            last_summary: null,
          },
        ],
      ]),
    });
    render(<Home />);
    expect(
      screen.getByText("1 running · 1 needs you · 3 worktrees in 1 project"),
    ).toBeInTheDocument();
    const needs = screen.getByRole("region", { name: "Needs you" });
    expect(needs).toHaveTextContent("waits");
    expect(needs).toHaveTextContent("“Regenerate the sheets too?”");
    const running = screen.getByRole("region", { name: "Running" });
    expect(running).toHaveTextContent("busy");
    expect(running).toHaveTextContent("Add print sizes");
    const recent = screen.getByRole("region", { name: "Recent" });
    expect(recent).toHaveTextContent("No PR · 3 commits");

    fireEvent.click(within(recent).getByRole("button", { name: /quiet/ }));
    expect(useStore.getState().selectedId).toBe("corral/quiet");
  });

  it("opens a Needs you row, which then stops needing you", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("waits")],
      sessions: new Map([
        [
          "corral/waits",
          {
            id: "corral/waits",
            project: "corral",
            feature: "waits",
            running: true,
            exit_code: null,
            killed: false,
            waiting: true,
            last_summary: null,
          },
        ],
      ]),
    });
    render(<Home />);
    const needs = screen.getByRole("region", { name: "Needs you" });
    fireEvent.click(within(needs).getByRole("button", { name: /waits/ }));
    expect(useStore.getState().selectedId).toBe("corral/waits");

    // Back on the home screen, it's still waiting but no longer news.
    act(() => useStore.setState({ selectedId: null }));
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(screen.getByRole("region", { name: "Running" })).toHaveTextContent(
      "Waiting, seen",
    );
  });

  it("words failed checks by whether the label already says so", () => {
    const pr = (number: number) => ({
      pr_state: {
        number,
        url: "",
        state: "open" as const,
        is_draft: false,
        version: "abc",
        review_decision: "",
      },
      pr_checks: { total: 5, pending: 0, failed: 2 },
    });
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("failing", pr(7)), wt("asks", pr(8))],
      sessions: new Map([
        [
          "corral/asks",
          {
            id: "corral/asks",
            project: "corral",
            feature: "asks",
            running: true,
            exit_code: null,
            killed: false,
            waiting: true,
            last_summary: "Retry the flaky test?",
          },
        ],
      ]),
    });
    render(<Home />);
    const needs = screen.getByRole("region", { name: "Needs you" });
    // Lead reason: the label says "Checks failed", the line adds the count.
    expect(
      within(needs).getByRole("button", { name: /failing/ }),
    ).toHaveTextContent("Checks failed2 of 5 failed on PR #7");
    // Second reason: the label says "Waiting", so the line says it all.
    expect(
      within(needs).getByRole("button", { name: /asks/ }),
    ).toHaveTextContent(
      "Waiting“Retry the flaky test?” · 2 of 5 checks failed on PR #8",
    );
  });

  it("names a crashed agent once, not twice", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("crashed")],
      sessions: new Map([
        [
          "corral/crashed",
          {
            id: "corral/crashed",
            project: "corral",
            feature: "crashed",
            running: false,
            exit_code: 1,
            killed: false,
            waiting: false,
            last_summary: null,
          },
        ],
      ]),
    });
    render(<Home />);
    const needs = screen.getByRole("region", { name: "Needs you" });
    const row = within(needs).getByRole("button", { name: /crashed/ });
    expect(row).toHaveTextContent("Agent exitedAgent exited (1)");
    expect(row).not.toHaveTextContent("Agent Agent");
  });

  it("says when nothing needs you", () => {
    useStore.setState({ projects: ["corral"], worktrees: [wt("quiet")] });
    render(<Home />);
    expect(screen.getByText(/Nothing needs you/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
  });

  it("shows the first-launch steps with no worktrees, from the right step", () => {
    const { rerender } = render(<Home />);
    expect(screen.getByText("Welcome to Corral")).toBeInTheDocument();
    expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent(
      "Add a project",
    );
    fireEvent.click(screen.getByRole("button", { name: /Add existing repo/ }));
    expect(open).toHaveBeenCalledWith({ directory: true, multiple: false });

    useStore.setState({ projects: ["corral"] });
    rerender(<Home />);
    expect(screen.getByRole("listitem", { current: "step" })).toHaveTextContent(
      "Make a worktree",
    );
    expect(screen.getByLabelText("Done")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /New worktree/ }));
    expect(useStore.getState().worktreeNudgeTarget).toBe("corral");
  });
});
