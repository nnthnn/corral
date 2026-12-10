import { invoke } from "@tauri-apps/api/core";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type {
  GhState,
  GithubIssue,
  GithubIssueSummary,
  LinearIssue,
  LinearIssueSummary,
} from "../types";
import { LinearIssueDialog } from "./LinearIssueDialog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const summary: LinearIssueSummary = {
  id: "uuid-1",
  identifier: "ENG-123",
  title: "Fix login timeout",
  url: "https://linear.app/acme/issue/ENG-123",
  state: { name: "In Progress", color: "#f2c94c" },
  team: "Engineering",
  project: { name: "Q3 Auth", color: "#5e6ad2" },
};

const recentSummary: LinearIssueSummary = {
  id: "uuid-2",
  identifier: "ENG-119",
  title: "Recently touched ticket",
  url: "https://linear.app/acme/issue/ENG-119",
  state: { name: "Todo", color: "#e2e2e2" },
  team: "Engineering",
  project: null,
};

const githubSummary: GithubIssueSummary = {
  number: 42,
  title: "Retry flaky push",
  state: "OPEN",
  url: "https://github.com/nnthnn/corral/issues/42",
  labels: ["ci"],
};

const githubIssue: GithubIssue = {
  ...githubSummary,
  body: "Push retries twice after a 5xx.",
  author: "octocat",
};

const issue: LinearIssue = {
  ...summary,
  description: "Sessions expire too early.",
  assignee: "Ada",
  priority: "High",
  labels: ["bug"],
};

/** The badge box carrying `label` (the element the fill is applied to), as
 * opposed to the text node inside it. */
function badge(label: string): HTMLElement {
  const el = document.querySelector(`[data-linear-badge="${label}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`no badge for ${label}`);
  return el;
}

function openWithKey(): void {
  // Anchored to a selected worktree: the picker derives its source from the
  // worktree's project, so with none selected there is nothing to fetch.
  withWorktree({ key: true });
  useStore.setState({ linearDialogOpen: true });
}

/** Answers every command the dialog can issue. The capability entry matters
 * only as a sane answer for a stray `github_capability` call; the dialog reads
 * the source from the store slot (`withWorktree`), not from it. */
function mockLinear(
  opts: {
    recent?: LinearIssueSummary[];
    search?: LinearIssueSummary[];
    issue?: LinearIssue;
    github?: GithubIssueSummary[];
  } = {},
): void {
  vi.mocked(invoke).mockImplementation(((cmd: string) => {
    if (cmd === "linear_recent") return Promise.resolve(opts.recent ?? []);
    if (cmd === "linear_search") return Promise.resolve(opts.search ?? []);
    if (cmd === "linear_issue") return Promise.resolve(opts.issue ?? issue);
    if (cmd === "github_issue_list")
      return Promise.resolve(opts.github ?? [githubSummary]);
    if (cmd === "github_issue_get") return Promise.resolve(githubIssue);
    if (cmd === "github_capability")
      return Promise.resolve({
        state: "ready",
        path: "/usr/bin/gh",
        version: "2.0.0",
        detail: "",
        account: "octocat",
      });
    if (cmd === "save_text_attachment")
      return Promise.resolve("/tmp/ticket.txt");
    return Promise.resolve(undefined);
  }) as typeof invoke);
}

/** Select a worktree on project `corral` and seed the capability slot the
 * dialog reads (`githubFor` requires the slot to be tagged with that
 * project). `key` controls whether the settings say a Linear key is stored. */
function withWorktree({
  key = true,
  github = "ready",
}: {
  key?: boolean;
  github?: GhState;
} = {}): void {
  const wt = {
    project: "corral",
    feature: "f",
    slug: "f",
    branch: "feat/f",
    path: "/tmp/f",
    has_resumable_session: false,
    note: "",
    status: null,
  };
  useStore.setState((s) => ({
    worktrees: [wt],
    selectedId: "corral/f",
    settings: { ...s.settings, linear_api_key_set: key },
    github: {
      project: "corral",
      cap: {
        state: github,
        path: github === "ready" ? "/usr/bin/gh" : null,
        version: null,
        detail: "",
        account: null,
      },
    },
  }));
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
});

describe("LinearIssueDialog", () => {
  it("points at Settings when neither GitHub nor Linear can answer", async () => {
    // No Linear key, and the selected worktree's GitHub capability says `gh`
    // is missing — exactly what a machine without `gh` reports.
    mockLinear({});
    withWorktree({ key: false, github: "missing" });
    useStore.setState({ linearDialogOpen: true });
    render(<LinearIssueDialog />);

    expect(await screen.findByText("No ticket source yet")).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(
      "github_issue_list",
      expect.anything(),
    );
    fireEvent.click(screen.getByText("Open Settings"));
    expect(useStore.getState().linearDialogOpen).toBe(false);
    expect(useStore.getState().settingsOpen).toBe(true);
  });

  it("lists GitHub issues when there is no Linear key and gh is usable", async () => {
    mockLinear({});
    withWorktree({ key: false });
    useStore.setState({ linearDialogOpen: true });
    render(<LinearIssueDialog />);

    expect(await screen.findByText("Retry flaky push")).toBeInTheDocument();
    // The placeholder names GitHub's `#123`, not Linear's `ENG-123`.
    expect(screen.getByPlaceholderText(/#123/)).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("github_issue_list", {
      project: "corral",
      query: "",
      limit: 10,
    });
    // No key, so Linear must not be asked at all.
    expect(invoke).not.toHaveBeenCalledWith("linear_recent", expect.anything());
  });

  it("prefers Linear when a key is stored, even if gh is usable", async () => {
    mockLinear({ recent: [recentSummary] });
    withWorktree({ key: true });
    useStore.setState({ linearDialogOpen: true });
    render(<LinearIssueDialog />);

    expect(
      await screen.findByText("Recently touched ticket"),
    ).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("linear_recent", { limit: 10 });
    expect(invoke).not.toHaveBeenCalledWith(
      "github_issue_list",
      expect.anything(),
    );
  });

  it("shows recently updated tickets when it opens", async () => {
    mockLinear({ recent: [recentSummary] });
    openWithKey();
    render(<LinearIssueDialog />);

    expect(
      await screen.findByText("Recently touched ticket"),
    ).toBeInTheDocument();
    expect(screen.getByText("Recent tickets")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("linear_recent", { limit: 10 });
  });

  it("shows a project badge only when the ticket belongs to a project", async () => {
    mockLinear({ recent: [summary, recentSummary] });
    openWithKey();
    render(<LinearIssueDialog />);

    await screen.findByText("Fix login timeout");
    expect(screen.getByText("Q3 Auth")).toBeInTheDocument();
    // `recentSummary.project` is null: the row renders without a chip, and no
    // empty element is left behind to shift the row.
    expect(screen.getAllByText(/Q3 Auth/)).toHaveLength(1);
  });

  it("fills each badge with its own color, pulled into the theme's range", async () => {
    mockLinear({ recent: [summary] });
    openWithKey();
    render(<LinearIssueDialog />);

    const project = await screen.findByTitle("Q3 Auth");
    const status = badge("In Progress");
    // Two independent fills, so one badge never borrows the other's accent.
    expect(project.style.backgroundColor).not.toBe("");
    expect(status.style.backgroundColor).not.toBe("");
    expect(project.style.backgroundColor).not.toBe(
      status.style.backgroundColor,
    );
    // Not the raw palette entry: fills are capped in lightness, so a mid-tone
    // project color lands darker than the value Linear reports.
    expect(project.getAttribute("style")).not.toMatch(/5e6ad2/i);
  });

  it("keeps a pale status color from becoming a light slab", async () => {
    // Linear's `Todo` state is #e2e2e2. Rendering that verbatim would be a
    // near-white chip with black text — the jarring combination on a dark UI.
    mockLinear({
      recent: [{ ...summary, state: { name: "Todo", color: "#e2e2e2" } }],
    });
    openWithKey();
    render(<LinearIssueDialog />);

    const box = await waitFor(() => badge("Todo"));
    expect(box.getAttribute("style")).not.toMatch(/e2e2e2|226, 226, 226/i);
    expect(box.style.color).toMatch(/ffffff|255, 255, 255/i);
  });

  it("picks ink per fill: white on a dark one, near-black on a mid amber", async () => {
    mockLinear({ recent: [summary] });
    openWithKey();
    render(<LinearIssueDialog />);

    const project = await screen.findByTitle("Q3 Auth");
    // #5e6ad2 clamps to a dark indigo → white ink.
    expect(project.style.color).toMatch(/ffffff|255, 255, 255/i);
    // #f2c94c clamps to a mid amber → the higher-contrast choice is dark ink,
    // the same call the reference palette makes for its amber badge.
    expect(badge("In Progress").style.color).toMatch(/121212|18, 18, 18/i);
  });

  it("falls back to the neutral badge when a color isn't hex", async () => {
    mockLinear({
      recent: [
        {
          ...summary,
          state: { name: "In Progress", color: "rgb(1, 2, 3)" },
          project: { name: "Q3 Auth", color: "hotpink" },
        },
      ],
    });
    openWithKey();
    render(<LinearIssueDialog />);

    const chip = await screen.findByTitle("Q3 Auth");
    // No inline colors at all: the neutral border/muted-text pair applies.
    expect(chip.getAttribute("style")).toBeNull();
    expect(badge("In Progress").getAttribute("style")).toBeNull();
  });

  it("replaces the recent list with search results once you type", async () => {
    mockLinear({ recent: [recentSummary], search: [summary] });
    openWithKey();
    render(<LinearIssueDialog />);
    await screen.findByText("Recently touched ticket");

    fireEvent.change(screen.getByPlaceholderText(/Issue ID \(ENG-123\)/), {
      target: { value: "login" },
    });

    expect(await screen.findByText("Fix login timeout")).toBeInTheDocument();
    expect(
      screen.queryByText("Recently touched ticket"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Recent tickets")).not.toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("linear_search", { query: "login" });
  });

  it("attaches the chosen ticket and closes", async () => {
    mockLinear({ search: [summary] });
    const insertToActive = vi.fn(() => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });
    openWithKey();
    render(<LinearIssueDialog />);

    fireEvent.change(screen.getByPlaceholderText(/Issue ID \(ENG-123\)/), {
      target: { value: "login" },
    });
    fireEvent.click(await screen.findByText("Fix login timeout"));

    await vi.waitFor(() =>
      expect(insertToActive).toHaveBeenCalledWith(
        expect.stringContaining("/tmp/ticket.txt"),
      ),
    );
    expect(invoke).toHaveBeenCalledWith("linear_issue", { id: "uuid-1" });
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: expect.stringContaining("## Description"),
    });
    expect(useStore.getState().linearDialogOpen).toBe(false);
  });

  it("selects a result with the keyboard", async () => {
    mockLinear({ search: [summary] });
    const insertToActive = vi.fn(() => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });
    openWithKey();
    render(<LinearIssueDialog />);

    const input = screen.getByPlaceholderText(/Issue ID \(ENG-123\)/);
    fireEvent.change(input, { target: { value: "ENG-123" } });
    await screen.findByText("Fix login timeout");
    fireEvent.keyDown(input, { key: "Enter" });

    await vi.waitFor(() => expect(insertToActive).toHaveBeenCalled());
  });

  it("uses the selected project for the GitHub search, and the issue's number to attach", async () => {
    mockLinear({});
    withWorktree({ key: false });
    useStore.setState({ linearDialogOpen: true });

    render(<LinearIssueDialog />);
    const input = await screen.findByPlaceholderText(/#123/);
    fireEvent.change(input, { target: { value: "retry" } });
    await screen.findByText("Retry flaky push");

    expect(invoke).toHaveBeenCalledWith("github_issue_list", {
      project: "corral",
      query: "retry",
      limit: 10,
    });

    const insertToActive = vi.fn((_text: string) => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });
    fireEvent.keyDown(input, { key: "Enter" });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("github_issue_get", {
        project: "corral",
        number: 42,
      }),
    );
    await vi.waitFor(() => expect(insertToActive).toHaveBeenCalled());
  });

  it("attaches through the project that rendered the row, not whichever is selected now", async () => {
    // Project A's list is on screen; the selection then moves to B, which also
    // has usable GitHub. Clicking a remembered row from A must fetch A's
    // issue — reading the live selection would grab B's #42 instead.
    mockLinear({});
    withWorktree({ key: false });
    useStore.setState({ linearDialogOpen: true });
    render(<LinearIssueDialog />);
    await screen.findByText("Retry flaky push");

    act(() => {
      const s = useStore.getState();
      useStore.setState({
        worktrees: [s.worktrees[0], { ...s.worktrees[0], project: "other" }],
        selectedId: "other/f",
        github: {
          project: "other",
          cap: {
            state: "ready",
            path: "/usr/bin/gh",
            version: "2.0.0",
            detail: "",
            account: "octocat",
          },
        },
      });
    });

    // Let B's list land (both projects answer with the same mocked row, so
    // the click below is order-independent as far as the UI goes — what is
    // asserted is which project the *request* names).
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("github_issue_list", {
        project: "other",
        query: "",
        limit: 10,
      }),
    );
    const insertToActive = vi.fn((_text: string) => true);
    useStore.setState({ sessionMgr: { insertToActive } as never });
    fireEvent.click(await screen.findByText("Retry flaky push"));

    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("github_issue_get", {
        project: "other",
        number: 42,
      }),
    );
  });

  it("hides the previous project's rows when the new project has no source", async () => {
    // The other half: a switch to a project with nothing usable must not
    // leave A's tickets on offer.
    mockLinear({});
    withWorktree({ key: false });
    useStore.setState({ linearDialogOpen: true });
    render(<LinearIssueDialog />);
    await screen.findByText("Retry flaky push");

    act(() => {
      const s = useStore.getState();
      useStore.setState({
        worktrees: [{ ...s.worktrees[0], project: "other", feature: "g" }],
        selectedId: "other/g",
        github: {
          project: "other",
          cap: {
            state: "no_remote",
            path: null,
            version: null,
            detail: "",
            account: null,
          },
        },
      });
    });

    await waitFor(() =>
      expect(screen.queryByText("Retry flaky push")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("No ticket source yet")).toBeInTheDocument();
  });

  it("clears the rows when the source stops working, and refetches when it comes back", async () => {
    // A GitHub probe that lands for this project can revoke the source while
    // its rows are on screen (signed-out `gh`, a dropped remote). The rows
    // must not stay on offer, and a source that comes back without the dialog
    // reopening must refetch rather than resurrect the old state.
    let answer: GhState = "ready";
    vi.mocked(invoke).mockImplementation(((cmd: string) => {
      if (cmd === "github_capability")
        return Promise.resolve({
          state: answer,
          path: null,
          version: null,
          detail: "",
          account: null,
        });
      if (cmd === "github_issue_list") return Promise.resolve([githubSummary]);
      if (cmd === "github_issue_get") return Promise.resolve(githubIssue);
      if (cmd === "save_text_attachment") return Promise.resolve("/tmp/t.txt");
      return Promise.resolve(undefined);
    }) as typeof invoke);

    withWorktree({ key: false });
    useStore.setState({ linearDialogOpen: true });
    render(<LinearIssueDialog />);
    await screen.findByText("Retry flaky push");

    // The probe now reports `gh` missing; the dialog asks again (it does that
    // whenever nothing is usable) and gets the same verdict, so the source
    // stays gone and the rows must be cleared, not merely hidden.
    answer = "missing";
    act(() =>
      useStore.setState({
        github: {
          project: "corral",
          cap: {
            state: "missing",
            path: null,
            version: null,
            detail: "",
            account: null,
          },
        },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Retry flaky push")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("No ticket source yet")).toBeInTheDocument();

    // Back on, without reopening: the list is fetched again.
    const before = vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === "github_issue_list").length;
    answer = "ready";
    act(() =>
      useStore.setState({
        github: {
          project: "corral",
          cap: {
            state: "ready",
            path: "/usr/bin/gh",
            version: null,
            detail: "",
            account: null,
          },
        },
      }),
    );
    expect(await screen.findByText("Retry flaky push")).toBeInTheDocument();
    const after = vi
      .mocked(invoke)
      .mock.calls.filter(([cmd]) => cmd === "github_issue_list").length;
    expect(after).toBeGreaterThan(before);
  });

  it("says a worktree must be selected when none is", async () => {
    mockLinear({});
    // No worktrees at all: the capability slot can't describe anything.
    render(<LinearIssueDialog />);
    useStore.setState({ linearDialogOpen: true });
    expect(await screen.findByText("No ticket source yet")).toBeInTheDocument();
    expect(screen.getByText(/Select a worktree/)).toBeInTheDocument();
  });

  it("dismisses when the backdrop is clicked, but not when the dialog content is", async () => {
    mockLinear({ recent: [recentSummary] });
    openWithKey();
    render(<LinearIssueDialog />);
    const dialog = screen.getByRole("dialog");
    await screen.findByText("Recently touched ticket");

    fireEvent.mouseDown(screen.getByPlaceholderText(/Issue ID \(ENG-123\)/));
    expect(useStore.getState().linearDialogOpen).toBe(true);

    fireEvent.mouseDown(dialog);
    expect(useStore.getState().linearDialogOpen).toBe(false);
  });
});

describe("LinearIssueDialog key lifecycle", () => {
  it("does not carry a stale query into a later open", async () => {
    mockLinear({ recent: [recentSummary], search: [summary] });
    openWithKey();
    const { unmount } = render(<LinearIssueDialog />);
    await screen.findByText("Recently touched ticket");

    fireEvent.change(screen.getByPlaceholderText(/Issue ID \(ENG-123\)/), {
      target: { value: "login" },
    });
    await screen.findByText("Fix login timeout");

    // Escape/backdrop close, then reopen: the field must start empty.
    fireEvent.mouseDown(screen.getByRole("dialog"));
    await vi.waitFor(() =>
      expect(useStore.getState().linearDialogOpen).toBe(false),
    );
    act(() => useStore.setState({ linearDialogOpen: true }));

    const input = screen.getByPlaceholderText(/Issue ID \(ENG-123\)/);
    expect(input).toHaveValue("");
    unmount();
  });

  it("reports a ticket-fetch failure as a toast when dismissed mid-request", async () => {
    vi.mocked(invoke).mockImplementation(((cmd: string) => {
      if (cmd === "linear_search") return Promise.resolve([summary]);
      if (cmd === "linear_issue")
        return Promise.reject("Linear returned HTTP 500.");
      return Promise.resolve(undefined);
    }) as typeof invoke);
    openWithKey();
    render(<LinearIssueDialog />);

    fireEvent.change(screen.getByPlaceholderText(/Issue ID \(ENG-123\)/), {
      target: { value: "login" },
    });
    fireEvent.click(await screen.findByText("Fix login timeout"));
    fireEvent.mouseDown(screen.getByRole("dialog"));

    await vi.waitFor(() =>
      expect(
        useStore.getState().toasts.some((t) => t.message.includes("HTTP 500")),
      ).toBe(true),
    );
  });
});

describe("LinearIssueDialog after adding a key", () => {
  it("shows the recent list, not the old query, when reopened after Settings", async () => {
    mockLinear({ recent: [recentSummary], search: [summary] });
    // Open with no Linear key and no usable gh (so there's no source at all),
    // go to Settings, set a key, then reopen.
    withWorktree({ key: false, github: "missing" });
    act(() => useStore.setState({ linearDialogOpen: true }));
    render(<LinearIssueDialog />);
    expect(screen.getByText("No ticket source yet")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Open Settings"));

    act(() =>
      useStore.setState((s) => ({
        linearDialogOpen: false,
        settings: { ...s.settings, linear_api_key_set: true },
      })),
    );
    act(() => useStore.setState({ linearDialogOpen: true }));

    expect(
      await screen.findByText("Recently touched ticket"),
    ).toBeInTheDocument();
    expect(screen.getByText("Recent tickets")).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith("linear_search", expect.anything());
  });
});
