import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { GithubCapability, Worktree } from "../types";
import { GithubSection } from "./GithubSection";
import styles from "./SettingsForm.module.css";

// The section asks `github_capability` directly (and once per project through
// `lib/github.ts`); answer by command name so neither call order matters.
const { mockInvoke } = vi.hoisted(() => ({ mockInvoke: vi.fn() }));
vi.mock("../lib/tauri", () => ({ invoke: mockInvoke }));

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

const cap = (over: Partial<GithubCapability> = {}): GithubCapability => ({
  state: "ready",
  path: "/opt/homebrew/bin/gh",
  version: "2.105.0",
  detail: "Signed in.",
  account: "octocat",
  ...over,
});

/** Answers the machine-wide probe with `machine`, the per-project one with
 * `repo`. */
function answer(machine: GithubCapability, repo: GithubCapability) {
  mockInvoke.mockImplementation((cmd: string, args?: { project?: string }) => {
    if (cmd !== "github_capability") return Promise.resolve([]);
    return Promise.resolve(args?.project ? repo : machine);
  });
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  mockInvoke.mockReset();
});

describe("GithubSection", () => {
  it("shows the resolved state and account when signed in", async () => {
    answer(cap(), cap());
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<GithubSection />);

    await waitFor(() =>
      expect(screen.getByText(/Signed in as octocat/)).toBeInTheDocument(),
    );
    expect(screen.getByText("gh 2.105.0")).toBeInTheDocument();
    // The version is its own right-aligned slot, not text trailing the
    // sentence — it used to land wherever the sentence ended.
    expect(screen.getByText("gh 2.105.0")).toHaveClass(styles.statusVersion);
    expect(screen.getByText(/is on GitHub/)).toBeInTheDocument();
  });

  it("names the fix when gh is missing", async () => {
    const missing = cap({
      state: "missing",
      path: null,
      version: null,
      detail: "Not found on PATH. Install it from https://cli.github.com.",
    });
    answer(missing, missing);
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<GithubSection />);

    await waitFor(() =>
      expect(screen.getByText(/GitHub CLI not found/)).toBeInTheDocument(),
    );
    expect(screen.getByText(/Not found on PATH/)).toBeInTheDocument();
    expect(screen.getByText("Install gh")).toBeInTheDocument();
  });

  it("tells 'no GitHub remote' apart from a broken gh", async () => {
    answer(cap(), cap({ state: "no_remote", detail: "no remote" }));
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<GithubSection />);

    await waitFor(() =>
      expect(screen.getByText(/has no GitHub remote/)).toBeInTheDocument(),
    );
    // The machine-wide half still reads signed-in, so the user isn't told
    // their gh is broken when their repo simply isn't on GitHub.
    expect(screen.queryByText(/GitHub CLI not found/)).not.toBeInTheDocument();
  });

  it("scopes to the selected project and omits the repo line without one", async () => {
    answer(cap(), cap());
    render(<GithubSection />);
    expect(screen.queryByText(/<\/?code>corral/)).not.toBeInTheDocument();
    expect(screen.queryByText(/corral.* is on GitHub/)).not.toBeInTheDocument();
  });

  it("re-checks on demand", async () => {
    answer(cap({ state: "unauthenticated", detail: "Not signed in." }), cap());
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<GithubSection />);
    await waitFor(() =>
      expect(screen.getByText(/GitHub CLI not signed in/)).toBeInTheDocument(),
    );

    answer(cap(), cap());
    screen.getByText("Re-check").click();
    await waitFor(() =>
      expect(screen.getByText(/Signed in as octocat/)).toBeInTheDocument(),
    );
    // The store's answer moves with the row, so the tab's notice and the
    // header warning stop contradicting it.
    expect(useStore.getState().github?.cap.state).toBe("ready");
  });
});
