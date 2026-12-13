import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CircleDot,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Pencil,
  Play,
  Trash2,
} from "lucide-react";
import { agentButtonLabel, startAgent } from "../lib/agent-actions";
import { summarizeChecks } from "../lib/checks";
import { settledPrInfo } from "../lib/pr";
import { openDeleteDialog } from "../lib/worktrees";
import { useStore } from "../store";
import type { ChecksSummary, GitStatus, PrInfo, Worktree } from "../types";
import {
  relativeTime,
  shortenPath,
  summarizeText,
  worktreeTitle,
  wtId,
} from "../utils";
import { Button } from "./Button";
import { PrStatusBadge } from "./PrStatusBadge";

/** Said of the base when its name isn't known yet (`store.changes` hasn't
 * answered): the hover card's phrase for the same gap. */
const UNKNOWN_BASE = "the base branch";

type Tone = "danger" | "warning" | "success";

const TONE_CLASS: Record<Tone, string> = {
  danger: "text-danger",
  warning: "text-warning",
  success: "text-success",
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The checks' verdict in a few words, with the tone to show it in. `null`
 * when there is nothing to say (no checks configured, or not fetched). */
export function checksVerdict(
  checks: ChecksSummary | null,
): { text: string; tone: Tone } | null {
  if (!checks || checks.total === 0) return null;
  if (checks.failed > 0)
    return {
      text: `${plural(checks.failed, "check")} failing`,
      tone: "danger",
    };
  if (checks.pending > 0)
    return {
      text: `${plural(checks.pending, "check")} running`,
      tone: "warning",
    };
  return { text: `${plural(checks.total, "check")} passing`, tone: "success" };
}

/** The "where was I" briefing a worktree with no running agent shows in place
 * of its terminal: the worktree's name and branch, what state the work is in
 * (last activity or commit, commits ahead of base, uncommitted files, the PR),
 * the sidebar note, and what to do next. Everything here is data the sidebar
 * row, hover card and header already have; this gathers it where the user
 * lands when they come back to a worktree.
 *
 * `merged` (`isMergeComplete`, decided by `Detail`) is the same briefing with
 * everything about work still to land left out, and Remove in place of
 * Start/Resume, since nothing is left to resume. */
export function AgentBriefing({
  wt,
  starting,
  merged,
}: {
  wt: Worktree;
  starting: boolean;
  merged: boolean;
}) {
  const id = wtId(wt);
  // `store.changes` describes the selected worktree only; this pane is always
  // the selected one, but guard anyway so a stale slice can't name the wrong
  // base.
  const base = useStore((s) =>
    s.selectedId === id ? (s.changes?.base ?? null) : null,
  );
  const baseName = base ?? UNKNOWN_BASE;

  return (
    <div className="detail-inner m-auto flex w-[30rem] max-w-full flex-col gap-4 px-6 py-6 text-left">
      <BriefingHeader wt={wt} merged={merged} baseName={baseName} />
      {wt.status && (
        <BriefingFacts
          wt={wt}
          status={wt.status}
          merged={merged}
          baseName={baseName}
        />
      )}
      {wt.note.trim() && (
        <p className="m-0 flex items-start gap-2 text-sub leading-relaxed text-muted">
          <Pencil size={14} className="mt-[3px] flex-none" aria-hidden />
          <span className="min-w-0 break-words">{wt.note}</span>
        </p>
      )}
      <BriefingActions wt={wt} merged={merged} starting={starting} />
    </div>
  );
}

/** The status line, the worktree's name, and its branch. */
function BriefingHeader({
  wt,
  merged,
  baseName,
}: {
  wt: Worktree;
  merged: boolean;
  baseName: string;
}) {
  const s = wt.status;
  return (
    <>
      {merged ? (
        <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sub">
          <Check size={14} className="flex-none text-success" aria-hidden />
          {/* The base's real name once known, never a guessed "main": a
              branch cut from anything else would be told the wrong thing. */}
          <span className="text-success">{`Merged into ${baseName}.`}</span>
          <span className="text-muted">Handled. Clear it out.</span>
        </p>
      ) : (
        <p className="m-0 text-sub text-muted">No agent in this pen.</p>
      )}
      <div className="flex flex-col gap-1.5">
        <h2 className="m-0 break-words text-[20px] font-semibold leading-tight text-text">
          {worktreeTitle(wt)}
        </h2>
        <div className="flex min-w-0 items-center gap-2 font-mono text-[12px]">
          <GitBranch size={13} className="flex-none text-muted" aria-hidden />
          <span className="min-w-0 truncate text-text/80">{wt.branch}</span>
          {/* The delta is the work still to land, so a merged branch has none
              worth showing (a squash merge would still report its commits). */}
          {!merged && s && (s.base_added > 0 || s.base_removed > 0) && (
            <span className="inline-flex shrink-0 items-baseline gap-1">
              <span className="stat-add">{`+${s.base_added}`}</span>
              <span className="stat-del">{`-${s.base_removed}`}</span>
            </span>
          )}
        </div>
      </div>
    </>
  );
}

/** The card: what the agent (or the branch) last did, then the branch's state
 * as a short list. */
function BriefingFacts({
  wt,
  status: s,
  merged,
  baseName,
}: {
  wt: Worktree;
  status: GitStatus;
  merged: boolean;
  baseName: string;
}) {
  const id = wtId(wt);
  const summary = useStore((st) => st.sessions.get(id)?.last_summary ?? null);
  const liveChecks = useStore((st) => st.checksByWtId.get(id));
  const prByWtId = useStore((st) => st.prByWtId);
  // Live per-check data when it's been fetched, else the poll's coarse
  // summary: the same precedence the sidebar row uses.
  const checks: ChecksSummary | null = liveChecks
    ? summarizeChecks(liveChecks)
    : (wt.pr_checks ?? null);
  const verdict = checksVerdict(checks);
  const shownPr = shownPrFor(settledPrInfo(wt, prByWtId), merged);
  const dirty = s.staged + s.modified + s.untracked;

  // The agent's own summary first. Failing that, the branch's last commit, but
  // only while there is unlanded work: on a branch level with its base the
  // newest commit is the base's, and once merged the commit has landed (a
  // squash merge still reports it as ahead), so neither says anything new.
  const lead = summary
    ? { label: "Last activity", text: summarizeText(summary) }
    : !merged && s.last_commit_message && s.commits_ahead_of_base > 0
      ? {
          label:
            s.last_commit_time > 0
              ? `Last commit · ${relativeTime(s.last_commit_time)}`
              : "Last commit",
          text: s.last_commit_message,
        }
      : null;

  return (
    <div className="flex flex-col rounded-md border border-border bg-surface">
      {lead && (
        <div className="flex flex-col gap-1 border-b border-border px-3.5 py-3">
          <span className="text-label uppercase tracking-wide text-muted">
            {lead.label}
          </span>
          <span className="line-clamp-3 text-sub leading-relaxed text-text">
            {lead.text}
          </span>
        </div>
      )}
      <ul className="m-0 flex list-none flex-col gap-2 px-3.5 py-3 text-sub">
        {/* After a squash merge the branch keeps "conflicting" with the base
            it already landed in, and its commits stay "ahead": both are noise
            once merged, so only the tree's state remains. */}
        {!merged && s.conflicts_with_base && (
          <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <AlertTriangle
              size={14}
              className="flex-none text-danger"
              aria-hidden
            />
            <span className="text-danger">{`Conflicts with ${baseName}`}</span>
            <span className="text-muted">Rebase to resolve.</span>
          </li>
        )}
        {!merged && (
          <li className="flex items-center gap-2 text-text">
            <GitCommitHorizontal
              size={14}
              className="flex-none text-muted"
              aria-hidden
            />
            {s.commits_ahead_of_base > 0
              ? `${plural(s.commits_ahead_of_base, "commit")} ahead of ${baseName}`
              : `Level with ${baseName}`}
          </li>
        )}
        {dirty > 0 ? (
          <li className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <CircleDot
              size={14}
              className="flex-none text-warning"
              aria-hidden
            />
            <span className="text-warning">{`${dirty} uncommitted`}</span>
            <span className="text-muted">
              {[
                s.modified && `${s.modified} modified`,
                s.untracked && `${s.untracked} untracked`,
                s.staged && `${s.staged} staged`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </li>
        ) : (
          <li className="flex items-center gap-2 text-text">
            <Check size={14} className="flex-none text-success" aria-hidden />
            Nothing uncommitted
          </li>
        )}
        {shownPr && (
          <li className="flex items-center gap-2">
            <PrStatusBadge info={shownPr} />
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 font-mono text-muted hover:text-text"
              onClick={() => openUrl(shownPr.url)}
            >
              #{shownPr.number}
              <ArrowUpRight size={12} aria-hidden />
            </button>
            {/* CI only matters while the PR can still land. */}
            {shownPr.state === "open" && verdict && (
              <span className={TONE_CLASS[verdict.tone]}>{verdict.text}</span>
            )}
          </li>
        )}
      </ul>
    </div>
  );
}

/** Which PR, if any, the card names. `settledPrInfo` is the live record when
 * there is one, else the poll's `pr_state` *only if it says merged* (the same
 * evidence `Detail`'s merged decision rests on). What keeps a stale poll out
 * is therefore this filter: an "open" PR is only ever the live record's
 * answer, since the poll can still say "open" for a PR merged since; a
 * "merged" one is shown only in the merged briefing, where it is the reason
 * the briefing says merged at all, poll or not. */
export function shownPrFor(
  prInfo: PrInfo | null,
  merged: boolean,
): PrInfo | null {
  if (!prInfo) return null;
  if (prInfo.state === "open") return prInfo;
  if (prInfo.state === "merged" && merged) return prInfo;
  return null;
}

/** Start/Resume (or Remove once merged), New session, and the worktree's
 * path. The path sits here, beside the button that acts on that folder, and
 * truncates (its `title` has the whole thing) rather than taking a line of
 * its own as the old centred layouts did. */
function BriefingActions({
  wt,
  merged,
  starting,
}: {
  wt: Worktree;
  merged: boolean;
  starting: boolean;
}) {
  const homeDir = useStore((s) => s.homeDir);
  return (
    <>
      <div className="mt-1 flex items-center gap-2">
        {merged ? (
          <Button
            variant="primary"
            className="inline-flex items-center gap-1.5"
            onClick={() => openDeleteDialog(wt)}
          >
            <Trash2 size={14} aria-hidden />
            Remove
          </Button>
        ) : (
          <Button
            variant="primary"
            className="inline-flex items-center gap-1.5"
            disabled={starting}
            onClick={() => startAgent(wt)}
          >
            {starting ? (
              <Loader2 size={14} className="animate-spin" aria-hidden />
            ) : (
              <Play size={14} aria-hidden />
            )}
            {starting ? "Starting…" : agentButtonLabel(wt)}
          </Button>
        )}
        {!merged && wt.has_resumable_session && !starting && (
          <Button onClick={() => startAgent(wt, true)}>New session</Button>
        )}
        <code
          className="ml-auto min-w-0 truncate text-code text-muted"
          title={wt.path}
        >
          {shortenPath(wt.path, homeDir)}
        </code>
      </div>
      {starting && (
        <p className="-mt-2 m-0 text-sub text-muted">
          Starting up. This can take a few seconds.
        </p>
      )}
    </>
  );
}
