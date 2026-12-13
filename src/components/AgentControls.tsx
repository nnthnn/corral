import {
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
import { Tooltip } from "./Tooltip";

/** Start/Resume, New session, Stop, and Repaint for the selected worktree.
 *
 * These sit pinned to the tab bar's right edge rather than in the main
 * column's header: they act on the *terminal* the active tab shows (start and
 * stop its agent, or redraw it), so keeping them in that row puts them next
 * to the tab they act on (and leaves the header for worktree-level actions).
 *
 * `wt` is the current selection; `null` renders an empty row of the same
 * height so the bar doesn't resize when nothing is selected. */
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
  // that helps (Remove). Render the empty row so the toolbar doesn't resize.
  if (isUnregistered(wt)) {
    return <div className="agent-controls ml-auto shrink-0" />;
  }

  return (
    <div className="agent-controls ml-auto flex shrink-0 items-center gap-1.5 pl-3">
      {running ? (
        <Tooltip label="Stop agent">
          <Button
            variant="ghost"
            icon
            aria-label="Stop agent"
            onClick={() => stopAgent(id)}
          >
            <Square size={16} />
          </Button>
        </Tooltip>
      ) : suppressStart ? (
        <Button
          disabled
          icon
          className="opacity-0"
          onMouseLeave={() => setSuppressStart(false)}
        >
          {wt.has_resumable_session ? (
            <StepForward size={16} />
          ) : (
            <Play size={16} />
          )}
        </Button>
      ) : starting ? (
        <Tooltip label="Starting…">
          <Button disabled icon aria-label="Starting">
            <Loader2 size={16} className="animate-spin" />
          </Button>
        </Tooltip>
      ) : (
        <>
          <Tooltip label={agentButtonLabel(wt)}>
            {/* Red (primary) by default — it's the CTA that gets an agent
             * moving. A merged worktree has nothing left to do, so there it
             * drops to a plain ghost (see `merged` above). */}
            <Button
              variant={merged ? "ghost" : "primary"}
              icon
              aria-label={agentButtonLabel(wt)}
              onClick={() => startAgent(wt)}
            >
              {wt.has_resumable_session ? (
                <StepForward size={16} />
              ) : (
                <Play size={16} />
              )}
            </Button>
          </Tooltip>
          <Tooltip label="New session">
            <Button
              variant="ghost"
              icon
              aria-label="New session"
              onClick={() => startAgent(wt, true)}
            >
              <Plus size={16} />
            </Button>
          </Tooltip>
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
    </div>
  );
}
