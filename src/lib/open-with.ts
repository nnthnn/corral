import type { OpenChoice, OpenChoiceGroup } from "../components/OpenWithMenu";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { openEditor, openTerminal } from "./agent-actions";
import { scheduleSettingsSave } from "./settings";

/** The apps the header's "Open with" menu offers.
 *
 * Hard-coded on purpose: asking the OS what's installed (a `which`-style
 * probe per app) needs a new Tauri command, its ACL entry, and a re-probe
 * whenever an editor is installed while corral is open. Until that's worth
 * it, this list is the common case. A missing app fails loudly rather than
 * silently — the launcher reports "failed to launch <command>", which
 * surfaces as a toast.
 *
 * Commands follow each launcher's own convention: editors go through
 * `open_in_zed` (which only passes Zed's `-n` flag to Zed), terminals through
 * `open_terminal`, whose macOS branch special-cases Terminal/iTerm2/Warp by
 * bundle name. */
export const EDITOR_CHOICES: OpenChoice[] = [
  { key: "zed", label: "Zed", command: "zeditor" },
  { key: "code", label: "VS Code", command: "code" },
  { key: "cursor", label: "Cursor", command: "cursor" },
  { key: "nvim", label: "Neovim", command: "nvim" },
];

export const TERMINAL_CHOICES: OpenChoice[] = [
  { key: "ghostty", label: "Ghostty", command: "ghostty" },
  { key: "kitty", label: "kitty", command: "kitty" },
  { key: "alacritty", label: "Alacritty", command: "alacritty" },
  { key: "otty", label: "Otty", command: "otty-cli" },
  { key: "terminal", label: "Terminal", command: "Terminal" },
  { key: "iterm2", label: "iTerm2", command: "iTerm2" },
];

export const OPEN_WITH_GROUPS: OpenChoiceGroup[] = [
  { kind: "editor", label: "Editor", choices: EDITOR_CHOICES },
  { kind: "terminal", label: "Terminal", choices: TERMINAL_CHOICES },
];

/** The choice a menu half should launch: the remembered pick when it's still
 * one of the known choices, else whichever entry matches the configured
 * `editor_command`/`terminal_command`, else the list's first entry.
 *
 * Matching the configured command is what keeps a custom Settings value
 * honest: typing `nvim` there makes the button read Neovim rather than
 * snapping back to the first catalog entry. An unrecognised custom command
 * finds no match and falls back to the first entry — launching something
 * rather than a name that may not exist.
 */
export function resolveOpenChoice(
  choices: OpenChoice[],
  rememberedKey: string,
  configuredCommand: string,
): OpenChoice | null {
  return (
    choices.find((c) => c.key === rememberedKey) ??
    choices.find((c) => c.command === configuredCommand) ??
    choices[0] ??
    null
  );
}

/** The editor/terminal pair the "Open with" control launches, from `settings`.
 * Extracted so the header renders the same answer the menu highlights. The
 * main half opens whichever `open_with_kind` names (`openWithCurrent`). */
export function openWithTargets(settings: {
  editor_command: string;
  terminal_command: string;
  open_with_editor: string;
  open_with_terminal: string;
}): { editor: OpenChoice | null; terminal: OpenChoice | null } {
  return {
    editor: resolveOpenChoice(
      EDITOR_CHOICES,
      settings.open_with_editor,
      settings.editor_command,
    ),
    terminal: resolveOpenChoice(
      TERMINAL_CHOICES,
      settings.open_with_terminal,
      settings.terminal_command,
    ),
  };
}

/** Launch `choice` into `wt` and remember it as that group's default *and*
 * as what the button's main half opens next — a terminal picked from the
 * menu makes the button "Open in iTerm2", not leave it on the editor. The
 * remembered pick is the menu's own memory — `editor_command` /
 * `terminal_command` in Settings are left alone, so picking a one-off app
 * doesn't quietly rewrite the configured default. */
export function openIn(
  wt: Worktree,
  choice: OpenChoice,
  kind: "editor" | "terminal",
): void {
  // One write for both fields, so a save can't land between them.
  useStore.setState((s) => ({
    settings: {
      ...s.settings,
      [kind === "editor" ? "open_with_editor" : "open_with_terminal"]:
        choice.key,
      open_with_kind: kind,
    },
  }));
  scheduleSettingsSave();
  if (kind === "editor") {
    void openEditor(wt, choice.command, choice.label);
  } else {
    void openTerminal(wt, choice.command, choice.label);
  }
}

/** What the button's main half opens: the choice from the group picked last
 * (`open_with_kind`), the editor when nothing has been picked yet, and the
 * other group if that one resolves to nothing. */
export function openWithCurrent(
  targets: { editor: OpenChoice | null; terminal: OpenChoice | null },
  kind: string,
): { choice: OpenChoice; kind: "editor" | "terminal" } | null {
  const order: ("editor" | "terminal")[] =
    kind === "terminal" ? ["terminal", "editor"] : ["editor", "terminal"];
  for (const k of order) {
    const choice = targets[k];
    if (choice) return { choice, kind: k };
  }
  return null;
}
