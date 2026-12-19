import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as checks from "../lib/checks";
import type { PrSyncResult } from "../lib/pr";
import * as pr from "../lib/pr";
import { statusOnlyRead } from "../lib/pr";
import { invoke } from "../lib/tauri";
import { useStore } from "../store";
import type { CheckRun, PrDetails, PrInfo, Worktree } from "../types";
import { PrPane, prDetailsState } from "./PrPane";

// The checks mock's `fetchPrChecks` runs this; an unmocked Tauri `invoke`
// throws outside a Tauri host.
vi.mock("../lib/tauri", () => ({ invoke: vi.fn().mockResolvedValue([]) }));

/** What the real `fetchPrChecks` does with a resolved list: cache it and,
 * since the fetch succeeded, mark it as settled for this worktree (the
 * verdict reads `fetchedChecksIds`). Mirrors `checks.ts` rather than calling
 * it, because this module sits inside its import cycle (`store.ts` imports
 * `output-buffer.ts`) and the real function would see `useStore` undefined. */
async function realFetchPrChecks(wt: Worktree): Promise<boolean> {
  const id = `${wt.project}/${wt.feature}`;
  const state = useStore.getState();
  const byWtId = new Map(state.checksByWtId);
  byWtId.set(id, (await invoke("pr_checks", wt)) as CheckRun[]);
  const fetchedChecksIds = new Set(state.fetchedChecksIds);
  fetchedChecksIds.add(id);
  useStore.setState({ checksByWtId: byWtId, fetchedChecksIds });
  return true;
}

vi.mock("../lib/checks", async () => {
  const actual =
    await vi.importActual<typeof import("../lib/checks")>("../lib/checks");
  return {
    ...actual,
    fetchPrChecks: vi.fn(),
    addCheckToChat: vi.fn(),
    addCommentsToChat: vi.fn(),
    markPrReady: vi.fn().mockResolvedValue(undefined),
  };
});

// The pane reads and refreshes the one PR record through `syncPr`, so this is
// what stands in for its `pr_details` fetch. Only `syncPr` is stubbed: the
// pane also resolves the record with `resolvePr`, which must stay real.
/**
 * Makes `syncPr` answer the way the real one does for a *successful* refresh:
 * it writes the record it learned and resolves with it. A stub that only
 * resolves a happy `PrSyncResult` without storing anything leaves the pane
 * looking at the old record, so "the banner clears after a success" could
 * never hold.
 */
function syncStores(info: PrInfo | null, fetchedDetails?: PrDetails | null) {
  vi.mocked(pr.syncPr).mockImplementation((worktree) => {
    useStore.setState((s) => {
      const prByWtId = new Map(s.prByWtId);
      prByWtId.set(`${worktree.project}/${worktree.feature}`, {
        read: info
          ? fetchedDetails
            ? { info, details: fetchedDetails }
            : statusOnlyRead(info)
          : null,
      });
      return { prByWtId };
    });
    return Promise.resolve({
      info,
      details: !!info && !!fetchedDetails,
      stored: true,
      wantDetails: true,
    });
  });
}
// The pane refetches through `syncPrTracked` (the real one adds the store's
// "a writer is running" flag). Stub it as the *same* mock as `syncPr`, so the
// assertions and per-test overrides written against `syncPr` — the fetch the
// pane used to call directly — keep describing the one fetch either way. Set
// the flag exactly as the real wrapper does, so a stubbed fetch holds the
// record the way production does.
vi.mock("../lib/pr", async () => {
  const actual = await vi.importActual<typeof import("../lib/pr")>("../lib/pr");
  const syncPr = vi.fn();
  const syncPrTracked: typeof actual.syncPrTracked = async (worktree, opts) => {
    const id = `${worktree.project}/${worktree.feature}`;
    const on = new Set(useStore.getState().prDetailsRefreshing);
    on.add(id);
    useStore.setState({ prDetailsRefreshing: on });
    try {
      return await syncPr(worktree, opts);
    } finally {
      const off = new Set(useStore.getState().prDetailsRefreshing);
      off.delete(id);
      useStore.setState({ prDetailsRefreshing: off });
    }
  };
  return { ...actual, syncPr, syncPrTracked };
});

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

const PR_INFO: PrInfo = {
  number: 7,
  url: "https://x/pr/7",
  state: "open",
  is_draft: false,
  version: null,
  // The verdict lives on the status (that's what a status-only sync carries and
  // what `PrPane` renders), so it matches `details` below for the same PR.
  review_decision: "REVIEW_REQUIRED",
};

const details: PrDetails = {
  number: 7,
  title: "Add feature",
  body: "## Summary\n- did a thing",
  author: "octocat",
  head_sha: "sha-1",
  review_decision: "REVIEW_REQUIRED",
  comments: [
    {
      id: "https://x/c1",
      author: "github-actions",
      body: "CI note",
      created_at: "2026-07-15T00:00:00Z",
      url: "https://x/c1",
      review_state: "",
    },
  ],
  reviews: [
    {
      author: "alice",
      state: "APPROVED",
      submitted_at: "2026-07-15T01:00:00Z",
    },
  ],
};

const passCheck: CheckRun = {
  name: "build",
  workflow: "ci.yml",
  bucket: "pass",
  url: "https://x/1",
};
const failCheck: CheckRun = { ...passCheck, name: "test", bucket: "fail" };
const pendingCheck: CheckRun = {
  ...passCheck,
  name: "lint",
  bucket: "pending",
};

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  // Default to a successful fetch so tests unrelated to error handling don't
  // unexpectedly trip the refresh-failed banner; `invoke` answers "no check
  // runs". Individual tests override with `mockResolvedValueOnce(false)`.
  vi.mocked(checks.fetchPrChecks)
    .mockReset()
    .mockImplementation((wt) => realFetchPrChecks(wt));
  vi.mocked(invoke).mockReset().mockResolvedValue([]);
  vi.mocked(pr.syncPr)
    .mockReset()
    .mockImplementation((worktree) => {
      const info = useStore
        .getState()
        .prByWtId.get(`${worktree.project}/${worktree.feature}`)?.read?.info;
      return Promise.resolve({
        info,
        details: true,
        stored: true,
        wantDetails: true,
      });
    });
  vi.mocked(checks.addCheckToChat).mockReset();
  vi.mocked(checks.addCommentsToChat).mockReset();
  vi.mocked(checks.markPrReady).mockReset().mockResolvedValue(undefined);
});

describe("PrPane failures", () => {
  // The shared fixtures reuse one URL; this check needs its own.
  const failing = { ...failCheck, url: "https://x/failing" };
  const report = (error: object) =>
    useStore.setState({
      paneErrors: new Map([["corral/hulling", { pr: error as never }]]),
    });

  it("retries a failed log fetch for the same check, by URL", () => {
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [passCheck, failing]]]),
    });
    report({
      kind: "error",
      title: "Couldn't fetch the failing log",
      retry: "checkLog",
      target: failing.url,
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't fetch the failing log",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(checks.addCheckToChat).toHaveBeenCalledWith(wt, failing);
  });

  it("offers no retry once that check has left the list", () => {
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
    });
    report({
      kind: "error",
      title: "Couldn't fetch the failing log",
      retry: "checkLog",
      target: failing.url,
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("retries Ready for review, and dismisses", () => {
    report({
      kind: "error",
      title: "Couldn't mark the PR ready",
      retry: "ready",
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(checks.markPrReady).toHaveBeenCalledWith(wt);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(useStore.getState().paneErrors.has("corral/hulling")).toBe(false);
  });
});

describe("PrPane", () => {
  it("fetches PR details and checks on mount", () => {
    render(<PrPane wt={wt} />);
    expect(pr.syncPr).toHaveBeenCalledWith(wt, { force: false });
    expect(checks.fetchPrChecks).toHaveBeenCalledWith(wt);
  });

  it("does not fetch while its tab is inactive, then fetches when activated", () => {
    const { rerender } = render(<PrPane wt={wt} active={false} />);
    expect(pr.syncPr).not.toHaveBeenCalled();
    expect(checks.fetchPrChecks).not.toHaveBeenCalled();

    rerender(<PrPane wt={wt} active={true} />);
    expect(pr.syncPr).toHaveBeenCalledWith(wt, { force: false });
    expect(checks.fetchPrChecks).toHaveBeenCalledWith(wt);
  });

  it("opens cache-aware and only forces on an explicit Refresh", async () => {
    // Opening or re-activating the tab must never cost a `gh pr view` for a
    // PR whose details are already cached, while the Refresh button is an
    // explicit "ask GitHub again". Both paths go through one `refresh()` and
    // differ only by its `force` flag, so this pins the distinction: a future
    // cleanup that drops the flag would bring back the per-tab-switch storm.
    const { rerender } = render(<PrPane wt={wt} />);
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    expect(pr.syncPr).toHaveBeenLastCalledWith(wt, { force: false });

    // Leaving and re-entering the tab is the tab-switch path: still not forced.
    rerender(<PrPane wt={wt} active={false} />);
    rerender(<PrPane wt={wt} active={true} />);
    expect(pr.syncPr).toHaveBeenCalledTimes(2);
    expect(pr.syncPr).toHaveBeenLastCalledWith(wt, { force: false });

    await vi.waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Refresh" }),
      ).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(pr.syncPr).toHaveBeenCalledTimes(3);
    expect(pr.syncPr).toHaveBeenLastCalledWith(wt, { force: true });
  });

  it("renders the PR title and body once loaded", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details: details } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("Add feature")).toBeInTheDocument();
  });

  it("keeps checks collapsed until the summary card's Checks segment is opened", () => {
    useStore.setState({
      checksByWtId: new Map([
        ["corral/hulling", [passCheck, failCheck, pendingCheck]],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.queryByText("Passed 1")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Checks" }));
    expect(screen.getByText("Passed 1")).toBeInTheDocument();
    expect(screen.getByText("Failed 1")).toBeInTheDocument();
    expect(screen.getByText("In progress 1")).toBeInTheDocument();
    expect(screen.getByText("build")).toBeInTheDocument();
    expect(screen.getByText("test")).toBeInTheDocument();
    expect(screen.getByText("lint")).toBeInTheDocument();
  });

  it("shows the checks pass ratio in the summary card", () => {
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [passCheck, failCheck]]]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("1/2 passed")).toBeInTheDocument();
  });

  it("shows a 'Checks running' indicator in the header while a check is pending", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 7,

                url: "https://x/pr/7",

                state: "open",

                is_draft: false,
                version: null,
                review_decision: "",
              },

              details: details,
            },
          },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", [pendingCheck]]]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("Checks running")).toBeInTheDocument();
  });

  it("does not say 'Checks running' in the header once a check has failed (DEV-88)", () => {
    // A push re-runs CI: after a failure, some checks pending alongside one
    // failed is normal. The summary card calls that "Checks failed"; the header
    // chip used to claim "Checks running" beside it, which read as a
    // contradiction. The failure settles the verdict, so the chip stays hidden.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 7,
                url: "https://x/pr/7",
                state: "open",
                is_draft: false,
                version: null,
                review_decision: "",
              },
              details: details,
            },
          },
        ],
      ]),
      checksByWtId: new Map([
        [
          "corral/hulling",
          [failCheck, pendingCheck, { ...pendingCheck, name: "build" }],
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("Checks failed")).toBeInTheDocument();
    expect(screen.queryByText("Checks running")).not.toBeInTheDocument();
  });

  it("hides the 'Checks running' indicator once every check resolves", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 7,

                url: "https://x/pr/7",

                state: "open",

                is_draft: false,
                version: null,
                review_decision: "",
              },

              details: details,
            },
          },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.queryByText("Checks running")).not.toBeInTheDocument();
  });

  it("only shows an Add to chat button on failed checks once checks are open", () => {
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [passCheck, failCheck]]]),
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Checks" }));
    expect(screen.getAllByText("Add to chat")).toHaveLength(1);
  });

  it("calls addCheckToChat when a failed check's Add to chat is clicked", () => {
    useStore.setState({
      checksByWtId: new Map([["corral/hulling", [failCheck]]]),
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Checks" }));
    fireEvent.click(screen.getByText("Add to chat"));
    expect(checks.addCheckToChat).toHaveBeenCalledWith(wt, failCheck);
  });

  it("renders comment rows below the description", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details: details } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    // Comment bodies render as markdown, not raw preformatted text.
    expect(screen.getByText("CI note").tagName).toBe("P");
  });

  it("renders a review with a body as a timeline comment, labeled with its review state", () => {
    // Regression: `gh pr view --json comments` only returns issue comments, so
    // an approving review with a body ("nice, much better") left the PR tab
    // saying "No comments yet." Reviews are now folded into `comments`.
    const reviewDetails: PrDetails = {
      ...details,
      comments: [
        ...details.comments,
        {
          id: "review:PRR_1",
          author: "jhsu",
          body: "nice, much better",
          created_at: "2026-07-16T00:00:00Z",
          url: "",
          review_state: "APPROVED",
        },
      ],
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details: reviewDetails } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(
      screen.getByRole("button", { name: "Comments" }).textContent,
    ).toContain("2");
    const card = screen.getByText("nice, much better").closest("article");
    expect(card).not.toBeNull();
    const review = within(card as HTMLElement);
    expect(review.getByText("jhsu")).toBeInTheDocument();
    // The header says what the reviewer did, not just "commented".
    expect(review.getByText(/approved these changes/)).toBeInTheDocument();
  });

  it("expands the Approvals segment to list each reviewer's latest state", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: PR_INFO,

              details: {
                ...details,

                reviews: [
                  {
                    author: "alice",

                    state: "CHANGES_REQUESTED",

                    submitted_at: "2026-07-15T01:00:00Z",
                  },

                  {
                    author: "bob",

                    state: "APPROVED",

                    submitted_at: "2026-07-15T02:00:00Z",
                  },

                  {
                    // A later approval supersedes alice's earlier change request —

                    // one row per reviewer, like GitHub.

                    author: "alice",

                    state: "APPROVED",

                    submitted_at: "2026-07-15T03:00:00Z",
                  },
                ],
              },
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    // Collapsed by default.
    expect(
      screen.queryByRole("region", { name: "Reviewers" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reviews" }));
    const panel = within(screen.getByRole("region", { name: "Reviewers" }));
    expect(panel.getByText("alice")).toBeInTheDocument();
    expect(panel.getByText("bob")).toBeInTheDocument();
    // alice + bob, and no leftover "Changes requested" row for alice.
    expect(panel.getAllByText("Approved")).toHaveLength(2);
    expect(panel.queryByText("Changes requested")).not.toBeInTheDocument();
  });

  it("shows an empty Approvals panel with No reviews yet", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          { read: { info: PR_INFO, details: { ...details, reviews: [] } } },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Reviews" }));
    expect(screen.getByText("No reviews yet.")).toBeInTheDocument();
  });

  it("shows the Approvals column when reviewers exist even without a required review", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },

              details: {
                ...details,

                head_sha: "sha-1",
                review_decision: "",

                reviews: [
                  {
                    author: "alice",

                    state: "APPROVED",

                    submitted_at: "2026-07-15T01:00:00Z",
                  },
                ],
              },
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByRole("button", { name: "Reviews" })).toBeInTheDocument();
    expect(screen.getByText("Not required · 1 review")).toBeInTheDocument();
  });

  it("folds one reviewer's repeated reviews by login, ignoring case", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: PR_INFO,

              details: {
                ...details,

                head_sha: "sha-1",
                review_decision: "",

                reviews: [
                  {
                    author: "alice",

                    state: "CHANGES_REQUESTED",

                    submitted_at: "2026-07-15T01:00:00Z",
                  },

                  // GitHub can report the same account with a different casing

                  // across submissions; this must replace the row, not add one.

                  {
                    author: "Alice",

                    state: "APPROVED",

                    submitted_at: "2026-07-15T02:00:00Z",
                  },
                ],
              },
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Reviews" }));
    const panel = within(screen.getByRole("region", { name: "Reviewers" }));
    expect(panel.getAllByText(/alice/i)).toHaveLength(1);
    expect(panel.getByText("Approved")).toBeInTheDocument();
    expect(panel.queryByText("Changes requested")).not.toBeInTheDocument();
  });

  it("calls addCommentsToChat for a single comment's Add to chat", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details: details } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByText("Add to chat"));
    expect(checks.addCommentsToChat).toHaveBeenCalledWith(wt, [
      details.comments[0],
    ]);
  });

  it("renders the PR body as an unheaded description card", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details: details } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    // The `## Summary` heading and `-` list are rendered as real elements.
    expect(
      screen.getByRole("heading", { name: "Summary" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/did a thing/)).toBeInTheDocument();
    // The description itself has no author/"opened this pull request" chrome;
    // that line belongs to the timeline.
    const description = within(
      screen.getByRole("region", { name: "Description" }),
    );
    expect(description.queryByText(/opened this pull request/)).toBeNull();
    expect(description.queryByText("octocat")).toBeNull();
  });

  it("shows Approval required in the summary card when review is required and checks pass", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details: details } }],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("Approval required")).toBeInTheDocument();
    expect(screen.getByText("Review required")).toBeInTheDocument();
  });

  it("shows All checks have passed when no review is required", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },
              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("All checks have passed")).toBeInTheDocument();
    // No review required → no empty Approvals column.
    expect(
      screen.queryByRole("button", { name: "Reviews" }),
    ).not.toBeInTheDocument();
  });

  it("shows Ready to merge when there are no checks or required reviews", async () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },
              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    // Deferred until `pr_checks` has answered: an empty list before the fetch
    // resolves means "not fetched yet", not "no CI configured".
    await screen.findByText("Ready to merge");
    expect(
      screen.getByText("No required checks or reviews."),
    ).toBeInTheDocument();
  });

  it("shows Checks failed in the summary card when a check fails", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },
              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", [failCheck]]]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("Checks failed")).toBeInTheDocument();
    expect(screen.getByText(/check did not pass/)).toBeInTheDocument();
  });

  it("Add all comments to chat sends every comment", () => {
    const twoComments: PrDetails = {
      ...details,
      comments: [
        ...details.comments,
        {
          id: "https://x/2",
          author: "alice",
          body: "second",
          created_at: "2026-07-16T00:00:00Z",
          url: "https://x/2",
          review_state: "",
        },
      ],
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details: twoComments } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByText("Add all comments to chat"));
    expect(checks.addCommentsToChat).toHaveBeenCalledWith(
      wt,
      twoComments.comments,
    );
  });

  it("shows the PR status badge derived from prInfoByWtId, preferring draft over open", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 1,

                url: "https://x/pr/1",

                state: "open",

                is_draft: true,
                version: null,
                review_decision: "",
              },

              details: details,
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(document.querySelector(".pr-status-badge.draft")).toHaveTextContent(
      "draft",
    );
  });

  it("shows the PR number next to the title", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 42,

                url: "https://x/pr/42",

                state: "open",

                is_draft: false,
                version: null,
                review_decision: "",
              },

              details: details,
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("#42")).toBeInTheDocument();
  });

  it("shows the PR number from the poll's pr_state before a live fetch has run", () => {
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 42,
            url: "https://x/pr/42",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
      />,
    );
    expect(screen.getByText("#42")).toBeInTheDocument();
  });

  it("doesn't claim Ready to merge before the checks fetch settles", () => {
    useStore.setState({
      // Details already known, review policy satisfied — the only thing
      // missing is this render's own `pr_checks` result.
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 1,

                url: "https://x/pr/1",

                state: "open",

                is_draft: false,
                version: null,
                review_decision: "",
              },

              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    // Details are in, but this render's `pr_checks` hasn't resolved: the
    // verdict is a placeholder (a skeleton), never a claim of "Ready".
    expect(screen.queryByText("Ready to merge")).not.toBeInTheDocument();
    expect(screen.queryByText("Loading checks…")).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument();
  });

  it("re-offers to fetch details that belong to a previously open PR", async () => {
    // The branch closed PR #7 and opened #9. A record can't pair #7's details
    // with #9's status any more — one `gh pr view` produces both halves — so
    // this fixture is only reachable by building it by hand. `resolvePr`
    // still refuses to render it, which is what keeps a hand-built record (or
    // a future second read) from showing one PR's title beside another's.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: PR_INFO,

              details: { ...details, number: 6, title: "old title for PR 6" },
            },
          },
        ],
      ]),
    });
    let settle!: (r: PrSyncResult) => void;
    vi.mocked(pr.syncPr).mockReturnValue(
      new Promise<PrSyncResult>((resolve) => {
        settle = resolve;
      }),
    );
    const { unmount } = render(<PrPane wt={wt} />);
    expect(screen.queryByText("old title for PR 6")).not.toBeInTheDocument();
    // The pane is asking GitHub again, which is the whole point: the record
    // names this PR with its mark, so `prDetailsMissing` says nothing is
    // owed, but `resolvePr` withholds halves that name different PRs, and
    // the refresh in flight is what will replace them. The title slot is a
    // placeholder until then — never the withheld title, and not "Loading…".
    const header = screen.getByRole("heading", { level: 2 });
    expect(header.textContent).not.toContain("Loading…");
    expect(header.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(pr.syncPr).toHaveBeenCalledWith(wt, { force: false });
    settle({ info: PR_INFO, details: true, stored: true, wantDetails: true });
    unmount();
  });

  it("takes a failing verdict from the poll's pr_checks while the live fetch is pending", () => {
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 9,
            url: "https://x/pr/9",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
          pr_checks: { total: 3, pending: 0, failed: 2 },
        }}
      />,
    );
    expect(screen.getByText("Checks failed")).toBeInTheDocument();
    // `summarize_checks` counts every check in `total`, so `total - pending -
    // failed` really did pass — one of three, not "the rest".
    expect(screen.getByText("1/3 passed")).toBeInTheDocument();
  });

  it("doesn't call a live list of pending-only runs a settled, green PR", async () => {
    // A live `pr_checks` list that only ever has in-flight runs says nothing
    // about the outcome. Without the coarse poll, the verdict must not treat
    // "0 passed, 0 failed" as green — say the checks are still running
    // instead of "All checks have passed" / "Ready to merge".
    vi.mocked(invoke).mockResolvedValue([
      { name: "build", workflow: "ci", bucket: "pending", url: "u1" },
    ]);
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },
              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    await screen.findByText("Checks in progress");
    expect(
      screen.queryByText("All checks have passed"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Ready to merge")).not.toBeInTheDocument();
    expect(screen.queryByText("No checks")).not.toBeInTheDocument();
  });

  it("doesn't keep a stale polled verdict once the live checks have settled", () => {
    // Live list all-pass, so `usePrChecksPolling` stopped polling — but the
    // coarse poll's cached summary still says 2 pending. The header must not
    // contradict the Checks column with a "still running" chip forever.
    useStore.setState({
      checksByWtId: new Map([
        [
          "corral/hulling",
          [
            { name: "build", workflow: "ci", bucket: "pass", url: "u1" },
            { name: "test", workflow: "ci", bucket: "pass", url: "u2" },
            { name: "lint", workflow: "ci", bucket: "pass", url: "u3" },
          ] as CheckRun[],
        ],
      ]),
    });
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 9,
            url: "https://x/pr/9",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
          pr_checks: { total: 3, pending: 2, failed: 0 },
        }}
      />,
    );
    expect(screen.getByText("All checks have passed")).toBeInTheDocument();
    expect(screen.getByText("3/3 passed")).toBeInTheDocument();
    expect(screen.queryByText("Checks running")).not.toBeInTheDocument();
  });

  it("doesn't say Checks failed beside a merged PR", () => {
    useStore.setState({
      checksByWtId: new Map([
        [
          "corral/hulling",
          [
            { name: "build", workflow: "ci", bucket: "fail", url: "u1" },
          ] as CheckRun[],
        ],
      ]),
    });
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 3,
            url: "https://x/pr/3",
            state: "merged",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
      />,
    );
    // The badge and the outcome card's headline both say Merged; the verdict
    // arm that would say "Checks failed" never runs.
    expect(document.querySelectorAll(".pr-status-badge.merged")).toHaveLength(
      1,
    );
    expect(screen.getAllByText("Merged")).toHaveLength(2);
    expect(screen.queryByText("Checks failed")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Checks" })).toBeNull();
  });

  it("says Merged, not Open pull request, once a merged PR is known", () => {
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 3,
            url: "https://x/pr/3",
            state: "merged",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
      />,
    );
    // The badge and the outcome card's headline both say Merged.
    expect(document.querySelectorAll(".pr-status-badge.merged")).toHaveLength(
      1,
    );
    expect(screen.getAllByText("Merged")).toHaveLength(2);
    expect(screen.queryByText("Open pull request")).not.toBeInTheDocument();
  });

  it("shows a Ready for review button for a draft PR, and calls markPrReady", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 1,

                url: "https://x/pr/1",

                state: "open",

                is_draft: true,
                version: null,
                review_decision: "",
              },

              details: details,
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByText("Ready for review"));
    expect(checks.markPrReady).toHaveBeenCalledWith(wt);
  });

  it("doesn't show a Ready for review button for a non-draft PR", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 1,

                url: "https://x/pr/1",

                state: "open",

                is_draft: false,
                version: null,
                review_decision: "",
              },

              details: details,
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.queryByText("Ready for review")).not.toBeInTheDocument();
  });

  it("shows the PR status badge as Merged when the PR has merged", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: {
                number: 1,

                url: "https://x/pr/1",

                state: "merged",

                is_draft: false,
                version: null,
                review_decision: "",
              },

              details: details,
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    // The badge and the outcome card's headline both say Merged.
    expect(document.querySelectorAll(".pr-status-badge.merged")).toHaveLength(
      1,
    );
    expect(screen.getAllByText("Merged")).toHaveLength(2);
  });

  it("manual refresh re-fetches checks and forces the PR", async () => {
    render(<PrPane wt={wt} />);
    // Let the mount-time refresh() settle (mocked fetches resolve to
    // `true`) so the refresh button isn't disabled when we click it.
    await vi.waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Refresh" }),
      ).not.toBeDisabled(),
    );
    vi.mocked(checks.fetchPrChecks).mockClear();
    vi.mocked(pr.syncPr).mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(checks.fetchPrChecks).toHaveBeenCalledWith(wt);
    expect(pr.syncPr).toHaveBeenCalledWith(wt, { force: true });
  });

  it("shows a spinner and disables the refresh button while a manual refresh is in flight, then reverts", async () => {
    let resolveDetails!: (result: PrSyncResult) => void;
    let resolveChecksFn!: (ok: boolean) => void;
    vi.mocked(pr.syncPr).mockReturnValue(
      new Promise<PrSyncResult>((resolve) => {
        resolveDetails = resolve;
      }),
    );
    vi.mocked(checks.fetchPrChecks).mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveChecksFn = resolve;
      }),
    );
    render(<PrPane wt={wt} />);

    // Mount-time refresh() call is in flight — button already shows the
    // spinner and is disabled.
    const refreshButton = screen.getByRole("button", { name: "Refresh" });
    expect(refreshButton).toBeDisabled();
    expect(
      refreshButton.querySelector("svg.lucide-refresh-cw"),
    ).not.toBeInTheDocument();
    expect(refreshButton.querySelector("svg")).toBeInTheDocument();

    resolveDetails({
      info: PR_INFO,
      details: true,
      stored: true,
      wantDetails: true,
    });
    resolveChecksFn(true);
    await vi.waitFor(() => expect(refreshButton).not.toBeDisabled());
    expect(
      refreshButton.querySelector("svg.lucide-refresh-cw"),
    ).toBeInTheDocument();
  });

  it("doesn't let a superseded refresh's failure overwrite the latest one's success", async () => {
    // Two refreshes for the same worktree: an activation, then a quick
    // deactivate/reactivate (or a Refresh press). The second answers first
    // with a good result; the first then settles as a failure. The pane's
    // current state is the newest refresh's, so the old failure must not
    // re-raise the banner over it.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    let settleSlow!: (r: PrSyncResult) => void;
    let settleNew!: (r: PrSyncResult) => void;
    vi.mocked(pr.syncPr)
      .mockImplementationOnce(
        () =>
          new Promise<PrSyncResult>((resolve) => {
            settleSlow = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<PrSyncResult>((resolve) => {
            settleNew = resolve;
          }),
      );
    const { rerender } = render(<PrPane wt={wt} />);
    expect(pr.syncPr).toHaveBeenCalledTimes(1);
    // Re-activation supersedes the still-in-flight mount fetch (the Refresh
    // button is disabled while that one runs).
    rerender(<PrPane wt={wt} active={false} />);
    rerender(<PrPane wt={wt} active={true} />);
    expect(pr.syncPr).toHaveBeenCalledTimes(2);

    // The newer refresh answers first, with a fully loaded PR…
    await act(async () => {
      settleNew({
        info: PR_INFO,
        details: true,
        stored: true,
        wantDetails: true,
      });
    });
    expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
    // …then the superseded one settles as a failure. It must not describe
    // the pane's current state.
    await act(async () => {
      settleSlow({
        info: undefined,
        details: false,
        stored: false,
        wantDetails: true,
      });
    });
    expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
  });

  it("stays quiet when a confirmed 'no PR' couldn't be re-confirmed", async () => {
    // Nothing is rendered for a confirmed "no PR", so there is nothing on
    // screen that could be stale. This is also the routine path for a remote
    // branch with no PR yet (`syncPr` writes `info: null` on every successful
    // status), so a failed re-check here is not worth an error tone — the
    // worktree's own next selection/session event re-reads it.
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: null }]]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: undefined,
      details: false,
      stored: false,
      wantDetails: true,
    });
    render(<PrPane wt={wt} />);
    await vi.waitFor(() => expect(pr.syncPr).toHaveBeenCalled());
    expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
  });

  it("shows an inline error banner when a refresh fails for a worktree with a known PR", async () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              number: 1,

              url: "https://x/pr/1",

              state: "open",

              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: undefined,
      details: false,
      stored: false,
      wantDetails: true,
    });
    render(<PrPane wt={wt} />);
    expect(await screen.findByText(/Couldn't refresh/)).toBeInTheDocument();
  });

  it("shows what the failed read said beside the generic refresh error", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: undefined,
      details: false,
      stored: false,
      wantDetails: true,
      error:
        'gh failed: `gh pr view`: Post "https://api.github.com/graphql": TLS handshake timeout',
    });
    render(<PrPane wt={wt} />);
    expect(await screen.findByText(/Couldn't refresh/)).toBeInTheDocument();
    // The banner and the description caption both name the reason.
    expect(
      screen.getAllByText(/TLS handshake timeout/, { exact: false }).length,
    ).toBeGreaterThan(0);
  });

  it("retries a failed refresh automatically and clears the banner once it recovers", async () => {
    // A transient failure (a network hiccup while several worktrees refresh
    // at once) used to stay until a manual Refresh. The pane now retries on a
    // short backoff and clears the error on its own.
    vi.useFakeTimers();
    try {
      useStore.setState({
        prByWtId: new Map([
          ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
        ]),
      });
      vi.mocked(pr.syncPr)
        .mockResolvedValueOnce({
          info: undefined,
          details: false,
          stored: false,
          wantDetails: true,
          error: "TLS handshake timeout",
        })
        .mockImplementationOnce(() => {
          // The real `syncPr` stores its answer; mirror that here.
          useStore.setState((s) => {
            const prByWtId = new Map(s.prByWtId);
            prByWtId.set("corral/hulling", {
              read: { info: PR_INFO, details },
            });
            return { prByWtId };
          });
          return Promise.resolve({
            info: PR_INFO,
            details: true,
            stored: true,
            wantDetails: true,
          });
        });
      render(<PrPane wt={wt} />);
      await act(async () => {});
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText(/Couldn't refresh/)).toBeInTheDocument();
      expect(pr.syncPr).toHaveBeenCalledTimes(1);

      // First retry fires after 2s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(pr.syncPr).toHaveBeenCalledTimes(2);
      // The sync resolves and the refresh records its success; both settle
      // as microtasks, so wait for them to land before reading the DOM.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
      expect(screen.getByText("Add feature")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops auto-retrying after a few failed attempts", async () => {
    vi.useFakeTimers();
    try {
      useStore.setState({
        prByWtId: new Map([
          ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
        ]),
      });
      const failed = {
        info: undefined,
        details: false,
        stored: false,
        wantDetails: true,
        error: "gh not authed",
      };
      vi.mocked(pr.syncPr).mockResolvedValue(failed);
      render(<PrPane wt={wt} />);
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
      }
      // The initial refresh plus MAX_AUTO_RETRIES (4) attempts, then silence.
      expect(pr.syncPr).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays quiet and doesn't retry a failed checks fetch when no PR is on screen", async () => {
    // A worktree with no PR yet: nothing is rendered that could be stale, so a
    // failed `pr_checks` must not show the banner or start retrying.
    vi.useFakeTimers();
    try {
      vi.mocked(pr.syncPr).mockResolvedValue({
        info: undefined,
        details: false,
        stored: false,
        wantDetails: true,
        error: "gh not authed",
      });
      vi.mocked(checks.fetchPrChecks).mockResolvedValue(false);
      render(<PrPane wt={wt} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
      }
      expect(pr.syncPr).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't auto-retry details while the polling hook has parked the retry", async () => {
    // `usePrChecksPolling` parks a failed details retry for several ticks and
    // retries on its own; the pane's auto-retry must not bypass that backoff.
    vi.useFakeTimers();
    try {
      useStore.setState({
        prByWtId: new Map([
          ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
        ]),
        // The park key for PR #7 `open:ready`.
        prDetailsParked: new Set(["corral/hulling\u00007:open:ready"]),
      });
      vi.mocked(pr.syncPr).mockResolvedValue({
        info: undefined,
        details: false,
        stored: false,
        wantDetails: true,
        error: "gh not authed",
      });
      render(<PrPane wt={wt} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(pr.syncPr).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
      }
      expect(pr.syncPr).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still retries a failed checks fetch while the details retry is parked — checks only", async () => {
    // A parked details retry must not suppress the checks half's auto-retry:
    // with both halves failed, the retry asks only for the checks, leaving
    // the hook's details backoff alone.
    vi.useFakeTimers();
    try {
      useStore.setState({
        prByWtId: new Map([
          ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
        ]),
        prDetailsParked: new Set(["corral/hulling\u00007:open:ready"]),
        checksErrors: new Map([["corral/hulling", "rate limit"]]),
      });
      vi.mocked(pr.syncPr).mockResolvedValue({
        info: undefined,
        details: false,
        stored: false,
        wantDetails: true,
        error: "gh not authed",
      });
      vi.mocked(checks.fetchPrChecks).mockResolvedValue(false);
      render(<PrPane wt={wt} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(pr.syncPr).toHaveBeenCalledTimes(1);
      expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
      // Both failures' reasons are on the banner before the retry.
      expect(screen.getAllByText(/rate limit/).length).toBeGreaterThan(0);

      // The 2s retry runs the checks half again (and only that — the parked
      // details read isn't re-issued).
      vi.mocked(checks.fetchPrChecks)
        .mockClear()
        .mockImplementationOnce(() => {
          // The real `fetchPrChecks` clears the recorded error on success.
          useStore.setState({ checksErrors: new Map() });
          return Promise.resolve(true);
        });
      vi.mocked(pr.syncPr).mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
      expect(pr.syncPr).not.toHaveBeenCalled();
      // The checks recovered, so their reason leaves the banner (the details
      // failure's reason stays).
      expect(screen.queryByText(/rate limit/)).not.toBeInTheDocument();
      expect(screen.getAllByText(/gh not authed/).length).toBeGreaterThan(0);
      // The checks succeeded, so once the checks half is clean nothing more
      // is retried while the details stay parked.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
      expect(pr.syncPr).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the details failure through a checks-only retry that overlaps a park clear", async () => {
    // The park clearing while a checks-only retry is in flight (the hook
    // starting its own retry, or giving up) must not let that retry wipe the
    // details-failure state: it never actually re-read the details.
    vi.useFakeTimers();
    try {
      useStore.setState({
        prByWtId: new Map([
          ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
        ]),
        prDetailsParked: new Set(["corral/hulling\u00007:open:ready"]),
      });
      vi.mocked(pr.syncPr).mockResolvedValue({
        info: undefined,
        details: false,
        stored: false,
        wantDetails: true,
        error: "gh not authed",
      });
      vi.mocked(checks.fetchPrChecks).mockResolvedValue(false);
      render(<PrPane wt={wt} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(pr.syncPr).toHaveBeenCalledTimes(1);
      expect(screen.getAllByText(/gh not authed/).length).toBeGreaterThan(0);

      // The 2s retry starts a checks-only fetch that stays in flight.
      let settleChecks!: (ok: boolean) => void;
      vi.mocked(checks.fetchPrChecks)
        .mockClear()
        .mockReturnValueOnce(
          new Promise<boolean>((resolve) => {
            settleChecks = resolve;
          }),
        );
      vi.mocked(pr.syncPr).mockClear();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(checks.fetchPrChecks).toHaveBeenCalledTimes(1);
      expect(pr.syncPr).not.toHaveBeenCalled();

      // The park clears while the checks fetch is still in flight, then the
      // checks succeed.
      await act(async () => {
        useStore.setState({ prDetailsParked: new Set() });
      });
      await act(async () => {
        settleChecks(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      // The details failure and its reason are still shown.
      expect(screen.getAllByText(/gh not authed/).length).toBeGreaterThan(0);
      expect(screen.getByText(/Couldn't refresh/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't reset the retry budget when the details park toggles", async () => {
    // The park landing or clearing between retries must not re-arm the timer
    // with a fresh attempt budget (which would let toggling the park exceed
    // MAX_AUTO_RETRIES).
    vi.useFakeTimers();
    try {
      useStore.setState({
        prByWtId: new Map([
          ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
        ]),
      });
      vi.mocked(pr.syncPr).mockResolvedValue({
        info: undefined,
        details: false,
        stored: false,
        wantDetails: true,
        error: "gh not authed",
      });
      render(<PrPane wt={wt} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(pr.syncPr).toHaveBeenCalledTimes(1);
      // Wait for the first retry (2s) to fire; the failure is recorded.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(pr.syncPr).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // Toggle the park on and off while the second retry (4s) is pending.
      await act(async () => {
        useStore.setState({
          prDetailsParked: new Set(["corral/hulling\u00007:open:ready"]),
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      await act(async () => {
        useStore.setState({ prDetailsParked: new Set() });
      });
      // The pending timer must survive the toggle: 3s more completes the
      // original 4s delay and fires the retry (a re-armed timer would not).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(pr.syncPr).toHaveBeenCalledTimes(3);
      // Running well past the remaining attempts must still stop at
      // 1 initial + MAX_AUTO_RETRIES (4) retries.
      for (let i = 0; i < 10; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
      }
      expect(pr.syncPr).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows an inline error banner when a refresh's details fetch fails for a known PR", async () => {
    // `pr_status` answered (the PR is real), but this refresh ended without
    // usable details — the one state that would otherwise read as "still
    // loading" forever.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: PR_INFO,
      details: false,
      stored: true,
      wantDetails: true,
    });
    render(<PrPane wt={wt} />);
    expect(await screen.findByText(/Couldn't refresh/)).toBeInTheDocument();
    expect(
      screen.getAllByText(/Couldn't load the description/).length,
    ).toBeGreaterThan(0);
  });

  it("shows a joined status-only refresh as waiting, not failed, until the poll gives up", async () => {
    // The loading state is a set of placeholders (not a "Loading…" caption),
    // so the way to tell it from the failure state is that no failure caption
    // or error banner is up while the fetch is still outstanding.
    // `syncPr(wt, { force: false })` joins an identical sync already in
    // flight, which on first activation is often the status-only read
    // `selectWorktree` just started. That answer has no details to show and
    // nothing failed — the polling hook fetches them a tick later — so while
    // that retry is still outstanding the pane must say "still loading", not
    // "check your connection". (The follow-on case, the poll failing and
    // parking, is the test below.)
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
      prDetailsParked: new Set(),
    });
    let settle!: (r: PrSyncResult) => void;
    vi.mocked(pr.syncPr).mockReturnValue(
      new Promise<PrSyncResult>((resolve) => {
        settle = resolve;
      }),
    );
    const { unmount } = render(<PrPane wt={wt} />);
    // The pane's own refresh is the writer here; its answer is the
    // status-only one that a `selectWorktree` read would have produced.
    expect(
      screen.queryByText(/Loading the description and comments/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    settle({ info: PR_INFO, details: false, stored: true, wantDetails: false });
    unmount();
  });

  it("stops saying Loading once the poll has parked its details retry", async () => {
    // The pane's own refresh is not the only fetcher: `usePrChecksPolling`
    // retries the details, and when that read fails it parks the retry for
    // `FAILED_DETAILS_BACKOFF_TICKS` without touching `LastSync`. The hook
    // publishes the park as `prDetailsParked` (keyed by the PR's version);
    // with nothing running for this version, "Loading…" would be a promise no
    // one is keeping for the whole window — the infinite spinner this branch
    // exists to kill.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
      prDetailsParked: new Set(["corral/hulling\u00007:open:ready"]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: PR_INFO,
      details: false,
      stored: true,
      wantDetails: false,
    });
    render(<PrPane wt={wt} />);
    // The header caption and the description's own line both live in the
    // failure state now, so more than one node carries it.
    expect(
      (await screen.findAllByText(/Couldn't load the description and comments/))
        .length,
    ).toBeGreaterThan(0);
    expect(
      screen.queryByText(/Loading the description and comments/),
    ).not.toBeInTheDocument();
    // The Comments column follows the same rule, so the two agree.
    expect(
      screen.getByRole("button", { name: "Comments" }).textContent,
    ).toContain("Couldn't load");
  });

  it("keeps showing placeholders while a writer holds the record, even with a park on it", () => {
    // A pane refresh, a manual Refresh or a post-mutation re-read runs while
    // an older park may still name this version. The writer is the newest fact,
    // so the pane must keep waiting (placeholders up) rather than flash
    // "Couldn't load" over a fetch that is in flight.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
      prDetailsParked: new Set(["corral/hulling\u00007:open:ready"]),
      prDetailsRefreshing: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    expect(
      screen.queryByText(/Loading the description and comments/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument();
  });

  it("clears the error banner once a later refresh succeeds", async () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: statusOnlyRead({
              number: 1,

              url: "https://x/pr/1",

              state: "open",

              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: undefined,
      details: false,
      stored: false,
      wantDetails: true,
    });
    render(<PrPane wt={wt} />);
    await screen.findByText(/Couldn't refresh/);

    // A successful sync *stores* its answer (that's what `syncPr` does; this
    // test stubs it, so the write is spelled out). The banner describes the
    // refresh, the body and comment list describe the record — each fails
    // for its own reason, so each needs its own reason to stop.
    syncStores(PR_INFO, details);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });

    await vi.waitFor(() =>
      expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Add feature")).toBeInTheDocument();
    expect(screen.queryAllByText(/Couldn't load the description/)).toHaveLength(
      0,
    );
  });

  it("clears a failed details caption once a later refresh succeeds", async () => {
    // The status answers, but the details fetch failed: the header keeps the
    // number/status it knows and captions the body instead of saying
    // "Loading…" forever.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: PR_INFO,
      details: false,
      stored: true,
      wantDetails: true,
    });
    render(<PrPane wt={wt} />);
    await vi.waitFor(() =>
      expect(
        screen.queryAllByText(/Couldn't load the description/).length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getByRole("heading", { level: 2 }).textContent).toContain(
      "#7",
    );
    expect(screen.getByRole("heading", { level: 2 }).textContent).not.toContain(
      "Loading…",
    );

    syncStores(PR_INFO, details);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await vi.waitFor(() =>
      expect(
        screen.queryAllByText(/Couldn't load the description/),
      ).toHaveLength(0),
    );
    expect(screen.getByText("Add feature")).toBeInTheDocument();
  });

  it("clears a failed refresh as soon as the tab is re-activated", async () => {
    // The failure belongs to the activation that ran it. Re-entering the tab
    // starts a fresh `refresh({ force: false })`, and until that answers
    // nothing is known about *this* activation — so the previous failure must
    // not still be on screen claiming to describe it.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: PR_INFO,
      details: false,
      stored: true,
      wantDetails: true,
    });
    const { rerender } = render(<PrPane wt={wt} />);
    await screen.findByText(/Couldn't refresh/);

    // The re-activation's own fetch is still in flight.
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    rerender(<PrPane wt={wt} active={false} />);
    rerender(<PrPane wt={wt} active={true} />);
    expect(screen.queryByText(/Couldn't refresh/)).toBeNull();
    expect(pr.syncPr).toHaveBeenLastCalledWith(wt, { force: false });
  });

  it("doesn't call a live list of in-flight runs green when the poll saw the previous push pass", () => {
    // The coarse poll last ran on the previous commit and saw everything pass;
    // the push since then has one new run in flight (a green check "re-runs"
    // as pending, so a live list can also be pending-*only* with the old
    // passes dropped from it). The banner must not contradict the Checks
    // column, which this list is the source for: "All checks have passed"
    // over an in-flight run.
    useStore.setState({
      checksByWtId: new Map([
        [
          "corral/hulling",
          [{ name: "build", workflow: "ci", bucket: "pending", url: "u1" }],
        ],
      ]),
      fetchedChecksIds: new Set(["corral/hulling"]),
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },
              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
    });
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 9,
            url: "https://x/pr/9",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
          pr_checks: { total: 2, pending: 0, failed: 0 },
        }}
      />,
    );
    expect(screen.getByText("Checks in progress")).toBeInTheDocument();
    expect(
      screen.queryByText("All checks have passed"),
    ).not.toBeInTheDocument();
    // The column counts the poll's settled pass alongside the live run —
    // the pass didn't disappear because its check re-ran.
    expect(screen.getByText("1/2 passed")).toBeInTheDocument();
  });

  it("still takes a failure the poll knows about while the live list is all pending", () => {
    // Same shape, but the coarse poll saw a failed run from this push: the
    // failure must not disappear behind the in-flight live list.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },
              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
      checksByWtId: new Map([
        [
          "corral/hulling",
          [{ name: "build", workflow: "ci", bucket: "pending", url: "u1" }],
        ],
      ]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 9,
            url: "https://x/pr/9",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
          pr_checks: { total: 2, pending: 0, failed: 1 },
        }}
      />,
    );
    // The banner names it; the header chip keeps reporting the live run that
    // is still going, since the column now counts the full polled set.
    expect(screen.getByText(/check did not pass/)).toBeInTheDocument();
  });

  it("never shows the error banner before any PR has been pushed, even if the fetch fails", async () => {
    // Regression test: opening/mounting the PR pane for a worktree that has
    // no PR yet always fails its fetch (there's nothing to fetch) — that's
    // normal, not a real error, and shouldn't alarm the user.
    vi.mocked(pr.syncPr).mockResolvedValue({
      info: undefined,
      details: false,
      stored: false,
      wantDetails: true,
    });
    vi.mocked(checks.fetchPrChecks).mockResolvedValue(false);
    render(<PrPane wt={wt} />);
    await vi.waitFor(() => expect(pr.syncPr).toHaveBeenCalled());
    expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
  });
});

describe("PrPane loading vs failed vs none", () => {
  const heading = () => screen.getByRole("heading", { level: 2 });

  it("shows a neutral header, not Loading…, for a confirmed 'no PR'", async () => {
    // A live record with `info: null` is "asked, and there is no PR". The tab
    // isn't offered in that state (`worktreeTabIds`), but one can be open
    // because the PR just disappeared.
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: null }]]),
    });
    vi.mocked(pr.syncPr).mockResolvedValue({
      info: null,
      details: false,
      stored: true,
      wantDetails: true,
    });
    render(<PrPane wt={wt} />);
    await vi.waitFor(() => expect(pr.syncPr).toHaveBeenCalled());
    expect(heading().textContent).toBe("Pull request");
    // No "Loading…" anywhere in the header — the PR number, status badge and
    // title live there. (The verdict card's Checks column has its own
    // "Loading…" while `pr_checks` is in flight, so the assertion is scoped.)
    const header = heading().closest("header");
    expect(header?.textContent).not.toContain("Loading…");
    // And no claim about a description or comments either — there is no PR to
    // describe, so the sections say nothing rather than "Loading…".
    expect(
      screen.queryByText(/Loading the description and comments/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Loading comments/)).not.toBeInTheDocument();
    expect(screen.queryByText(/No comments yet/)).not.toBeInTheDocument();
  });

  it("keeps the Checks column while the first fetch is still in flight", () => {
    // Before `gh pr checks` answers there is no count to show, so the column
    // sits on a placeholder value — the signal that this is "not fetched yet"
    // rather than "no CI configured". Dropping the column until the fetch
    // lands made it pop in on first open.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: PR_INFO,
              details,
            },
          },
        ],
      ]),
    });
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    render(<PrPane wt={wt} />);
    const checksColumn = screen.getByRole("button", { name: "Checks" });
    expect(checksColumn).toBeInTheDocument();
    // A placeholder value, not "Loading checks…": the verdict card's own
    // skeleton (no verdict text yet) is what says the fetch is still out.
    expect(checksColumn.textContent).toBe("Checks");
    expect(checksColumn.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByText("Loading checks…")).not.toBeInTheDocument();
    // With nothing to expand yet, the column isn't a toggle.
    expect(checksColumn).toBeDisabled();
  });

  it("says nothing about CI from a Checks list no fetch has answered for", () => {
    // A live PR whose `pr_checks` fetch is still in flight: the column exists
    // (so it can't pop in later) with a placeholder value, and nothing claims
    // the repo has no CI.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
    });
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    render(<PrPane wt={wt} />);
    expect(screen.getByRole("button", { name: "Checks" })).toBeDisabled();
    expect(
      screen.queryByText("No checks reported yet."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Loading checks…")).not.toBeInTheDocument();
  });

  it("doesn't offer to expand the Checks column before its fetch settles", () => {
    // The column's value is a placeholder while the fetch is out, so it can't
    // be expanded: there is nothing to list yet.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
    });
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    render(<PrPane wt={wt} />);
    expect(screen.getByRole("button", { name: "Checks" })).toBeDisabled();
    expect(screen.queryByRole("region", { name: "Check runs" })).toBeNull();
  });

  it("says No checks reported yet only once the fetch has settled empty", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
      checksByWtId: new Map([["corral/hulling", []]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Checks" }));
    expect(screen.getByText("No checks reported yet.")).toBeInTheDocument();
  });

  it("lays out only the columns it actually draws", () => {
    // No CI on this repo, but a known count of comments: the grid must not
    // reserve a third for the (absent) Checks column.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: { ...PR_INFO, review_decision: "" },
              details: { ...details, review_decision: "", reviews: [] },
            },
          },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", []]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    const comments = screen.getByRole("button", { name: "Comments" });
    const grid = comments.parentElement;
    expect(grid?.className).toContain("sm:grid-cols-2");
    expect(grid?.className).not.toContain("sm:grid-cols-3");
  });

  it("keeps the Comments count when the details are a retained earlier answer", async () => {
    // The mark belongs to an *earlier version* of this PR (a draft), so the
    // details on record are current but the version is not: `syncPr` still
    // owes a fetch, yet the count they carry is a real answer worth showing.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: PR_INFO,

              details,

              pendingFor: "7:open:draft",
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    const commentsColumn = screen.getByRole("button", { name: "Comments" });
    expect(commentsColumn.textContent).toBe("Comments1");
    expect(screen.getByText("Add feature")).toBeInTheDocument();
  });

  it("renders a status-only record's verdict, so a push's dismissal isn't masked", async () => {
    // DEV-84 review, Finding 3: the verdict is carried on the status half
    // (`PrInfo.review_decision`), which is all a status-only sync stores.
    // `resolvePr` withholds that record's details, so reading the verdict from
    // `details` here left a dismissed pre-push approval on screen — the exact
    // symptom DEV-84 was opened for.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            // A status-only record: no title/body/reviews, and a status-only
            // verdict — GitHub re-asks for review after a push.
            read: statusOnlyRead({
              ...PR_INFO,
              review_decision: "REVIEW_REQUIRED",
            }),
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    // The verdict is rendered, and it's the status's, not a blank from the
    // empty details placeholder. A `REVIEW_REQUIRED` verdict is an honest
    // answer before the details land, so the banner isn't a skeleton.
    expect(screen.getByText("Approval required")).toBeInTheDocument();
    expect(screen.queryByText("Ready to merge")).not.toBeInTheDocument();
  });

  it("shows a placeholder comment count, not 0 comments, before details land", async () => {
    // A status that arrives with no details: the record knows the PR exists
    // (`info` set, `details: null`) and the refresh is still in flight — the
    // latter is the store's writer flag, which the pane can only see once its
    // refresh effect has run.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    let settle!: (r: PrSyncResult) => void;
    vi.mocked(pr.syncPr).mockReturnValue(
      new Promise<PrSyncResult>((resolve) => {
        settle = resolve;
      }),
    );
    const { unmount } = render(<PrPane wt={wt} />);
    await act(async () => {});

    const commentsColumn = screen.getByRole("button", { name: "Comments" });
    expect(commentsColumn.textContent).toBe("Comments");
    expect(commentsColumn.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(commentsColumn.textContent).not.toContain("0 comments");
    expect(screen.queryByText("No comments yet.")).not.toBeInTheDocument();
    expect(screen.queryByText("0 comments")).not.toBeInTheDocument();

    settle({ info: PR_INFO, details: true, stored: true, wantDetails: true });
    // Unmounted before the in-flight refresh can record its outcome: leaving
    // it to land is React state on a component that's already gone.
    unmount();
  });

  it("reserves all three verdict columns while the details load, so the grid doesn't reflow", () => {
    // The PR's status is known from the coarse poll, its details and checks
    // are still out: Checks, Reviews and Comments each get a column with a
    // placeholder value, so the grid is already three columns wide when the
    // real numbers arrive.
    useStore.setState({ prByWtId: new Map() });
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 9,
            url: "https://x/pr/9",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
      />,
    );
    const checks = screen.getByRole("button", { name: "Checks" });
    const reviews = screen.getByRole("button", { name: "Reviews" });
    const comments = screen.getByRole("button", { name: "Comments" });
    for (const column of [checks, reviews]) {
      expect(column).toBeDisabled();
      expect(column.querySelector('[aria-hidden="true"]')).not.toBeNull();
    }
    // Comments has its placeholder count, and stays a link down to the
    // timeline (which is itself a skeleton at this point).
    expect(comments.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(comments).not.toBeDisabled();
    const grid = comments.parentElement;
    expect(grid?.className).toContain("sm:grid-cols-3");
    // No "Loading…" text anywhere: the placeholders are the loading signal.
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("keeps the verdict a skeleton until something has answered it", () => {
    // A poll-known PR with no live record yet: the coarse poll hasn't reported
    // any checks, and the review decision is the status's (empty here), so
    // there is no honest verdict to state. The verdict card's icon and two
    // lines are placeholders until the live fetch lands.
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    render(
      <PrPane
        wt={{
          ...wt,
          pr_state: {
            number: 9,
            url: "https://x/pr/9",
            state: "open",
            is_draft: false,
            version: null,
            review_decision: "",
          },
        }}
      />,
    );
    expect(screen.queryByText("Approval required")).not.toBeInTheDocument();
    expect(screen.queryByText("Ready to merge")).not.toBeInTheDocument();
    expect(screen.queryByText("Open pull request")).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument();
  });

  it("replaces the description and timeline with placeholders while the details load", () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    render(<PrPane wt={wt} />);
    expect(
      screen.queryByText(/Loading the description/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Loading the description and comments/),
    ).not.toBeInTheDocument();
    // The verdict card, the description card and the timeline each carry
    // placeholder lines (the card by `aria-busy`, and skeleton bars inside the
    // description and timeline sections).
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument();
    const timeline = screen.getByRole("region", { name: "Timeline" });
    expect(
      timeline.querySelectorAll('[aria-hidden="true"]').length,
    ).toBeGreaterThan(0);
    // No "No activity yet." — nothing is known about the timeline yet.
    expect(screen.queryByText("No activity yet.")).not.toBeInTheDocument();
  });

  it("states the fallback verdict, not a forever skeleton, once the details fetch failed", async () => {
    // A poll-known PR whose details fetch has failed: the checks are unknown
    // and the status-only record carries no review verdict either, but
    // `detailsState` says nothing more is coming (the poll parked its retry).
    // The banner must state how to recover instead of sitting on a skeleton.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          { read: statusOnlyRead({ ...PR_INFO, review_decision: "" }) },
        ],
      ]),
      prDetailsParked: new Set(["corral/hulling\u00007:open:ready"]),
    });
    vi.mocked(pr.syncPr).mockResolvedValueOnce({
      info: PR_INFO,
      details: false,
      stored: true,
      wantDetails: false,
    });
    render(<PrPane wt={wt} />);
    expect(
      await screen.findByText(
        /Check runs are up to date; the title, description and review status couldn't be loaded/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Open pull request")).toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("doesn't keep a worktree's open check list across a switch", () => {
    // `checksOpen` is component-local and PrPane stays mounted across a
    // worktree switch. The list was open on the first worktree; switching to
    // one whose checks haven't been fetched must not show an open list (and
    // certainly not the old worktree's rows) under the disabled column.
    const other: Worktree = {
      ...wt,
      feature: "threshing",
      slug: "threshing",
      branch: "feat/threshing",
      path: "/path-2",
      // Poll-known open PR, so the Checks column is drawn while its own
      // fetch hasn't answered.
      pr_state: PR_INFO,
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck, failCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    vi.mocked(pr.syncPr).mockReturnValue(new Promise<PrSyncResult>(() => {}));
    const { rerender } = render(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: "Checks" }));
    expect(
      screen.getByRole("region", { name: "Check runs" }),
    ).toBeInTheDocument();
    expect(screen.getByText("build")).toBeInTheDocument();

    rerender(<PrPane wt={other} />);
    expect(screen.getByRole("button", { name: "Checks" })).toBeDisabled();
    expect(screen.queryByRole("region", { name: "Check runs" })).toBeNull();
    expect(screen.queryByText("build")).not.toBeInTheDocument();
  });

  it("puts the loading placeholders away once the details and checks land", async () => {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: statusOnlyRead(PR_INFO) }],
      ]),
    });
    syncStores(PR_INFO, details);
    render(<PrPane wt={wt} />);
    await vi.waitFor(() =>
      expect(screen.getByText("Add feature")).toBeInTheDocument(),
    );
    // Real values in the columns now, and no placeholder anywhere.
    expect(screen.getByRole("button", { name: "Comments" }).textContent).toBe(
      "Comments1",
    );
    expect(screen.getByRole("button", { name: "Reviews" })).not.toBeDisabled();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("draws no verdict columns for a merged PR — its outcome card replaces them", async () => {
    // A merged PR's Checks/Reviews/Comments verdict columns describe what is
    // still actionable; the pane shows its read-only history instead, with
    // the outcome up top and the timeline collapsed behind a count.
    const mergedInfo = { ...PR_INFO, state: "merged" as const };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: mergedInfo, details } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    await vi.waitFor(() => expect(pr.syncPr).toHaveBeenCalled());
    expect(document.querySelector(".pr-status-badge.merged")).not.toBeNull();
    expect(
      screen.queryByRole("button", { name: "Comments" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Checks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reviews" })).toBeNull();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
  });

  it("does not blame a failed refresh for details a merged PR's card already has", async () => {
    // The merged PR's details are already on record; a refresh that answers
    // `details: false` (a joined status-only read) is not a failure.
    const mergedInfo = { ...PR_INFO, state: "merged" as const };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: mergedInfo, details } }],
      ]),
    });
    vi.mocked(pr.syncPr).mockResolvedValue({
      info: mergedInfo,
      details: false,
      stored: true,
      wantDetails: true,
    });
    render(<PrPane wt={wt} />);
    await vi.waitFor(() => expect(pr.syncPr).toHaveBeenCalled());
    expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
  });

  it("still renders stale-but-present details", () => {
    // A push since the details were read doesn't make them wrong about
    // *which* PR this is, so they render beside the current status.
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText("Add feature")).toBeInTheDocument();
    expect(screen.getByText("CI note")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Comments" }).textContent).toBe(
      "Comments1",
    );
  });
});

describe("prDetailsState", () => {
  const known = { known: true, details: null };
  /** A settled refresh whose `pr_read` answered. */
  const settled = { statusFailed: false, noDetails: false };

  it("reads a present details record as ready, however the refresh went", () => {
    expect(
      prDetailsState(
        { ...known, info: PR_INFO, details },
        { statusFailed: true, noDetails: true },
      ),
    ).toBe("ready");
  });

  it("says Loading while a live PR's details are still on their way", () => {
    expect(prDetailsState({ ...known, info: PR_INFO }, null)).toBe("fetching");
  });

  it("stops saying Loading once nothing is fetching", () => {
    // `detailsFetch` is `prDetailsFetching`'s answer: the polling hook parks a
    // failed retry without touching the pane's own `LastSync`, so the pane has
    // to consult the store — with nothing coming, "Loading…" is a promise no
    // one is keeping.
    expect(prDetailsState({ ...known, info: PR_INFO }, null, "failed")).toBe(
      "failed",
    );
    expect(prDetailsState({ ...known, info: PR_INFO }, null, "idle")).toBe(
      "failed",
    );
    // A refresh that failed still reads as failed either way.
    expect(
      prDetailsState(
        { ...known, info: PR_INFO },
        { ...settled, noDetails: true },
        "failed",
      ),
    ).toBe("failed");
    // And nothing owed never turns a present record into a failure.
    expect(
      prDetailsState({ ...known, info: PR_INFO, details }, null, "failed"),
    ).toBe("ready");
  });

  it("reads a failed status or a details-less answer as failed", () => {
    expect(
      prDetailsState(
        { ...known, info: PR_INFO },
        { ...settled, statusFailed: true },
      ),
    ).toBe("failed");
    expect(
      prDetailsState(
        { ...known, info: PR_INFO },
        { ...settled, noDetails: true },
      ),
    ).toBe("failed");
  });

  it("owes a merged or closed PR its history the same way an open PR's details are owed", () => {
    // A settled PR's history is fetched once like any other version, so
    // without a record it reads as still fetching — not "none", which would
    // have left a PR merged while its tab was open with no history at all.
    for (const state of ["merged", "closed"] as const) {
      expect(
        prDetailsState({ ...known, info: { ...PR_INFO, state } }, null),
      ).toBe("fetching");
      // With details on record it is ready.
      expect(
        prDetailsState(
          { ...known, info: { ...PR_INFO, state }, details },
          null,
        ),
      ).toBe("ready");
    }
  });

  it("reads a confirmed no-PR as none, not as unfinished work", () => {
    expect(prDetailsState({ ...known, info: null }, null)).toBe("none");
    expect(
      prDetailsState(
        { ...known, info: null },
        { ...settled, statusFailed: true },
      ),
    ).toBe("none");
  });

  it("reads nothing-heard-yet as unknown", () => {
    expect(
      prDetailsState({ known: false, info: null, details: null }, null),
    ).toBe("unknown");
  });
});

describe("PrPane timeline", () => {
  const timelineDetails: PrDetails = {
    ...details,
    created_at: "2026-07-14T10:00:00Z",
    commits: [
      {
        oid: "756bd80aaaaaaaa",
        headline: "Group the Changes pane",
        committed_at: "2026-07-14T09:00:00Z",
        author: "octocat",
      },
      {
        oid: "9c0e7d2bbbbbbbb",
        headline: "Retire SyncIcon",
        committed_at: "2026-07-15T03:00:00Z",
        author: "octocat",
      },
    ],
    comments: [
      {
        id: "review:PRR_1",
        author: "sarah",
        body: "Two small things.",
        created_at: "2026-07-15T02:00:00Z",
        url: "",
        review_state: "CHANGES_REQUESTED",
      },
    ],
    review_threads: [
      {
        id: "PRRT_1",
        resolved: false,
        path: "src/a.tsx",
        line: 12,
        comments: [
          {
            id: "rc1",
            author: "sarah",
            body: "Hoist the icon.",
            created_at: "2026-07-15T02:00:00Z",
            url: "https://x/rc1",
            review_state: "",
            location: { path: "src/a.tsx", line: 12 },
          },
        ],
      },
    ],
    reviews: [
      {
        author: "sarah",
        state: "CHANGES_REQUESTED",
        submitted_at: "2026-07-15T02:00:00Z",
      },
      {
        author: "sarah",
        state: "APPROVED",
        submitted_at: "2026-07-15T04:00:00Z",
      },
    ],
  };

  function renderTimeline(info: PrInfo = PR_INFO) {
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info, details: timelineDetails } }],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    return screen.getByRole("region", { name: "Timeline" });
  }

  it("tells the PR's story in order: opened, pushes, reviews, and where it stands now", () => {
    const timeline = renderTimeline({ ...PR_INFO, version: "9c0e7d2bbbbbbbb" });
    const text = timeline.textContent ?? "";
    const order = [
      "opened this pull request",
      "Group the Changes pane",
      "requested changes",
      "Retire SyncIcon",
      "approved these changes",
      "1/1 checks passed",
    ].map((s) => text.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The head commit is named by its short sha.
    expect(within(timeline).getByText(/on 9c0e7d2$/)).toBeInTheDocument();
  });

  it("shows a review's body as a card and its inline finding as its own thread, not nested", () => {
    const timeline = within(renderTimeline());
    const card = timeline.getByText("Two small things.").closest("article");
    expect(card).not.toBeNull();
    // The inline finding is not inside the review card.
    expect(
      within(card as HTMLElement).queryByText("Hoist the icon."),
    ).toBeNull();
    // It has a thread card of its own: file/line header, root comment, and
    // its own "Add to chat" handing over the thread's conversation.
    const thread = timeline
      .getByText("Hoist the icon.")
      .closest("article") as HTMLElement;
    expect(thread).not.toBeNull();
    expect(thread).not.toBe(card);
    expect(within(thread).getByText("src/a.tsx:12")).toBeInTheDocument();
    expect(within(thread).getByText("Open")).toBeInTheDocument();
    fireEvent.click(within(thread).getByText("Add to chat"));
    expect(checks.addCommentsToChat).toHaveBeenCalledWith(wt, [
      timelineDetails.review_threads?.[0].comments[0],
    ]);
    // The review card's own button still hands over just the review.
    fireEvent.click(within(card as HTMLElement).getByText("Add to chat"));
    expect(checks.addCommentsToChat).toHaveBeenCalledWith(wt, [
      timelineDetails.comments[0],
    ]);
  });

  it("shows a Bugbot-style review as a summary card plus one resolved, collapsible thread per finding", () => {
    const details: PrDetails = {
      ...timelineDetails,
      comments: [
        {
          id: "review:PRR_bot",
          author: "cursor",
          body: "Cursor Bugbot has reviewed your changes and found 2 potential issues.",
          created_at: "2026-12-15T21:41:37Z",
          url: "",
          review_state: "COMMENTED",
        },
      ],
      reviews: [
        {
          id: "review:PRR_bot",
          author: "cursor",
          state: "COMMENTED",
          submitted_at: "2026-12-15T21:41:37Z",
        },
      ],
      review_threads: [
        {
          id: "PRRT_1",
          resolved: true,
          path: "frontend/src/main/contexts/app-context.tsx",
          line: 267,
          resolved_by: "mrunia",
          comments: [
            {
              id: "PRRC_1",
              author: "cursor",
              body: "### Demo dismissal no longer syncs across tabs",
              created_at: "2026-12-15T21:41:37Z",
              url: "https://github.com/o/r/pull/1#discussion_r1",
              review_state: "",
              location: {
                path: "frontend/src/main/contexts/app-context.tsx",
                line: 267,
              },
            },
            {
              id: "PRRC_2",
              author: "mrunia",
              body: "This seems like a corner case, and also fine?",
              created_at: "2026-12-16T16:40:29Z",
              url: "https://github.com/o/r/pull/1#discussion_r2",
              review_state: "",
              location: {
                path: "frontend/src/main/contexts/app-context.tsx",
                line: 267,
              },
            },
          ],
        },
        {
          id: "PRRT_2",
          resolved: true,
          path: "frontend/src/main/contexts/app-context.tsx",
          line: 153,
          resolved_by: "mrunia",
          comments: [
            {
              id: "PRRC_3",
              author: "cursor",
              body: "### Reload can lose an unstored demo offer",
              created_at: "2026-12-15T21:41:37Z",
              url: "https://github.com/o/r/pull/1#discussion_r3",
              review_state: "",
              location: {
                path: "frontend/src/main/contexts/app-context.tsx",
                line: 153,
              },
            },
          ],
        },
      ],
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    const timeline = within(screen.getByRole("region", { name: "Timeline" }));
    // The review body is one summary card.
    expect(
      timeline.getByText(
        "Cursor Bugbot has reviewed your changes and found 2 potential issues.",
      ),
    ).toBeInTheDocument();
    // Each finding is its own thread, keyed by file:line — not folded into
    // the review body.
    const headers = timeline.getAllByText(
      "frontend/src/main/contexts/app-context.tsx:267",
    );
    expect(headers).toHaveLength(1);
    expect(
      timeline.getByText("frontend/src/main/contexts/app-context.tsx:153"),
    ).toBeInTheDocument();
    // Resolved threads start folded: the comments are hidden, and the header
    // says who resolved it.
    expect(
      timeline.queryByText("Demo dismissal no longer syncs across tabs"),
    ).toBeNull();
    expect(
      timeline.getAllByText("mrunia marked this conversation as resolved."),
    ).toHaveLength(2);
    // Expanding one shows its root comment and the reply under it.
    fireEvent.click(
      timeline.getAllByRole("button", { name: "Expand review thread" })[0],
    );
    expect(
      timeline.getByRole("heading", {
        name: "Demo dismissal no longer syncs across tabs",
      }),
    ).toBeInTheDocument();
    expect(
      timeline.getByText("This seems like a corner case, and also fine?"),
    ).toBeInTheDocument();
  });

  it("says review threads couldn't load instead of showing an empty list as complete", () => {
    const details: PrDetails = {
      ...timelineDetails,
      review_threads: [],
      review_threads_error: "gh api graphql timed out",
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    const timeline = within(screen.getByRole("region", { name: "Timeline" }));
    expect(
      timeline.getByText(/Couldn't load review threads/),
    ).toBeInTheDocument();
    expect(timeline.getByText(/gh api graphql timed out/)).toBeInTheDocument();
  });

  it("says when the review-thread list is only partial", () => {
    const details: PrDetails = {
      ...timelineDetails,
      review_threads_capped: true,
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    const timeline = within(screen.getByRole("region", { name: "Timeline" }));
    expect(
      timeline.getByText(
        /Showing the first 1 review threads; there are more on GitHub/,
      ),
    ).toBeInTheDocument();
  });

  it("starts an unresolved thread open and an all-comments hand-off includes thread replies", () => {
    const details: PrDetails = {
      ...timelineDetails,
      review_threads: [
        {
          id: "PRRT_9",
          resolved: false,
          path: "src/x.ts",
          line: 7,
          comments: [
            {
              id: "PRRC_10",
              author: "cursor",
              body: "Root finding",
              created_at: "2026-07-15T05:00:00Z",
              url: "https://x/10",
              review_state: "",
              location: { path: "src/x.ts", line: 7 },
            },
            {
              id: "PRRC_11",
              author: "sarah",
              body: "Reply text",
              created_at: "2026-07-15T05:05:00Z",
              url: "https://x/11",
              review_state: "",
              location: { path: "src/x.ts", line: 7 },
            },
          ],
        },
      ],
    };
    useStore.setState({
      prByWtId: new Map([
        ["corral/hulling", { read: { info: PR_INFO, details } }],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    const timeline = within(screen.getByRole("region", { name: "Timeline" }));
    expect(timeline.getByText("Root finding")).toBeInTheDocument();
    expect(timeline.getByText("Reply text")).toBeInTheDocument();
    expect(timeline.getByText("Open")).toBeInTheDocument();
    fireEvent.click(timeline.getByText("Add all comments to chat"));
    expect(checks.addCommentsToChat).toHaveBeenCalledWith(
      wt,
      expect.arrayContaining([
        details.review_threads?.[0].comments[0],
        details.review_threads?.[0].comments[1],
      ]),
    );
  });

  it("leaves out the Now line's sha without a head commit to name, but keeps the verdict", () => {
    renderTimeline();
    const now = screen.getByText(/^Now/).closest("li");
    expect(now?.textContent).toBe("Now · 1/1 checks passed");
  });

  it("draws no Now line for a PR with no checks", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          { read: { info: PR_INFO, details: timelineDetails } },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", []]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.queryByText(/^Now/)).toBeNull();
  });

  it("says there's no activity yet, even with a Now line under it", () => {
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: PR_INFO,
              details: { ...details, comments: [], reviews: [], commits: [] },
            },
          },
        ],
      ]),
      checksByWtId: new Map([["corral/hulling", [passCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
    const timeline = within(screen.getByRole("region", { name: "Timeline" }));
    expect(timeline.getByText("No activity yet.")).toBeInTheDocument();
    expect(timeline.getByText(/^Now/)).toBeInTheDocument();
  });

  it("says when gh's 100-commit cap may have cut the newest commits", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      oid: `c${String(i).padStart(7, "0")}`,
      headline: `commit ${i}`,
      committed_at: `2026-07-14T09:${String(i % 60).padStart(2, "0")}:00Z`,
      author: "octocat",
    }));
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: PR_INFO,
              details: { ...timelineDetails, commits: many },
            },
          },
        ],
      ]),
    });
    render(<PrPane wt={wt} />);
    expect(screen.getByText(/first 100 commits/)).toBeInTheDocument();
  });
});

describe("PrPane settled (merged/closed) history", () => {
  const mergedDetails: PrDetails = {
    ...details,
    created_at: "2026-07-14T10:00:00Z",
    merged_at: "2026-07-16T18:00:00Z",
    merged_by: "sarah",
    merge_commit: "abc1234deadbeef",
    base_ref: "main",
    commits: [
      {
        oid: "9c0e7d2bbbbbbbb",
        headline: "Retire SyncIcon",
        committed_at: "2026-07-15T03:00:00Z",
        author: "octocat",
      },
    ],
  };
  const mergedInfo: PrInfo = {
    ...PR_INFO,
    state: "merged",
    version: "9c0e7d2bbbbbbbb",
  };

  function renderSettled(
    info: PrInfo = mergedInfo,
    d: PrDetails = mergedDetails,
  ) {
    useStore.setState({
      prByWtId: new Map([["corral/hulling", { read: { info, details: d } }]]),
      checksByWtId: new Map([["corral/hulling", [passCheck, failCheck]]]),
      fetchedChecksIds: new Set(["corral/hulling"]),
    });
    render(<PrPane wt={wt} />);
  }

  it("leads with the merge outcome and no live-PR chrome", () => {
    renderSettled();
    // Outcome card first: Merged into main by sarah, with the merge commit.
    expect(screen.getByText(/Merged into main by/).textContent).toContain(
      "sarah",
    );
    expect(screen.getByText("abc1234")).toBeInTheDocument();
    // No Now marker, no Checks/Reviews/Comments verdict columns, no review
    // decision chrome, no Ready-for-review button.
    expect(screen.queryByText(/^Now/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Checks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reviews" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Comments" })).toBeNull();
    expect(screen.queryByText("1/1 checks passed")).toBeNull();
    expect(screen.queryByText(/checks failed/)).toBeNull();
    expect(screen.queryByText("Ready for review")).toBeNull();
  });

  it("starts with the history collapsed, and expands it to the timeline ending in Merged", () => {
    renderSettled();
    // Collapsed by default: the timeline events aren't shown, only the count.
    const toggle = screen.getByRole("button", { name: /Show history/ });
    expect(toggle.textContent).toContain("4 events");
    expect(screen.queryByText("Retire SyncIcon")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.textContent).toContain("Hide history");
    const timeline = screen.getByRole("region", { name: "Timeline" });
    const text = timeline.textContent ?? "";
    // Oldest to newest, ending in the merge outcome rather than a Now marker.
    const order = [
      "opened this pull request",
      "CI note",
      "approved these changes",
      "Retire SyncIcon",
      "Merged into main",
    ].map((s) => text.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).not.toContain("Now ·");
    // No Add-to-chat actions in settled history — it is a record, not a to-do.
    expect(screen.queryByText("Add to chat")).toBeNull();
    expect(screen.queryByText("Add all comments to chat")).toBeNull();
  });

  it("shows a closed PR's outcome and history the same way", () => {
    const closedInfo: PrInfo = { ...PR_INFO, state: "closed" };
    renderSettled(closedInfo, {
      ...mergedDetails,
      merged_at: "",
      merged_by: null,
      merge_commit: "",
    });
    expect(screen.getAllByText("Closed").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /Show history/ }));
    const timeline = screen.getByRole("region", { name: "Timeline" });
    expect(timeline.textContent).toContain("Retire SyncIcon");
    expect(timeline.textContent).not.toContain("Now ·");
    // No "Merged into" claim for a PR that was closed without merging.
    expect(timeline.textContent).not.toContain("Merged into");
  });

  it("falls back gracefully when the outcome fields are absent (an older record)", () => {
    renderSettled(mergedInfo, { ...details, commits: [] });
    // Still a Merged headline; no "by"/commit invented.
    expect(screen.getAllByText("Merged")).toHaveLength(2);
    expect(screen.queryByText(/Merged into/)).toBeNull();
  });

  it("offers no Ready for review button for a settled PR even if a stale record says draft", () => {
    renderSettled({ ...mergedInfo, is_draft: true });
    expect(screen.queryByText("Ready for review")).toBeNull();
  });

  it("collapses the history again for a different settled PR in the same pane", () => {
    const { rerender } = render(<PrPane wt={wt} />);
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          { read: { info: mergedInfo, details: mergedDetails } },
        ],
      ]),
    });
    rerender(<PrPane wt={wt} />);
    fireEvent.click(screen.getByRole("button", { name: /Show history/ }));
    expect(screen.getByRole("button", { name: /Hide history/ })).toBeTruthy();
    // A re-merged PR (different merge time) starts collapsed again.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/hulling",
          {
            read: {
              info: mergedInfo,
              details: { ...mergedDetails, merged_at: "2026-08-01T00:00:00Z" },
            },
          },
        ],
      ]),
    });
    rerender(<PrPane wt={wt} />);
    expect(screen.getByRole("button", { name: /Show history/ })).toBeTruthy();
  });
});
