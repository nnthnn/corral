import clsx from "clsx";
import {
  AlertTriangle,
  CircleX,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  X,
} from "lucide-react";
import { useRef } from "react";
import { useHoverIntent } from "../hooks/useHoverIntent";
import { summarizeChecks } from "../lib/checks";
import { resolvePr } from "../lib/pr";
import { sessionStatus, useStore, wantsAttention } from "../store";
import type { ChecksSummary, Worktree } from "../types";
import {
  type AgentMark,
  agentMark,
  isMergeComplete,
  type RowPrMark,
  rowDiff,
  rowPrMark,
  worktreeTitle,
  wtId,
} from "../utils";
import { BullSpinner } from "./BullSpinner";
import { Button } from "./Button";
import { Highlight } from "./Highlight";
import { LassoSpinner } from "./LassoSpinner";
import { WagonWheelSpinner } from "./spinners";
import { WorktreeHoverCard } from "./WorktreeHoverCard";

/** The row's left mark: what its agent is doing. Blank with no session, so
 * the marks that are there stand out. */
const STOPPED_TITLE = {
  stopped: "Agent stopped",
  exited: "Agent exited with an error",
  saved: "Session saved from an earlier run",
};

function AgentStateMark({
  mark,
  exitLabel,
}: {
  mark: AgentMark;
  /** `sessionStatus`'s label for an error exit ("exited (1)"), as its title. */
  exitLabel?: string;
}) {
  const box = "inline-flex flex-none size-5.5 items-center justify-center";
  if (mark === "working") {
    return (
      <span className={box} title="Working">
        <BullSpinner />
      </span>
    );
  }
  if (mark === "waiting") {
    return (
      <span className={box} title="Waiting for you">
        <span className="size-2 rounded-full bg-warning shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-warning)_25%,transparent)]" />
      </span>
    );
  }
  if (mark === "stopped" || mark === "exited" || mark === "saved") {
    // One ring, three readings: an error exit is red so a crash doesn't pass
    // for a finished run; the title says which of the other two it is.
    return (
      <span className={box} title={exitLabel ?? STOPPED_TITLE[mark]}>
        <span
          className={clsx(
            "size-[7px] rounded-full border-[1.5px]",
            mark === "exited" ? "border-danger" : "border-muted",
          )}
        />
      </span>
    );
  }
  return <span className={box} aria-hidden />;
}

/** Colour on every row, not just the selected one. The old line counts faded
 * to grey off the active row (a diff is only interesting where you're
 * looking); a PR's state is the opposite — a failed check is worth seeing on
 * a row you're *not* looking at — so don't restore that fade here. */
const PR_TONE: Record<
  RowPrMark["tone"],
  { Icon: typeof GitPullRequest | null; className: string; label: string }
> = {
  merged: { Icon: GitMerge, className: "text-decorative", label: "merged" },
  closed: {
    Icon: GitPullRequestClosed,
    className: "text-muted",
    label: "closed",
  },
  failed: { Icon: CircleX, className: "text-danger", label: "checks failed" },
  running: { Icon: null, className: "text-warning", label: "checks running" },
  draft: { Icon: GitPullRequestDraft, className: "text-muted", label: "draft" },
  open: { Icon: GitPullRequest, className: "text-success", label: "open" },
};

/** The row's PR, coloured by what needs doing. */
function PrMark({ mark }: { mark: RowPrMark }) {
  const { Icon, className, label } = PR_TONE[mark.tone];
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1 font-mono text-label",
        className,
      )}
      title={`PR #${mark.number} ${label}`}
    >
      {Icon ? <Icon size={12} /> : <LassoSpinner className="size-3" />}#
      {mark.number}
    </span>
  );
}

interface WorktreeRowProps {
  wt: Worktree;
  filterText: string;
  active: boolean;
  onSelect: (id: string) => void;
  onRemove: (wt: Worktree) => void;
  /** `Ctrl+N` number to show in place of the agent mark while Ctrl is held
   * (`useCtrlHoldHint` in `WorktreeTree`). Undefined = the agent mark. */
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
  const mergeComplete = isMergeComplete(wt.status, prInfo, justMerged);
  const sessionLabel = useStore((s) => sessionStatus(s, id)?.label);
  const sessionCls = useStore((s) => sessionStatus(s, id)?.cls);
  const agent = agentMark(
    sessionCls && sessionLabel
      ? { cls: sessionCls, label: sessionLabel }
      : null,
    wt.has_resumable_session,
  );
  const attention = useStore((s) => wantsAttention(s, id));
  const running = useStore((s) => s.run.get(id)?.running ?? false);
  const liveChecks = useStore((s) => s.checksByWtId.get(id));
  const checks: ChecksSummary | null = liveChecks
    ? summarizeChecks(liveChecks)
    : (wt.pr_checks ?? null);
  const unread = useStore((s) => s.unreadOutput.has(id) && id !== s.selectedId);
  const removing = useStore((s) => s.removingIds.has(id));
  const resurrected = useStore((s) => s.rowResurrection.has(id));
  const prMark = rowPrMark(prInfo, checks, mergeComplete);
  // No PR: the line counts, quietly, so unpushed work still shows.
  const diff = prMark ? null : rowDiff(wt.status);
  // A `null` status reads as broken, as it always has in the sidebar
  // (`deriveLifecycleState`'s "broken"; see `isUnregistered` for the stricter
  // test other surfaces use): say so where the PR would be.
  const broken = wt.status === null;
  const conflict = !mergeComplete && !!wt.status?.conflicts_with_base;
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
        // Two different questions, on purpose. `attention` is the triage
        // cue (`wantsAttention`): waiting, not selected, not yet seen, and
        // it is what the bell filter and the name's full brightness follow.
        // `waiting` is the plain fact, selected or seen or not, and only
        // sets the semibold title beside the amber mark that says why.
        attention && "attention",
        unread && "unread",
        agent === "waiting" && "waiting",
        mergeComplete && "done",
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
        <AgentStateMark
          mark={agent}
          exitLabel={
            agent === "exited" && sessionLabel
              ? `Agent ${sessionLabel}`
              : undefined
          }
        />
      )}
      <span className="wt-name flex-1 min-w-0 whitespace-nowrap overflow-hidden text-ellipsis">
        <Highlight text={worktreeTitle(wt)} needle={filterText} />
      </span>
      <span className="wt-side grid flex-none justify-items-end items-center">
        <span className="wt-side-status col-start-1 row-start-1 flex items-center gap-1.5 transition-opacity duration-100 group-hover:opacity-0">
          {running && (
            <span title="Run command active">
              <WagonWheelSpinner className="size-3.5" />
            </span>
          )}
          {conflict && (
            <span title="Would conflict with the base branch">
              <AlertTriangle size={13} className="text-warning" />
            </span>
          )}
          {broken ? (
            <span title="Not a git repository: safe to remove">
              <AlertTriangle size={13} className="text-danger" />
            </span>
          ) : prMark ? (
            <PrMark mark={prMark} />
          ) : (
            diff && (
              <span
                className="font-mono text-label text-muted"
                title="Lines changed, no PR yet"
              >
                {diff.added > 0 && `+${diff.added}`}
                {diff.added > 0 && diff.removed > 0 && " "}
                {diff.removed > 0 && `−${diff.removed}`}
              </span>
            )
          )}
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
          anchorRect={anchorRectRef.current}
          onMouseEnter={hover.cancelClose}
          onMouseLeave={hover.scheduleClose}
        />
      )}
    </div>
  );
}
