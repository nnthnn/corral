import clsx from "clsx";
import {
  AlertTriangle,
  CircleX,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Pin,
  PinOff,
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
  shortcutLabel,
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

export function AgentStateMark({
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

/** What a worktree's row marks say: its agent, its PR (or, without one, its
 * line counts), and whether it's broken or would conflict. Shared by the
 * sidebar row and the command palette's worktree rows, so the two can't
 * disagree about a worktree's state. */
export function useWorktreeMarks(wt: Worktree) {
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
  const liveChecks = useStore((s) => s.checksByWtId.get(id));
  const checks: ChecksSummary | null = liveChecks
    ? summarizeChecks(liveChecks)
    : (wt.pr_checks ?? null);
  const prMark = rowPrMark(prInfo, checks, mergeComplete);
  return {
    agent,
    /** `sessionStatus`'s label for an error exit, as the mark's title. */
    exitLabel:
      agent === "exited" && sessionLabel ? `Agent ${sessionLabel}` : undefined,
    mergeComplete,
    prMark,
    // No PR: the line counts, quietly, so unpushed work still shows.
    diff: prMark ? null : rowDiff(wt.status),
    // A `null` status reads as broken, as it always has in the sidebar
    // (`deriveLifecycleState`'s "broken"; see `isUnregistered` for the
    // stricter test other surfaces use): say so where the PR would be.
    broken: wt.status === null,
    conflict: !mergeComplete && !!wt.status?.conflicts_with_base,
  };
}

/** The right-hand state of a row: broken, else the PR, else line counts. */
export function WorktreeStateMark({
  marks,
}: {
  marks: Pick<
    ReturnType<typeof useWorktreeMarks>,
    "broken" | "prMark" | "diff"
  >;
}) {
  const { broken, prMark, diff } = marks;
  if (broken) {
    return (
      <span title="Not a git repository: safe to remove">
        <AlertTriangle size={13} className="text-danger" />
      </span>
    );
  }
  if (prMark) return <PrMark mark={prMark} />;
  if (!diff) return null;
  return (
    <span
      className="font-mono text-label text-muted"
      title="Lines changed, no PR yet"
    >
      {diff.added > 0 && `+${diff.added}`}
      {diff.added > 0 && diff.removed > 0 && " "}
      {diff.removed > 0 && `−${diff.removed}`}
    </span>
  );
}

interface WorktreeRowProps {
  wt: Worktree;
  filterText: string;
  active: boolean;
  onSelect: (id: string) => void;
  onRemove: (wt: Worktree) => void;
  /** Whether the row is pinned to the top of the sidebar: sets the hover
   * button to Unpin and shows the project name, since a pinned row sits
   * outside its project's group. */
  pinned?: boolean;
  /** Shows the hover Pin/Unpin button when given. */
  onTogglePin?: (id: string) => void;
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
  pinned = false,
  onTogglePin,
  shortcutNumber,
}: WorktreeRowProps) {
  const id = wtId(wt);
  const marks = useWorktreeMarks(wt);
  const { agent, exitLabel, mergeComplete, conflict } = marks;
  const attention = useStore((s) => wantsAttention(s, id));
  const running = useStore((s) => s.run.get(id)?.running ?? false);
  const unread = useStore((s) => s.unreadOutput.has(id) && id !== s.selectedId);
  const removing = useStore((s) => s.removingIds.has(id));
  const resurrected = useStore((s) => s.rowResurrection.has(id));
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
        // Ignore keys bubbled from the nested pin/remove buttons — otherwise our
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
          title={shortcutLabel(String(shortcutNumber))}
        >
          {shortcutNumber}
        </span>
      ) : (
        <AgentStateMark mark={agent} exitLabel={exitLabel} />
      )}
      {pinned ? (
        // A pinned row sits outside its project's group, so it names the
        // project. The title gives way first: the project is short, and
        // without it two pinned rows of the same name can't be told apart.
        <span className="flex-1 min-w-0 flex items-baseline gap-1.5">
          <span className="wt-name min-w-0 whitespace-nowrap overflow-hidden text-ellipsis">
            <Highlight text={worktreeTitle(wt)} needle={filterText} />
          </span>
          <span className="wt-project flex-none max-w-[45%] whitespace-nowrap overflow-hidden text-ellipsis text-label text-muted">
            <Highlight text={wt.project} needle={filterText} />
          </span>
        </span>
      ) : (
        <span className="wt-name flex-1 min-w-0 whitespace-nowrap overflow-hidden text-ellipsis">
          <Highlight text={worktreeTitle(wt)} needle={filterText} />
        </span>
      )}
      <span className="wt-side grid flex-none justify-items-end items-center">
        <span className="wt-side-status col-start-1 row-start-1 flex items-center gap-1.5 group-hover:hidden group-has-[:focus-visible]:hidden">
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
          <WorktreeStateMark marks={marks} />
        </span>
        {/* Swapped in on hover rather than overlaid: two buttons are wider
         * than most status slots, and reserving their width on every row
         * would cut every title short for a control only one row shows.
         * Keyboard focus on the row shows them too, so Tab can reach them. */}
        <span className="col-start-1 row-start-1 hidden items-center group-hover:flex group-has-[:focus-visible]:flex">
          {onTogglePin && (
            <Button
              variant="ghost"
              square
              className="text-muted hover:text-text"
              aria-label={pinned ? `Unpin ${id}` : `Pin ${id} to the top`}
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(id);
              }}
            >
              {pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </Button>
          )}
          <Button
            variant="ghost-danger"
            square
            className="text-muted hover:text-danger"
            aria-label={`Remove ${id}`}
            onClick={(e) => {
              e.stopPropagation();
              onRemove(wt);
            }}
          >
            <X size={14} />
          </Button>
        </span>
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
