import { useEffect, useRef } from "react";
import { restartAgent, restartFresh } from "../lib/agent-actions";
import {
  onSessionExit,
  onSessionOutput,
  onSessionStatus,
} from "../lib/session-events";
import { scheduleSettingsSave } from "../lib/settings";
import { SessionManager } from "../session";
import { useStore } from "../store";

/**
 * Owns `#terminals` and the one `SessionManager` for the app's lifetime.
 * Deliberately outside the render-reactive part of the tree: xterm.js writes
 * PTY output straight to its own canvas via `term.write()` on every
 * `session-output` event (see `session.ts`), so high-frequency output never
 * touches React's reconciler — this component only calls `show`/`hideAll`
 * when the *selection* changes, not on every byte of terminal output.
 */
export function TerminalHost() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const selectedId = useStore((s) => s.selectedId);
  // Derived boolean, not the whole `sessions` Map: `onSessionStatus` allocates
  // a new Map on every event, so subscribing to it re-ran the effect below
  // (and `show()`'s `focus()`) for status changes in *any* session — yanking
  // the caret out of the sidebar note editor, palette, or a dialog.
  const running = useStore((s) =>
    s.selectedId ? (s.sessions.get(s.selectedId)?.running ?? false) : false,
  );
  const activeTab = useStore((s) => s.activeTab);
  const settingsOpen = useStore((s) => s.settingsOpen);
  // `sessionMgr.has(selectedId)` in the effect below is only reactive through
  // this counter (bumped by `onTerminalsChanged` when an entry is created or
  // disposed). Without it, a worktree whose terminal is created *after* it was
  // selected — a preview/not-yet-running worktree, where `running` is false —
  // would leave the effect on its earlier `hideAll()` branch, so a live
  // session's output would never be revealed or replayed.
  const terminalsVersion = useStore((s) => s.terminalsVersion);

  useEffect(() => {
    if (!containerRef.current || useStore.getState().sessionMgr) return;
    const sessionMgr: SessionManager = new SessionManager({
      container: containerRef.current,
      fontSize: useStore.getState().settings.terminal_font_size,
      onFontSizeChange: (size) => {
        useStore.setState((s) => ({
          settings: { ...s.settings, terminal_font_size: size },
        }));
        scheduleSettingsSave();
      },
      fontFamily: useStore.getState().settings.terminal_font_family,
      onFontFamilyChange: (family) => {
        useStore.setState((s) => ({
          settings: { ...s.settings, terminal_font_family: family },
        }));
        scheduleSettingsSave();
      },
      onOutput: onSessionOutput,
      onExit: (id, code, killed) => {
        onSessionExit(id, code, killed);
        // The clean exit edge also stops a session that has no terminal yet
        // (it was never shown) from being polled by the pull loop.
        sessionMgr.forgetSession(id);
      },
      onRestart: restartAgent,
      onResumeFailed: restartFresh,
      onStatus: onSessionStatus,
      onInput: (id) => {
        const notifiedWaiting = new Set(useStore.getState().notifiedWaiting);
        notifiedWaiting.delete(id); // your input starts a new turn
        useStore.setState({ notifiedWaiting });
      },
      onTerminalsChanged: () => {
        useStore.setState((s) => ({
          terminalsVersion: s.terminalsVersion + 1,
        }));
      },
    });
    useStore.setState({ sessionMgr });
    // The manager is otherwise an app-lifetime singleton, but if this host
    // ever unmounts (HMR, a future "restart terminal host") let go of its
    // listeners and terminals instead of leaking them past the DOM node it
    // was mounted in.
    return () => sessionMgr.dispose();
  }, []);

  // `terminalsVersion` is in the deps list but not read syntactically: the
  // effect's `sessionMgr.has()` result is only reactive through it (see the
  // selector above), and Biome can't see through the method call.
  // biome-ignore lint/correctness/useExhaustiveDependencies: has() is reactive only via terminalsVersion
  useEffect(() => {
    const { sessionMgr } = useStore.getState();
    if (!sessionMgr) return;
    // The agent pane is only actually on screen when a worktree is selected,
    // the Agent tab is active, and Settings is closed. Any other combination
    // has `#agent-pane` `display:none`, so the terminal must be treated as
    // hidden: `hideAll()` clears `activeId`, which is what makes the
    // `session-output` listener defer (rather than render into a pane nobody
    // can see) and `show()` replay it on return.
    const agentVisible = !!selectedId && activeTab === "agent" && !settingsOpen;
    if (!agentVisible) {
      sessionMgr.hideAll();
      return;
    }
    if (!selectedId) return;
    // Re-run `show()` (not just on selection change) whenever the Agent tab
    // becomes active again: switching away hides `#agent-pane` via the
    // `hidden` DOM attribute, and this webkit2gtk build doesn't reliably
    // repaint the xterm canvas when its `display:none` ancestor is
    // unhidden — `show()`'s `fitActive()` forces the resize/redraw that
    // fixes it (same fix already relied on when switching worktrees).
    if (sessionMgr.has(selectedId) || running) sessionMgr.show(selectedId);
    else sessionMgr.hideAll();
  }, [selectedId, running, activeTab, settingsOpen, terminalsVersion]);

  return <div id="terminals" ref={containerRef} className="terminals h-full" />;
}
