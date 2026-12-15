import clsx from "clsx";
import {
  Bug,
  Loader2,
  Play,
  Plus,
  RotateCw,
  Square,
  StepForward,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { agentButtonLabel, startAgent, stopAgent } from "../lib/agent-actions";
import { settledPrInfo } from "../lib/pr";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { isMergeComplete, isUnregistered, wtId } from "../utils";
import { Button } from "./Button";
import { PANE_BUTTON } from "./PaneToolbar";
import { Tooltip } from "./Tooltip";

/** Start/Resume, New session, Stop, and Repaint for the selected worktree.
 *
 * These live in the Agent pane's own toolbar (`AgentPane`), the way Run and
 * Setup keep their controls in their panes: they act on the agent's terminal,
 * so they show only where that terminal does. They used to sit at the tab
 * bar's right edge, where they showed on every tab — Start beside the PR, a
 * terminal repaint over the Run log.
 *
 * Labelled rather than icon-only: Start/Resume is the pane's main action, and
 * a red play glyph alone didn't say which of the two it would do.
 *
 * `wt` is the current selection; `null` renders nothing. */
export function AgentControls({ wt }: { wt: Worktree | null }) {
  const id = wt ? wtId(wt) : null;
  const running = useStore(
    (s) => !!id && (s.sessions.get(id)?.running ?? false),
  );
  const starting = useStore((s) => !!id && s.startingIds.has(id));
  // The same "done" rule Detail's "Merged into main." splash uses, so the
  // button and that page can't disagree: once the work has landed there's
  // nothing to resume, and a red CTA would invite the user onto a finished
  // branch.
  const justMerged = useStore((s) =>
    wt ? s.justMergedIds.has(wtId(wt)) : false,
  );
  const merged = useStore((s) =>
    wt
      ? isMergeComplete(wt.status, settledPrInfo(wt, s.prByWtId), justMerged)
      : false,
  );
  // Stopping the agent removes the Stop button, and the Start/Resume button
  // takes its place at the same spot — suppress it briefly so a click that
  // lands right after Stop can't instantly restart it. This used to clear
  // only on `onMouseLeave`, which left the button permanently invisible
  // whenever that event didn't fire (e.g. the pointer never actually left
  // the button's bounds after the click) — the only way out was switching
  // worktrees and back. A short timer clears it deterministically instead,
  // regardless of pointer movement; `onMouseLeave` still clears it early for
  // the common case of the pointer actually moving away.
  const wasRunningRef = useRef(running);
  const [suppressStart, setSuppressStart] = useState(false);
  useEffect(() => {
    if (wasRunningRef.current && !running) {
      setSuppressStart(true);
      const timer = setTimeout(() => setSuppressStart(false), 400);
      wasRunningRef.current = running;
      return () => clearTimeout(timer);
    }
    wasRunningRef.current = running;
  }, [running]);
  // `id` isn't read in the body — it's a reset trigger for switching worktrees.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset-on-key-change
  useEffect(() => setSuppressStart(false), [id]);

  if (!wt || !id) return null;

  // A leftover directory has no repo to start an agent in — `start_session`
  // would just fail, and the pane's own state already offers the one action
  // that helps (Remove).
  if (isUnregistered(wt)) {
    return null;
  }

  return (
    <div className="agent-controls flex shrink-0 items-center gap-1.5">
      {running ? (
        <Button
          variant="ghost"
          className={PANE_BUTTON}
          onClick={() => stopAgent(id)}
        >
          <Square size={14} />
          Stop agent
        </Button>
      ) : suppressStart ? (
        // Holds Start's place, invisible, for a beat after Stop (see
        // `suppressStart`), so a double click can't restart the agent.
        <Button
          disabled
          aria-hidden
          tabIndex={-1}
          className={clsx(PANE_BUTTON, "opacity-0")}
          onMouseLeave={() => setSuppressStart(false)}
        >
          {wt.has_resumable_session ? (
            <StepForward size={14} />
          ) : (
            <Play size={14} />
          )}
          {agentButtonLabel(wt)}
        </Button>
      ) : starting ? (
        <Button disabled className={PANE_BUTTON}>
          <Loader2 size={14} className="animate-spin" />
          Starting…
        </Button>
      ) : (
        <>
          {/* Red (primary) by default — it's the CTA that gets an agent
           * moving. A merged worktree has nothing left to do, so there it
           * drops to a plain ghost (see `merged` above). */}
          <Button
            variant={merged ? "ghost" : "primary"}
            className={PANE_BUTTON}
            onClick={() => startAgent(wt)}
          >
            {wt.has_resumable_session ? (
              <StepForward size={14} />
            ) : (
              <Play size={14} />
            )}
            {agentButtonLabel(wt)}
          </Button>
          <Button
            variant="ghost"
            className={PANE_BUTTON}
            onClick={() => startAgent(wt, true)}
          >
            <Plus size={14} />
            New session
          </Button>
        </>
      )}
      <Tooltip label="Repaint terminal (Ctrl/Cmd+Shift+R)">
        <Button
          variant="ghost"
          icon
          aria-label="Repaint terminal"
          onClick={() => useStore.getState().sessionMgr?.repaintActive()}
        >
          <RotateCw size={16} />
        </Button>
      </Tooltip>
      <Tooltip label="Report terminal state to a file (Ctrl/Cmd+Shift+D)">
        <Button
          variant="ghost"
          icon
          aria-label="Dump terminal state to a file"
          onClick={() => void useStore.getState().sessionMgr?.dumpActive()}
        >
          <Bug size={16} />
        </Button>
      </Tooltip>
    </div>
  );
}
