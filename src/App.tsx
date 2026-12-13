import { useEffect } from "react";
import { ChangesPane } from "./components/ChangesPane";
import { CommandPalette } from "./components/CommandPalette";
import { DeleteDialog } from "./components/DeleteDialog";
import { LinearIssueDialog } from "./components/LinearIssueDialog";
import { MainPane } from "./components/MainPane";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { ProjectSettingsDialog } from "./components/ProjectSettingsDialog";
import { RemoveProjectDialog } from "./components/RemoveProjectDialog";
import { RenameDialog } from "./components/RenameDialog";
import { SettingsPanel } from "./components/SettingsPanel";
import { Sidebar } from "./components/Sidebar";
import { ToastHost } from "./components/ToastHost";
import { WindowControls } from "./components/WindowControls";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { clearNotificationBadge } from "./lib/notifications";
import { useStore } from "./store";

/**
 * Syncs store state to `document.body` classes that drive the collapsed-pane
 * and full-window-settings CSS overrides in `styles.css`. Those rules are
 * deliberately unlayered (outside any `@layer` block), same as `.app`'s own
 * `grid-template-columns` rule, so they win over it via ordinary cascade
 * specificity from a `body.*` ancestor selector — see the comment above them
 * in `styles.css`. Collapsing via width + overflow (not `display: none`)
 * works around a webkit2gtk repaint bug — see root `CLAUDE.md`.
 */
function usePaneCollapseSync(): void {
  const sidebarCollapsed = useStore((s) => s.settings.sidebar_collapsed);
  const changesCollapsed = useStore((s) => s.settings.changes_collapsed);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const needsCustomChrome = useStore((s) => s.needsCustomChrome);
  const macosOverlayTitleBar = useStore((s) => s.macosOverlayTitleBar);

  useEffect(() => {
    document.body.classList.toggle("sidebar-collapsed", sidebarCollapsed);
  }, [sidebarCollapsed]);

  useEffect(() => {
    document.body.classList.toggle("changes-collapsed", changesCollapsed);
  }, [changesCollapsed]);

  useEffect(() => {
    document.body.classList.toggle("settings-full", settingsOpen);
  }, [settingsOpen]);

  useEffect(() => {
    document.body.classList.toggle("has-window-controls", needsCustomChrome);
  }, [needsCustomChrome]);

  useEffect(() => {
    document.body.classList.toggle("has-macos-overlay", macosOverlayTitleBar);
  }, [macosOverlayTitleBar]);
}

/**
 * Clears the app-icon badge the moment the window regains focus.
 *
 * A dot means "something happened while you were elsewhere", so coming back
 * is answering it — no matter which worktree is selected, or whether it's on
 * screen. Clicking a notification focuses the window, so that path clears too.
 *
 * Web `focus` (rather than Tauri's `onFocusChanged`) on purpose: it's the same
 * signal `maybeNotifyWaiting`/`notifyExit` already use via `document.hasFocus()`
 * to decide a notification is warranted, and it needs no extra permission or
 * event listener to keep working. Re-focusing this window doesn't trigger an
 * app-wide re-badge because nothing recomputes the badge from store state —
 * only a new notification sets it.
 */
function useClearBadgeOnFocus(): void {
  useEffect(() => {
    const clear = () => clearNotificationBadge();
    window.addEventListener("focus", clear);
    return () => window.removeEventListener("focus", clear);
  }, []);
}

/**
 * Blocks the bogus "already hovering" state webkit2gtk springs on whatever
 * element the OS cursor rests over the instant this window regains focus —
 * even via a purely keyboard/WM-driven focus change with no real mouse
 * movement (e.g. alt-tab, or a Hyprland keybind). Adds `body.suspend-hover`
 * (see `styles.css`, which turns off `pointer-events` — and with it,
 * `:hover` matching — site-wide) the instant focus is lost, and only lifts
 * it on a real `mousemove`, never merely on refocus. Without this, a
 * hover-only control (e.g. a sidebar row's remove button, which crossfades
 * with its status icon on hover) springs open on refocus and stays stuck
 * open indefinitely, since nothing else clears it until the mouse actually
 * moves again.
 */
function useSuspendHoverOnBlur(): void {
  useEffect(() => {
    const suspend = () => document.body.classList.add("suspend-hover");
    const resume = () => document.body.classList.remove("suspend-hover");
    window.addEventListener("blur", suspend);
    window.addEventListener("mousemove", resume);
    return () => {
      window.removeEventListener("blur", suspend);
      window.removeEventListener("mousemove", resume);
    };
  }, []);
}

export function App() {
  usePaneCollapseSync();
  useClearBadgeOnFocus();
  useSuspendHoverOnBlur();
  useGlobalShortcuts();
  const sidebarWidth = useStore((s) => s.settings.sidebar_width);
  const changesWidth = useStore((s) => s.settings.changes_width);

  return (
    <div
      className="app grid h-screen"
      style={
        {
          "--sidebar-width": `${sidebarWidth}px`,
          "--changes-width": `${changesWidth}px`,
        } as React.CSSProperties
      }
    >
      <Sidebar />
      <MainPane />
      <ChangesPane />
      {/* A sibling of the panes, not a child of `MainPane`: Settings replaces
       * the whole window, so its geometry must come from the window rather
       * than from one column of `.app`'s three-pane grid. Inside `MainPane` it
       * inherited that grid's track, and the macOS sidebar floor pushed it a
       * track-width in from the left. */}
      <SettingsPanel />
      <RenameDialog />
      <DeleteDialog />
      <ProjectSettingsDialog />
      <RemoveProjectDialog />
      <NewProjectDialog />
      <LinearIssueDialog />
      <CommandPalette />
      <ToastHost />
      <WindowControls />
    </div>
  );
}
