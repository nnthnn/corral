import { describe, expect, it } from "vitest";
import {
  chordLabels,
  chordText,
  keyLabel,
  SHORTCUT_GROUPS,
  visibleShortcutGroups,
} from "./shortcuts";

const labels = (groups: ReturnType<typeof visibleShortcutGroups>) =>
  groups.flatMap((g) => g.shortcuts.map((s) => `${g.name}: ${s.label}`));

describe("keyLabel", () => {
  it("writes the modifiers the way each platform does", () => {
    expect(keyLabel("mod", true)).toBe("⌘");
    expect(keyLabel("shift", true)).toBe("⇧");
    expect(keyLabel("mod", false)).toBe("Ctrl");
    expect(keyLabel("shift", false)).toBe("Shift");
    expect(keyLabel("Ctrl", true)).toBe("Ctrl");
    expect(keyLabel("K", false)).toBe("K");
  });
});

describe("chordLabels", () => {
  it("puts Ctrl before Shift off macOS, and ⇧ before ⌘ on it", () => {
    expect(chordLabels(["shift", "mod", "H"], true)).toEqual(["⇧", "⌘", "H"]);
    expect(chordLabels(["shift", "mod", "H"], false)).toEqual([
      "Ctrl",
      "Shift",
      "H",
    ]);
    expect(chordLabels(["shift", "Enter"], false)).toEqual(["Shift", "Enter"]);
  });
});

describe("chordText", () => {
  it("writes a chord the way each platform does in running text", () => {
    expect(chordText(["shift", "mod", "H"], true)).toBe("⇧⌘H");
    expect(chordText(["shift", "mod", "H"], false)).toBe("Ctrl+Shift+H");
    expect(chordText(["mod", ","], false)).toBe("Ctrl+,");
  });
});

describe("visibleShortcutGroups", () => {
  it("shows every group, unfiltered", () => {
    expect(visibleShortcutGroups("", true).map((g) => g.name)).toEqual(
      SHORTCUT_GROUPS.map((g) => g.name),
    );
  });

  it("lists the paste shortcut on each platform, including ⌘V on macOS", () => {
    const paste = (mac: boolean) =>
      visibleShortcutGroups("paste", mac).flatMap((g) =>
        g.shortcuts.flatMap((s) =>
          s.label.includes("Paste") ? [s.keys.join("+")] : [],
        ),
      );
    expect(paste(true)).toEqual(["Ctrl+V", "mod+V"]);
    expect(paste(false)).toEqual(["Ctrl+V"]);
  });

  it("narrows to matching rows, case-insensitively, and drops empty groups", () => {
    expect(labels(visibleShortcutGroups("SIZE", true))).toEqual([
      "Agent terminal: Text size: bigger, smaller, reset",
      "Diff and file: Text size: bigger, smaller, reset",
    ]);
  });

  it("matches notes too", () => {
    expect(labels(visibleShortcutGroups("interrupts", true))).toEqual([
      "Agent terminal: Copy the selection",
    ]);
  });

  it("keeps a whole group when its name matches", () => {
    const groups = visibleShortcutGroups("run", true);
    expect(groups.find((g) => g.name === "Run")?.shortcuts).toHaveLength(3);
  });

  it("matches the keys as drawn, on either platform", () => {
    expect(labels(visibleShortcutGroups("⌘k", true))).toEqual([
      "Corral: Command palette",
    ]);
    expect(labels(visibleShortcutGroups("ctrl+shift+h", false))).toEqual([
      "Worktrees: Home",
    ]);
    expect(labels(visibleShortcutGroups("ctrl /", false))).toEqual([
      "Corral: Keyboard shortcuts",
    ]);
  });

  it("returns nothing for a query that matches nothing", () => {
    expect(visibleShortcutGroups("zebra", true)).toEqual([]);
  });

  it("never repeats a label within a group (React keys)", () => {
    for (const mac of [true, false]) {
      for (const g of visibleShortcutGroups("", mac)) {
        const names = g.shortcuts.map((s) => s.label);
        expect(new Set(names).size).toBe(names.length);
      }
    }
  });
});
