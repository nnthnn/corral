import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type { PrInfo, Worktree } from "../types";
import { resetAllAlertLatches } from "./notifications";
import { refreshReviewFindings } from "./review";
import {
  onSessionExit,
  onSessionOutput,
  onSessionStatus,
} from "./session-events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
// The settle-time review refresh adds invokes that would perturb the call
// counts these tests assert on; its own test covers it.
vi.mock("./review", () => ({ refreshReviewFindings: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
}));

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

const session = (overrides: Partial<SessionInfo> = {}): SessionInfo => ({
  id: "corral/hulling",
  project: "corral",
  feature: "hulling",
  running: true,
  exit_code: null,
  killed: false,
  waiting: true,
  last_summary: null,
  ...overrides,
});

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  // The alert latch and banner ids live outside the store (they survive
  // `getInitialState`), so one test's notification would otherwise swallow
  // the next test's — which reuses the same worktree id.
  resetAllAlertLatches();
  vi.mocked(invoke).mockReset().mockResolvedValue({ base: null, files: [] });
});

/** An `invoke` stub that answers each command by name. Completion logic reads
 * both `pr_read` and `refresh_worktree_status`, whose answers arrive in
 * whatever order the two network calls happen to settle — so a positional
 * `mockResolvedValueOnce` chain would hand whichever call happened to land
 * first the other one's answer. */
function byCommand(answers: { pr: PrInfo | null; status: Worktree["status"] }) {
  return ((cmd: string) => {
    if (cmd === "pr_read")
      return Promise.resolve(
        answers.pr && {
          info: answers.pr,
          details: {
            number: answers.pr.number,
            title: "t",
            body: "",
            author: "octocat",
            head_sha: "sha-1",
            review_decision: "",
            comments: [],
            reviews: [],
          },
        },
      );
    if (cmd === "refresh_worktree_status")
      return Promise.resolve(answers.status);
    if (cmd === "send_notification") return Promise.resolve(undefined);
    if (cmd === "set_dock_badge") return Promise.resolve(undefined);
    return Promise.resolve({ base: null, files: [] });
  }) as never;
}

describe("onSessionOutput", () => {
  it("marks the worktree unread when it isn't selected", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", session()]]),
      selectedId: null,
    });
    onSessionOutput("corral/hulling");
    expect(useStore.getState().unreadOutput.has("corral/hulling")).toBe(true);
  });

  it("does not mark the selected worktree unread", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", session()]]),
      selectedId: "corral/hulling",
      worktrees: [wt],
    });
    onSessionOutput("corral/hulling");
    expect(useStore.getState().unreadOutput.has("corral/hulling")).toBe(false);
  });
});

describe("onSessionStatus", () => {
  it("reloads review findings when a session settles (working -> waiting)", () => {
    // Publishing happens mid-run with no filesystem event and no selection
    // change; the settle edge is what makes a just-finished review appear.
    useStore.setState({
      worktrees: [wt],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
    });
    vi.mocked(refreshReviewFindings).mockClear();
    onSessionStatus("corral/hulling", true);
    expect(refreshReviewFindings).toHaveBeenCalledTimes(1);
    // A repeated idle notification (already waiting) is not another review.
    onSessionStatus("corral/hulling", true);
    expect(refreshReviewFindings).toHaveBeenCalledTimes(1);
  });

  it("updates the session's waiting flag", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", session({ waiting: true })]]),
    });
    onSessionStatus("corral/hulling", false);
    expect(useStore.getState().sessions.get("corral/hulling")?.waiting).toBe(
      false,
    );
  });

  it("clears notifiedWaiting when a session starts working again", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", session()]]),
      notifiedWaiting: new Set(["corral/hulling"]),
    });
    onSessionStatus("corral/hulling", false);
    expect(useStore.getState().notifiedWaiting.has("corral/hulling")).toBe(
      false,
    );
  });

  it("clears acknowledgedWaiting when a session starts working again, so the next waiting period re-alerts", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", session()]]),
      acknowledgedWaiting: new Set(["corral/hulling"]),
    });
    onSessionStatus("corral/hulling", false);
    expect(useStore.getState().acknowledgedWaiting.has("corral/hulling")).toBe(
      false,
    );
  });

  it("updates last_summary when a non-null summary is provided", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", session({ last_summary: null })]]),
    });
    onSessionStatus("corral/hulling", true, "Fixed the bug.");
    expect(
      useStore.getState().sessions.get("corral/hulling")?.last_summary,
    ).toBe("Fixed the bug.");
  });

  it("leaves the previous last_summary in place when none is provided", () => {
    useStore.setState({
      sessions: new Map([
        ["corral/hulling", session({ last_summary: "Old summary." })],
      ]),
    });
    onSessionStatus("corral/hulling", false);
    expect(
      useStore.getState().sessions.get("corral/hulling")?.last_summary,
    ).toBe("Old summary.");
  });

  it("clears PR preparation and refreshes PR state when the agent finishes", async () => {
    vi.mocked(invoke).mockResolvedValueOnce({
      info: {
        number: 7,
        url: "https://github.com/x/y/pull/7",
        state: "open",
        is_draft: false,
        version: null,
        review_decision: "",
      },
      details: {
        number: 7,
        title: "t",
        body: "",
        author: "octocat",
        head_sha: "sha-1",
        review_decision: "",
        comments: [],
        reviews: [],
      },
    });
    useStore.setState({
      worktrees: [
        {
          ...wt,
          status: { has_remote: true } as Worktree["status"],
        },
      ],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
      preparingPr: new Map([["corral/hulling", { token: 1, kind: "create" }]]),
    });

    onSessionStatus("corral/hulling", true);

    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("pr_read", {
        project: "corral",
        feature: "hulling",
        details: false,
      }),
    );
    await vi.waitFor(() =>
      expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false),
    );
  });

  it("does not poll GitHub after unrelated agent turns", () => {
    useStore.setState({
      worktrees: [
        { ...wt, status: { has_remote: true } as Worktree["status"] },
      ],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
    });
    vi.mocked(invoke).mockClear();

    onSessionStatus("corral/hulling", true);

    expect(invoke).not.toHaveBeenCalledWith("pr_read", expect.anything());
  });

  it("keeps update preparation active until the branch is no longer ahead", async () => {
    const remoteStatus = {
      has_remote: true,
      ahead: 1,
      staged: 0,
      modified: 0,
      untracked: 0,
    } as Worktree["status"];
    useStore.setState({
      worktrees: [{ ...wt, status: remoteStatus }],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
      preparingPr: new Map([["corral/hulling", { token: 4, kind: "update" }]]),
    });
    const pr: PrInfo = {
      number: 7,
      url: "https://github.com/x/y/pull/7",
      state: "open",
      is_draft: false,
      version: null,
      review_decision: "",
    };
    // Answer by command name, not by call order: `pr_status` is issued at the
    // same time as `refresh_worktree_status`, and their relative timing is not
    // something this hook should depend on (see the setup comment above).
    vi.mocked(invoke).mockImplementation(
      byCommand({ pr, status: remoteStatus }),
    );

    onSessionStatus("corral/hulling", true);
    // pr_read + refresh_worktree_status + the waiting notification + its
    // Dock badge.
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
    // Let the background `pr_read` land (and any notification settle)
    // before the second turn, so its answer is in `prByWtId` either way.
    await vi.waitFor(() =>
      expect(
        useStore.getState().prByWtId.get("corral/hulling")?.read?.info,
      ).toEqual(pr),
    );
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(true);

    onSessionStatus("corral/hulling", false);
    vi.mocked(invoke).mockImplementation(
      byCommand({
        pr,
        status: { ...remoteStatus, ahead: 0 } as Worktree["status"],
      }),
    );
    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false),
    );
  });

  it("does not complete creation from a closed historical PR", async () => {
    useStore.setState({
      worktrees: [
        {
          ...wt,
          status: { has_remote: true, ahead: 0 } as Worktree["status"],
        },
      ],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
      preparingPr: new Map([["corral/hulling", { token: 5, kind: "create" }]]),
    });
    vi.mocked(invoke).mockResolvedValueOnce({
      number: 6,
      url: "https://github.com/x/y/pull/6",
      state: "closed",
      is_draft: false,
      version: null,
      review_decision: "",
    });

    onSessionStatus("corral/hulling", true);
    // A "create" completion only consults PR status — no worktree-status call.
    // The extras are the waiting notification and its Dock badge.
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));

    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(true);
  });

  it("completes a create prep even when the cached worktree status reports no remote", async () => {
    useStore.setState({
      worktrees: [
        {
          ...wt,
          status: { has_remote: false, ahead: 0 } as Worktree["status"],
        },
      ],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
      preparingPr: new Map([["corral/hulling", { token: 7, kind: "create" }]]),
    });
    vi.mocked(invoke).mockResolvedValueOnce({
      info: {
        number: 7,
        url: "https://github.com/x/y/pull/7",
        state: "open",
        is_draft: false,
        version: null,
        review_decision: "",
      },
      details: {
        number: 7,
        title: "t",
        body: "",
        author: "octocat",
        head_sha: "sha-1",
        review_decision: "",
        comments: [],
        reviews: [],
      },
    });

    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false),
    );
  });

  it("completes a dirty-only update after clarification even when edits stay excluded", async () => {
    const dirtyStatus = {
      has_remote: true,
      ahead: 0,
      staged: 0,
      modified: 1,
      untracked: 0,
    } as Worktree["status"];
    const pr: PrInfo = {
      number: 7,
      url: "https://github.com/x/y/pull/7",
      state: "open",
      is_draft: false,
      version: null,
      review_decision: "",
    };
    useStore.setState({
      worktrees: [{ ...wt, status: dirtyStatus }],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
      preparingPr: new Map([
        ["corral/hulling", { token: 6, kind: "update", initialAhead: 0 }],
      ]),
    });
    vi.mocked(invoke).mockImplementation(
      byCommand({ pr, status: dirtyStatus }),
    );

    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(
        useStore.getState().preparingPr.get("corral/hulling")?.clarified,
      ).toBe(true),
    );
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(true);
    // The turn's own `pr_read` has landed by the time the completion logic
    // ran; make sure the store agrees before the second turn refreshes it.
    await vi.waitFor(() =>
      expect(
        useStore.getState().prByWtId.get("corral/hulling")?.read?.info?.number,
      ).toBe(7),
    );

    onSessionStatus("corral/hulling", false);
    vi.mocked(invoke).mockImplementation(
      byCommand({ pr, status: dirtyStatus }),
    );
    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false),
    );
  });

  it("does not complete a dirty-only update from a mid-task pause with unpushed work", async () => {
    // DEV-49: a pause that shows unpushed work (the agent committed and is
    // still mid-task, maybe asking another question) must clear the
    // clarification latch, so the next pause at ahead === 0 with a dirty tree
    // is not mistaken for the agent finishing the dirty-only update.
    const dirtyStatus = {
      has_remote: true,
      ahead: 0,
      staged: 0,
      modified: 1,
      untracked: 0,
    } as Worktree["status"];
    const unpushedStatus = { ...dirtyStatus, ahead: 2 } as Worktree["status"];
    const pr: PrInfo = {
      number: 7,
      url: "https://github.com/x/y/pull/7",
      state: "open",
      is_draft: false,
      version: null,
      review_decision: "",
    };
    useStore.setState({
      worktrees: [{ ...wt, status: dirtyStatus }],
      sessions: new Map([["corral/hulling", session({ waiting: false })]]),
      preparingPr: new Map([
        ["corral/hulling", { token: 11, kind: "update", initialAhead: 0 }],
      ]),
    });
    // First pause: the agent asks before touching anything; the latch arms.
    vi.mocked(invoke).mockImplementation(
      byCommand({ pr, status: dirtyStatus }),
    );
    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(
        useStore.getState().preparingPr.get("corral/hulling")?.clarified,
      ).toBe(true),
    );

    // Second pause: the agent committed and is asking a mid-task question —
    // unpushed work resets the latch and leaves the preparation active.
    onSessionStatus("corral/hulling", false);
    vi.mocked(invoke).mockImplementation(
      byCommand({ pr, status: unpushedStatus }),
    );
    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(
        useStore.getState().preparingPr.get("corral/hulling")?.clarified,
      ).toBe(false),
    );
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(true);

    // Third pause: pushed (ahead === 0) but the tree is still dirty — the
    // stale latch must not complete the preparation before the agent says
    // it is done. (It arms again for the round-trip that follows.)
    onSessionStatus("corral/hulling", false);
    vi.mocked(invoke).mockImplementation(
      byCommand({ pr, status: dirtyStatus }),
    );
    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(
        useStore.getState().preparingPr.get("corral/hulling")?.clarified,
      ).toBe(true),
    );
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(true);

    // Fourth pause: the user answered and the agent is done.
    onSessionStatus("corral/hulling", false);
    vi.mocked(invoke).mockImplementation(
      byCommand({ pr, status: dirtyStatus }),
    );
    onSessionStatus("corral/hulling", true);
    await vi.waitFor(() =>
      expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false),
    );
  });
});

describe("onSessionExit", () => {
  it("marks the session stopped and clears notifiedWaiting", () => {
    useStore.setState({
      sessions: new Map([["corral/hulling", session()]]),
      notifiedWaiting: new Set(["corral/hulling"]),
      preparingPr: new Map([["corral/hulling", { token: 1, kind: "create" }]]),
    });
    onSessionExit("corral/hulling", 0, false);
    const sess = useStore.getState().sessions.get("corral/hulling");
    expect(sess).toMatchObject({ running: false, exit_code: 0, killed: false });
    expect(useStore.getState().notifiedWaiting.has("corral/hulling")).toBe(
      false,
    );
    expect(useStore.getState().preparingPr.has("corral/hulling")).toBe(false);
  });

  it("reloads changes when the exited session is the selected worktree", async () => {
    useStore.setState({
      worktrees: [wt],
      sessions: new Map([["corral/hulling", session()]]),
      selectedId: "corral/hulling",
    });
    onSessionExit("corral/hulling", 1, false);
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("branch_changes", {
        project: "corral",
        feature: "hulling",
      }),
    );
  });
});
