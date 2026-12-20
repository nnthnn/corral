import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { statusOnlyRead } from "../lib/pr";
import { DEFAULT_SETTINGS, useStore } from "../store";
import type { Worktree } from "../types";
import { useGlobalShortcuts } from "./useGlobalShortcuts";

const wt = (feature: string, project = "corral"): Worktree => ({
  project,
  feature,
  slug: feature,
  branch: `feat/${feature}`,
  path: `/path/${feature}`,
  status: null,
  has_resumable_session: false,
  note: "",
});

function keydown(key: string, opts: Partial<KeyboardEventInit> = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...opts,
  });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState());
});

describe("useGlobalShortcuts", () => {
  it("Ctrl+N selects the Nth worktree", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("hulling"), wt("churning")],
    });
    renderHook(() => useGlobalShortcuts());
    keydown("2");
    expect(useStore.getState().selectedId).toBe("corral/churning");
  });

  it("Ctrl+N follows the sidebar's custom project order", () => {
    useStore.setState({
      projects: ["corral", "other"],
      worktrees: [wt("hulling"), wt("planting", "other")],
      settings: { ...DEFAULT_SETTINGS, project_order: ["other", "corral"] },
    });
    renderHook(() => useGlobalShortcuts());
    keydown("1");
    expect(useStore.getState().selectedId).toBe("other/planting");
  });

  it("Ctrl+N skips worktrees hidden by the sidebar filter", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("hulling"), wt("churning")],
      filterText: "churn",
    });
    renderHook(() => useGlobalShortcuts());

    const outOfRange = keydown("2");
    expect(outOfRange.defaultPrevented).toBe(false);
    expect(useStore.getState().selectedId).toBeNull();

    keydown("1");
    expect(useStore.getState().selectedId).toBe("corral/churning");
  });

  it("Ctrl+] steps to the next worktree, wrapping past the end", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("hulling"), wt("churning"), wt("harrowing")],
      selectedId: "corral/harrowing",
    });
    renderHook(() => useGlobalShortcuts());
    keydown("]");
    expect(useStore.getState().selectedId).toBe("corral/hulling");
  });

  it("Ctrl+[ steps to the prev worktree, wrapping before the start", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("hulling"), wt("churning"), wt("harrowing")],
      selectedId: "corral/hulling",
    });
    renderHook(() => useGlobalShortcuts());
    keydown("[");
    expect(useStore.getState().selectedId).toBe("corral/harrowing");
  });

  it("Ctrl+] with nothing selected yet selects the first worktree", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("hulling"), wt("churning")],
      selectedId: null,
    });
    renderHook(() => useGlobalShortcuts());
    keydown("]");
    expect(useStore.getState().selectedId).toBe("corral/hulling");
  });

  it("Ctrl+Shift+H goes to the homepage", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("hulling"), wt("churning")],
      selectedId: "corral/hulling",
    });
    renderHook(() => useGlobalShortcuts());
    const e = keydown("H", { shiftKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(useStore.getState().selectedId).toBeNull();
  });

  it("Ctrl+, opens settings", () => {
    renderHook(() => useGlobalShortcuts());
    keydown(",");
    expect(useStore.getState().settingsOpen).toBe(true);
  });

  it("Ctrl+F focuses the Settings search field when Settings is open", () => {
    const input = document.createElement("input");
    input.className = "settings-search-input";
    const pane = document.createElement("div");
    pane.id = "settings-pane";
    pane.appendChild(input);
    document.body.appendChild(pane);
    useStore.setState({ settingsOpen: true });
    renderHook(() => useGlobalShortcuts());

    const event = keydown("f");
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    pane.remove();
  });

  it("leaves Ctrl+F alone outside Settings", () => {
    renderHook(() => useGlobalShortcuts());
    const event = keydown("f");
    expect(event.defaultPrevented).toBe(false);
  });

  it("Ctrl+Shift+D dumps the active terminal", () => {
    const dumpActive = vi.fn().mockResolvedValue(null);
    useStore.setState({ sessionMgr: { dumpActive } as never });
    renderHook(() => useGlobalShortcuts());
    const event = keydown("D", { shiftKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(dumpActive).toHaveBeenCalledTimes(1);
  });

  it("Cmd+Shift+D dumps the active terminal on macOS", () => {
    const dumpActive = vi.fn().mockResolvedValue(null);
    useStore.setState({ sessionMgr: { dumpActive } as never });
    renderHook(() => useGlobalShortcuts());
    const event = keydown("D", {
      shiftKey: true,
      ctrlKey: false,
      metaKey: true,
    });
    expect(event.defaultPrevented).toBe(true);
    expect(dumpActive).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+Shift+D does not dump again on key repeat", () => {
    const dumpActive = vi.fn().mockResolvedValue(null);
    useStore.setState({ sessionMgr: { dumpActive } as never });
    renderHook(() => useGlobalShortcuts());
    keydown("D", { shiftKey: true });
    keydown("D", { shiftKey: true, repeat: true });
    expect(dumpActive).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+Shift+D leaves the chord alone while typing into a field", () => {
    const dumpActive = vi.fn().mockResolvedValue(null);
    useStore.setState({ sessionMgr: { dumpActive } as never });
    renderHook(() => useGlobalShortcuts());
    const input = document.createElement("input");
    document.body.appendChild(input);
    const event = new KeyboardEvent("keydown", {
      key: "D",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(dumpActive).not.toHaveBeenCalled();
    input.remove();
  });

  it("Ctrl+Shift+D leaves the chord alone inside an open dialog", () => {
    const dumpActive = vi.fn().mockResolvedValue(null);
    useStore.setState({ sessionMgr: { dumpActive } as never });
    renderHook(() => useGlobalShortcuts());
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    const button = document.createElement("button");
    dialog.appendChild(button);
    document.body.appendChild(dialog);
    const event = new KeyboardEvent("keydown", {
      key: "D",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(dumpActive).not.toHaveBeenCalled();
    dialog.remove();
  });

  it("Ctrl+Shift+D still fires from a focused button (not a text field)", () => {
    const dumpActive = vi.fn().mockResolvedValue(null);
    useStore.setState({ sessionMgr: { dumpActive } as never });
    renderHook(() => useGlobalShortcuts());
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    document.body.appendChild(checkbox);
    const event = new KeyboardEvent("keydown", {
      key: "D",
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    checkbox.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(dumpActive).toHaveBeenCalledTimes(1);
    checkbox.remove();
  });

  it("Ctrl+K toggles the command palette", () => {
    renderHook(() => useGlobalShortcuts());
    expect(useStore.getState().paletteOpen).toBe(false);

    keydown("k");
    expect(useStore.getState().paletteOpen).toBe(true);

    keydown("k");
    expect(useStore.getState().paletteOpen).toBe(false);
  });

  it("Ctrl++/-/0 delegate to sessionMgr's font-size methods", () => {
    const increaseFontSize = vi.fn();
    const decreaseFontSize = vi.fn();
    const resetFontSize = vi.fn();
    useStore.setState({
      sessionMgr: {
        increaseFontSize,
        decreaseFontSize,
        resetFontSize,
      } as never,
    });
    renderHook(() => useGlobalShortcuts());
    keydown("+");
    keydown("-");
    keydown("0");
    expect(increaseFontSize).toHaveBeenCalled();
    expect(decreaseFontSize).toHaveBeenCalled();
    expect(resetFontSize).toHaveBeenCalled();
  });

  it("Ctrl++/-/0 zoom diff_font_size instead of the terminal when the diff tab is active", () => {
    const increaseFontSize = vi.fn();
    useStore.setState({
      activeTab: "file",
      settings: { ...DEFAULT_SETTINGS, diff_font_size: 16 },
      sessionMgr: { increaseFontSize } as never,
    });
    renderHook(() => useGlobalShortcuts());

    keydown("+");
    expect(useStore.getState().settings.diff_font_size).toBe(17);
    expect(increaseFontSize).not.toHaveBeenCalled();

    keydown("-");
    expect(useStore.getState().settings.diff_font_size).toBe(16);

    useStore.setState((s) => ({
      settings: { ...s.settings, diff_font_size: 30 },
    }));
    keydown("0");
    expect(useStore.getState().settings.diff_font_size).toBe(16);
  });

  it("diff_font_size zoom clamps to 8-32", () => {
    useStore.setState({
      activeTab: "file",
      settings: { ...DEFAULT_SETTINGS, diff_font_size: 32 },
    });
    renderHook(() => useGlobalShortcuts());
    keydown("+");
    expect(useStore.getState().settings.diff_font_size).toBe(32);

    useStore.setState((s) => ({
      settings: { ...s.settings, diff_font_size: 8 },
    }));
    keydown("-");
    expect(useStore.getState().settings.diff_font_size).toBe(8);
  });

  it("Escape closes settings first, then the active non-agent tab", () => {
    useStore.setState({
      settingsOpen: true,
      activeTab: "file",
      fileTab: { path: "x" },
    });
    renderHook(() => useGlobalShortcuts());
    // Dispatched on `document`, not `window` — handleEscape listens on
    // `document` in the bubble phase, and an event dispatched directly on
    // `window` never reaches a `document` listener (nothing bubbles "up" to
    // the very top of the hierarchy from itself).
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(useStore.getState().settingsOpen).toBe(false);
    expect(useStore.getState().activeTab).toBe("file"); // first Escape only closes settings

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(useStore.getState().activeTab).toBe("agent");
    expect(useStore.getState().fileTab).toBeNull();
  });

  it("Escape does not close a tab while a modal dialog is open", () => {
    useStore.setState({
      deleteTarget: wt("hulling"),
      activeTab: "file",
      fileTab: { path: "x" },
    });
    renderHook(() => useGlobalShortcuts());
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(useStore.getState().activeTab).toBe("file");
    expect(useStore.getState().fileTab).toEqual({ path: "x" });
  });

  it("Ctrl+/ toggles the shortcuts sheet, closing the palette", () => {
    useStore.setState({ paletteOpen: true });
    renderHook(() => useGlobalShortcuts());
    expect(keydown("/").defaultPrevented).toBe(true);
    expect(useStore.getState().shortcutsOpen).toBe(true);
    expect(useStore.getState().paletteOpen).toBe(false);
    keydown("/", { ctrlKey: false, metaKey: true });
    expect(useStore.getState().shortcutsOpen).toBe(false);
  });

  it("Ctrl+N, Ctrl+Shift+H and zoom do nothing behind the shortcuts sheet", () => {
    useStore.setState({
      projects: ["corral"],
      worktrees: [wt("hulling"), wt("churning")],
      selectedId: "corral/hulling",
      shortcutsOpen: true,
    });
    renderHook(() => useGlobalShortcuts());
    expect(keydown("2").defaultPrevented).toBe(true);
    keydown("H", { shiftKey: true });
    keydown("]");
    expect(useStore.getState().selectedId).toBe("corral/hulling");
    expect(useStore.getState().shortcutsOpen).toBe(true);
  });

  it("Ctrl+Shift+/ toggles the sheet too, for layouts where / is shifted", () => {
    renderHook(() => useGlobalShortcuts());
    expect(keydown("/", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(useStore.getState().shortcutsOpen).toBe(true);
    keydown("/", { shiftKey: true });
    expect(useStore.getState().shortcutsOpen).toBe(false);
  });

  it("leaves Settings' Ctrl+F alone under the sheet", () => {
    const input = document.createElement("input");
    input.className = "settings-search-input";
    const pane = document.createElement("div");
    pane.id = "settings-pane";
    pane.appendChild(input);
    document.body.appendChild(pane);
    useStore.setState({ settingsOpen: true, shortcutsOpen: true });
    renderHook(() => useGlobalShortcuts());
    expect(keydown("f").defaultPrevented).toBe(true);
    expect(document.activeElement).not.toBe(input);
    pane.remove();
  });

  it("claims Ctrl/Cmd+S under the sheet, so Settings can't save from there", () => {
    useStore.setState({ shortcutsOpen: true, settingsOpen: true });
    renderHook(() => useGlobalShortcuts());
    expect(
      keydown("s", { ctrlKey: false, metaKey: true }).defaultPrevented,
    ).toBe(true);
  });

  it("leaves the sheet's filter its editing keys", () => {
    useStore.setState({ shortcutsOpen: true });
    renderHook(() => useGlobalShortcuts());
    for (const key of ["c", "v", "x", "a", "z"]) {
      expect(keydown(key).defaultPrevented).toBe(false);
    }
  });

  it("Ctrl+K from the shortcuts sheet swaps it for the palette", () => {
    useStore.setState({ shortcutsOpen: true });
    renderHook(() => useGlobalShortcuts());
    keydown("k");
    expect(useStore.getState().paletteOpen).toBe(true);
    expect(useStore.getState().shortcutsOpen).toBe(false);
  });

  it("Escape leaves Settings and tabs alone while the shortcuts sheet is open", () => {
    useStore.setState({
      shortcutsOpen: true,
      settingsOpen: true,
      activeTab: "file",
      fileTab: { path: "x" },
    });
    renderHook(() => useGlobalShortcuts());
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(useStore.getState().settingsOpen).toBe(true);
    expect(useStore.getState().activeTab).toBe("file");
  });

  it("Escape closes the palette before settings", () => {
    useStore.setState({ paletteOpen: true, settingsOpen: true });
    renderHook(() => useGlobalShortcuts());

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    expect(useStore.getState().paletteOpen).toBe(false);
    expect(useStore.getState().settingsOpen).toBe(true); // untouched this pass
  });

  describe("Ctrl+Tab tab cycling", () => {
    it("steps through the visible tabs and wraps at the end", () => {
      useStore.setState({
        worktrees: [wt("hulling")],
        selectedId: "corral/hulling",
        prByWtId: new Map([
          [
            "corral/hulling",
            {
              read: statusOnlyRead({
                number: 7,
                url: "u",
                state: "open",
                is_draft: false,
                version: null,
                review_decision: "",
              }),
            },
          ],
        ]),
        fileTab: { path: "x" },
        activeTab: "agent",
      });
      renderHook(() => useGlobalShortcuts());

      const event = keydown("Tab");
      expect(event.defaultPrevented).toBe(true);
      expect(useStore.getState().activeTab).toBe("run");
      keydown("Tab");
      expect(useStore.getState().activeTab).toBe("setup");
      keydown("Tab");
      expect(useStore.getState().activeTab).toBe("pr");
      keydown("Tab");
      expect(useStore.getState().activeTab).toBe("file");
      keydown("Tab");
      expect(useStore.getState().activeTab).toBe("agent");
    });

    it("Ctrl+Shift+Tab steps backward, wrapping before the start", () => {
      useStore.setState({
        worktrees: [wt("hulling")],
        selectedId: "corral/hulling",
        fileTab: { path: "x" },
        activeTab: "agent",
      });
      renderHook(() => useGlobalShortcuts());

      keydown("Tab", { shiftKey: true });
      expect(useStore.getState().activeTab).toBe("file");
    });

    it("skips tabs that aren't present, wrapping to the first visible tab", () => {
      // No PR/diff/file, so the visible set is just [agent, run, setup];
      // stepping past the last wraps back to the first.
      useStore.setState({
        worktrees: [wt("hulling")],
        selectedId: "corral/hulling",
        activeTab: "setup",
      });
      renderHook(() => useGlobalShortcuts());

      keydown("Tab");
      expect(useStore.getState().activeTab).toBe("agent");
    });

    it("does nothing when no worktree is selected", () => {
      renderHook(() => useGlobalShortcuts());
      const event = keydown("Tab");
      expect(event.defaultPrevented).toBe(false);
      expect(useStore.getState().activeTab).toBe("agent");
    });

    it("leaves the tabs alone while a full-window overlay is open", () => {
      useStore.setState({
        worktrees: [wt("hulling")],
        selectedId: "corral/hulling",
        activeTab: "agent",
        settingsOpen: true,
      });
      renderHook(() => useGlobalShortcuts());
      const event = keydown("Tab");
      expect(event.defaultPrevented).toBe(false);
      expect(useStore.getState().activeTab).toBe("agent");
    });
  });
});
