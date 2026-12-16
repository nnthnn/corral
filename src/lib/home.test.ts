import { beforeEach, describe, expect, it } from "vitest";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type { GitStatus, Worktree } from "../types";
import { selectWorktree } from "./actions";
import { greeting, homeSections, RECENT_LIMIT } from "./home";

function status(over: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "b",
    ahead: 0,
    behind: 0,
    staged: 0,
    modified: 0,
    untracked: 0,
    added: 0,
    removed: 0,
    conflicts: 0,
    commits_ahead_of_base: 0,
    merged_into_base: false,
    conflicts_with_base: false,
    has_remote: true,
    last_commit_message: "",
    last_commit_time: 0,
    base_added: 0,
    base_removed: 0,
    ...over,
  };
}

function wt(feature: string, over: Partial<Worktree> = {}): Worktree {
  return {
    project: "corral",
    feature,
    slug: feature,
    branch: `feat/${feature}`,
    path: `/p/${feature}`,
    status: status(),
    has_resumable_session: false,
    note: "",
    ...over,
  };
}

function session(feature: string, over: Partial<SessionInfo>): SessionInfo {
  return {
    id: `corral/${feature}`,
    project: "corral",
    feature,
    running: true,
    exit_code: null,
    killed: false,
    waiting: false,
    last_summary: null,
    ...over,
  };
}

const sections = () => homeSections(useStore.getState());
const ids = (items: { id: string }[]) => items.map((i) => i.id);

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
});

describe("homeSections", () => {
  it("puts waiting, crashed, failing, conflicting and broken worktrees in Needs you", () => {
    useStore.setState({
      worktrees: [
        wt("waits"),
        wt("crashed"),
        wt("failing", {
          pr_state: {
            number: 7,
            url: "",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
          pr_checks: { total: 2, pending: 0, failed: 1 },
        }),
        wt("conflicts", { status: status({ conflicts_with_base: true }) }),
        wt("broken", { status: null, status_error: "not a git repo" }),
        wt("quiet"),
      ],
      sessions: new Map([
        [
          "corral/waits",
          session("waits", { waiting: true, last_summary: "**Ship** it?" }),
        ],
        [
          "corral/crashed",
          session("crashed", { running: false, exit_code: 1 }),
        ],
      ]),
    });
    const { needs, running, recent } = sections();
    expect(Object.fromEntries(needs.map((n) => [n.id, n.reasons]))).toEqual({
      "corral/waits": ["waiting"],
      "corral/crashed": ["exited"],
      "corral/failing": ["checks"],
      "corral/conflicts": ["conflict"],
      "corral/broken": ["broken"],
    });
    expect(needs.find((n) => n.id === "corral/waits")?.summary).toBe(
      "Ship it?",
    );
    expect(running).toEqual([]);
    expect(ids(recent)).toEqual(["corral/quiet"]);
  });

  it("puts a working agent in Running, unless something else needs you", () => {
    useStore.setState({
      worktrees: [
        wt("busy"),
        wt("busy-conflicts", {
          status: status({ conflicts_with_base: true }),
        }),
      ],
      sessions: new Map([
        ["corral/busy", session("busy", {})],
        ["corral/busy-conflicts", session("busy-conflicts", {})],
      ]),
    });
    const { needs, running } = sections();
    expect(ids(running)).toEqual(["corral/busy"]);
    expect(ids(needs)).toEqual(["corral/busy-conflicts"]);
  });

  it("orders by last commit and keeps Recent short", () => {
    useStore.setState({
      worktrees: Array.from({ length: RECENT_LIMIT + 2 }, (_, i) =>
        wt(`w${i}`, { status: status({ last_commit_time: 1000 + i }) }),
      ),
    });
    const { recent } = sections();
    expect(recent).toHaveLength(RECENT_LIMIT);
    expect(recent[0].id).toBe(`corral/w${RECENT_LIMIT + 1}`);
  });

  it("leaves a merged worktree's old conflict out of Needs you", () => {
    useStore.setState({
      worktrees: [
        wt("done", {
          status: status({
            conflicts_with_base: true,
            merged_into_base: true,
            has_remote: false,
          }),
        }),
      ],
    });
    expect(sections().needs).toEqual([]);
  });
});

describe("homeSections, as the sidebar sees attention", () => {
  const waiting = () =>
    useStore.setState({
      worktrees: [wt("waits")],
      sessions: new Map([
        ["corral/waits", session("waits", { waiting: true })],
      ]),
    });

  it("moves a waiting agent you've opened to Running, marked seen", () => {
    waiting();
    useStore.setState({ acknowledgedWaiting: new Set(["corral/waits"]) });
    const { needs, running } = sections();
    expect(needs).toEqual([]);
    expect(running).toEqual([
      expect.objectContaining({ id: "corral/waits", seenWaiting: true }),
    ]);
  });

  it("doesn't list the selected worktree's waiting agent as needing you", () => {
    waiting();
    useStore.setState({ selectedId: "corral/waits" });
    expect(sections().needs).toEqual([]);
  });

  it("keeps a clean exit out of Needs you", () => {
    useStore.setState({
      worktrees: [wt("finished")],
      sessions: new Map([
        [
          "corral/finished",
          session("finished", { running: false, exit_code: 0 }),
        ],
      ]),
    });
    const { needs, recent } = sections();
    expect(needs).toEqual([]);
    expect(ids(recent)).toEqual(["corral/finished"]);
  });

  it("drops a merged worktree's conflict when GitHub says it's merged", () => {
    useStore.setState({
      worktrees: [
        wt("merged", {
          status: status({ conflicts_with_base: true, has_remote: true }),
          pr_state: {
            number: 3,
            url: "",
            state: "merged",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }),
      ],
    });
    expect(sections().needs).toEqual([]);
  });
});

describe("homeSections, failed checks", () => {
  const failing = (version: string, failed = 1) =>
    wt("failing", {
      pr_state: {
        number: 7,
        url: "",
        state: "open",
        is_draft: false,
        version,
        review_decision: "",
      },
      pr_checks: { total: 3, pending: 0, failed },
    });

  it("stop needing you once opened, until the checks change", () => {
    useStore.setState({ worktrees: [failing("abc")] });
    expect(ids(sections().needs)).toEqual(["corral/failing"]);

    selectWorktree("corral/failing");
    useStore.setState({ selectedId: null });
    expect(sections().needs).toEqual([]);
    expect(ids(sections().recent)).toEqual(["corral/failing"]);

    // A push with new failures is news again.
    useStore.setState({ worktrees: [failing("def")] });
    expect(ids(sections().needs)).toEqual(["corral/failing"]);
  });
});

describe("homeSections, order", () => {
  it("ranks Needs you by its most urgent reason, then by newest", () => {
    useStore.setState({
      worktrees: [
        wt("conflicts-new", {
          status: status({ conflicts_with_base: true, last_commit_time: 900 }),
        }),
        wt("conflicts-old", {
          status: status({ conflicts_with_base: true, last_commit_time: 100 }),
        }),
        wt("broken", { status: null, status_error: "gone" }),
        wt("waits", { status: status({ last_commit_time: 1 }) }),
      ],
      sessions: new Map([
        ["corral/waits", session("waits", { waiting: true })],
      ]),
    });
    expect(ids(sections().needs)).toEqual([
      "corral/waits",
      "corral/broken",
      "corral/conflicts-new",
      "corral/conflicts-old",
    ]);
  });
});

describe("greeting", () => {
  it("follows the local hour", () => {
    expect(greeting(new Date(2026, 0, 1, 9))).toBe("Good morning");
    expect(greeting(new Date(2026, 0, 1, 14))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 0, 1, 20))).toBe("Good evening");
    expect(greeting(new Date(2026, 0, 1, 2))).toBe("Working late");
  });
});
