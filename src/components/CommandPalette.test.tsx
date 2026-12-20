import { invoke } from "@tauri-apps/api/core";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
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

const input = () =>
  screen.getByPlaceholderText("Jump to a worktree or run a command");

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
  vi.mocked(invoke).mockReset().mockResolvedValue({ base: null, files: [] });
});

describe("CommandPalette", () => {
  it("renders nothing while closed", () => {
    render(<CommandPalette />);
    expect(
      screen.queryByPlaceholderText("Jump to a worktree or run a command"),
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
      screen.getByRole("option", { name: /Weed the garden/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: /Hull the deck/ }),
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

  it("opens the keyboard shortcuts sheet from the list", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [],
    });
    render(<CommandPalette />);
    fireEvent.change(input(), { target: { value: "keyboard" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useStore.getState().shortcutsOpen).toBe(true);
    expect(useStore.getState().paletteOpen).toBe(false);
  });

  it("writes the Home hint the way the shortcuts sheet does", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [],
    });
    render(<CommandPalette />);
    fireEvent.change(input(), { target: { value: "home" } });
    // jsdom isn't a Mac: Ctrl first, Shift spelled out.
    expect(screen.getByText("Ctrl+Shift+H")).toBeTruthy();
  });

  it("runs Home from the list", () => {
    useStore.setState({
      paletteOpen: true,
      projects: ["corral"],
      worktrees: [],
      selectedId: "corral/hulling",
    });
    render(<CommandPalette />);
    fireEvent.change(input(), { target: { value: "home" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(useStore.getState().selectedId).toBeNull();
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
      const rows = within(screen.getByRole("group", { name: "Worktrees" }))
        .getAllByRole("option")
        .map((el) => el.textContent ?? "");
      expect(rows[0]).toContain("Bravo");
      expect(rows[1]).toContain("Alpha");
      expect(screen.getByText("Unpin worktree")).toBeInTheDocument();
    });

    it("leads with this worktree's actions, and with worktrees once you type", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha"), wt("b", "Bravo")],
        selectedId: "corral/b",
      });
      render(<CommandPalette />);
      const sections = () =>
        screen.getAllByRole("group").map((r) => {
          const label = r.getAttribute("aria-labelledby") ?? "";
          return document.getElementById(label)?.textContent;
        });
      expect(sections()).toEqual(["This worktree", "Worktrees", "App"]);
      // Named by its label; the worktree's name sits beside it.
      expect(
        screen.getByRole("group", { name: "This worktree" }),
      ).toHaveTextContent("Bravo");
      fireEvent.change(input(), { target: { value: "a" } });
      expect(sections()[0]).toBe("Worktrees");
    });

    it("points the combobox at the highlighted option as you arrow", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha"), wt("b", "Bravo")],
      });
      render(<CommandPalette />);
      const box = screen.getByRole("combobox");
      const active = () =>
        document.getElementById(
          box.getAttribute("aria-activedescendant") ?? "",
        );
      expect(active()).toHaveAttribute("role", "option");
      expect(active()).toHaveAttribute("aria-selected", "true");
      expect(active()).toHaveTextContent("Alpha");
      fireEvent.keyDown(box, { key: "ArrowDown" });
      expect(active()).toHaveTextContent("Bravo");
      // Exactly one option is selected at a time.
      expect(
        screen
          .getAllByRole("option")
          .filter((o) => o.getAttribute("aria-selected") === "true"),
      ).toHaveLength(1);
      expect(box).toHaveAttribute(
        "aria-controls",
        screen.getByRole("listbox").id,
      );
    });

    it("collapses the listbox and drops the active option with no matches", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha")],
      });
      render(<CommandPalette />);
      const box = screen.getByRole("combobox");
      fireEvent.change(box, { target: { value: "zzz-nothing" } });
      expect(box).toHaveAttribute("aria-expanded", "false");
      expect(box).not.toHaveAttribute("aria-activedescendant");
      expect(screen.getByRole("status")).toHaveTextContent("No matches.");
      expect(screen.queryByRole("listbox")).toBeNull();
    });

    it("keeps the active option real when the list shrinks under it", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Qxa"), wt("b", "Qxb")],
      });
      render(<CommandPalette />);
      const box = screen.getByRole("combobox");
      // A query only the two worktrees match, so the list is just them.
      fireEvent.change(box, { target: { value: "qx" } });
      fireEvent.keyDown(box, { key: "ArrowDown" });
      // The highlighted one goes away, with no keystroke.
      act(() => {
        useStore.setState({ worktrees: [wt("a", "Qxa")] });
      });
      const id = box.getAttribute("aria-activedescendant") ?? "";
      expect(document.getElementById(id)).toHaveTextContent("Qxa");
    });

    it("leaves focus in the input when an option is pressed", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha")],
      });
      render(<CommandPalette />);
      const option = screen.getByRole("option", { name: /Alpha/ });
      // `fireEvent` returns false when the default (moving focus) was
      // prevented.
      expect(fireEvent.mouseDown(option)).toBe(false);
    });

    it("Tab jumps to the next section's first row", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha"), wt("b", "Bravo")],
        selectedId: "corral/b",
      });
      render(<CommandPalette />);
      fireEvent.keyDown(input(), { key: "Tab" });
      fireEvent.keyDown(input(), { key: "Enter" });
      // The Worktrees section's first row, not another of Bravo's actions.
      expect(useStore.getState().selectedId).toBe("corral/a");
    });

    it("renames, removes and opens the selected worktree", () => {
      const bravo = wt("b", "Bravo");
      const setup = () => {
        useStore.setState({
          paletteOpen: true,
          projects: ["corral"],
          worktrees: [bravo],
          selectedId: "corral/b",
        });
      };
      setup();
      const { unmount } = render(<CommandPalette />);
      fireEvent.change(input(), { target: { value: "rename" } });
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(useStore.getState().renameTarget).toBe(bravo);
      expect(useStore.getState().paletteOpen).toBe(false);

      act(setup);
      fireEvent.change(input(), { target: { value: "remove" } });
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(useStore.getState().deleteTarget).toBe(bravo);

      act(setup);
      fireEvent.change(input(), { target: { value: "open in" } });
      fireEvent.keyDown(input(), { key: "Enter" });
      expect(invoke).toHaveBeenCalledWith(
        "open_in_zed",
        expect.objectContaining({ path: bravo.path }),
      );
      unmount();
    });

    it("offers a broken folder only what works without git", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [
          { ...wt("b", "Bravo"), status_error: "not a git repository" },
        ],
        selectedId: "corral/b",
      });
      render(<CommandPalette />);
      const own = within(screen.getByRole("group", { name: "This worktree" }));
      expect(own.queryByText(/Start agent|Rename/)).toBeNull();
      expect(own.getByText("Pin worktree")).toBeInTheDocument();
      expect(own.getByText("Remove worktree…")).toBeInTheDocument();
    });

    it("shows each worktree's Ctrl+N from the sidebar's visible order", () => {
      useStore.setState({
        paletteOpen: true,
        projects: ["corral"],
        worktrees: [wt("a", "Alpha"), wt("b", "Bravo")],
        // The sidebar shows only Bravo, so it's Ctrl+1 and Alpha has none.
        filterText: "bravo",
      });
      render(<CommandPalette />);
      const rows = within(screen.getByRole("group", { name: "Worktrees" }))
        .getAllByRole("option")
        .map((el) => el.textContent ?? "");
      expect(rows[0]).not.toMatch(/\d$/);
      expect(rows[1]).toMatch(/Ctrl\+1$/);
    });

    it("shows Settings' shortcut on its row", () => {
      useStore.setState({ paletteOpen: true });
      render(<CommandPalette />);
      const app = within(screen.getByRole("group", { name: "App" }));
      expect(
        app.getByText("Settings").closest("[role=option]"),
      ).toHaveTextContent(/Settings(Ctrl\+|⌘),$/);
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
