import clsx from "clsx";
import { X } from "lucide-react";
import { useRef } from "react";
import { useHoverIntent } from "../hooks/useHoverIntent";
import { summarizeChecks } from "../lib/checks";
import { resolvePr } from "../lib/pr";
import { sessionStatus, useStore, wantsAttention } from "../store";
import type { ChecksSummary, Worktree } from "../types";
import {
  deriveLifecycleState,
  isMergeComplete,
  rightSlotIndicator,
  worktreeTitle,
  wtId,
} from "../utils";
import { Button } from "./Button";
import { FeatureStatusIcon } from "./FeatureStatusIcon";
import { Highlight } from "./Highlight";
import { RightSlotIndicator } from "./RightSlotIndicator";
import { WorktreeHoverCard } from "./WorktreeHoverCard";

interface WorktreeRowProps {
  wt: Worktree;
  filterText: string;
  active: boolean;
  onSelect: (id: string) => void;
  onRemove: (wt: Worktree) => void;
  /** `Ctrl+N` number to show in place of the git-status icon while Ctrl is
   * held (`useCtrlHoldHint` in `WorktreeTree`). Undefined = normal icon. */
  shortcutNumber?: number;
}

export function WorktreeRow({
  wt,
  filterText,
  active,
  onSelect,
  onRemove,
  shortcutNumber,
}: WorktreeRowProps) {
  const id = wtId(wt);
  // Prefer the live per-worktree fetch over the coarse 5-minute background
  // poll's `wt.pr_state` — see `resolvePr`, which every "is this merged?"
  // surface shares so they can't disagree about which value wins.
  const prByWtId = useStore((s) => s.prByWtId);
  const prInfo = resolvePr(wt, prByWtId).info;
  const justMerged = useStore((s) => s.justMergedIds.has(id));
  const status = deriveLifecycleState(wt.status, prInfo, justMerged);
  const mergeComplete = isMergeComplete(wt.status, prInfo, justMerged);
  const working = useStore((s) => sessionStatus(s, id)?.cls === "working");
  const attention = useStore((s) => wantsAttention(s, id));
  const running = useStore((s) => s.run.get(id)?.running ?? false);
  // Live per-check data, when this worktree has been selected (the PR tab /
  // `usePrChecksPolling` populate it) — summarised on the fly so the sidebar
  // shows the freshest state. Falls back to the backend's coarse 5-minute
  // poll summary for rows never selected this app-run.
  const liveChecks = useStore((s) => s.checksByWtId.get(id));
  const checks: ChecksSummary | null = liveChecks
    ? summarizeChecks(liveChecks)
    : (wt.pr_checks ?? null);
  const unread = useStore((s) => s.unreadOutput.has(id) && id !== s.selectedId);
  const removing = useStore((s) => s.removingIds.has(id));
  // A failed removal puts the row back: it plays the collapse in reverse out
  // of `exiting` instead of popping in. `WorktreeTree` drops the id from
  // `rowResurrection` (and the row from `removingIds`) if it's still there
  // once the slide-in has played, so a later removal animates normally.
  const resurrected = useStore((s) => s.rowResurrection.has(id));
  const indicator = rightSlotIndicator(
    wt.status,
    attention,
    running,
    checks,
    mergeComplete,
  );
  const rowRef = useRef<HTMLDivElement>(null);
  const anchorRectRef = useRef<DOMRect | null>(null);
  const hover = useHoverIntent();

  function captureAnchor() {
    if (rowRef.current)
      anchorRectRef.current = rowRef.current.getBoundingClientRect();
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: nests the real remove <button> below, invalid inside a <button>
    <div
      ref={rowRef}
      className={clsx(
        "wt-item group cursor-pointer",
        active && "active",
        attention && "attention",
        unread && "unread",
        removing && !resurrected && "exiting",
      )}
      role="button"
      aria-label={worktreeTitle(wt)}
      tabIndex={0}
      onClick={() => onSelect(id)}
      onKeyDown={(e) => {
        // Ignore keys bubbled from the nested remove button — otherwise our
        // preventDefault() cancels its Enter/Space activation.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(id);
        }
      }}
      onMouseEnter={() => {
        captureAnchor();
        hover.scheduleOpen();
      }}
      onMouseLeave={hover.scheduleClose}
      onFocus={() => {
        captureAnchor();
        hover.openNow();
      }}
      onBlur={hover.scheduleClose}
    >
      {shortcutNumber !== undefined ? (
        <span
          className="inline-flex flex-none size-5.5 items-center justify-center rounded-sm border border-border bg-surface-2 font-mono text-label font-semibold text-primary"
          title={`Ctrl+${shortcutNumber}`}
        >
          {shortcutNumber}
        </span>
      ) : (
        <FeatureStatusIcon status={status} working={working} />
      )}
      <span className="wt-name flex-1 min-w-0 whitespace-nowrap overflow-hidden text-ellipsis">
        <Highlight text={worktreeTitle(wt)} needle={filterText} />
      </span>
      <span className="wt-side grid flex-none justify-items-end items-center">
        <span className="wt-side-status col-start-1 row-start-1 flex items-center gap-1 transition-opacity duration-100 group-hover:opacity-0">
          <RightSlotIndicator indicator={indicator} />
        </span>
        <Button
          variant="ghost-danger"
          square
          className="col-start-1 row-start-1 text-muted opacity-0 pointer-events-none transition-opacity duration-100 group-hover:opacity-100 group-hover:pointer-events-auto hover:text-danger"
          aria-label={`Remove ${id}`}
          onClick={(e) => {
            e.stopPropagation();
            onRemove(wt);
          }}
        >
          <X size={14} />
        </Button>
      </span>
      {hover.open && anchorRectRef.current && (
        <WorktreeHoverCard
          wt={wt}
          status={status}
          anchorRect={anchorRectRef.current}
          onMouseEnter={hover.cancelClose}
          onMouseLeave={hover.scheduleClose}
        />
      )}
    </div>
  );
}
