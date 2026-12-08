import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GithubCapability } from "../types";
import {
  fetchGithubCapability,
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
