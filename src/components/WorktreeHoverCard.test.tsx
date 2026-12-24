import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import { showError, showSuccess } from "../lib/toasts";
import { setWorktreeNote } from "../lib/worktrees";
import { useStore } from "../store";
import type { GitStatus, Worktree } from "../types";
import { WorktreeHoverCard } from "./WorktreeHoverCard";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../lib/toasts", () => ({
  showError: vi.fn(),
  showSuccess: vi.fn(),
}));
vi.mock("../lib/worktrees", () => ({
  setWorktreeNote: vi.fn().mockResolvedValue(undefined),
}));

function wt(overrides: Partial<Worktree> = {}): Worktree {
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

function status(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "feat/churning",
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

const anchorRect = {
  top: 10,
  left: 10,
  bottom: 30,
  right: 100,
  width: 90,
  height: 20,
} as DOMRect;

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue(undefined);
});

describe("WorktreeHoverCard", () => {
  it("shows the branch and short name in the facts block", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ feature: "my-feature", branch: "feat/my-feature" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    // No PR here, so the header row names the branch as the state too — hence
    // matching the facts block's copy by its button role.
    expect(screen.getAllByText("feat/my-feature").length).toBeGreaterThan(0);
    expect(
      screen.getByRole("button", { name: "Copy branch name feat/my-feature" }),
    ).toBeInTheDocument();
    expect(screen.getByText("my-feature")).toBeInTheDocument();
  });

  it("shows the worktree's path", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ path: "/worktrees/corral/churning" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    // `shortenPath` only shortens a `$HOME` prefix, so an absolute path is
    // shown as-is here.
    expect(screen.getByText("/worktrees/corral/churning")).toBeInTheDocument();
  });

  it("is wide enough to read, and capped to the viewport", () => {
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const card = screen.getByRole("group");
    // jsdom resolves `rem` against its default root size, so this comes back
    // as px (26 × 16).
    expect(card).toHaveStyle({ width: "416px" });
    // `toHaveStyle` can't compare a `calc()` expression, so read it raw.
    expect(card.style.maxWidth).toBe("calc(100vw - 2rem)");
  });

  it("stays inside the viewport when the anchor row is near the bottom", () => {
    // A row low in a long sidebar list: the card's top at the row's top put
    // its footer (note + actions) below the window edge, where it was
    // clipped. With no real layout in jsdom, stub the card's height and the
    // viewport, then check the measured clamp pulls the top up.
    const innerHeight = vi.spyOn(window, "innerHeight", "get");
    innerHeight.mockReturnValue(500);
    const height = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        left: 0,
        right: 0,
        bottom: 380,
        width: 416,
        height: 380,
        x: 0,
        y: 0,
        toJSON: () => {},
      } as DOMRect);
    try {
      render(
        <WorktreeHoverCard
          wt={wt()}
          // Row spans y=300..324 — fits at 300..680 only if the viewport
          // were tall enough; in a 500px window it isn't.
          anchorRect={
            {
              top: 300,
              bottom: 324,
              left: 10,
              right: 100,
              width: 90,
              height: 24,
            } as DOMRect
          }
          onMouseEnter={vi.fn()}
          onMouseLeave={vi.fn()}
        />,
      );
      const card = screen.getByRole("group") as HTMLElement;
      // Pulled up to 500 - 16 - 380 = 104, so the footer is reachable.
      expect(card.style.top).toBe("104px");
      // And a short window scrolls the card rather than losing its bottom.
      expect(card.style.maxHeight).toBe("calc(100vh - 2rem)");
      expect(card.style.overflowY).toBe("auto");
    } finally {
      innerHeight.mockRestore();
      height.mockRestore();
    }
  });

  it("also clamps the top edge: a row's top above the margin pins the card at it", () => {
    // The clamp is both-sided (`max(margin, min(anchorTop, innerHeight -
    // margin - height))`): a one-sided bottom overhang check leaves the card
    // at a row top outside the top of the window, where the top of the card
    // (header + PR badge) is cut off even though its bottom fits.
    const innerHeight = vi.spyOn(window, "innerHeight", "get");
    innerHeight.mockReturnValue(900);
    const height = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        left: 0,
        right: 0,
        bottom: 300,
        width: 416,
        height: 300,
        x: 0,
        y: 0,
        toJSON: () => {},
      } as DOMRect);
    try {
      render(
        <WorktreeHoverCard
          wt={wt()}
          // Row scrolled above the window's top edge (y = -20..4).
          anchorRect={
            {
              top: -20,
              bottom: 4,
              left: 10,
              right: 100,
              width: 90,
              height: 24,
            } as DOMRect
          }
          onMouseEnter={vi.fn()}
          onMouseLeave={vi.fn()}
        />,
      );
      const card = screen.getByRole("group") as HTMLElement;
      // -20 + 300 = 280 ≤ 884, so a bottom-only check would leave it at -20.
      expect(card.style.top).toBe("16px");
    } finally {
      innerHeight.mockRestore();
      height.mockRestore();
    }
  });

  it("re-clamps when the card's measured height changes", () => {
    // Height changes (a note field opening, a PR resolving) arrive via the
    // ResizeObserver on the card, not just via a fixed list of content
    // inputs. Drive the observer's callback with a bigger height and check
    // the card is pulled up.
    const innerHeight = vi.spyOn(window, "innerHeight", "get");
    innerHeight.mockReturnValue(500);
    let height = 200;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(
        () =>
          ({
            top: 0,
            left: 0,
            right: 0,
            bottom: height,
            width: 416,
            height,
            x: 0,
            y: 0,
            toJSON: () => {},
          }) as DOMRect,
      );
    const observers: Array<(entries?: unknown) => void> = [];
    const OriginalRO = globalThis.ResizeObserver;
    // biome-ignore lint/suspicious/noExplicitAny: test double for the observer
    (globalThis as any).ResizeObserver = class {
      callback: (entries?: unknown) => void;
      constructor(cb: (entries?: unknown) => void) {
        this.callback = cb;
        observers.push(cb);
      }
      observe() {}
      disconnect() {}
    };
    try {
      render(
        <WorktreeHoverCard
          wt={wt()}
          anchorRect={
            {
              top: 300,
              bottom: 324,
              left: 10,
              right: 100,
              width: 90,
              height: 24,
            } as DOMRect
          }
          onMouseEnter={vi.fn()}
          onMouseLeave={vi.fn()}
        />,
      );
      const card = screen.getByRole("group") as HTMLElement;
      // First shrink the card to a height that fits at the row's top (300).
      height = 100;
      act(() => {
        for (const cb of observers) cb();
      });
      expect(card.style.top).toBe("300px");
      // Now the card grows tall enough to overhang the bottom.
      height = 400;
      act(() => {
        for (const cb of observers) cb();
      });
      expect(card.style.top).toBe("84px");
    } finally {
      globalThis.ResizeObserver = OriginalRO;
      innerHeight.mockRestore();
      rect.mockRestore();
    }
  });

  it("copies the branch name when it's clicked", async () => {
    // A long branch clips in the fixed-width row, so clicking is how you get
    // the whole name out.
    render(
      <WorktreeHoverCard
        wt={wt({ branch: "feat/a-very-long-branch-that-clips" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "Copy branch name feat/a-very-long-branch-that-clips",
      }),
    );
    expect(writeText).toHaveBeenCalledWith(
      "feat/a-very-long-branch-that-clips",
    );
    // The confirmation lands after the clipboard promise resolves.
    await vi.waitFor(() =>
      expect(showSuccess).toHaveBeenCalledWith(
        "Copied feat/a-very-long-branch-that-clips",
      ),
    );
  });

  it("reports a clipboard failure instead of failing silently", async () => {
    vi.mocked(writeText).mockRejectedValueOnce(new Error("denied"));
    render(
      <WorktreeHoverCard
        wt={wt({ branch: "feat/churning" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Copy branch name feat/churning" }),
    );
    await vi.waitFor(() =>
      expect(showError).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't copy the branch name" }),
      ),
    );
  });

  it("truncates a long branch name in the dense facts row, where clicking copies it", () => {
    render(
      <WorktreeHoverCard
        wt={wt({
          branch: "feat/a-very-long-and-entirely-unreadable-branch-name",
        })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const branch = screen.getByRole("button", {
      name: "Copy branch name feat/a-very-long-and-entirely-unreadable-branch-name",
    });
    // One line by design now (the card's reference block); clicking it copies
    // the full name. No tooltip — the pointer cursor is the cue.
    expect(branch).toHaveClass("truncate");
  });

  it("is not announced as a tooltip, so its controls stay focusable", () => {
    // Regression: `role="tooltip"` makes browsers strip interactivity from
    // descendants, which put the branch copy button out of reach of the
    // keyboard — and jsdom would never notice.
    const { container } = render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const card = screen.getByRole("group");
    expect(card).not.toHaveAttribute("role", "tooltip");
    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    const copy = screen.getByRole("button", {
      name: "Copy branch name feat/churning",
    });
    expect(card).toContainElement(copy);
  });

  it("doesn't take the row's pointer cursor", () => {
    // Regression: the card is a DOM child of a `cursor-pointer` row, so plain
    // text in it used to show a hand.
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByRole("group")).toHaveClass("cursor-default");
  });

  it("hides the base-conflict warning once the worktree is merged", () => {
    const props = {
      wt: wt({
        status: status({ conflicts_with_base: true, has_remote: true }),
      }),
      anchorRect,
      onMouseEnter: vi.fn(),
      onMouseLeave: vi.fn(),
    };
    const warning = /Conflicts with the base branch/;
    const { rerender } = render(<WorktreeHoverCard {...props} />);
    expect(screen.getByText(warning)).toBeInTheDocument();

    // A merged squash-merged PR can still "conflict" with the base it landed
    // in; by then the only action left is Remove, so the advice is noise.
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/churning",
          {
            read: statusOnlyRead({
              number: 1,
              url: "https://github.com/x/y/pull/1",
              state: "merged",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    rerender(<WorktreeHoverCard {...props} />);
    expect(screen.queryByText(warning)).not.toBeInTheDocument();
  });

  it("keeps the warning when a merged PR has post-merge edits", () => {
    // The card uses the same `isMergeComplete` every other surface does, so a
    // dirty tree vetoes "merged" here too — the advice is still actionable.
    const store = useStore.getInitialState();
    useStore.setState({
      ...store,
      prByWtId: new Map([
        [
          "corral/churning",
          {
            read: statusOnlyRead({
              number: 1,
              url: "https://github.com/x/y/pull/1",
              state: "merged",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    render(
      <WorktreeHoverCard
        wt={wt({
          status: status({
            conflicts_with_base: true,
            has_remote: true,
            modified: 1,
          }),
        })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    // No `store.changes` here, so the base's name isn't known and the copy
    // falls back rather than inventing one.
    expect(
      screen.getByText("Conflicts with the base branch."),
    ).toBeInTheDocument();
    expect(screen.getByText("Rebase to resolve.")).toBeInTheDocument();
  });

  it("names the base branch in the conflict warning when it's known", () => {
    const target = wt({
      status: status({ conflicts_with_base: true, has_remote: true }),
    });
    useStore.setState({
      worktrees: [target],
      selectedId: "corral/churning",
      changes: { base: "main", files: [] },
    });
    render(
      <WorktreeHoverCard
        wt={target}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("Conflicts with main.")).toBeInTheDocument();
  });

  it("shows the line counts once", () => {
    // Regression: an earlier revision printed the same `added`/`removed` set
    // twice. Now the only copy is in the facts block, and the working-tree
    // state row below it carries no line counts at all.
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ base_added: 40, base_removed: 5 }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("+40")).toBeInTheDocument();
    expect(screen.getByText("-5")).toBeInTheDocument();
  });

  it("puts the headline above the facts block", () => {
    render(
      <WorktreeHoverCard
        wt={wt({
          feature: "pruning",
          title: "Fix Clipped Merging Label",
          branch: "feat/fix-clipped-merging-label",
        })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const title = screen.getByText("Fix Clipped Merging Label");
    const branch = screen.getByRole("button", {
      name: "Copy branch name feat/fix-clipped-merging-label",
    });
    // `compareDocumentPosition` bit 4 is DOCUMENT_POSITION_FOLLOWING.
    expect(title.compareDocumentPosition(branch) & 4).toBeTruthy();
  });

  it("headlines the worktree's own name when there is no PR", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ feature: "churning", title: "Rotate the Feed Auger" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("Rotate the Feed Auger")).toBeInTheDocument();
  });

  it("shows the PR number, state, and title when one is known", () => {
    const info = {
      number: 60,
      url: "https://github.com/x/y/pull/60",
      state: "open" as const,
      is_draft: false,
      version: null,
      review_decision: "APPROVED",
    };
    useStore.setState({
      worktrees: [{ ...wt(), pr_state: info }],
      prByWtId: new Map([
        [
          "corral/churning",
          {
            read: {
              info,
              details: {
                number: 60,
                head_sha: null,
                title: "Fix Clipped Merging Label",
                body: "",
                author: "me",
                review_decision: "APPROVED",
                comments: [],
                reviews: [],
              },
            },
          },
        ],
      ]),
    });
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("open")).toBeInTheDocument();
    expect(screen.getByText("Approved")).toBeInTheDocument();
    const title = screen.getByText("Fix Clipped Merging Label");
    const numberLink = screen.getByRole("button", { name: /#60/ });
    // Header badge + number come first; the PR title is the headline below.
    expect(numberLink.compareDocumentPosition(title) & 4).toBeTruthy();
  });

  it("shows the PR description's first prose paragraph, not a heading", () => {
    const info = {
      number: 60,
      url: "https://github.com/x/y/pull/60",
      state: "open" as const,
      is_draft: false,
      version: null,
      review_decision: "",
    };
    const target = wt();
    useStore.setState({
      worktrees: [target],
      prByWtId: new Map([
        [
          "corral/churning",
          {
            read: {
              info,
              details: {
                number: 60,
                head_sha: null,
                title: "Fix Clipped Merging Label",
                body: "## Summary\n\nStops the label clipping on long branch names.",
                author: "me",
                review_decision: "",
                comments: [],
                reviews: [],
              },
            },
          },
        ],
      ]),
    });
    render(
      <WorktreeHoverCard
        wt={target}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(
      screen.getByText("Stops the label clipping on long branch names."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Summary")).not.toBeInTheDocument();
  });

  it("renders the branch at label size so it truncates less", () => {
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    // The branch button itself is monospace too, so climb past it to the
    // facts row that owns the type size.
    const facts = screen
      .getByRole("button", { name: "Copy branch name feat/churning" })
      .closest(".flex.flex-col") as HTMLElement;
    expect(facts).toHaveClass("text-[12px]");
  });

  it("falls back to the PR number without details for a merged PR", () => {
    // `resolvePr` withholds details for a resolved PR, so there is no title to
    // headline — the card shows the state and the worktree's own name.
    const info = {
      number: 61,
      url: "https://github.com/x/y/pull/61",
      state: "merged" as const,
      is_draft: false,
      version: null,
      review_decision: "",
    };
    // The card reads `pr_state` off the worktree it is given, so that object
    // must be the one carrying it.
    const target = wt({ status: status({ has_remote: true }), pr_state: info });
    useStore.setState({ worktrees: [target] });
    render(
      <WorktreeHoverCard
        wt={target}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("merged")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /#61/ })).toBeInTheDocument();
    // The facts block's short name — the headline is also "churning", hence
    // the selector.
    expect(
      screen.getByText("churning", {
        selector: ".bg-bg\\/60 span",
      }),
    ).toBeInTheDocument();
  });

  it("shows the last commit message", () => {
    render(
      <WorktreeHoverCard
        wt={wt({
          status: status({ last_commit_message: "Fix the retry logic" }),
        })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("Fix the retry logic")).toBeInTheDocument();
  });

  it("says no commits yet when the branch has no commits of its own", () => {
    // Backend reports an empty message / zero time for a fresh branch that
    // is still on its base's tip.
    render(
      <WorktreeHoverCard
        wt={wt({
          status: status({ last_commit_message: "", last_commit_time: 0 }),
        })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("No commits yet")).toBeInTheDocument();
  });

  it("prefers the agent summary over the no-commits fallback", () => {
    useStore.setState({
      sessions: new Map([
        [
          "corral/churning",
          {
            id: "corral/churning",
            project: "corral",
            feature: "churning",
            running: false,
            exit_code: 0,
            killed: false,
            waiting: false,
            last_summary: "Still thinking about the fix",
            session_seq: 1,
          },
        ],
      ]),
    });
    render(
      <WorktreeHoverCard
        wt={wt({
          status: status({ last_commit_message: "", last_commit_time: 0 }),
        })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.queryByText("No commits yet")).not.toBeInTheDocument();
    expect(
      screen.getByText("Still thinking about the fix"),
    ).toBeInTheDocument();
  });

  it("shows the last commit's relative time", () => {
    const now = new Date("2026-07-14T00:00:00Z").getTime();
    vi.setSystemTime(now);
    const twoDaysAgo = now / 1000 - 2 * 24 * 60 * 60;
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ last_commit_time: twoDaysAgo }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("2 days ago")).toBeInTheDocument();
    vi.useRealTimers();
  });

  it("shows a PR badge linking out when PR info is present", () => {
    const target = wt();
    useStore.setState({
      prByWtId: new Map([
        [
          "corral/churning",
          {
            read: statusOnlyRead({
              number: 42,
              url: "https://example.com/pr/42",
              state: "open",
              is_draft: false,
              version: null,
              review_decision: "",
            }),
          },
        ],
      ]),
    });
    render(
      <WorktreeHoverCard
        wt={target}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("#42")).toBeInTheDocument();
  });

  it("summarises working-tree state, including conflicts, without repeating line counts", () => {
    render(
      <WorktreeHoverCard
        wt={wt({
          status: status({
            staged: 1,
            modified: 2,
            untracked: 3,
            ahead: 1,
            behind: 2,
            conflicts: 1,
            // Working-tree line counts: deliberately not rendered — the facts
            // block's delta (branch-vs-base) is the only line-count figure.
            added: 40,
            removed: 5,
          }),
        })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("1 staged")).toBeInTheDocument();
    expect(screen.getByText("2 modified")).toBeInTheDocument();
    expect(screen.getByText("3 untracked")).toBeInTheDocument();
    expect(screen.getByText("↑1")).toBeInTheDocument();
    expect(screen.getByText("↓2")).toBeInTheDocument();
    // No conflict line here: `conflicts` is a working-tree count, and the
    // warning panel below the blurb is its home.
    expect(screen.queryByText(/1 conflict/)).not.toBeInTheDocument();
    // staged 1 + modified 2 + untracked 3.
    expect(screen.getByText("6 uncommitted")).toBeInTheDocument();
    expect(screen.queryByText("+40")).not.toBeInTheDocument();
  });

  it("keeps the +/- counts apart instead of letting them run together", () => {
    // Regression: the two tinted spans sat flush once the space text node
    // between them was removed, rendering "+118-1".
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ base_added: 118, base_removed: 1 }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const adds = screen.getByText("+118");
    const dels = screen.getByText("-1");
    // Both live in one gap-separated inline row.
    const row = adds.parentElement!;
    expect(row).toContainElement(dels);
    expect(row).toHaveClass("gap-1");
  });

  it("shows the branch-vs-base delta on the branch row", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ base_added: 1556, base_removed: 417 }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("+1556")).toBeInTheDocument();
    expect(screen.getByText("-417")).toBeInTheDocument();
  });

  it("uses the Changes pane's totals — dirty files included — when this is the selected worktree", () => {
    // The Changes pane's "vs main" adds every changed file, uncommitted ones
    // included, so it can exceed `status.base_added`. The extra line must say
    // so, or the two figures read as a contradiction.
    const file = {
      path: "src/a.rs",
      status: "modified",
      old_path: null,
      staged: false,
      index_state: "unstaged" as const,
      sync_state: "uncommitted" as const,
      dirty: true,
      added: 40,
      removed: 5,
    };
    const target = wt({ status: status({ base_added: 10, base_removed: 1 }) });
    useStore.setState({
      worktrees: [target],
      selectedId: "corral/churning",
      changes: { base: "main", files: [file] },
    });
    render(
      <WorktreeHoverCard
        wt={target}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("+40")).toBeInTheDocument();
    expect(screen.getByText("-5")).toBeInTheDocument();
    // The uncommitted-files note is now part of the state row inside the
    // facts block.
    // Named by metric, not by count — see the row's comment about the
    // "9 files vs main" / "9 uncommitted" collision.
    expect(screen.getByText("vs main")).toBeInTheDocument();
  });

  it("never borrows another worktree's branch totals", () => {
    // `store.changes` belongs to the selected worktree only. A card for a
    // different row must fall back to that row's own committed delta.
    useStore.setState({
      worktrees: [wt()],
      selectedId: "corral/elsewhere",
      changes: {
        base: "main",
        files: [
          {
            path: "src/a.rs",
            status: "modified",
            old_path: null,
            staged: false,
            index_state: "unstaged" as const,
            sync_state: "uncommitted",
            dirty: true,
            added: 900,
            removed: 900,
          },
        ],
      },
    });
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ base_added: 7, base_removed: 3 }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("+7")).toBeInTheDocument();
    expect(screen.queryByText("+900")).not.toBeInTheDocument();
    expect(screen.queryByText(/vs main/)).not.toBeInTheDocument();
  });

  it("shows a warning when the branch would conflict with the base branch", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ conflicts_with_base: true }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    // Headline + action note, split across elements by design.
    expect(
      screen.getByText("Conflicts with the base branch."),
    ).toBeInTheDocument();
    expect(screen.getByText("Rebase to resolve.")).toBeInTheDocument();
  });

  it("doesn't show the conflict warning when the branch wouldn't conflict", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ conflicts_with_base: false }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(
      screen.queryByText(/Conflicts with the base branch/),
    ).not.toBeInTheDocument();
  });

  it("shows the last activity summary when present", () => {
    useStore.setState({
      sessions: new Map([
        [
          "corral/churning",
          {
            id: "corral/churning",
            project: "corral",
            feature: "churning",
            running: true,
            exit_code: null,
            killed: false,
            waiting: false,
            last_summary: "Fixed the **bug**.",
          },
        ],
      ]),
    });
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("Fixed the bug.")).toBeInTheDocument();
  });

  // Directly assigning `input.value` bypasses React's internal value
  // tracking (jsdom doesn't distinguish it from a programmatic set), so the
  // controlled `onChange` never fires. Going through the native setter first
  // — the same trick `@testing-library/user-event` uses internally — makes
  // the synthetic `input` event actually register as a change.
  function typeIntoInput(input: HTMLInputElement, value: string) {
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )!.set!;
    input.focus();
    nativeValueSetter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("collapses an empty note behind an Add note button", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ note: "" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Add note/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "Worktree note" }),
    ).not.toBeInTheDocument();
  });

  it("reveals the field when Add note is clicked, as a bare underlined line", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ note: "" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Add note/ }));
    const input = screen.getByRole("textbox", { name: "Worktree note" });
    expect(input).toHaveClass("border-b", "bg-transparent");
    expect(input).not.toHaveClass("border");
    expect(input).not.toHaveClass("rounded-sm");
  });

  it("shows the field by default when the worktree already has a note", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ note: "waiting on CI" })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Worktree note" });
    expect(input).toHaveValue("waiting on CI");
    expect(
      screen.queryByRole("button", { name: /Add note/ }),
    ).not.toBeInTheDocument();
  });

  it("saves the note on blur, but not if it's unchanged", async () => {
    const target = wt({ note: "old note" });
    render(
      <WorktreeHoverCard
        wt={target}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const input = screen.getByPlaceholderText(
      "Add a note…",
    ) as HTMLInputElement;
    expect(input.value).toBe("old note");

    input.focus();
    input.blur();
    expect(setWorktreeNote).not.toHaveBeenCalled();

    typeIntoInput(input, "new note");
    input.blur();
    expect(setWorktreeNote).toHaveBeenCalledWith(target, "new note");
  });

  it("flushes an unsaved note edit when the card unmounts without a blur", () => {
    const target = wt({ note: "old note" });
    const { unmount } = render(
      <WorktreeHoverCard
        wt={target}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    const input = screen.getByPlaceholderText(
      "Add a note…",
    ) as HTMLInputElement;
    typeIntoInput(input, "new note");
    // No blur — this is the hover-close case, where the card's own
    // useHoverIntent-driven unmount doesn't reliably fire the input's blur
    // first.
    unmount();
    expect(setWorktreeNote).toHaveBeenCalledWith(target, "new note");
  });

  it("wires up the shared MergeButton for the card's worktree", () => {
    render(
      <WorktreeHoverCard
        wt={wt({ status: status({ commits_ahead_of_base: 2 }) })}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("Merge to main")).toBeInTheDocument();
  });

  it("does not offer agent-driven PR actions for a background worktree", () => {
    const remoteWt = wt({
      status: status({ has_remote: true, commits_ahead_of_base: 1 }),
    });
    render(
      <WorktreeHoverCard
        wt={remoteWt}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.queryByText("Open PR")).not.toBeInTheDocument();
  });

  it("keeps agent-driven PR actions on the selected worktree's card", () => {
    // A known record that says there's no PR yet: "Open PR" is correct.
    useStore.setState({
      prByWtId: new Map([["corral/churning", { read: null }]]),
    });
    const remoteWt = wt({
      status: status({ has_remote: true, commits_ahead_of_base: 1 }),
    });
    useStore.setState({ selectedId: "corral/churning" });
    render(
      <WorktreeHoverCard
        wt={remoteWt}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.getByText("Open PR")).toBeInTheDocument();
  });

  it("shows a running session's uptime and memory in the facts block", async () => {
    const startedAt = Date.now() - 3 * 60 * 60_000 - 4 * 60_000;
    useStore.setState({
      sessions: new Map([
        [
          "corral/churning",
          {
            id: "corral/churning",
            project: "corral",
            feature: "churning",
            running: true,
            exit_code: null,
            killed: false,
            waiting: false,
            last_summary: null,
            session_seq: 1,
            started_at_ms: startedAt,
          },
        ],
      ]),
    });
    vi.mocked(invoke).mockImplementation(async (cmd) =>
      cmd === "session_memory_usage" ? 128 * 1024 * 1024 : undefined,
    );
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(await screen.findByText(/running 3h 4m/)).toBeInTheDocument();
    expect(screen.getByText("128.0 MB")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("session_memory_usage", {
      id: "corral/churning",
    });
  });

  it("clears the previous spawn's memory when session_seq changes", async () => {
    const sessionBase = {
      id: "corral/churning",
      project: "corral",
      feature: "churning",
      running: true,
      exit_code: null,
      killed: false,
      waiting: false,
      last_summary: null,
      session_seq: 1,
      started_at_ms: Date.now() - 60_000,
    };
    useStore.setState({
      sessions: new Map([["corral/churning", sessionBase]]),
    });
    let resolveSecond!: (n: number | null) => void;
    vi.mocked(invoke)
      .mockResolvedValueOnce(64 * 1024 * 1024)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(await screen.findByText("64.0 MB")).toBeInTheDocument();
    act(() => {
      useStore.setState({
        sessions: new Map([
          ["corral/churning", { ...sessionBase, session_seq: 2 }],
        ]),
      });
    });
    // The old process's figure is gone while the new fetch is pending.
    expect(screen.queryByText("64.0 MB")).not.toBeInTheDocument();
    await act(async () => {
      resolveSecond(8 * 1024 * 1024);
    });
    expect(screen.getByText("8.0 MB")).toBeInTheDocument();
  });

  it("shows no uptime row when the session isn't running", () => {
    render(
      <WorktreeHoverCard
        wt={wt()}
        anchorRect={anchorRect}
        onMouseEnter={vi.fn()}
        onMouseLeave={vi.fn()}
      />,
    );
    expect(screen.queryByText(/running /)).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(
      "session_memory_usage",
      expect.anything(),
    );
  });
});
