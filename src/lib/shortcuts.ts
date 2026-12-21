import { isMacPlatform } from "../utils";

/** One key of a chord. `mod` is ⌘ on macOS and Ctrl elsewhere (the global
 * shortcuts take either); `shift` is ⇧ or Shift. Anything else is drawn as
 * written. */
export type KeyToken = "mod" | "shift" | (string & {});

export interface Shortcut {
  label: string;
  keys: KeyToken[];
  /** A line under the label, for what the keys alone don't say. */
  note?: string;
  /** Shown on one platform only, where the keys differ by more than the
   * modifier's name. */
  only?: "mac" | "other";
}

export interface ShortcutGroup {
  name: string;
  /** Which column of the sheet the group sits in. */
  column: 0 | 1;
  shortcuts: Shortcut[];
}

/** Chords shown in more than one place (the sheet and the palette's hints),
 * so the two can't drift apart. */
export const CHORDS = {
  home: ["shift", "mod", "H"],
  palette: ["mod", "K"],
  settings: ["mod", ","],
  shortcuts: ["mod", "/"],
} satisfies Record<string, KeyToken[]>;

/** Every shortcut Corral handles, grouped by where you'd use it. The keys
 * themselves live with their handlers (`useGlobalShortcuts`, `session.ts`,
 * `FileViewer`, `RunPanel`); this list only describes them, so a change to a
 * handler needs a matching change here. */
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    name: "Worktrees",
    column: 0,
    shortcuts: [
      { label: "Jump to worktree 1–9", keys: ["mod", "1–9"] },
      { label: "Previous / next worktree", keys: ["mod", "[", "]"] },
      { label: "Home", keys: CHORDS.home },
    ],
  },
  {
    name: "Tabs",
    column: 0,
    shortcuts: [
      {
        label: "Next / previous tab",
        keys: ["mod", "Tab"],
        note: "Add Shift for previous",
      },
      {
        label: "Close the tab",
        keys: ["Esc"],
        note: "Closes Settings or the palette first",
      },
    ],
  },
  {
    name: "Corral",
    column: 0,
    shortcuts: [
      { label: "Command palette", keys: CHORDS.palette },
      { label: "Settings", keys: CHORDS.settings },
      { label: "Keyboard shortcuts", keys: CHORDS.shortcuts },
    ],
  },
  {
    name: "Run",
    column: 0,
    shortcuts: [
      { label: "Run the command", keys: ["Enter"] },
      { label: "New line in the command", keys: ["shift", "Enter"] },
      { label: "Leave the command box", keys: ["Esc"] },
    ],
  },
  {
    name: "Agent terminal",
    column: 1,
    shortcuts: [
      {
        label: "Text size: bigger, smaller, reset",
        keys: ["mod", "+", "−", "0"],
      },
      { label: "New line without sending", keys: ["shift", "Enter"] },
      // Copy is Ctrl-only everywhere (`session.ts` leaves ⌘C to the platform's
      // Edit menu). Paste is Ctrl+V on every platform plus ⌘V on macOS, where
      // the native paste path only carries text; both reach the same handler,
      // which also saves a copied image to a temp file and pastes its path.
      {
        label: "Copy the selection",
        keys: ["Ctrl", "C"],
        note: "Without a selection, Ctrl+C interrupts the agent",
      },
      {
        label: "Paste text, or a copied image as a file path",
        keys: ["Ctrl", "V"],
      },
      {
        label: "Paste text or a copied image, on macOS",
        keys: ["mod", "V"],
        only: "mac",
      },
      { label: "Redraw the terminal", keys: ["shift", "mod", "R"] },
      { label: "Save a diagnostic report", keys: ["shift", "mod", "D"] },
    ],
  },
  {
    name: "Diff and file",
    column: 1,
    shortcuts: [
      { label: "Next / previous change", keys: ["n", "p"] },
      { label: "Next / previous review comment", keys: ["j", "k"] },
      { label: "Find in the file", keys: ["mod", "F"] },
      {
        label: "Text size: bigger, smaller, reset",
        keys: ["mod", "+", "−", "0"],
      },
    ],
  },
];

/** How a key is drawn on this platform. */
export function keyLabel(key: KeyToken, mac = isMacPlatform()): string {
  if (key === "mod") return mac ? "⌘" : "Ctrl";
  if (key === "shift") return mac ? "⇧" : "Shift";
  return key;
}

/** A chord's keys as drawn on this platform, in its own order: macOS puts
 * ⇧ before ⌘ (⇧⌘H), everywhere else Ctrl comes first (Ctrl+Shift+H). */
export function chordLabels(keys: KeyToken[], mac = isMacPlatform()): string[] {
  const ordered =
    !mac && keys[0] === "shift" && keys[1] === "mod"
      ? ["mod", "shift", ...keys.slice(2)]
      : keys;
  return ordered.map((k) => keyLabel(k, mac));
}

/** A chord as one string, the way the platform writes it in running text:
 * `⇧⌘H` on macOS, `Ctrl+Shift+H` elsewhere. The palette's hints use this. */
export function chordText(keys: KeyToken[], mac = isMacPlatform()): string {
  return chordLabels(keys, mac).join(mac ? "" : "+");
}

/** The ways someone might type a chord into the filter, lower-cased. */
function keyTexts(keys: KeyToken[], mac: boolean): string[] {
  const labels = chordLabels(keys, mac);
  return [labels.join(""), labels.join("+"), labels.join(" ")].map((t) =>
    t.toLowerCase(),
  );
}

/** The groups for this platform, narrowed to the shortcuts that match
 * `query` by label, note, keys (as drawn: `⌘K`, `Ctrl+K`, `Ctrl K`) or
 * group name (a group's name matching keeps the whole group). Groups left
 * empty are dropped. */
export function visibleShortcutGroups(
  query: string,
  mac = isMacPlatform(),
): ShortcutGroup[] {
  const q = query.trim().toLowerCase();
  const out: ShortcutGroup[] = [];
  for (const group of SHORTCUT_GROUPS) {
    const forPlatform = group.shortcuts.filter(
      (s) => !s.only || s.only === (mac ? "mac" : "other"),
    );
    const shortcuts =
      !q || group.name.toLowerCase().includes(q)
        ? forPlatform
        : forPlatform.filter(
            (s) =>
              s.label.toLowerCase().includes(q) ||
              !!s.note?.toLowerCase().includes(q) ||
              keyTexts(s.keys, mac).some((t) => t.includes(q)),
          );
    if (shortcuts.length) out.push({ ...group, shortcuts });
  }
  return out;
}
