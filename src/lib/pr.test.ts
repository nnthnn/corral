import { describe, expect, it } from "vitest";
import type { PrDetails, PrInfo, Worktree } from "../types";
import { prDetailsMissing, resolvePr } from "./pr";

function worktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    project: "corral",
    feature: "churning",
    slug: "churning",
    branch: "feat/churning",
    path: "/path",
    status: null,
    has_resumable_session: false,
    note: "",
    ...overrides,
  };
}

function pr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    number: 7,
    url: "https://github.com/x/y/pull/7",
    state: "open",
    is_draft: false,
    ...overrides,
  };
}

function details(number: number, title = "Add feature"): PrDetails {
  return {
    number,
    title,
    body: "",
    author: "octocat",
    review_decision: "",
    comments: [],
    reviews: [],
  };
}

describe("resolvePr", () => {
  it("prefers the live record, including a confirmed 'no PR', over the poll", () => {
    const wt = worktree({ pr_state: pr({ number: 7 }) });
    expect(
      resolvePr(
        wt,
        new Map([["corral/churning", { info: null, details: null }]]),
      ).info,
    ).toBeNull();
    expect(
      resolvePr(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 9 }), details: null }],
        ]),
      ).info,
    ).toEqual(pr({ number: 9 }));
  });

  it("falls back to the coarse poll's pr_state when no live record exists", () => {
    const wt = worktree({ pr_state: pr({ number: 7 }) });
    const polled = resolvePr(wt, new Map());
    expect(polled.info).toEqual(pr({ number: 7 }));
    expect(polled.known).toBe(true);
    expect(polled.source).toBe("poll");
    expect(polled.details).toBeNull();
  });

  it("distinguishes 'nothing heard yet' from a confirmed 'no PR'", () => {
    const unknown = resolvePr(worktree(), new Map());
    expect(unknown).toMatchObject({ info: null, known: false, source: "none" });

    const none = resolvePr(
      worktree({ pr_state: pr() }),
      new Map([["corral/churning", { info: null, details: null }]]),
    );
    expect(none).toMatchObject({ info: null, known: true, source: "live" });
  });

  it("exposes details only when they describe the current PR", () => {
    const wt = worktree();
    const matching = resolvePr(
      wt,
      new Map([
        ["corral/churning", { info: pr({ number: 7 }), details: details(7) }],
      ]),
    );
    expect(matching.details).toEqual(details(7));

    // The branch closed PR #7 and opened #9; details for #7 must not leak.
    const stale = resolvePr(
      wt,
      new Map([
        ["corral/churning", { info: pr({ number: 9 }), details: details(7) }],
      ]),
    );
    expect(stale.info).toEqual(pr({ number: 9 }));
    expect(stale.details).toBeNull();
  });

  it("returns a fresh object each call, so it must never be a selector", () => {
    const wt = worktree({ pr_state: pr() });
    const map = new Map();
    expect(resolvePr(wt, map)).not.toBe(resolvePr(wt, map));
  });
});

describe("prDetailsMissing", () => {
  it("is false for a confirmed 'no PR' and for nothing-heard-yet", () => {
    const entry = new Map([["corral/churning", { info: null, details: null }]]);
    expect(prDetailsMissing(worktree(), entry)).toBe(false);
    expect(prDetailsMissing(worktree(), new Map())).toBe(false);
  });

  it("is true when details are absent or describe another PR", () => {
    const wt = worktree();
    expect(
      prDetailsMissing(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 7 }), details: null }],
        ]),
      ),
    ).toBe(true);
    // The regression: a retained record for #7 while #9 is open is truthy on
    // the raw field, but `resolvePr` withholds it, so it must count as missing.
    expect(
      prDetailsMissing(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 9 }), details: details(7) }],
        ]),
      ),
    ).toBe(true);
    expect(
      prDetailsMissing(
        wt,
        new Map([
          ["corral/churning", { info: pr({ number: 9 }), details: details(9) }],
        ]),
      ),
    ).toBe(false);
  });

  it("uses the poll's PR only when there is no live record", () => {
    // A poll-only PR still counts as "there is a PR", so its details are worth
    // fetching — the pane can render from `pr_state` alone. This matches the
    // behaviour `usePrChecksPolling` relies on; the doc comment historically
    // claimed otherwise.
    expect(prDetailsMissing(worktree({ pr_state: pr() }), new Map())).toBe(
      true,
    );
    // A live confirmed "no PR" beats a stale poll, so there's nothing to fetch.
    expect(
      prDetailsMissing(
        worktree({ pr_state: pr() }),
        new Map([["corral/churning", { info: null, details: null }]]),
      ),
    ).toBe(false);
  });
});
