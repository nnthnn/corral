import { useEffect } from "react";
import { closeTab, selectWorktree } from "../lib/actions";
import { DEFAULT_DIFF_FONT_SIZE, zoomDiffFont } from "../lib/diffFont";
import { findOwnsEscape } from "../lib/find";
import { toggleSetting } from "../lib/settings";
import { useStore, visibleWorktreeIds, worktreeTabIds } from "../store";

/** Whether `target` is a text-entry surface (input/textarea/select or
 * contenteditable), i.e. a field where the user is typing and a shortcut
 * shouldn't swallow the chord. */
function isTypingIntoField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement) {
    return ![
      "button",
      "submit",
      "reset",
      "checkbox",
      "radio",
      "range",
      "file",
      "color",
    ].includes(target.type);
  }
  return (
    target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
  );
}

/**
 * Ctrl/⌘ + 1–9 jumps to the Nth worktree in the sidebar; Ctrl/⌘ + [ / ]
 * steps to the prev/next worktree (wrapping around the ends). Ctrl/⌘ + Tab /
 * Shift+Tab cycles the center-pane tabs (Agent/Run/Setup/PR/Diff/File) within the
 * selected worktree, wrapping (but not while Settings or the command palette
 * is open). Ctrl/⌘ +/-/0 zooms the active terminal's
 * font. Ctrl/⌘ + Shift + R force-repaints the active terminal (fixes rare
 * WebGL rendering glitches). Ctrl/⌘ + Shift + D writes a diagnostic report of
 * the active terminal to a file (see `SessionManager.dumpActive`).
 * Ctrl/⌘ + K toggles the command palette; Ctrl/⌘
 * + , opens Settings. All fire on `keydown` in the capture phase, so they
 * beat the terminal (which only sees `keypress`-equivalent data). While the
 * File tab is active, +/-/0 zoom its font instead of the terminal's.
 */
function handleShortcut(e: KeyboardEvent): void {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const s = useStore.getState();

  if (e.shiftKey && e.key.toLowerCase() === "r") {
    e.preventDefault();
    s.sessionMgr?.repaintActive();
    return;
  }

  if (e.shiftKey && e.key.toLowerCase() === "d") {
    // A diagnostic file write, not a navigation key: leave it to the focused
    // field/dialog instead of swallowing the chord (Settings search, the
    // file find bar, a rename input…) and writing a dump from there.
    if (isTypingIntoField(e.target)) return;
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
    if (s.settingsOpen || s.paletteOpen) return;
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
  } else if (e.key.toLowerCase() === "k") {
    e.preventDefault();
    useStore.setState({ paletteOpen: !useStore.getState().paletteOpen });
  } else if (e.key.toLowerCase() === "f" && s.settingsOpen) {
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
  // The File tab's find bar owns Escape while it's open — it closes itself
  // (see `claimFindEscape`), so this must not also close the tab behind it.
  if (findOwnsEscape()) return;
  const s = useStore.getState();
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
