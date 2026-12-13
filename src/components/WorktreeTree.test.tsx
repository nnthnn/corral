import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { WorktreeTree } from "./WorktreeTree";

const wt = (feature: string): Worktree => ({
  project: "corral",
  feature,
  slug: feature,
  branch: `feat/${feature}`,
  path: `/path/${feature}`,
  status: null,
  has_resumable_session: false,
  note: "",
});

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  useStore.setState({ projects: ["corral", "other"] });
});

describe("WorktreeTree", () => {
  it("marks each project's add button with a stable data attribute", () => {
    render(<WorktreeTree />);
    expect(
      screen.getByRole("button", { name: "New feature in corral" }),
    ).toHaveAttribute("data-project-add", "corral");
    expect(
      screen.getByRole("button", { name: "New feature in other" }),
    ).toHaveAttribute("data-project-add", "other");
  });

  it("flashes the targeted project's add button and clears the nudge", async () => {
    render(<WorktreeTree />);
    useStore.setState({ worktreeNudgeTarget: "corral" });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "New feature in corral" }),
      ).toHaveClass("project-add-nudge"),
    );
    await waitFor(
      () => expect(useStore.getState().worktreeNudgeTarget).toBeNull(),
      { timeout: 2000 },
    );
  });

  it("does not flash an untargeted project's add button", () => {
    render(<WorktreeTree />);
    useStore.setState({ worktreeNudgeTarget: "corral" });
    expect(
      screen.getByRole("button", { name: "New feature in other" }),
    ).not.toHaveClass("project-add-nudge");
  });

  it("moves pinned worktrees into a Pinned section at the top", () => {
    useStore.setState({
      worktrees: [wt("hulling"), wt("churning")],
      settings: {
        ...useStore.getState().settings,
        pinned_worktrees: ["corral/churning", "corral/gone"],
      },
    });
    const { container } = render(<WorktreeTree />);
    const groups = container.querySelectorAll(".wt-group");
    expect(groups[0]).toHaveTextContent("Pinned");
    expect(groups[0].querySelectorAll(".wt-item")).toHaveLength(1);
    expect(groups[0]).toHaveTextContent("churning");
    // Labelled with its project, since it sits outside the group.
    expect(groups[0].querySelector(".wt-project")).toHaveTextContent("corral");
    // Listed once: not again under its project.
    const names = [...container.querySelectorAll(".wt-item")].map((el) =>
      el.getAttribute("aria-label"),
    );
    expect(names).toEqual(["churning", "hulling"]);
  });

  it("pins and unpins from the row", () => {
    useStore.setState({ worktrees: [wt("hulling")] });
    render(<WorktreeTree />);
    expect(screen.queryByText("Pinned")).not.toBeInTheDocument();
    act(() => {
      screen
        .getByRole("button", { name: "Pin corral/hulling to the top" })
        .click();
    });
    expect(useStore.getState().settings.pinned_worktrees).toEqual([
      "corral/hulling",
    ]);
    expect(screen.getByText("Pinned")).toBeInTheDocument();
    act(() => {
      screen.getByRole("button", { name: "Unpin corral/hulling" }).click();
    });
    expect(useStore.getState().settings.pinned_worktrees).toEqual([]);
    expect(screen.queryByText("Pinned")).not.toBeInTheDocument();
  });

  it("numbers pinned rows first while Ctrl is held", () => {
    vi.useFakeTimers();
    try {
      useStore.setState({
        worktrees: [wt("hulling"), wt("churning")],
        settings: {
          ...useStore.getState().settings,
          pinned_worktrees: ["corral/churning"],
        },
      });
      const { container } = render(<WorktreeTree />);
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control" }));
        vi.advanceTimersByTime(2000);
      });
      const pinnedRow = container.querySelector(".wt-pinned .wt-item");
      expect(pinnedRow?.querySelector('[title="Ctrl+1"]')).not.toBeNull();
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reveals each row's Ctrl+N number while Ctrl is held", () => {
    vi.useFakeTimers();
    try {
      useStore.setState({
        worktrees: [wt("hulling"), wt("churning")],
      });
      render(<WorktreeTree />);
      expect(screen.queryByTitle("Ctrl+1")).not.toBeInTheDocument();

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Control" }));
        vi.advanceTimersByTime(2000);
      });
      expect(screen.getByTitle("Ctrl+1")).toHaveTextContent("1");
      expect(screen.getByTitle("Ctrl+2")).toHaveTextContent("2");

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keyup", { key: "Control" }));
      });
      expect(screen.queryByTitle("Ctrl+1")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("slides a failed removal's row back in, then lets it animate normally again", () => {
    vi.useFakeTimers();
    try {
      useStore.setState({
        worktrees: [wt("hulling"), wt("churning")],
        removingIds: new Set(["corral/hulling"]),
        rowResurrection: new Set(["corral/hulling"]),
      });
      render(<WorktreeTree />);
      // Sliding back in already: the collapse is not playing.
      expect(screen.getByRole("button", { name: "hulling" })).not.toHaveClass(
        "exiting",
      );
      act(() => vi.advanceTimersByTime(200));
      expect(useStore.getState().rowResurrection.has("corral/hulling")).toBe(
        false,
      );
      expect(useStore.getState().removingIds.has("corral/hulling")).toBe(false);
      // Only this row was handed back.
      expect(useStore.getState().worktrees).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a later removal of a restored row animate normally", () => {
    vi.useFakeTimers();
    try {
      useStore.setState({
        worktrees: [wt("hulling")],
        removingIds: new Set(["corral/hulling"]),
        rowResurrection: new Set(["corral/hulling"]),
      });
      render(<WorktreeTree />);
      act(() => vi.advanceTimersByTime(200));
      // The row is back for good; a new removal must collapse it again.
      act(() => {
        useStore.setState({ removingIds: new Set(["corral/hulling"]) });
      });
      expect(screen.getByRole("button", { name: "hulling" })).toHaveClass(
        "exiting",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives two concurrent resurrections their own deadlines", () => {
    vi.useFakeTimers();
    try {
      useStore.setState({
        worktrees: [wt("hulling"), wt("churning")],
        removingIds: new Set(["corral/hulling"]),
        rowResurrection: new Set(["corral/hulling"]),
      });
      render(<WorktreeTree />);
      // A second failure lands 150ms in — it must not restart the first's
      // slide-in, nor leave the second collapsed forever.
      act(() => vi.advanceTimersByTime(150));
      act(() => {
        useStore.setState({
          removingIds: new Set(["corral/hulling", "corral/churning"]),
          rowResurrection: new Set(["corral/hulling", "corral/churning"]),
        });
      });
      act(() => vi.advanceTimersByTime(50));
      expect(useStore.getState().rowResurrection.has("corral/hulling")).toBe(
        false,
      );
      expect(useStore.getState().removingIds.has("corral/hulling")).toBe(false);
      act(() => vi.advanceTimersByTime(150));
      expect(useStore.getState().rowResurrection.has("corral/churning")).toBe(
        false,
      );
      expect(useStore.getState().removingIds.has("corral/churning")).toBe(
        false,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
