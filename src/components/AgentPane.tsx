import clsx from "clsx";
import { useShallow } from "zustand/react/shallow";
import { currentWt, sessionStatus, useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { AgentControls } from "./AgentControls";
import { Detail } from "./Detail";
import { TerminalHost } from "./TerminalHost";

/** The Agent pane's own toolbar, over its terminal: what the agent is doing,
 * and the controls that act on it. Run and Setup keep theirs in their panes
 * the same way. Drawn over a terminal or a running session; a stopped
 * worktree with no terminal gets `Detail`'s briefing alone, which carries its
 * own Start/Resume. */
function AgentToolbar({
  wt,
  status,
}: {
  wt: Worktree;
  status: { cls: string; label: string } | null;
}) {
  return (
    <div className="agent-toolbar flex h-10 shrink-0 items-center gap-2.5 border-b border-border px-3">
      {status && (
        <span
          className={clsx(
            "agent-toolbar-status min-w-0 truncate text-sub first-letter:uppercase",
            status.cls === "working" || status.cls === "waiting"
              ? "text-text"
              : "text-muted",
          )}
        >
          {status.label}
        </span>
      )}
      <div className="ml-auto">
        <AgentControls wt={wt} />
      </div>
    </div>
  );
}

export function AgentPane({ hidden }: { hidden: boolean }) {
  const wt = useStore(currentWt);
  const sessions = useStore((s) => s.sessions);
  const sessionMgr = useStore((s) => s.sessionMgr);
  const id = wt ? wtId(wt) : null;
  // sessionStatus builds a fresh { cls, label } object per call — useShallow
  // compares its fields instead of object identity, or Zustand's default
  // reference check would never consider two calls "equal" and loop forever
  // re-rendering once the store actually updates (see React's
  // useSyncExternalStore tearing-check retry behavior).
  const status = useStore(
    useShallow((s) => (id ? sessionStatus(s, id) : null)),
  );
  // Never read directly — `sessionMgr.has(id)` below reads a plain `Map`
  // owned by a class instance, invisible to React on its own. Subscribing
  // to this counter (bumped by `SessionManager` on every entry create/
  // dispose, see its own doc comment) is what actually forces `hasTerminal`
  // to be recomputed once the entry exists, instead of however long it
  // takes some unrelated store update to trigger the next render.
  useStore((s) => s.terminalsVersion);

  const running = id ? (sessions.get(id)?.running ?? false) : false;
  const hasTerminal = id ? (sessionMgr?.has(id) ?? false) : false;
  // A session can be `running` before its xterm entry exists — `start_session`
  // resolving (or a prior-life session discovered via `list_sessions` on
  // load) flips `running` true, but the terminal itself is created lazily
  // and asynchronously by `TerminalHost`'s effect right after. Keying
  // `showDetail` off `running` alone left that gap rendering neither Detail
  // nor a terminal — a blank pane the user saw as "the xterm disappears."
  // Requiring `hasTerminal` keeps Detail mounted (with its loading state,
  // see `loadingTerminal` below) through that whole gap instead.
  const showDetail = !wt || !hasTerminal;
  const loadingTerminal = running && !hasTerminal;

  return (
    <div id="agent-pane" className="tab-pane absolute inset-0" hidden={hidden}>
      {/* Over a terminal, and over the briefing's "Starting…" too: a
          session is `running` a moment before its terminal attaches, so the
          state and Stop are already in the toolbar there rather than waiting
          for the xterm. (The briefing keeps its own Start through that gap —
          see `TerminalHost`'s `loadingTerminal` — so this isn't the only way
          to act on a session whose terminal never attaches.) */}
      {wt && (hasTerminal || running) && (
        <AgentToolbar wt={wt} status={status} />
      )}
      <div className="relative flex-1 min-h-0">
        <TerminalHost />
        {/* Over the briefing only (a terminal's toolbar says it), and only
         * while stopped/done/exited — a running session's working/waiting
         * state already shows via the Agent tab's spinner and the sidebar's
         * status dot + attention cue. */}
        {status && !running && !hasTerminal && (
          <span
            className={clsx("status-chip status-chip-floating", status.cls)}
          >
            {status.label}
          </span>
        )}
        {showDetail && (
          <Detail wt={wt ?? null} loadingTerminal={loadingTerminal} />
        )}
      </div>
    </div>
  );
}
