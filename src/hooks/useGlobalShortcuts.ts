import { useEffect } from "react";
import { closeTab, goHome, selectWorktree } from "../lib/actions";
import { DEFAULT_DIFF_FONT_SIZE, zoomDiffFont } from "../lib/diffFont";
import { findOwnsEscape } from "../lib/find";
import { toggleSetting } from "../lib/settings";
import { isTextEntryTarget } from "../lib/text-entry";
import { useStore, visibleWorktreeIds, worktreeTabIds } from "../store";

/**
 * Ctrl/⌘ + 1–9 jumps to the Nth worktree in the sidebar; Ctrl/⌘ + [ / ]
 * steps to the prev/next worktree (wrapping around the ends). Ctrl/⌘ + Shift + H
 * goes to the homepage. Ctrl/⌘ + Tab /
 * Shift+Tab cycles the center-pane tabs (Agent/Run/Setup/PR/Diff/File) within the
 * selected worktree, wrapping (but not while Settings or the command palette
 * is open). Ctrl/⌘ +/-/0 zooms the active terminal's
 * font. Ctrl/⌘ + Shift + R force-repaints the active terminal (fixes rare
 * WebGL rendering glitches). Ctrl/⌘ + Shift + D writes a diagnostic report of
 * the active terminal to a file (see `SessionManager.dumpActive`).
 * Ctrl/⌘ + K toggles the command palette; Ctrl/⌘
 * + , opens Settings; Ctrl/⌘ + / toggles the keyboard shortcuts sheet (whose
 * list, `SHORTCUT_GROUPS`, must follow any change made here). All fire on `keydown` in the capture phase, so they
 * beat the terminal (which only sees `keypress`-equivalent data). While the
 * File tab is active, +/-/0 zoom its font instead of the terminal's.
 */
/** Chords the sheet's filter field needs for itself: copy, cut, paste,
 * select all, undo and redo. */
const SHEET_EDITING_KEYS = ["c", "x", "v", "a", "z", "y"];

function handleShortcut(e: KeyboardEvent): void {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const s = useStore.getState();

  // The shortcuts sheet is a modal over everything: only its own toggle and
  // the palette (which replaces it) work from it. Anything else would act on
  // the hidden panes behind it (switch worktree, zoom or dump the terminal)
  // while it lists those very keys. Editing keys stay with the filter field.
  if (s.shortcutsOpen) {
    const key = e.key.toLowerCase();
    if (key !== "/" && key !== "k") {
      if (!SHEET_EDITING_KEYS.includes(key)) e.preventDefault();
      return;
    }
  }

  if (e.shiftKey && e.key.toLowerCase() === "r") {
    e.preventDefault();
    s.sessionMgr?.repaintActive();
    return;
  }

  if (e.shiftKey && e.key.toLowerCase() === "d") {
    // A diagnostic file write, not a navigation key: leave the chord to any
    // focused text field or open modal dialog instead of swallowing it and
    // writing a dump from there (a dialog's focus may sit on its backdrop or
    // a button, not only a field).
    if (isTextEntryTarget(e.target) || document.querySelector("dialog[open]"))
      return;
    e.preventDefault();
    // Key repeat on a held chord would write a dump per repeat tick.
    if (!e.repeat) void s.sessionMgr?.dumpActive();
    return;
  }

  if (!e.shiftKey && e.key >= "1" && e.key <= "9") {
    const idx = Number(e.key) - 1;
    const ids = visibleWorktreeIds(s);
    if (idx >= ids.length) return;
    e.preventDefault();
    selectWorktree(ids[idx]);
    return;
  }

  if (e.shiftKey && e.key.toLowerCase() === "h") {
    e.preventDefault();
    goHome();
    return;
  }

  if (e.key === "[" || e.key === "]") {
    const ids = visibleWorktreeIds(s);
    if (!ids.length) return;
    e.preventDefault();
    const curIdx = ids.indexOf(s.selectedId ?? "");
    const delta = e.key === "[" ? -1 : 1;
    const nextIdx =
      curIdx === -1 ? 0 : (curIdx + delta + ids.length) % ids.length;
    selectWorktree(ids[nextIdx]);
    return;
  }

  if (e.key === "Tab") {
    // Don't cycle the (hidden) center-pane tabs while a full-window overlay
    // is up — Settings and the command palette both own the screen.
    if (s.settingsOpen || s.paletteOpen || s.shortcutsOpen) return;
    const ids = worktreeTabIds(s);
    if (ids.length === 0) return;
    e.preventDefault();
    const curIdx = ids.indexOf(s.activeTab);
    const delta = e.shiftKey ? -1 : 1;
    const nextIdx =
      curIdx === -1 ? 0 : (curIdx + delta + ids.length) % ids.length;
    useStore.setState({ activeTab: ids[nextIdx] });
    return;
  }

  // "=" is the unshifted key for "+" on US layouts; accept both.
  if (e.key === "+" || e.key === "=") {
    e.preventDefault();
    // The File tab's diff body is zoomable even when the file itself has a
    // preview body; the toggle is harmless there and there's no terminal to
    // zoom with the File tab focused.
    if (s.activeTab === "file") zoomDiffFont(1);
    else s.sessionMgr?.increaseFontSize();
  } else if (e.key === "-" || e.key === "_") {
    e.preventDefault();
    if (s.activeTab === "file") zoomDiffFont(-1);
    else s.sessionMgr?.decreaseFontSize();
  } else if (e.key === "0") {
    e.preventDefault();
    if (s.activeTab === "file")
      toggleSetting("diff_font_size", DEFAULT_DIFF_FONT_SIZE);
    else s.sessionMgr?.resetFontSize();
  } else if (e.key === ",") {
    e.preventDefault();
    useStore.setState({ settingsOpen: true });
  } else if (e.key === "/") {
    // Shift is allowed: on layouts where "/" is a shifted key (German,
    // French: Shift+7, Shift+:) the chord can't be typed without it. Matched
    // on `key`, not `code`, because `code` names the US position ("Slash"),
    // which is another character there. US Shift+/ reports "?", so it
    // doesn't land here.
    e.preventDefault();
    // The sheet is a modal: the palette (not one) would sit under it.
    useStore.setState({ shortcutsOpen: !s.shortcutsOpen, paletteOpen: false });
  } else if (e.key.toLowerCase() === "k") {
    e.preventDefault();
    // The palette from the sheet replaces it, as it isn't a modal and would
    // otherwise open underneath.
    useStore.setState({
      paletteOpen: !useStore.getState().paletteOpen,
      shortcutsOpen: false,
    });
  } else if (
    e.key.toLowerCase() === "f" &&
    s.settingsOpen &&
    !s.shortcutsOpen
  ) {
    // Find, inside Settings: focuses the header's search field when Settings
    // is the surface on screen. Elsewhere Ctrl/Cmd+F stays the webview's
    // own (no-op) find, so this doesn't steal it from the terminal.
    const input = document.querySelector<HTMLInputElement>(
      "#settings-pane input.settings-search-input",
    );
    if (!input) return;
    e.preventDefault();
    input.focus();
    input.select();
  }
}

/** Escape closes Settings if it's open, else closes the active non-Agent tab. */
function handleEscape(e: KeyboardEvent): void {
  if (e.key !== "Escape") return;
  // A surface that handles Escape itself (the File tab's find bar, the
  // Settings font picker's open list) owns it while open — it closes itself
  // (see `claimFindEscape`), so this must not also close the tab/settings
  // behind it.
  if (findOwnsEscape()) return;
  const s = useStore.getState();
  // The shortcuts sheet can open over anything, Settings and the palette
  // included. Its native `cancel` closes it (like the modals below), and
  // unlike them nothing behind it may go too, so it returns before the
  // palette and Settings are considered.
  if (s.shortcutsOpen) return;
  // Native <dialog> modals close themselves via their own `cancel` handler;
  // they don't stop propagation, so bail here or Escape would also tear down
  // the tab open behind the dialog.
  const modalOpen =
    s.deleteTarget ||
    s.renameTarget ||
    s.projectSettingsTarget ||
    s.removeProjectTarget ||
    s.linearDialogOpen;
  if (s.paletteOpen) useStore.setState({ paletteOpen: false });
  else if (s.settingsOpen) useStore.setState({ settingsOpen: false });
  else if (modalOpen) return;
  else if (s.activeTab !== "agent") closeTab(s.activeTab);
}

/** Registered once at the app root — see `App`. */
export function useGlobalShortcuts(): void {
  useEffect(() => {
    window.addEventListener("keydown", handleShortcut, true);
    document.addEventListener("keydown", handleEscape);
    return () => {
      window.removeEventListener("keydown", handleShortcut, true);
      document.removeEventListener("keydown", handleEscape);
    };
  }, []);
}
