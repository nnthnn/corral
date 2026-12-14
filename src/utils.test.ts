import { describe, expect, it } from "vitest";
import type { GitStatus, PrInfo, Worktree } from "./types";
import {
  adjacentWorktreeId,
  agentMark,
  branchDeletable,
  clampWidth,
  deriveLifecycleState,
  firstProseParagraph,
  formatBytes,
  highlightMatch,
  insertWorktree,
  isFullyMerged,
  isMergeComplete,
  isUnregistered,
  listJoin,
  matchesWorktreeFilter,
  moveProject,
  orderedWorktreeIds,
  orderProjects,
  plural,
  relativeTime,
  reorderProjects,
  rowDiff,
  rowPrMark,
  sessionId,
  shortenPath,
  splitRenamedPath,
  summarizeText,
  togglePinned,
  tracksOrigin,
  worktreeTitle,
  wtId,
} from "./utils";

function worktree(status: GitStatus | null): Worktree {
  return {
    project: "corral",
    feature: "churning",
    slug: "churning",
    branch: "feat/churning",
    path: "/home/alice/source/worktrees/corral/churning",
    status,
    has_resumable_session: false,
    note: "",
  };
}

describe("sessionId / wtId", () => {
  it("joins project and feature with a slash", () => {
    expect(sessionId("corral", "churning")).toBe("corral/churning");
  });

  it("derives a worktree's id from its project and feature", () => {
    expect(wtId(worktree(null))).toBe("corral/churning");
  });
});

describe("worktreeTitle", () => {
  const baseWt = worktree(null);

  it("returns the title when set", () => {
    expect(
      worktreeTitle({
        ...baseWt,
        title: "Fix Login Timeout",
        slug: "fix-login-timeout",
      }),
    ).toBe("Fix Login Timeout");
  });

  it("falls back to slug when title is unset", () => {
    expect(worktreeTitle({ ...baseWt, title: "", slug: "churning" })).toBe(
      "churning",
    );
  });

  it("falls back to slug when title is absent", () => {
    const { title, ...withoutTitle } = { ...baseWt, slug: "churning" };
    expect(worktreeTitle(withoutTitle)).toBe("churning");
  });
});

describe("highlightMatch", () => {
  it("returns the escaped text unchanged when there's no needle", () => {
    expect(highlightMatch("lint-format-test", "")).toBe("lint-format-test");
  });

  it("returns the escaped text unchanged when there's no match", () => {
    expect(highlightMatch("lint-format-test", "xyz")).toBe("lint-format-test");
  });

  it("wraps the first match in a <mark>, case-insensitively against the text", () => {
    // `needle` is expected pre-lowercased by the caller (the sidebar filter
    // always stores it lowercased); matching is case-insensitive on `text`.
    expect(highlightMatch("Lint-Format-Test", "format")).toBe(
      'Lint-<mark class="match">Format</mark>-Test',
    );
  });

  it("escapes the surrounding text", () => {
    expect(highlightMatch("<b>corral</b>", "corral")).toBe(
      '&lt;b&gt;<mark class="match">corral</mark>&lt;/b&gt;',
    );
  });
});

describe("splitRenamedPath", () => {
  it("returns the shared directory and both filenames when the directory is unchanged", () => {
    expect(
      splitRenamedPath("src/components/old.tsx", "src/components/new.tsx"),
    ).toEqual({
      dir: "src/components/",
      oldName: "old.tsx",
      newName: "new.tsx",
    });
  });

  it("returns an empty dir when neither path has one", () => {
    expect(splitRenamedPath("old.tsx", "new.tsx")).toEqual({
      dir: "",
      oldName: "old.tsx",
      newName: "new.tsx",
    });
  });

  it("returns null when the directory itself changed", () => {
    expect(
      splitRenamedPath("src/lib/oldutils.ts", "src/utils/newHelpers.ts"),
    ).toBeNull();
  });

  it("returns null when a path gains or loses a directory", () => {
    expect(splitRenamedPath("old.tsx", "src/new.tsx")).toBeNull();
  });
});

function status(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "feat/hulling",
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
    has_remote: false,
    last_commit_message: "",
    last_commit_time: 0,
    base_added: 0,
    base_removed: 0,
    ...overrides,
  };
}

function pr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    number: 1,
    url: "https://github.com/x/y/pull/1",
    state: "open",
    is_draft: false,
    version: null,
    review_decision: "",
    ...overrides,
  };
}

describe("isUnregistered", () => {
  it("is the leftover directory: no status *and* git's reason for it", () => {
    // What `worktree::list()` sends for a directory git can't read.
    expect(
      isUnregistered({
        status: null,
        status_error: "git failed: fatal: not a git repository",
      }),
    ).toBe(true);
  });

  it("does not treat a status-less fixture as a leftover", () => {
    // Deliberately *not* `status === null`: callers that never asked for a
    // status (create/rename, and every test fixture) must keep rendering as
    // ordinary worktrees. `deriveLifecycleState` stays "broken" for both, so
    // this pins the one intended divergence between the two predicates.
    const fixture = { status: null };
    expect(isUnregistered(fixture)).toBe(false);
    expect(deriveLifecycleState(null, null, false)).toBe("broken");
  });

  it("is false for a worktree with a readable status", () => {
    expect(isUnregistered({ status: status() })).toBe(false);
  });
});

describe("deriveLifecycleState", () => {
  it("returns 'broken' when there's no git status (unreadable worktree directory)", () => {
    expect(deriveLifecycleState(null, null, false)).toBe("broken");
  });

  it("returns new for a fresh, untouched branch", () => {
    expect(deriveLifecycleState(status(), null, false)).toBe("new");
  });

  it("returns in-progress when dirty, even with no PR/commits", () => {
    expect(deriveLifecycleState(status({ modified: 1 }), null, false)).toBe(
      "in-progress",
    );
  });

  it("returns committed once ahead of base with no PR yet", () => {
    expect(
      deriveLifecycleState(status({ commits_ahead_of_base: 2 }), null, false),
    ).toBe("committed");
  });

  it("returns merged from local merged_into_base when no PR info exists", () => {
    expect(
      deriveLifecycleState(status({ merged_into_base: true }), null, false),
    ).toBe("merged");
  });

  it("returns merged via the justMerged bridge when merged_into_base can't tell yet", () => {
    expect(deriveLifecycleState(status(), null, true)).toBe("merged");
  });

  it("does not use the justMerged bridge if commits are ahead of base", () => {
    expect(
      deriveLifecycleState(status({ commits_ahead_of_base: 1 }), null, true),
    ).toBe("committed");
  });

  it("returns pr_draft for a draft PR", () => {
    expect(
      deriveLifecycleState(
        status(),
        pr({ state: "open", is_draft: true }),
        false,
      ),
    ).toBe("pr_draft");
  });

  it("returns pr_open for a non-draft open PR", () => {
    expect(
      deriveLifecycleState(
        status(),
        pr({ state: "open", is_draft: false }),
        false,
      ),
    ).toBe("pr_open");
  });

  it("returns pr_closed for a closed (not merged) PR", () => {
    expect(deriveLifecycleState(status(), pr({ state: "closed" }), false)).toBe(
      "pr_closed",
    );
  });

  it("returns merged when GitHub reports the PR merged, regardless of local ancestry", () => {
    // Simulates a squash merge: local commits_ahead_of_base stays > 0
    // since the squash commit's hash never lands in this branch's history,
    // but GitHub's PR state is authoritative.
    expect(
      deriveLifecycleState(
        status({ commits_ahead_of_base: 3, merged_into_base: false }),
        pr({ state: "merged" }),
        false,
      ),
    ).toBe("merged");
  });

  it("dirty overrides merged even when GitHub reports the PR merged", () => {
    expect(
      deriveLifecycleState(
        status({ modified: 1 }),
        pr({ state: "merged" }),
        false,
      ),
    ).toBe("in-progress");
  });

  it("dirty overrides pr_open", () => {
    expect(
      deriveLifecycleState(status({ staged: 1 }), pr({ state: "open" }), false),
    ).toBe("in-progress");
  });

  it("pr_closed takes priority over local commits_ahead_of_base", () => {
    expect(
      deriveLifecycleState(
        status({ commits_ahead_of_base: 1 }),
        pr({ state: "closed" }),
        false,
      ),
    ).toBe("pr_closed");
  });
});

describe("isFullyMerged", () => {
  it("is true exactly when deriveLifecycleState returns merged", () => {
    expect(isFullyMerged(status({ merged_into_base: true }), null, false)).toBe(
      true,
    );
    expect(isFullyMerged(status(), pr({ state: "merged" }), false)).toBe(true);
  });

  it("is false when dirty, even if merged_into_base is true", () => {
    expect(
      isFullyMerged(
        status({ merged_into_base: true, modified: 1 }),
        null,
        false,
      ),
    ).toBe(false);
  });

  it("is false for an open or closed PR", () => {
    expect(isFullyMerged(status(), pr({ state: "open" }), false)).toBe(false);
    expect(isFullyMerged(status(), pr({ state: "closed" }), false)).toBe(false);
  });
});

describe("isMergeComplete", () => {
  it("trusts a merged PR over local ancestry, like a squash merge needs", () => {
    expect(
      isMergeComplete(
        status({
          has_remote: true,
          commits_ahead_of_base: 3,
          merged_into_base: false,
          conflicts_with_base: true,
        }),
        pr({ state: "merged" }),
        false,
      ),
    ).toBe(true);
  });

  it("is never true without a status or before a PR is known", () => {
    expect(isMergeComplete(null, pr({ state: "merged" }), false)).toBe(false);
    expect(isMergeComplete(status({ has_remote: true }), null, false)).toBe(
      false,
    );
  });

  it("lets a dirty tree veto a merged PR, so post-merge edits stay discardable", () => {
    // Without this, the Changes pane hides Discard for edits that are *not*
    // in the branch (or the merged PR) — losing the only way to remove them —
    // while the sidebar's dirty-aware dot says "in-progress".
    for (const dirty of [
      { staged: 1 },
      { modified: 1 },
      { untracked: 1 },
    ] as const) {
      expect(
        isMergeComplete(
          status({ has_remote: true, ...dirty }),
          pr({ state: "merged" }),
          false,
        ),
      ).toBe(false);
    }
  });

  it("falls back to local merge state without a remote", () => {
    expect(
      isMergeComplete(status({ merged_into_base: true }), null, false),
    ).toBe(true);
    expect(isMergeComplete(status(), null, true)).toBe(true);
    expect(
      isMergeComplete(
        status({ modified: 1, merged_into_base: true }),
        null,
        false,
      ),
    ).toBe(false);
    expect(
      isMergeComplete(
        status({ has_remote: false, merged_into_base: true }),
        pr({ state: "merged" }),
        false,
      ),
    ).toBe(true);
  });
});

describe("shortenPath", () => {
  it("replaces a leading home directory with ~", () => {
    expect(
      shortenPath(
        "/home/alice/source/worktrees/corral/churning",
        "/home/alice",
      ),
    ).toBe("~/source/worktrees/corral/churning");
  });

  it("leaves the path unchanged when homeDir is undefined", () => {
    expect(shortenPath("/home/alice/source/corral", undefined)).toBe(
      "/home/alice/source/corral",
    );
  });

  it("leaves the path unchanged when it isn't under homeDir", () => {
    expect(shortenPath("/var/log/corral.log", "/home/alice")).toBe(
      "/var/log/corral.log",
    );
  });

  it("does not shorten a sibling that merely shares the home prefix", () => {
    expect(shortenPath("/home/aliceson/project", "/home/alice")).toBe(
      "/home/aliceson/project",
    );
  });

  it("shortens the exact home directory to ~", () => {
    expect(shortenPath("/home/alice", "/home/alice")).toBe("~");
  });
});

describe("clampWidth", () => {
  it("returns the value unchanged when within bounds", () => {
    expect(clampWidth(300, 200, 500)).toBe(300);
  });

  it("clamps to the minimum", () => {
    expect(clampWidth(50, 200, 500)).toBe(200);
  });

  it("clamps to the maximum", () => {
    expect(clampWidth(900, 200, 500)).toBe(500);
  });

  // A Retina drag's clientX is fractional, so `startWidth + delta` arrives as
  // e.g. 395.26171875. Pane widths are `u32` in Rust, and sending a float made
  // `save_settings` reject the *whole* settings form ("invalid type: floating
  // point, expected u32").
  it("rounds a fractional width to a whole pixel", () => {
    expect(clampWidth(395.26171875, 200, 500)).toBe(395);
    expect(clampWidth(395.5, 200, 500)).toBe(396);
  });
});

describe("firstProseParagraph", () => {
  it("skips a heading and returns the paragraph under it", () => {
    // The bug: a description starting "## Summary" rendered as the bare word
    // "Summary", because a heading is text once its `##` is stripped.
    expect(
      firstProseParagraph(
        "## Summary\n\nFixes the merge label clipping when the branch name is long.",
      ),
    ).toBe("Fixes the merge label clipping when the branch name is long.");
  });

  it("skips lists, quotes, tables, fenced code, and HTML before prose", () => {
    const md = [
      "## What changed",
      "",
      "- one",
      "- two",
      "",
      "> quoted",
      "",
      "| a | b |",
      "",
      "```",
      "code",
      "```",
      "",
      "<details>",
      "",
      "The real first paragraph.",
    ].join("\n");
    expect(firstProseParagraph(md)).toBe("The real first paragraph.");
  });

  it("joins a wrapped paragraph into one run of text", () => {
    expect(
      firstProseParagraph("A sentence that was\nwrapped in the source."),
    ).toBe("A sentence that was wrapped in the source.");
  });

  it("clamps like summarizeText", () => {
    const long = `${"word ".repeat(80)}`;
    const out = firstProseParagraph(long, 40);
    expect(out?.length).toBeLessThanOrEqual(40);
    expect(out?.endsWith("…")).toBe(true);
  });

  it("falls back to the whole body when every paragraph is structural", () => {
    // Bullets kept as-is: this is a best-effort summary, and rewriting a
    // list into prose would say something the author didn't write.
    expect(firstProseParagraph("- only\n- a list")).toBe("- only - a list");
  });

  it("returns null for an empty body", () => {
    expect(firstProseParagraph("   \n\n  ")).toBeNull();
  });
});

describe("summarizeText", () => {
  it("strips headers, emphasis, inline code, and links", () => {
    expect(
      summarizeText(
        "## Fixed it\n\nAdded a **retry with backoff** in `refreshToken()`, see [the PR](https://example.com).",
      ),
    ).toBe(
      "Fixed it Added a retry with backoff in refreshToken(), see the PR.",
    );
  });

  it("drops fenced code blocks entirely", () => {
    expect(
      summarizeText("Here's the fix:\n\n```ts\nconst x = 1;\n```\n\nAll set."),
    ).toBe("Here's the fix: All set.");
  });

  it("collapses newlines and repeated whitespace to single spaces", () => {
    expect(summarizeText("Line one.\n\n\nLine   two.")).toBe(
      "Line one. Line two.",
    );
  });

  it("leaves short plain text unchanged", () => {
    expect(summarizeText("Fixed the bug.")).toBe("Fixed the bug.");
  });

  it("hard-truncates long text with an ellipsis at maxLen", () => {
    const long = "a".repeat(200);
    const result = summarizeText(long, 20);
    expect(result).toHaveLength(20);
    expect(result.endsWith("…")).toBe(true);
  });
});

describe("orderProjects", () => {
  it("keeps the stored order for listed projects", () => {
    expect(orderProjects(["a", "b", "c"], ["c", "a", "b"])).toEqual([
      "c",
      "a",
      "b",
    ]);
  });

  it("appends new projects (not in the stored order) alphabetically after", () => {
    expect(orderProjects(["a", "b", "c"], ["b"])).toEqual(["b", "a", "c"]);
  });

  it("falls back to alphabetical when there's no stored order", () => {
    expect(orderProjects(["a", "b", "c"], [])).toEqual(["a", "b", "c"]);
  });

  it("drops stored entries for projects that no longer exist", () => {
    expect(orderProjects(["a", "b"], ["gone", "b", "a"])).toEqual(["b", "a"]);
  });
});

describe("orderedWorktreeIds", () => {
  function wt(project: string, feature: string): Worktree {
    return {
      project,
      feature,
      slug: feature,
      branch: `feat/${feature}`,
      path: `/path/${feature}`,
      status: null,
      has_resumable_session: false,
      note: "",
    };
  }

  it("groups worktrees by project in custom project order", () => {
    const worktrees = [wt("corral", "a"), wt("other", "x")];
    expect(
      orderedWorktreeIds(worktrees, ["corral", "other"], ["other", "corral"]),
    ).toEqual(["other/x", "corral/a"]);
  });

  it("applies the sidebar filter when given a predicate", () => {
    const worktrees = [wt("corral", "a"), wt("corral", "b")];
    expect(
      orderedWorktreeIds(worktrees, ["corral"], [], {
        isVisible: (w) => w.feature === "b",
      }),
    ).toEqual(["corral/b"]);
  });

  it("lists pinned worktrees first, in pin order, and not again in their project", () => {
    const worktrees = [wt("corral", "a"), wt("corral", "b"), wt("other", "x")];
    expect(
      orderedWorktreeIds(worktrees, ["corral", "other"], [], {
        pinned: ["other/x", "corral/b"],
      }),
    ).toEqual(["other/x", "corral/b", "corral/a"]);
  });

  it("skips pinned ids that no longer match a worktree", () => {
    const worktrees = [wt("corral", "a")];
    expect(
      orderedWorktreeIds(worktrees, ["corral"], [], {
        pinned: ["corral/gone"],
      }),
    ).toEqual(["corral/a"]);
  });

  it("filters pinned rows like any other", () => {
    const worktrees = [wt("corral", "a"), wt("corral", "b")];
    expect(
      orderedWorktreeIds(worktrees, ["corral"], [], {
        isVisible: (w) => w.feature === "b",
        pinned: ["corral/a"],
      }),
    ).toEqual(["corral/b"]);
  });
});

describe("togglePinned", () => {
  it("appends a new pin and removes an existing one", () => {
    const live = ["corral/a", "corral/b"];
    expect(togglePinned(["corral/a"], "corral/b", live)).toEqual([
      "corral/a",
      "corral/b",
    ]);
    expect(togglePinned(["corral/a", "corral/b"], "corral/a", live)).toEqual([
      "corral/b",
    ]);
  });

  it("drops pins for worktrees that are gone", () => {
    expect(
      togglePinned(["corral/gone", "corral/a"], "corral/b", [
        "corral/a",
        "corral/b",
      ]),
    ).toEqual(["corral/a", "corral/b"]);
  });
});

describe("matchesWorktreeFilter", () => {
  function wt(patch: Partial<Worktree>): Worktree {
    return {
      project: "corral",
      feature: "churning",
      slug: "churning",
      branch: "feat/churning",
      path: "/path/churning",
      status: null,
      has_resumable_session: false,
      note: "",
      ...patch,
    };
  }

  it("matches everything when the filter is empty", () => {
    expect(matchesWorktreeFilter(wt({}), "")).toBe(true);
  });

  it("matches project, title, feature, and branch", () => {
    const w = wt({ title: "Plotting The Weeds" });
    expect(matchesWorktreeFilter(w, "corral")).toBe(true);
    expect(matchesWorktreeFilter(w, "plotting")).toBe(true);
    expect(matchesWorktreeFilter(w, "churning")).toBe(true);
    expect(matchesWorktreeFilter(w, "feat/")).toBe(true);
    expect(matchesWorktreeFilter(w, "nothing")).toBe(false);
  });
});

describe("insertWorktree", () => {
  const row = (project: string, feature: string): Worktree => ({
    project,
    feature,
    slug: feature,
    branch: `feat/${feature}`,
    path: `/path/${feature}`,
    status: null,
    has_resumable_session: false,
    note: "",
  });

  it("puts a resurrected row back after its project's other rows", () => {
    const a = row("corral", "a");
    const b = row("corral", "b");
    const back = insertWorktree([a, b], row("corral", "gone"));
    expect(back.map((w) => w.feature)).toEqual(["a", "b", "gone"]);
  });

  it("appends when the project has no rows left", () => {
    const other = row("other", "x");
    const back = insertWorktree([other], row("corral", "gone"));
    expect(back.map((w) => w.feature)).toEqual(["x", "gone"]);
  });

  it("keeps rows of other projects in place", () => {
    const a = row("corral", "a");
    const x = row("other", "x");
    const back = insertWorktree([a, x], row("corral", "gone"));
    expect(back.map((w) => w.feature)).toEqual(["a", "gone", "x"]);
  });
});

describe("adjacentWorktreeId", () => {
  function wt(project: string, feature: string): Worktree {
    return {
      project,
      feature,
      slug: feature,
      branch: `feat/${feature}`,
      path: `/path/${feature}`,
      status: null,
      has_resumable_session: false,
      note: "",
    };
  }

  it("picks the next worktree in the same project", () => {
    const worktrees = [wt("corral", "a"), wt("corral", "b"), wt("corral", "c")];
    expect(adjacentWorktreeId(worktrees, ["corral"], [], "corral/b")).toBe(
      "corral/c",
    );
  });

  it("falls back to the previous worktree when the removed one was last", () => {
    const worktrees = [wt("corral", "a"), wt("corral", "b"), wt("corral", "c")];
    expect(adjacentWorktreeId(worktrees, ["corral"], [], "corral/c")).toBe(
      "corral/b",
    );
  });

  it("crosses into the next project when the removed worktree was its project's last", () => {
    const worktrees = [wt("corral", "a"), wt("other", "x")];
    expect(
      adjacentWorktreeId(worktrees, ["corral", "other"], [], "corral/a"),
    ).toBe("other/x");
  });

  it("respects a custom project order", () => {
    const worktrees = [wt("corral", "a"), wt("other", "x")];
    expect(
      adjacentWorktreeId(
        worktrees,
        ["corral", "other"],
        ["other", "corral"],
        "other/x",
      ),
    ).toBe("corral/a");
  });

  it("returns null when the removed worktree was the only one", () => {
    const worktrees = [wt("corral", "a")];
    expect(
      adjacentWorktreeId(worktrees, ["corral"], [], "corral/a"),
    ).toBeNull();
  });

  it("returns null when the id isn't found", () => {
    const worktrees = [wt("corral", "a")];
    expect(
      adjacentWorktreeId(worktrees, ["corral"], [], "corral/gone"),
    ).toBeNull();
  });

  it("steps from the last pinned row into the first project", () => {
    const worktrees = [wt("corral", "a"), wt("other", "x")];
    expect(
      adjacentWorktreeId(worktrees, ["corral", "other"], [], "other/x", [
        "other/x",
      ]),
    ).toBe("corral/a");
  });
});

describe("moveProject", () => {
  it("moves a project up one spot", () => {
    expect(moveProject(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
  });

  it("moves a project down one spot", () => {
    expect(moveProject(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
  });

  it("is a no-op moving the first project up", () => {
    expect(moveProject(["a", "b", "c"], "a", -1)).toEqual(["a", "b", "c"]);
  });

  it("is a no-op moving the last project down", () => {
    expect(moveProject(["a", "b", "c"], "c", 1)).toEqual(["a", "b", "c"]);
  });

  it("is a no-op for an unknown project", () => {
    expect(moveProject(["a", "b", "c"], "z", 1)).toEqual(["a", "b", "c"]);
  });
});

describe("reorderProjects", () => {
  it("moves the dragged project before the target", () => {
    expect(reorderProjects(["a", "b", "c"], "c", "a", "before")).toEqual([
      "c",
      "a",
      "b",
    ]);
  });

  it("moves the dragged project after the target", () => {
    expect(reorderProjects(["a", "b", "c"], "a", "c", "after")).toEqual([
      "b",
      "c",
      "a",
    ]);
  });

  it("is a no-op when dragged and target are the same", () => {
    expect(reorderProjects(["a", "b", "c"], "b", "b", "after")).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("is a no-op for an unknown target", () => {
    expect(reorderProjects(["a", "b", "c"], "a", "z", "after")).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});

describe("agentMark", () => {
  const st = (cls: string, label = cls) => ({ cls, label });

  it("names what a live agent is doing", () => {
    expect(agentMark(st("working"))).toBe("working");
    expect(agentMark(st("waiting", "waiting at the gate"))).toBe("waiting");
    expect(agentMark(st("stopped"))).toBe("stopped");
    expect(agentMark(st("done"))).toBe("stopped");
  });

  it("tells an error exit from a clean stop", () => {
    expect(agentMark(st("stopped", "exited (1)"))).toBe("exited");
    expect(agentMark(st("stopped", "exited"))).toBe("exited");
  });

  it("marks a saved session on launch, and live state wins over it", () => {
    expect(agentMark(null)).toBe("none");
    expect(agentMark(null, true)).toBe("saved");
    expect(agentMark(st("working"), true)).toBe("working");
  });
});

describe("rowDiff", () => {
  const status = (o: Partial<GitStatus> = {}): GitStatus => ({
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
    has_remote: false,
    last_commit_message: "",
    last_commit_time: 0,
    base_added: 0,
    base_removed: 0,
    ...o,
  });

  it("counts uncommitted edits while there are any, else the branch", () => {
    expect(
      rowDiff(status({ modified: 1, added: 5, removed: 2, base_added: 90 })),
    ).toEqual({ added: 5, removed: 2 });
    expect(rowDiff(status({ base_added: 1811, base_removed: 375 }))).toEqual({
      added: 1811,
      removed: 375,
    });
  });

  it("falls back to the branch's counts when the edits have no counted lines", () => {
    // Untracked files or deletions only: dirty, but no added/removed lines.
    expect(rowDiff(status({ untracked: 2, base_added: 30 }))).toEqual({
      added: 30,
      removed: 0,
    });
  });

  it("is nothing for a clean branch or no status", () => {
    expect(rowDiff(status())).toBeNull();
    expect(rowDiff(null)).toBeNull();
  });
});

describe("rowPrMark", () => {
  const open = pr({ state: "open" });
  const checks = (failed: number, pending: number) => ({
    total: 3,
    failed,
    pending,
  });

  it("is nothing without a PR", () => {
    expect(rowPrMark(null, checks(1, 0), false)).toBeNull();
  });

  it("puts history first: merged and closed beat any stale check runs", () => {
    expect(rowPrMark(open, checks(1, 1), true)?.tone).toBe("merged");
    expect(rowPrMark(pr({ state: "merged" }), checks(1, 0), false)?.tone).toBe(
      "merged",
    );
    expect(rowPrMark(pr({ state: "closed" }), checks(1, 0), false)?.tone).toBe(
      "closed",
    );
  });

  it("ranks a failure over running checks, and both over a quiet PR", () => {
    expect(rowPrMark(open, checks(1, 1), false)?.tone).toBe("failed");
    expect(rowPrMark(open, checks(0, 1), false)?.tone).toBe("running");
    expect(rowPrMark(open, checks(0, 0), false)?.tone).toBe("open");
    // No checks at all, or none known yet: still a plain open PR.
    expect(rowPrMark(open, null, false)?.tone).toBe("open");
    expect(
      rowPrMark(open, { total: 0, failed: 0, pending: 0 }, false)?.tone,
    ).toBe("open");
    expect(
      rowPrMark(pr({ state: "open", is_draft: true }), null, false),
    ).toEqual({ number: open.number, tone: "draft" });
  });
});

describe("relativeTime", () => {
  const now = new Date("2026-07-14T00:00:00Z").getTime();

  it("formats a time in the past as days ago", () => {
    const twoDaysAgo = now / 1000 - 2 * 24 * 60 * 60;
    expect(relativeTime(twoDaysAgo, now)).toBe("2 days ago");
  });

  it("formats a time in the past as hours ago", () => {
    const threeHoursAgo = now / 1000 - 3 * 60 * 60;
    expect(relativeTime(threeHoursAgo, now)).toBe("3 hours ago");
  });

  it("falls back to minutes for anything under an hour", () => {
    const thirtySecondsAgo = now / 1000 - 30;
    expect(relativeTime(thirtySecondsAgo, now)).toBe("this minute");
  });
});

describe("formatBytes", () => {
  it("formats gigabytes with two decimals", () => {
    expect(formatBytes(1.01 * 1024 * 1024 * 1024)).toBe("1.01 GB");
  });

  it("formats megabytes with one decimal", () => {
    expect(formatBytes(999.0 * 1024 * 1024)).toBe("999.0 MB");
  });

  it("formats kilobytes as a rounded whole number", () => {
    expect(formatBytes(512 * 1024)).toBe("512 KB");
  });

  it("formats sub-kilobyte values in bytes", () => {
    expect(formatBytes(512)).toBe("512 B");
  });
});

describe("branchDeletable", () => {
  const st = (o: Partial<GitStatus>): GitStatus => ({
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
    ...o,
  });

  it("is exact with an upstream: deletable only with nothing unpushed", () => {
    expect(branchDeletable(st({ has_upstream: true, ahead: 0 }))).toBe("yes");
    expect(branchDeletable(st({ has_upstream: true, ahead: 2 }))).toBe("no");
  });

  it("can't say without one, merged or not", () => {
    // git then checks the main checkout's branch, which we don't know.
    expect(branchDeletable(st({ merged_into_base: true }))).toBe("maybe");
    expect(branchDeletable(st({ commits_ahead_of_base: 3 }))).toBe("maybe");
    // A status from a backend without the field reads the same way.
    expect(branchDeletable(st({}))).toBe("maybe");
  });

  it("tracksOrigin needs the upstream on origin", () => {
    expect(
      tracksOrigin(st({ has_upstream: true, upstream: "origin/feat/x" })),
    ).toBe(true);
    expect(
      tracksOrigin(st({ has_upstream: true, upstream: "fork/feat/x" })),
    ).toBe(false);
    expect(
      tracksOrigin(st({ has_upstream: false, upstream: "origin/x" })),
    ).toBe(false);
  });
});

describe("plural and listJoin", () => {
  it("count nouns and join lists", () => {
    expect(plural(1, "commit")).toBe("1 commit");
    expect(plural(2, "commit")).toBe("2 commits");
    expect(listJoin(["a"])).toBe("a");
    expect(listJoin(["a", "b"])).toBe("a and b");
    expect(listJoin(["a", "b", "c"])).toBe("a, b and c");
  });
});
