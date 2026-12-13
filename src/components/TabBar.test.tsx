import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { TabBar } from "./TabBar";

const bytes = (...values: number[]) => Uint8Array.from(values);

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
});

describe("TabBar", () => {
  it("shows no tabs and no controls when nothing is selected", () => {
    render(<TabBar />);
    expect(screen.queryByText("Agent")).not.toBeInTheDocument();
  });

  it("shows Agent and Run tabs when a worktree is selected", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<TabBar />);
    expect(screen.getByText("Agent")).toBeInTheDocument();
    expect(screen.getByText("Run")).toBeInTheDocument();
  });

  it("names the one File tab after the open file", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/deep/main.rs" },
      activeTab: "file",
    });
    render(<TabBar />);
    expect(screen.getByText("main.rs")).toBeInTheDocument();
    // A single file tab now: no separate Diff tab alongside it.
    expect(screen.queryByText("Diff")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Close tab" })).toHaveLength(
      1,
    );
  });

  it("renders the bar with the agent controls even when Agent is the only tab", () => {
    // The bar stays mounted for a selected worktree so the pinned controls
    // (Play / New session) always have a home.
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<TabBar />);
    expect(screen.getByText("Agent")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start agent" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "New session" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Repaint terminal" }),
    ).toBeInTheDocument();
  });

  it("shows Stop in the bar once the session is running", () => {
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
    render(<TabBar />);
    expect(
      screen.getByRole("button", { name: "Stop agent" }),
    ).toBeInTheDocument();
  });

  it("renders nothing at all when no worktree is selected, even with no usable gh", () => {
    useStore.setState({
      github: {
        project: "corral",
        cap: {
          state: "missing",
          path: null,
          version: null,
          detail: "Not found on PATH.",
          account: null,
        },
      },
    });
    const { container } = render(<TabBar />);
    // The notice needs a worktree to describe, and the pinned agent controls
    // need a session to act on, so with none selected the bar is absent rather
    // than a strip of controls acting on nothing.
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText("GitHub CLI not found")).not.toBeInTheDocument();
  });

  it("switches the active tab on click", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/main.rs" },
      activeTab: "file",
    });
    render(<TabBar />);
    fireEvent.click(screen.getByText("Agent"));
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("switches the active tab when clicking the tab container, not just the label", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/main.rs" },
      activeTab: "file",
    });
    render(<TabBar />);
    const agentTab = screen.getByText("Agent").closest('[role="button"]');
    expect(agentTab).not.toBeNull();
    fireEvent.click(agentTab as Element);
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("does not activate the tab when Enter is pressed on its close button", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/main.rs" },
      activeTab: "agent",
    });
    render(<TabBar />);
    const close = screen.getByRole("button", { name: "Close tab" });
    close.focus();
    fireEvent.keyDown(close, { key: "Enter" });
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("closes the diff tab and reverts to Agent", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "src/main.rs" },
      activeTab: "file",
    });
    render(<TabBar />);
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(useStore.getState().fileTab).toBeNull();
    expect(useStore.getState().activeTab).toBe("agent");
  });

  it("always shows a Run tab once a worktree is selected, even with no diff tab open", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: null,
    });
    render(<TabBar />);
    expect(screen.getByText("Run")).toBeInTheDocument();
  });

  it("always shows a Setup tab, even with no provisioning history", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
    });
    render(<TabBar />);
    expect(screen.getByText("Setup")).toBeInTheDocument();
  });

  it("shows the open file's name on its single, closable tab", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "README.md" },
      activeTab: "file",
    });
    render(<TabBar />);
    expect(screen.getByText("README.md")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Close tab" }),
    ).toBeInTheDocument();
  });

  it("closes the file tab and reverts to Agent", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      fileTab: { path: "README.md" },
      activeTab: "file",
    });
    render(<TabBar />);
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(useStore.getState().fileTab).toBeNull();
    expect(useStore.getState().activeTab).toBe("agent");
  });
});

const openPrInfo = {
  number: 7,
  url: "https://github.com/x/y/pull/7",
  state: "open" as const,
  is_draft: false,
  version: null,
  review_decision: "",
};

describe("TabBar PR tab", () => {
  it("does not show a PR tab when there's no PR", () => {
    useStore.setState({ worktrees: [wt], selectedId: "corral/hulling" });
    render(<TabBar />);
    expect(screen.queryByText(/^PR #/)).not.toBeInTheDocument();
  });

  it("shows a PR tab labeled with the PR number once a PR exists", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<TabBar />);
    expect(screen.getByText("PR #7")).toBeInTheDocument();
  });

  it("shows the PR tab from the polled pr_state before a live fetch has run", () => {
    useStore.setState({
      worktrees: [{ ...wt, pr_state: openPrInfo }],
      selectedId: "corral/hulling",
    });
    render(<TabBar />);
    expect(screen.getByText("PR #7")).toBeInTheDocument();
  });

  it("prefers a confirmed no-PR from the live store over the poll's pr_state", () => {
    useStore.setState({
      worktrees: [{ ...wt, pr_state: openPrInfo }],
      selectedId: "corral/hulling",
      prByWtId: new Map([["corral/hulling", { read: null }]]),
    });
    render(<TabBar />);
    expect(screen.queryByText(/^PR #/)).not.toBeInTheDocument();
  });

  it("switches to the PR tab on click", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(openPrInfo) }],
      ]),
    });
    render(<TabBar />);
    fireEvent.click(screen.getByText("PR #7"));
    expect(useStore.getState().activeTab).toBe("pr");
  });

  it("shows a lasso spinner next to the PR tab label while a check is pending", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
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
    render(<TabBar />);
    const prButton = screen.getByText("PR #7").closest('[role="button"]');
    expect(prButton?.querySelector("svg")).toBeInTheDocument();
  });

  it("does not show a lasso spinner next to the PR tab label once all checks are resolved", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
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
    render(<TabBar />);
    const prButton = screen.getByText("PR #7").closest('[role="button"]');
    expect(prButton?.querySelector("svg")).not.toBeInTheDocument();
  });
});

describe("TabBar Run tab", () => {
  it("shows a spinner next to the Run tab label while the run is active", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      run: new Map([
        ["corral/hulling", { output: bytes(), running: true, exit_code: null }],
      ]),
    });
    render(<TabBar />);
    const runButton = screen.getByText("Run").closest('[role="button"]');
    expect(runButton?.querySelector("svg")).toBeInTheDocument();
  });

  it("does not show a spinner next to the Run tab label once the run stops", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      run: new Map([
        ["corral/hulling", { output: bytes(), running: false, exit_code: 0 }],
      ]),
    });
    render(<TabBar />);
    const runButton = screen.getByText("Run").closest('[role="button"]');
    expect(runButton?.querySelector("svg")).not.toBeInTheDocument();
  });
});

describe("TabBar Setup tab", () => {
  it("shows a spinner next to the Setup tab label while setup is running", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      provisioning: new Map([
        ["corral/hulling", { output: bytes(), running: true, exit_code: null }],
      ]),
    });
    render(<TabBar />);
    const setupButton = screen.getByText("Setup").closest('[role="button"]');
    expect(setupButton?.querySelector("svg")).toBeInTheDocument();
  });

  it("does not show a spinner next to the Setup tab once setup has finished", () => {
    useStore.setState({
      worktrees: [wt],
      selectedId: "corral/hulling",
      provisioning: new Map([
        ["corral/hulling", { output: bytes(), running: false, exit_code: 0 }],
      ]),
    });
    render(<TabBar />);
    const setupButton = screen.getByText("Setup").closest('[role="button"]');
    expect(setupButton?.querySelector("svg")).not.toBeInTheDocument();
  });
});

describe("TabBar GitHub notice", () => {
  const remoteWt: Worktree = {
    ...wt,
    status: { has_remote: true } as Worktree["status"],
  };

  it("explains why there is no PR tab when gh is missing", () => {
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      github: {
        project: "corral",
        cap: {
          state: "missing",
          path: null,
          version: null,
          detail: "Not found on PATH.",
          account: null,
        },
      },
    });
    render(<TabBar />);
    expect(screen.getByText("GitHub CLI not found")).toBeInTheDocument();
    expect(screen.queryByText(/^PR #/)).not.toBeInTheDocument();
  });

  it("opens the PR pane's explanation when clicked — it is the only way to reach it", () => {
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      github: {
        project: "corral",
        cap: {
          state: "unauthenticated",
          path: "/usr/bin/gh",
          version: "2.105.0",
          detail: "Not signed in.",
          account: null,
        },
      },
    });
    render(<TabBar />);
    fireEvent.click(screen.getByText("GitHub CLI not signed in"));
    expect(useStore.getState().activeTab).toBe("pr");
  });

  it.each([
    ["a usable gh", true, "ready"],
    // `no_remote` can't pair with a remote-having worktree, but its *state*
    // is what the hint rules on — a local worktree whose repo isn't on GitHub
    // is the shape this needs to be quiet for.
    ["a repo with no GitHub remote", false, "no_remote"],
    ["a worktree with no remote", false, "missing"],
  ] as const)("stays quiet for %s", (_label, hasRemote, state) => {
    useStore.setState({
      worktrees: [
        { ...wt, status: { has_remote: hasRemote } as Worktree["status"] },
      ],
      selectedId: "corral/hulling",
      github: {
        project: "corral",
        cap: {
          state,
          path: "/usr/bin/gh",
          version: "2.105.0",
          detail: "",
          account: null,
        },
      },
    });
    const { container } = render(<TabBar />);
    expect(
      container.querySelector('[title*="GitHub features"]'),
    ).not.toBeInTheDocument();
  });

  it("stays quiet once the PR question has a live answer", () => {
    // A record this app-run wrote — even a confirmed "no PR" — is the real
    // story; the notice is only for "we couldn't ask".
    useStore.setState({
      worktrees: [remoteWt],
      selectedId: "corral/hulling",
      prByWtId: new Map([["corral/hulling", { read: null }]]),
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
    });
    render(<TabBar />);
    expect(screen.queryByText("GitHub CLI not found")).not.toBeInTheDocument();
  });
});
