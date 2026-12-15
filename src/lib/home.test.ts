import { beforeEach, describe, expect, it } from "vitest";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type { GitStatus, Worktree } from "../types";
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
    const { needs, working, recent } = sections();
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
    expect(working).toEqual([]);
    expect(ids(recent)).toEqual(["corral/quiet"]);
  });

  it("puts a working agent in Working, unless something else needs you", () => {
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
    const { needs, working } = sections();
    expect(ids(working)).toEqual(["corral/busy"]);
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

describe("greeting", () => {
  it("follows the local hour", () => {
    expect(greeting(new Date(2026, 0, 1, 9))).toBe("Good morning");
    expect(greeting(new Date(2026, 0, 1, 14))).toBe("Good afternoon");
    expect(greeting(new Date(2026, 0, 1, 20))).toBe("Good evening");
    expect(greeting(new Date(2026, 0, 1, 2))).toBe("Working late");
  });
});
