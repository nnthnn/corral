import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { CommandPalette } from "./CommandPalette";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const wt = (feature: string, title: string): Worktree => ({
  project: "corral",
  feature,
  slug: feature,
  branch: `feat/${feature}`,
  path: `/path/${feature}`,
  status: null,
  has_resumable_session: false,
  note: "",
  title,
});

const input = () => screen.getByPlaceholderText("Jump to a worktree…");

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset().mockResolvedValue({ base: null, files: [] });
});

describe("CommandPalette", () => {
  it("renders nothing while closed", () => {
    render(<CommandPalette />);
    expect(
      screen.queryByPlaceholderText("Jump to a worktree…"),
    ).not.toBeInTheDocument();
  });

  it("lists worktrees in sidebar order when open", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [
        wt("hulling", "Hull the deck"),
        wt("weeding", "Weed the garden"),
      ],
    });
    render(<CommandPalette />);
    expect(screen.getByText("Hull the deck")).toBeInTheDocument();
    expect(screen.getByText("Weed the garden")).toBeInTheDocument();
    // Actions are appended after the worktrees.
    expect(screen.getByText("Settings")).toBeInTheDocument();
  });

  it("filters worktrees by query, matching project/title/branch", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [
        wt("hulling", "Hull the deck"),
        wt("weeding", "Weed the garden"),
      ],
    });
    render(<CommandPalette />);

    fireEvent.change(input(), { target: { value: "weed" } });
    // `getByRole` matches the accessible name (full text, including the
    // <mark> that `Highlight` wraps around the matched substring) — unlike
    // `getByText`, which only sees direct text nodes.
    expect(
      screen.getByRole("button", { name: /Weed the garden/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Hull the deck/ }),
    ).not.toBeInTheDocument();
  });

  it("Enter selects the highlighted worktree and closes", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [
        wt("hulling", "Hull the deck"),
        wt("weeding", "Weed the garden"),
      ],
      selectedId: null,
    });
    render(<CommandPalette />);

    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useStore.getState().selectedId).toBe("corral/hulling");
    expect(useStore.getState().paletteOpen).toBe(false);
  });

  it("ArrowDown + Enter selects the second worktree", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [
        wt("hulling", "Hull the deck"),
        wt("weeding", "Weed the garden"),
      ],
      selectedId: null,
    });
    render(<CommandPalette />);

    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useStore.getState().selectedId).toBe("corral/weeding");
  });

  it("clicking a worktree selects it", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [wt("hulling", "Hull the deck")],
      selectedId: null,
    });
    render(<CommandPalette />);

    fireEvent.click(screen.getByText("Hull the deck"));
    expect(useStore.getState().selectedId).toBe("corral/hulling");
    expect(useStore.getState().paletteOpen).toBe(false);
  });

  it("Escape closes the palette", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [],
    });
    render(<CommandPalette />);

    fireEvent.keyDown(input(), { key: "Escape" });
    expect(useStore.getState().paletteOpen).toBe(false);
  });

  it("runs a global action (Settings) from the list", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [],
    });
    render(<CommandPalette />);

    fireEvent.change(input(), { target: { value: "settings" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useStore.getState().settingsOpen).toBe(true);
    expect(useStore.getState().paletteOpen).toBe(false);
  });

  it("shows a no-matches row for a query that hits nothing", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [],
    });
    render(<CommandPalette />);

    fireEvent.change(input(), { target: { value: "zzz" } });
    expect(screen.getByText("No matches.")).toBeInTheDocument();
  });

  describe("the selected worktree's processes", () => {
    const session = (running: boolean) => ({
      id: "corral/a",
      project: "corral",
      feature: "a",
      running,
      exit_code: null,
      killed: false,
      waiting: false,
      last_summary: null,
    });

    it("stops a running agent from any tab", () => {
      const stop = vi.fn().mockResolvedValue(undefined);
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha")],
        selectedId: "corral/a",
        activeTab: "run",
        sessions: new Map([["corral/a", session(true)]]),
        sessionMgr: { stop } as never,
      });
      render(<CommandPalette />);
      fireEvent.change(input(), { target: { value: "stop agent" } });
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(stop).toHaveBeenCalledWith("corral/a");
      // A running agent isn't offered a second start.
      expect(screen.queryByText(/Start agent|Resume agent/)).toBeNull();
    });

    it("offers Start for a stopped agent, and Stop run while a run is going", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha")],
        selectedId: "corral/a",
        run: new Map([
          [
            "corral/a",
            {
              output: { chunks: [], bytes: 0 },
              running: true,
              exit_code: null,
            },
          ],
        ]) as never,
      });
      render(<CommandPalette />);
      expect(screen.getByText("Start agent")).toBeInTheDocument();
      expect(screen.queryByText("Stop agent")).toBeNull();
      fireEvent.change(input(), { target: { value: "stop run" } });
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(invoke).toHaveBeenCalledWith("stop_run", { key: "corral/a" });
    });

    it("says Resume for a worktree with a saved session", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [{ ...wt("a", "Alpha"), has_resumable_session: true }],
        selectedId: "corral/a",
      });
      render(<CommandPalette />);
      expect(screen.getByText("Resume agent")).toBeInTheDocument();
      expect(screen.queryByText("Start agent")).toBeNull();
    });

    it("moves its offer when the agent starts while it's open", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha")],
        selectedId: "corral/a",
      });
      render(<CommandPalette />);
      expect(screen.getByText("Start agent")).toBeInTheDocument();
      act(() => {
        useStore.setState({
          sessions: new Map([["corral/a", session(true)]]),
        });
      });
      expect(screen.getByText("Stop agent")).toBeInTheDocument();
      expect(screen.queryByText("Start agent")).toBeNull();
    });

    it("pins and unpins the selected worktree, and lists pins first", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha"), wt("b", "Bravo")],
        selectedId: "corral/b",
      });
      render(<CommandPalette />);
      fireEvent.change(input(), { target: { value: "pin worktree" } });
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(useStore.getState().settings.pinned_worktrees).toEqual([
        "corral/b",
      ]);
      act(() => {
        useStore.setState({ paletteOpen: true });
      });
      fireEvent.change(input(), { target: { value: "" } });
      const rows = screen
        .getAllByRole("listitem")
        .map((el) => el.textContent ?? "");
      expect(rows[0]).toContain("Bravo");
      expect(rows[1]).toContain("Alpha");
      expect(screen.getByText("Unpin worktree")).toBeInTheDocument();
    });

    it("offers nothing to run with no worktree selected", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha")],
      });
      render(<CommandPalette />);
      expect(screen.queryByText("Stop run")).toBeNull();
      expect(screen.queryByText(/^(Start|Resume|Stop) agent$/)).toBeNull();
    });
  });
});
