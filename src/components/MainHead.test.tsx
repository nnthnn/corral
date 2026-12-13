import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubSlot } from "../store";
import { useStore, worktreeTabIds } from "../store";
import type { Worktree } from "../types";
import { MainHead } from "./MainHead";
import styles from "./MainHead.module.css";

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

  it("keeps the pane toggles faint at rest, and solid while their pane is collapsed", () => {
    // Visual weight control: both toggles are rare actions, so their wrapper
    // carries the module's `quiet` class (opacity 0.25) until hovered/focused
    // — or permanently once the pane is gone, since that's when the button
    // carries information.
    const { container } = render(<MainHead />);
    const wrappers = container.querySelectorAll(`.${styles.quiet}`);
    expect(wrappers).toHaveLength(2);
    for (const el of wrappers) expect(el).not.toHaveClass(styles.collapsed);

    act(() =>
      useStore.setState((s) => ({
        settings: { ...s.settings, sidebar_collapsed: true },
      })),
    );
    expect(
      screen
        .getByRole("button", { name: "Toggle sidebar" })
        .closest(`.${styles.quiet}`),
    ).toHaveClass(styles.collapsed);
  });

  it("shows the crumb for a selected worktree, without the raw branch name", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    expect(screen.getByText("hulling")).toBeInTheDocument();
    expect(screen.queryByText("feat/hulling")).not.toBeInTheDocument();
  });

  it("leaves the agent controls to the Agent pane", () => {
    // Start/Resume, New session, Stop and Repaint live in the Agent pane's
    // toolbar (AgentControls), over the terminal they act on.
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    expect(
      screen.queryByRole("button", {
        name: /Start agent|Resume agent|New session|Repaint terminal/,
      }),
    ).not.toBeInTheDocument();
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

  it("makes the main half open whatever was picked from the menu last", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    // Nothing picked yet: the editor.
    expect(
      screen.getByRole("button", { name: "Open in Zed" }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /iTerm2/ }));
    // A terminal picked from the menu takes the button over…
    expect(useStore.getState().settings.open_with_kind).toBe("terminal");
    vi.mocked(invoke).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Open in iTerm2" }));
    // …and the main half launches it as a terminal, not through the editor
    // launcher.
    expect(invoke).toHaveBeenCalledWith(
      "open_terminal",
      expect.objectContaining({ terminalCommand: "iTerm2" }),
    );
    expect(invoke).not.toHaveBeenCalledWith("open_in_zed", expect.anything());
  });

  it("records an editor picked from the Open with menu as an editor", async () => {
    // Regression: the group was inferred from the choice's key, so picking
    // from the caret recorded whatever `EDITOR_CHOICES` happened to say about
    // that key rather than which group the entry came from — and a key in both
    // groups is resolved by the wrong list. Terminals having been picked last
    // is what makes the main half a terminal.
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      settings: {
        ...useStore.getState().settings,
        // A remembered terminal, so the main half starts on the terminal group.
        open_with_terminal: "iterm2",
        open_with_kind: "terminal",
      },
    });
    render(<MainHead />);
    fireEvent.click(
      screen.getByRole("button", { name: "Choose app to open in" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /VS Code/ }));

    expect(useStore.getState().settings.open_with_editor).toBe("code");
    expect(useStore.getState().settings.open_with_terminal).toBe("iterm2");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "open_in_zed",
        expect.objectContaining({ editorCommand: "code" }),
      ),
    );
  });

  it("no longer offers Start on the selected worktree", () => {
    // Agent lifecycle lives in the Agent pane's toolbar (AgentControls); see
    // its own suite for starting/stopping.
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    expect(
      screen.queryByRole("button", { name: "Start agent" }),
    ).not.toBeInTheDocument();
  });

  it("renames from the title, and renders a single Open-with split button", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    // The title itself is the rename button, named by what it shows.
    expect(
      screen.getByRole("button", { name: "Rename hulling" }),
    ).toHaveTextContent("hulling");
    // One control for every editor/terminal, not a fixed "Open in Zed" plus
    // a separate "Open terminal".
    expect(
      screen.getByRole("button", { name: "Open in Zed" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Choose app to open in" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open terminal" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Rename")).not.toBeInTheDocument();
  });

  it("opens the rename dialog from the title", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    fireEvent.click(screen.getByRole("button", { name: "Rename hulling" }));
    expect(useStore.getState().renameTarget).toEqual(wt);
  });

  it("has no trash button — removing lives with the sidebar row, away from Stop", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<MainHead />);
    expect(
      screen.queryByRole("button", { name: /Remove worktree/ }),
    ).not.toBeInTheDocument();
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

  it("shows a merged badge beside the branch name", () => {
    const { container } = selectWith(pr("merged"));
    const badge = container.querySelector(".pr-status-badge.merged");
    expect(badge).not.toBeNull();
    // Lowercase: the badge is a label, not prose (see PR_STATUS_LABEL).
    expect(badge).toHaveTextContent("merged");
  });

  it("shows draft, not open, for a draft PR", () => {
    const { container } = selectWith(pr("open", true));
    const badge = container.querySelector(".pr-status-badge.draft");
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent("draft");
  });

  it("opens the PR tab from the badge", () => {
    selectWith(pr("open"));
    useStore.setState({ activeTab: "agent" });
    fireEvent.click(screen.getByRole("button", { name: /#56\s*open/ }));
    expect(useStore.getState().activeTab).toBe("pr");
  });

  it("opens the PR tab from a merged PR's badge too, a tab that exists", () => {
    // The badge and the PR tab are both keyed on `resolvePr(...).info`, so a
    // merged or closed PR still has a tab to open.
    selectWith(pr("merged"));
    useStore.setState({ activeTab: "agent" });
    fireEvent.click(screen.getByRole("button", { name: /#56\s*merged/ }));
    expect(useStore.getState().activeTab).toBe("pr");
    expect(worktreeTabIds(useStore.getState())).toContain("pr");
  });

  it("renders no badge for a worktree without a PR", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    const { container } = render(<MainHead />);
    expect(container.querySelector(".pr-status-badge")).toBeNull();
  });
});
