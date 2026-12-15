import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import fixtureRaw from "../../testdata/review-finding-ids.json?raw";
import type { SessionInfo } from "../session";
import { useStore } from "../store";
import type {
  ReviewFile,
  ReviewFinding,
  ReviewScope,
  Worktree,
} from "../types";
import { startAgent } from "./agent-actions";
import {
  askAgentToReview,
  dismissReviewFinding,
  findingCount,
  findingId,
  findingIds,
  refreshReviewFindings,
  reviewInstructionsMarkdown,
  subagentInstructions,
  visibleFindings,
} from "./review";
import * as toasts from "./toasts";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./toasts", () => ({
  showError: vi.fn(),
  showInfo: vi.fn(),
  showSuccess: vi.fn(),
}));
// Starting a fresh session is exercised by `agent-actions.test.ts`; here it
// only needs to resolve so the send path can run.
vi.mock("./agent-actions", () => ({ startAgent: vi.fn(async () => {}) }));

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

function file(path: string, overrides: Partial<ReviewFile> = {}): ReviewFile {
  return { path, status: "modified", added: 10, removed: 2, ...overrides };
}

function scope(
  files: ReviewFile[],
  base: string | null = "main",
  overrides: Partial<ReviewScope> = {},
): ReviewScope {
  return {
    base,
    merge_base: base ? "0123456789abcdef0123456789abcdef01234567" : null,
    head: base ? "feat/hulling" : null,
    on_base: false,
    files,
    ...overrides,
  };
}

describe("reviewInstructionsMarkdown", () => {
  it("names the branch, base and scope, and frames the review as read-only", () => {
    const text = reviewInstructionsMarkdown(wt, scope([file("src/a.ts")]));
    expect(text).toContain("feat/hulling");
    expect(text).toContain("Base: `main`");
    expect(text).toContain("`src/a.ts`");
    // The scope names the fork-point diff, never `origin/<base>` (which has
    // moved on and is stale before a fetch).
    expect(text).toContain("git diff 0123456789abcdef");
    expect(text).not.toContain("git diff origin/main");
    // The load-bearing constraint: a review that starts fixing things hides
    // its own findings behind a moving diff.
    expect(text).toContain("Do not change the project's code");
    // ...and the one write publishing needs is allowed, so the trailing
    // "read-only" line the parent prompt adds doesn't contradict it.
    expect(text).toContain("Publishing findings");
    expect(text).toContain('"$CORRAL_CLI" review');
    // A stale CLI (or a dev build with none) must not pass silently as
    // "published" — the agent reports it instead.
    expect(text).toContain("Check that it worked");
    expect(text).toContain("**Verdict**");
  });

  it("omits the project review section when the project hasn't set one", () => {
    const text = reviewInstructionsMarkdown(wt, scope([file("src/a.ts")]));
    expect(text).not.toContain("Project review instructions");
    // Blank (and whitespace-only) is the same as no checklist.
    expect(
      reviewInstructionsMarkdown(wt, scope([file("src/a.ts")]), "  \n "),
    ).not.toContain("Project review instructions");
  });

  it("appends the project's own checklist as its own section, after the shared brief", () => {
    const text = reviewInstructionsMarkdown(
      wt,
      scope([file("src/a.ts")]),
      "Run the extra linting tool.\nCheck that migrations are reversible.",
    );
    expect(text).toContain("## Project review instructions");
    expect(text).toContain(
      "Run the extra linting tool.\nCheck that migrations are reversible.",
    );
    // Its own section, not folded into the rules: it sits between Rules and
    // Report.
    const projectAt = text.indexOf("## Project review instructions");
    expect(projectAt).toBeGreaterThan(text.indexOf("## Rules"));
    expect(projectAt).toBeLessThan(text.indexOf("## Report"));
  });

  it("tells a small change to do one careful pass", () => {
    const text = reviewInstructionsMarkdown(
      wt,
      scope(Array.from({ length: 3 }, (_, i) => file(`src/f${i}.ts`))),
    );
    expect(text).toContain("one careful pass");
    expect(text).not.toContain("triage, then deep review");
  });

  it("switches a large change to triage-then-deep-review, with an explicit skipped-not-passed rule", () => {
    const big = Array.from({ length: 30 }, (_, i) =>
      file(`src/f${i}.ts`, { added: 50 }),
    );
    const text = reviewInstructionsMarkdown(wt, scope(big));
    expect(text).toContain("triage, then deep review");
    expect(text).toContain("Skipping a file is not the same as passing it");
  });

  it("treats line count, not just file count, as the size signal", () => {
    // Three files, but a 3,000-line rewrite is not a small change.
    const text = reviewInstructionsMarkdown(
      wt,
      scope(
        Array.from({ length: 3 }, (_, i) =>
          file(`src/f${i}.ts`, { added: 1000 }),
        ),
      ),
    );
    expect(text).toContain("triage, then deep review");
  });

  it("asks the parent to run the review in a sub-agent, sized by the configured harness", () => {
    // These live in the *parent* prompt, not the instructions file: the file
    // must not tell anyone to spawn a sub-agent (a sub-agent reading "read
    // the file you are reading" has no such path — the bug that sent
    // `feat/branding` nowhere).
    expect(subagentInstructions("claude", "/tmp/x.txt")).toContain(
      'subagent_type: "general-purpose"',
    );
    expect(subagentInstructions("opencode2", "/tmp/x.txt")).toContain(
      'subagent_type: "general"',
    );
    expect(subagentInstructions("pi", "/tmp/x.txt")).toContain("pi -p");
    expect(subagentInstructions("pi", "/tmp/x.txt")).toContain("corral awake");
    // Every variant names the real path, never a placeholder.
    for (const harness of ["claude", "opencode2", "pi"]) {
      expect(subagentInstructions(harness, "/tmp/x.txt")).toContain(
        "/tmp/x.txt",
      );
    }
    // An unset harness means Claude Code, the default.
    expect(subagentInstructions("", "/tmp/x.txt")).toContain("general-purpose");
    expect(subagentInstructions("future-agent", "/tmp/x.txt")).toBeNull();
  });

  it("tells the parent to wait for the report, and never just acknowledge", () => {
    // The first prompt that reached a session told the main agent to "keep
    // working meanwhile", which invites fire-and-forget: the sub-agent runs,
    // the main conversation never relays. The review has to come back.
    for (const harness of ["claude", "opencode2", "pi"]) {
      const text = subagentInstructions(harness, "/tmp/x.txt") ?? "";
      expect(text).toContain("acknowledge");
      expect(text).not.toContain("meanwhile");
    }
    // The Task-tool harnesses say so explicitly, since they're the ones that
    // can otherwise treat it as a background job.
    for (const harness of ["claude", "opencode2"]) {
      expect(subagentInstructions(harness, "/tmp/x.txt")).toContain(
        "Wait for the sub-agent to finish",
      );
    }
  });

  it("keeps the instructions file free of sub-agent plumbing", () => {
    // The file that lands in the session attachment is what the sub-agent
    // follows; it talks to the reviewer, not to the parent.
    const text = reviewInstructionsMarkdown(wt, scope([file("src/a.ts")]));
    expect(text).not.toContain("subagent_type");
    expect(text).not.toContain("the instruction file you are reading");
    expect(text).toContain("You are the sub-agent");
  });

  it("keeps style and formatting out of the findings list", () => {
    const text = reviewInstructionsMarkdown(wt, scope([file("src/a.ts")]));
    expect(text).toContain("Not what we're looking for");
    expect(text).toContain("lint-level nits");
  });

  it("names tests that can't fail, and asks for mechanical checks or an explicit skip", () => {
    // The first real review caught a test that asserted against the same
    // list the code builds from — a test that looks like protection and
    // isn't. That category deserves to be named, not left to chance.
    const text = reviewInstructionsMarkdown(wt, scope([file("src/a.ts")]));
    expect(text).toContain("Tests that can't fail");
    // And a reviewer that can't run the suite must say so rather than
    // silently reviewing from code alone.
    expect(text).toContain("Try to check it mechanically");
    expect(text).toContain("say which");
  });

  it("suggests hotspots, putting schema/scaffolding and new files ahead of docs", () => {
    const text = reviewInstructionsMarkdown(
      wt,
      scope([
        file("docs/readme.md", { status: "added", added: 500 }),
        file("package.json"),
        file("src/new.ts", { status: "untracked", added: 40 }),
      ]),
    );
    const hot = text.slice(text.indexOf("Suggested hotspots"));
    expect(hot.indexOf("package.json")).toBeLessThan(hot.indexOf("src/new.ts"));
    // Docs are still in the scope list, just not pitched as a hotspot.
    expect(hot).not.toContain("docs/readme.md");
  });

  it("handles an empty scope and a missing base without pretending there is work", () => {
    const text = reviewInstructionsMarkdown(wt, scope([], null));
    expect(text).toContain("nothing to review");
    expect(text).toContain("no base branch detected");
  });

  it("says the worktree is on its base instead of claiming no base exists", () => {
    // `base: null` has two causes. A checkout sitting on `main` has a real
    // working-tree diff; telling the reviewer "no base branch detected" made
    // it read as a whole-branch review of nothing.
    const text = reviewInstructionsMarkdown(
      wt,
      scope([file("src/a.ts")], null, { head: "main", on_base: true }),
    );
    expect(text).toContain("this *is* the base branch");
    expect(text).not.toContain("no base branch detected");
    expect(text).not.toContain("Base: `HEAD");
    // The diff it points at is the working tree, not a fork-point SHA.
    expect(text).toContain("git diff HEAD");
    expect(text).toContain("uncommitted");
  });

  it("distinguishes an empty on-base scope from an empty baseless one", () => {
    const onBase = reviewInstructionsMarkdown(
      wt,
      scope([], null, { head: "main", on_base: true }),
    );
    expect(onBase).toContain("no branch diff to review");
    const baseless = reviewInstructionsMarkdown(wt, scope([], null));
    expect(baseless).toContain("whatever\nuncommitted work exists");
  });
});

describe("askAgentToReview", () => {
  const submitTo = vi.fn(async (_id: string, _prompt: string) => true);

  function setRunningAgent(s = session()) {
    useStore.setState({
      selectedId: "corral/hulling",
      sessions: new Map([["corral/hulling", s]]),
      sessionMgr: { submitTo } as never,
    });
  }

  beforeEach(() => {
    submitTo.mockClear();
    vi.mocked(invoke).mockReset();
    vi.mocked(toasts.showError).mockClear();
    vi.mocked(toasts.showSuccess).mockClear();
    vi.mocked(toasts.showInfo).mockClear();
    useStore.setState({
      activeTab: "agent",
      reviewingIds: new Set(),
      sessions: new Map(),
      selectedId: null,
      reviewFindings: new Map(),
      dismissedFindings: new Map(),
    });
  });

  it("starts the agent itself when nothing is running", async () => {
    useStore.setState({
      selectedId: "corral/hulling",
      sessions: new Map(),
      sessionMgr: { submitTo } as never,
    });
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "review_scope") return scope([file("src/a.ts")]);
      if (cmd === "save_text_attachment") return "/tmp/review.md";
      return undefined;
    });
    // The start resolves without a live session, so the send can't happen;
    // a good `startAgent` would have put one in the store.
    vi.mocked(startAgent).mockImplementation(async () => {});
    vi.useFakeTimers();

    const done = askAgentToReview(wt);
    await vi.runAllTimersAsync();
    await done;

    expect(startAgent).toHaveBeenCalledWith(wt);
    expect(submitTo).not.toHaveBeenCalled();
    expect(toasts.showInfo).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Review cancelled" }),
    );
    vi.useRealTimers();
  });

  it("refuses on a worktree that isn't selected", async () => {
    useStore.setState({
      selectedId: "corral/other",
      sessions: new Map([["corral/hulling", session()]]),
      sessionMgr: { submitTo } as never,
    });

    await askAgentToReview(wt);

    expect(submitTo).not.toHaveBeenCalled();
    expect(toasts.showInfo).toHaveBeenCalled();
  });

  it("refuses while the agent is busy", async () => {
    setRunningAgent(session({ waiting: false }));

    await askAgentToReview(wt);

    expect(submitTo).not.toHaveBeenCalled();
    expect(toasts.showInfo).toHaveBeenCalled();
  });

  it("fetches the scope, writes the instructions and submits them to the session", async () => {
    setRunningAgent();
    const files = [file("src/a.ts")];
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "review_scope") return scope(files);
      if (cmd === "save_text_attachment") return "/tmp/review.md";
      return undefined;
    });

    await askAgentToReview(wt);

    expect(invoke).toHaveBeenCalledWith("review_scope", {
      project: "corral",
      feature: "hulling",
    });
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: expect.stringContaining("`src/a.ts`"),
    });
    // The agent is told to publish findings via the CLI, so the Diff view
    // gets inline comments — and to use the exported absolute path.
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: expect.stringContaining("\"$CORRAL_CLI\" review <<'JSON'"),
    });
    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining('/tmp/review.md"'),
    );
    // Exactly one "post the report" instruction — the duplicated relay
    // sentence made the first real prompt read as two competing asks.
    const sent = submitTo.mock.calls[0][1] as string;
    expect(sent.match(/post its report/gi)?.length ?? 0).toBe(1);
    expect(sent).not.toContain("meanwhile");
    expect(useStore.getState().activeTab).toBe("agent");
    // The in-flight guard is released once the send settles.
    expect(useStore.getState().reviewingIds.has("corral/hulling")).toBe(false);
    expect(toasts.showSuccess).toHaveBeenCalled();
  });

  it("includes the project's own review checklist in the instructions it hands the agent", async () => {
    setRunningAgent();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "review_scope") return scope([file("src/a.ts")]);
      if (cmd === "get_project_settings") {
        return {
          copy_globs: [],
          setup_command: "",
          auto_setup: true,
          run_command: "",
          project_prompt: "",
          env: [],
          review_instructions: "Run the extra linting tool.",
        };
      }
      if (cmd === "save_text_attachment") return "/tmp/review.md";
      return undefined;
    });

    await askAgentToReview(wt);

    expect(invoke).toHaveBeenCalledWith("get_project_settings", {
      project: "corral",
    });
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: expect.stringContaining("## Project review instructions"),
    });
    expect(invoke).toHaveBeenCalledWith("save_text_attachment", {
      text: expect.stringContaining("Run the extra linting tool."),
    });
  });

  it("still runs the review with the shared brief when the project settings read fails", async () => {
    setRunningAgent();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "review_scope") return scope([file("src/a.ts")]);
      if (cmd === "get_project_settings") throw "no settings file";
      if (cmd === "save_text_attachment") return "/tmp/review.md";
      return undefined;
    });

    await askAgentToReview(wt);

    const save = vi
      .mocked(invoke)
      .mock.calls.find((call) => call[0] === "save_text_attachment");
    expect(save).toBeDefined();
    if (!save) return;
    expect((save[1] as { text: string }).text).not.toContain(
      "## Project review instructions",
    );
    expect(submitTo).toHaveBeenCalled();
  });

  it("loads the worktree's findings into the store", async () => {
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "worktree_review_findings") {
        return [
          {
            path: "src/a.ts",
            line: 3,
            severity: "blocking",
            title: "t",
            body: "",
          },
        ];
      }
      if (cmd === "worktree_review_dismissed") return ["src/a.ts:3:t:0"];
      return undefined;
    });

    await refreshReviewFindings(wt);

    expect(invoke).toHaveBeenCalledWith("worktree_review_findings", {
      project: "corral",
      feature: "hulling",
    });
    expect(
      useStore.getState().reviewFindings.get("corral/hulling"),
    ).toHaveLength(1);
    // The dismissal loads alongside, so the Diff view can filter it.
    expect(useStore.getState().dismissedFindings.get("corral/hulling")).toEqual(
      new Set(["src/a.ts:3:t:0"]),
    );
  });

  it("ignores a refresh that settles after a newer one", async () => {
    // A read that started before `corral review` ran must not overwrite the
    // newer answer (it would restore findings just dismissed, or drop new
    // ones). The older call is held open, the newer one resolves first.
    let releaseFirst: (v: ReviewFinding[]) => void = () => {};
    let call = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "worktree_review_findings") {
        call++;
        if (call === 1) {
          return new Promise<ReviewFinding[]>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return [
          { path: "a.ts", line: 1, severity: "note", title: "new", body: "" },
        ];
      }
      if (cmd === "worktree_review_dismissed") return [];
      return undefined;
    });

    const first = refreshReviewFindings(wt);
    await refreshReviewFindings(wt);
    // The newer read already landed; the slow first one now answers stale.
    releaseFirst([
      { path: "a.ts", line: 1, severity: "note", title: "old", body: "" },
    ]);
    await first;

    expect(
      useStore.getState().reviewFindings.get("corral/hulling")?.[0]?.title,
    ).toBe("new");
  });

  it("does not revert a dismissal when a stale read lands late", async () => {
    // The motivating failure is subtler than "newer findings win": the stale
    // pair carries the finding *and* the pre-review dismissal set, so a late
    // resolve must not un-dismiss something the user just hid.
    let releaseStale: () => void = () => {};
    let call = 0;
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "worktree_review_findings") {
        call++;
        if (call === 1) {
          await new Promise<void>((resolve) => {
            releaseStale = resolve;
          });
          return [
            { path: "a.ts", line: 1, severity: "note", title: "t", body: "" },
          ];
        }
        return [];
      }
      if (cmd === "worktree_review_dismissed") {
        // First (stale) read: nothing dismissed yet. Second: the user has
        // dismissed it since.
        return call === 1 ? [] : ["a.ts:1:t:0"];
      }
      return undefined;
    });

    const stale = refreshReviewFindings(wt);
    // Let the newer refresh resolve.
    await refreshReviewFindings(wt);
    const dismissedNow = useStore
      .getState()
      .dismissedFindings.get("corral/hulling");
    expect(dismissedNow?.has("a.ts:1:t:0")).toBe(true);

    releaseStale();
    await stale;
    // The late, stale answer did not wipe the dismissal.
    expect(
      useStore
        .getState()
        .dismissedFindings.get("corral/hulling")
        ?.has("a.ts:1:t:0"),
    ).toBe(true);
  });

  it("keeps refreshes for two worktrees independent", async () => {
    // The guard is per-worktree; a slow refresher for one must not suppress
    // the other's answer.
    const other: Worktree = { ...wt, project: "dotfiles", feature: "x" };
    vi.mocked(invoke).mockImplementation(async (cmd: string, args: unknown) => {
      const a = args as { project: string };
      if (cmd === "worktree_review_findings") {
        return [
          {
            path: "a.ts",
            line: 1,
            severity: "note",
            title: a.project,
            body: "",
          },
        ];
      }
      return [];
    });

    await Promise.all([
      refreshReviewFindings(wt),
      refreshReviewFindings(other),
    ]);

    expect(
      useStore.getState().reviewFindings.get("corral/hulling")?.[0]?.title,
    ).toBe("corral");
    expect(
      useStore.getState().reviewFindings.get("dotfiles/x")?.[0]?.title,
    ).toBe("dotfiles");
  });

  it("hides a dismissed finding from the visible list", () => {
    const f: ReviewFinding = {
      path: "src/a.ts",
      line: 1,
      severity: "should-fix",
      title: "t",
      body: "",
    };
    expect(visibleFindings([f], undefined)).toHaveLength(1);
    expect(visibleFindings([f], new Set([findingId(f)]))).toHaveLength(0);
    // findingCount agrees with visibleFindings.
    expect(findingCount([f], "src/a.ts", new Set([findingId(f)]))).toBe(0);
  });

  it("matches the shared cross-language id fixture", () => {
    // Same JSON file the Rust `finding_id` test reads, so the two formats
    // can't drift apart and silently break dismissal.
    const doc = JSON.parse(fixtureRaw);
    for (const c of doc.cases) {
      const f: ReviewFinding = {
        path: c.path,
        line: c.line,
        severity: "",
        title: c.title,
        body: c.body,
      };
      expect(findingId(f, c.occurrence)).toBe(c.id);
    }
  });

  it("tolerates a malformed findings value instead of throwing in render", () => {
    // A store entry that isn't an array must not crash the Diff view / badges.
    expect(findingIds(undefined as unknown as ReviewFinding[])).toEqual([]);
    expect(findingIds({} as unknown as ReviewFinding[])).toEqual([]);
  });

  it("gives two same-titled findings on one line distinct ids, so one can be dismissed alone", () => {
    // The store allows repeated path:line; without an occurrence index, both
    // shared an id and one dismiss hid both.
    const a: ReviewFinding = {
      path: "a.ts",
      line: 1,
      severity: "should-fix",
      title: "same",
      body: "",
    };
    const b: ReviewFinding = { ...a, body: "a different explanation" };
    const ids = findingIds([a, b]).map((x) => x.id);
    expect(new Set(ids).size).toBe(2);
    // Dismissing the first leaves the second visible.
    const visible = visibleFindings([a, b], new Set([ids[0]]));
    expect(visible).toHaveLength(1);
    expect(visible[0].finding.body).toBe("a different explanation");
  });

  it("dismisses optimistically and reverts if the write fails", async () => {
    const f: ReviewFinding = {
      path: "src/a.ts",
      line: 1,
      severity: "should-fix",
      title: "t",
      body: "",
    };
    vi.mocked(invoke).mockRejectedValueOnce(new Error("nope"));

    await dismissReviewFinding(wt, findingId(f));

    // Reverted — the comment is still visible.
    expect(
      useStore.getState().dismissedFindings.get("corral/hulling")?.size ?? 0,
    ).toBe(0);
    expect(toasts.showError).toHaveBeenCalled();
  });

  it("leaves the previous findings in place when the read fails", async () => {
    useStore.setState({
      reviewFindings: new Map([
        [
          "corral/hulling",
          [{ path: "a", line: 0, severity: "", title: "kept", body: "" }],
        ],
      ]),
    });
    vi.mocked(invoke).mockRejectedValueOnce(new Error("nope"));

    await refreshReviewFindings(wt);

    expect(
      useStore.getState().reviewFindings.get("corral/hulling"),
    ).toHaveLength(1);
  });

  it("falls back to an inline prompt when the attachment write fails", async () => {
    setRunningAgent();
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "review_scope") return scope([file("src/a.ts")]);
      throw new Error("disk full");
    });

    await askAgentToReview(wt);

    expect(submitTo).toHaveBeenCalledWith(
      "corral/hulling",
      expect.stringContaining("in a sub-agent"),
    );
  });

  it("reports a scope fetch failure instead of sending a review without one", async () => {
    setRunningAgent();
    // The attachment write is mocked to succeed so the failure can only be
    // the scope fetch — otherwise this would pass via the inline fallback.
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "review_scope") throw new Error("git failed");
      return "/tmp/review.md";
    });

    await askAgentToReview(wt);

    expect(submitTo).not.toHaveBeenCalled();
    expect(toasts.showError).toHaveBeenCalled();
  });

  it("guards against a double click re-entering while the scope fetch is in flight", async () => {
    setRunningAgent();
    let release: (v: ReviewScope) => void = () => {};
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      if (cmd === "review_scope") {
        return new Promise<ReviewScope>((resolve) => {
          release = resolve;
        });
      }
      if (cmd === "save_text_attachment") return "/tmp/review.md";
      return undefined;
    });

    const first = askAgentToReview(wt);
    // Second click before the first has anything to send.
    await askAgentToReview(wt);
    release(scope([file("src/a.ts")]));
    await first;

    expect(submitTo).toHaveBeenCalledTimes(1);
  });
});
