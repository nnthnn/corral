import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubCapability } from "../types";
import {
  fetchGithubCapability,
  forgetGithubCapability,
  githubFor,
  githubHasTarget,
  githubHeadline,
  githubIsProblem,
  githubNeedsGh,
  githubPrHint,
  githubStatusLine,
  githubUsable,
} from "./github";

const { mockInvoke } = vi.hoisted(() => ({ mockInvoke: vi.fn() }));
vi.mock("./tauri", () => ({ invoke: mockInvoke }));

const cap = (over: Partial<GithubCapability> = {}): GithubCapability => ({
  state: "ready",
  path: "/opt/homebrew/bin/gh",
  version: "2.105.0",
  detail: "Signed in.",
  account: "octocat",
  ...over,
});

beforeEach(() => {
  mockInvoke.mockReset();
  // The reuse window is module state; every test starts from a cold cache.
  forgetGithubCapability();
});

const remote = { status: { has_remote: true } };
const local = { status: { has_remote: false } };

describe("github capability helpers", () => {
  it("treats only `ready` as usable", () => {
    expect(githubUsable(cap())).toBe(true);
    for (const state of [
      "missing",
      "unauthenticated",
      "no_remote",
      "broken",
    ] as const) {
      expect(githubUsable(cap({ state }))).toBe(false);
    }
    expect(githubUsable(null)).toBe(false);
  });

  it("asks for a fix only where one exists", () => {
    for (const state of ["missing", "unauthenticated", "broken"] as const) {
      expect(githubNeedsGh(cap({ state }))).toBe(true);
      expect(githubIsProblem(state)).toBe(true);
    }
    // A repo without a GitHub remote, and a working gh, are not problems.
    expect(githubNeedsGh(cap({ state: "no_remote" }))).toBe(false);
    expect(githubIsProblem("no_remote")).toBe(false);
    expect(githubNeedsGh(cap())).toBe(false);
    expect(githubNeedsGh(null)).toBe(false);
  });

  it("distinguishes 'not probed yet' from 'no GitHub remote'", () => {
    expect(githubHasTarget(null)).toBeNull();
    expect(githubHasTarget(cap({ state: "no_remote" }))).toBe(false);
    expect(githubHasTarget(cap())).toBe(true);
    expect(githubHasTarget(cap({ state: "missing" }))).toBe(true);
  });

  it("has a headline for every state but ready and unknown", () => {
    expect(githubHeadline(null)).toBeNull();
    expect(githubHeadline(cap())).toBeNull();
    expect(githubHeadline(cap({ state: "missing" }))).toBe(
      "GitHub CLI not found",
    );
    expect(githubHeadline(cap({ state: "unauthenticated" }))).toBe(
      "GitHub CLI not signed in",
    );
    expect(githubHeadline(cap({ state: "broken" }))).toBe(
      "GitHub CLI isn't working",
    );
    expect(githubHeadline(cap({ state: "no_remote" }))).toBe(
      "No GitHub remote",
    );
  });

  it("describes the resolved gh state in the user's terms", () => {
    expect(githubStatusLine(cap())).toBe(
      "Signed in as octocat at /opt/homebrew/bin/gh",
    );
    expect(githubStatusLine(cap({ account: null }))).toBe(
      "Signed in at /opt/homebrew/bin/gh",
    );
    expect(githubStatusLine(cap({ state: "missing", path: null }))).toBe(
      "Not installed",
    );
    expect(
      githubStatusLine(
        cap({ state: "unauthenticated", path: "/usr/local/bin/gh" }),
      ),
    ).toBe("Installed at /usr/local/bin/gh, not signed in");
    expect(githubStatusLine(cap({ state: "no_remote" }))).toBe(
      "Installed and signed in",
    );
  });
});

describe("githubPrHint", () => {
  it("says nothing until the probe has answered", () => {
    expect(githubPrHint(null, remote, false)).toBeNull();
  });

  it("says nothing for a usable gh — 'no PR yet' is the honest answer", () => {
    expect(githubPrHint(cap(), remote, false)).toBeNull();
  });

  it("explains a fixable gh on a worktree with a remote", () => {
    const missing = cap({ state: "missing", path: null });
    expect(githubPrHint(missing, remote, false)).toBe(missing);
  });

  it("explains a repo with no GitHub remote", () => {
    const noRemote = cap({ state: "no_remote" });
    expect(githubPrHint(noRemote, remote, false)).toBe(noRemote);
  });

  it("stays quiet once this app-run has an answer for the PR question", () => {
    // A confirmed "no PR yet" is a different story from "GitHub is broken",
    // and a fully-read PR is already on screen.
    expect(githubPrHint(cap({ state: "missing" }), remote, true)).toBeNull();
  });

  it("stays quiet for a worktree with no remote — nothing GitHub-related is owed", () => {
    expect(
      githubPrHint(cap({ state: "unauthenticated" }), local, false),
    ).toBeNull();
    expect(
      githubPrHint(cap({ state: "missing" }), { status: null }, false),
    ).toBeNull();
  });
});

describe("capability reuse", () => {
  it("shares one in-flight probe per question and reuses its answer", async () => {
    mockInvoke.mockResolvedValue(cap());
    // Two surfaces asking at once (the pane's empty state and the tab notice
    // both mount on selection) are one question.
    const [a, b] = await Promise.all([
      fetchGithubCapability("corral"),
      fetchGithubCapability("corral"),
    ]);
    expect(a).toEqual(b);
    // Selecting the same worktree again inside the reuse window must not cost
    // another IPC round trip: this is the per-switch cost the reviewer found.
    await fetchGithubCapability("corral");
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("never shares an answer across projects — `no_remote` is per repo", async () => {
    mockInvoke.mockImplementation((_cmd, args) =>
      Promise.resolve(
        cap({ state: args?.project === "local" ? "no_remote" : "ready" }),
      ),
    );
    expect((await fetchGithubCapability("local")).state).toBe("no_remote");
    expect((await fetchGithubCapability("corral")).state).toBe("ready");
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it("asks again after an explicit forget, so Re-check can see a sign-in", async () => {
    mockInvoke.mockResolvedValue(cap({ state: "unauthenticated" }));
    await fetchGithubCapability();
    forgetGithubCapability();
    mockInvoke.mockResolvedValue(cap());
    expect((await fetchGithubCapability()).state).toBe("ready");
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });
});

describe("githubFor", () => {
  const slot = (project: string | null) => ({ project, cap: cap() });

  it("answers only for the project the slot was asked about", () => {
    expect(githubFor(slot("corral"), "corral")?.state).toBe("ready");
    expect(githubFor(slot("corral"), "backend")).toBeNull();
  });

  it("does not let the machine-wide answer stand in for a project", () => {
    // Settings' answer is about the machine; a worktree's repo may still have
    // no GitHub remote, or a different remote entirely.
    expect(githubFor(slot(null), "corral")).toBeNull();
  });

  it("is null before anything has answered", () => {
    expect(githubFor(null, "corral")).toBeNull();
  });
});

describe("fetchGithubCapability", () => {
  it("asks the backend for the named project, and for the machine without one", async () => {
    mockInvoke.mockResolvedValue(cap());
    await fetchGithubCapability("corral");
    expect(mockInvoke).toHaveBeenCalledWith("github_capability", {
      project: "corral",
    });
    await fetchGithubCapability();
    expect(mockInvoke).toHaveBeenCalledWith("github_capability", {
      project: null,
    });
  });

  it("never rejects — a failed probe reads as 'nothing to report'", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("IPC down"));
    const found = await fetchGithubCapability("corral");
    // `ready` is the neutral state: every hint helper renders nothing for it,
    // so a probe corral couldn't complete doesn't caption a working setup as
    // broken.
    expect(found.state).toBe("ready");
    expect(githubHeadline(found)).toBeNull();
  });
});
