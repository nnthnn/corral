import { getCurrentWindow } from "@tauri-apps/api/window";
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
import { ShortcutsDialog } from "./components/ShortcutsDialog";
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
 * Clears the app-icon badge when the window comes back to the foreground.
 *
 * A dot means "something happened while you were elsewhere", so coming back
 * is answering it — no matter which worktree is selected, whether it's on
 * screen, or whether it still exists. Clicking a notification focuses the
 * window, so that path clears it too. This is the only clear path: selecting
 * a row deliberately does *not* clear it on its own, because a selection can
 * be made programmatically (focus restore after a removal, the join after
 * `corral new`) while you are not looking.
 *
 * Tauri's per-window `onFocusChanged`, not the DOM `focus` event: the latter
 * bubbles up from every inner element, so moving focus between a button and
 * the terminal would look like "you returned". `document.hasFocus()` (what
 * `maybeNotifyWaiting` checks) and this event agree on the case that matters —
 * the whole window gaining focus. Nothing recomputes a badge from the event;
 * it only ever clears, so a stray one costs nothing.
 */
function useClearBadgeOnFocus(): void {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (focused) clearNotificationBadge();
      })
      .then((stop) => {
        // The listener can resolve after this effect is torn down (StrictMode
        // double-mount, a fast unmount); drop it instead of leaking.
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => {
        /* no window API (tests, non-Tauri host): no badge to clear */
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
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
      <ShortcutsDialog />
      <CommandPalette />
      <ToastHost />
      <WindowControls />
    </div>
  );
}
