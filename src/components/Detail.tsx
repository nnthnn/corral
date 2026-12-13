import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CircleDot,
  FolderGit2,
  FolderPlus,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import buckBodyFront from "../assets/buck/buck-body-front.png";
import { agentButtonLabel, startAgent } from "../lib/agent-actions";
import { summarizeChecks } from "../lib/checks";
import { settledPrInfo } from "../lib/pr";
import { addProject, openNewProjectDialog } from "../lib/projects";
import { focusFirstProjectCreate, openDeleteDialog } from "../lib/worktrees";
import { useStore } from "../store";
import type { ChecksSummary, Worktree } from "../types";
import {
  isMergeComplete,
  relativeTime,
  shortenPath,
  summarizeText,
  worktreeTitle,
  wtId,
} from "../utils";
import { Button } from "./Button";
import { PrStatusBadge } from "./PrStatusBadge";

const WRAPPER_CLASS =
  "detail absolute inset-0 flex items-center justify-center bg-bg";
const INNER_CLASS =
  "detail-inner text-center flex flex-col items-center gap-4 max-w-90";
const MASCOT_CLASS = "w-32 h-32 object-contain mb-1";
const CARD_CLASS =
  "detail-card flex flex-col items-center gap-2 px-5 py-4 rounded-md border border-border bg-transparent hover:bg-surface-2 transition-colors cursor-pointer text-body text-text";

/** Shown inside the agent pane, on top of `TerminalHost`, whenever the
 * selected worktree has no attached or running session — or when nothing is
 * selected at all. `AgentPane` decides *whether* to mount this; `Detail`
 * picks which of its empty states to show: nothing selected, or the
 * worktree's briefing (start/resume, or Remove once fully merged). */
export function Detail({
  wt,
  loadingTerminal = false,
}: {
  wt: Worktree | null;
  /** True once `start_session` has resolved with a running session but its
   * xterm entry hasn't been created yet — `AgentPane` keeps `Detail` mounted
   * through that gap instead of briefly rendering nothing (see its own
   * `loadingTerminal` comment), so this needs the same loading treatment as
   * `starting` even though `startingIds` has already cleared by then. */
  loadingTerminal?: boolean;
}) {
  const justMerged = useStore((s) =>
    wt ? s.justMergedIds.has(wtId(wt)) : false,
  );
  const prByWtId = useStore((s) => s.prByWtId);
  // "Done" as every other surface means it: `isMergeComplete` is the single
  // merged predicate the merge buttons, the Changes pane and the sidebar row
  // already share, so this empty state can't claim "Merged into main." over a
  // header that still offers Open PR / Merge PR for the same worktree (DEV-66).
  // It deliberately honours a poll-reported *merge* (see `settledPrInfo`)
  // because that is often the only evidence there is: a squash merge creates a
  // commit local ancestry never sees, and a `gh` that is unauthenticated or
  // offline never writes a record at all. Dropping that arm left the view on
  // "No agent in this pen." — inviting a new agent onto a branch that is
  // already merged — while the sidebar row and the Changes pane offered Remove.
  //
  // The difference from `isFullyMerged` that this fixes: for a *remote*
  // worktree, a PR-less branch that is merely an ancestor of base is not
  // "merged" until GitHub says so — local ancestry is the fallback only for a
  // worktree with no remote, exactly as `isMergeComplete` decides it.
  //
  // The poll's merge only decides here when the live record doesn't answer:
  // `pollSaysMerged` yields to any record that names a PR, so this can't
  // resurrect a merge GitHub has since reopened.
  const prInfo = wt ? settledPrInfo(wt, prByWtId) : null;
  const projects = useStore((s) => s.projects);
  const starting =
    useStore((s) => (wt ? s.startingIds.has(wtId(wt)) : false)) ||
    loadingTerminal;

  if (!wt) {
    return (
      <div className={WRAPPER_CLASS}>
        <div className={INNER_CLASS}>
          <img src={buckBodyFront} alt="" className={MASCOT_CLASS} />
          <p className="detail-title m-0 text-base font-semibold">
            No worktree selected
          </p>
          <p className="detail-sub -mt-1 text-muted text-sub">
            Pick a project. Buck'll set up the pen.
          </p>
          <div className="detail-actions flex gap-3 mt-2">
            <button
              type="button"
              className={CARD_CLASS}
              onClick={() => openNewProjectDialog()}
            >
              <FolderGit2 size={20} className="text-muted" aria-hidden />
              <span>New project</span>
            </button>
            <button
              type="button"
              className={CARD_CLASS}
              onClick={() => void addProject()}
            >
              <FolderPlus size={20} className="text-muted" aria-hidden />
              <span>Add project</span>
            </button>
            {projects.length > 0 && (
              <button
                type="button"
                className={CARD_CLASS}
                onClick={() => focusFirstProjectCreate()}
              >
                <Plus size={20} className="text-muted" aria-hidden />
                <span>New worktree</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // A merged worktree gets the same briefing, with its start/resume actions
  // swapped for Remove (see `AgentBriefing`'s `merged` prop): what the work
  // was and where it landed is the same question either way.
  //
  // Scrolls rather than centring with `items-center`: the briefing is taller
  // than the other empty states, and a centred block taller than a short pane
  // would be clipped at both ends. `m-auto` on the block still centres it
  // whenever it fits.
  return (
    <div className="detail absolute inset-0 flex overflow-y-auto bg-bg">
      <AgentBriefing
        wt={wt}
        starting={starting}
        merged={isMergeComplete(wt.status, prInfo, justMerged)}
      />
    </div>
  );
}

/** The checks' verdict in a few words, with the tone to show it in. `null`
 * when there is nothing to say (no checks configured, or not fetched). */
function checksVerdict(
  checks: ChecksSummary | null,
): { text: string; className: string } | null {
  if (!checks || checks.total === 0) return null;
  if (checks.failed > 0)
    return {
      text: `${checks.failed} ${checks.failed === 1 ? "check" : "checks"} failing`,
      className: "text-danger",
    };
  if (checks.pending > 0)
    return {
      text: `${checks.pending} ${checks.pending === 1 ? "check" : "checks"} running`,
      className: "text-warning",
    };
  return {
    text: `${checks.total} ${checks.total === 1 ? "check" : "checks"} passing`,
    className: "text-success",
  };
}

/** The "where was I" briefing a stopped (or never-started) worktree shows in
 * place of its terminal: the worktree's name and branch, then what state the
 * work is in (last commit, commits ahead of base, uncommitted files, the PR),
 * the sidebar note, and the start/resume actions. Everything here is data the
 * sidebar row, hover card and header already have — this only gathers it
 * where the user lands when they come back to a worktree. */
function AgentBriefing({
  wt,
  starting,
  merged,
}: {
  wt: Worktree;
  starting: boolean;
  /** Fully merged (`isMergeComplete`): the same briefing, but it reports the
   * merge and offers Remove, since nothing is left to resume. */
  merged: boolean;
}) {
  const id = wtId(wt);
  const homeDir = useStore((s) => s.homeDir);
  const summary = useStore((s) => s.sessions.get(id)?.last_summary ?? null);
  // `store.changes` describes the selected worktree only; this pane is always
  // the selected one, but guard anyway so a stale slice can't name the wrong
  // base.
  const base = useStore((s) =>
    s.selectedId === id ? (s.changes?.base ?? null) : null,
  );
  const liveChecks = useStore((s) => s.checksByWtId.get(id));
  const checks: ChecksSummary | null = liveChecks
    ? summarizeChecks(liveChecks)
    : (wt.pr_checks ?? null);
  const verdict = checksVerdict(checks);
  const s = wt.status;
  const dirty = s ? s.staged + s.modified + s.untracked : 0;
  const baseName = base ?? "base";
  // The settled answer (the live record), not the poll's `pr_state` at face
  // value: the poll can still say "open" for a PR merged since, and this
  // briefing is where the user decides what to do next. Selecting the
  // worktree starts the live read, so the row appears once it answers.
  const prByWtId = useStore((st) => st.prByWtId);
  const prInfo = settledPrInfo(wt, prByWtId);
  const openPr = prInfo?.state === "open" ? prInfo : null;
  const mergedPr = merged && prInfo?.state === "merged" ? prInfo : null;
  const shownPr = openPr ?? mergedPr;
  const lead = summary
    ? { label: "Last activity", text: summarizeText(summary) }
    : // Only the branch's own commit: on a branch level with its base, the
      // newest commit is the base's (often a merge of someone else's work),
      // which says nothing about this worktree.
      s?.last_commit_message && s.commits_ahead_of_base > 0
      ? {
          label:
            s.last_commit_time > 0
              ? `Last commit · ${relativeTime(s.last_commit_time)}`
              : "Last commit",
          text: s.last_commit_message,
        }
      : null;

  return (
    <div className="detail-inner m-auto flex w-[30rem] max-w-full flex-col gap-4 px-6 py-6 text-left">
      {merged ? (
        <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sub">
          <Check size={14} className="flex-none text-success" aria-hidden />
          {/* `baseName`, like every other line here: the base is unknown until
              the branch-changes read lands, and guessing "main" would be wrong
              for a branch cut from anything else. */}
          <span className="detail-title text-success">{`Merged into ${baseName}.`}</span>
          <span className="detail-sub text-muted">Handled. Clear it out.</span>
        </p>
      ) : (
        <p className="detail-title m-0 text-sub text-muted">
          No agent in this pen.
        </p>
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

      {s && (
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
            {/* After a squash merge the branch keeps "conflicting" with the
                base it already landed in, and its commits stay "ahead": both
                are noise once merged, so only the tree's state remains. */}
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
                  ? `${s.commits_ahead_of_base} ${
                      s.commits_ahead_of_base === 1 ? "commit" : "commits"
                    } ahead of ${baseName}`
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
                <Check
                  size={14}
                  className="flex-none text-success"
                  aria-hidden
                />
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
                {openPr && verdict && (
                  <span className={verdict.className}>{verdict.text}</span>
                )}
              </li>
            )}
          </ul>
        </div>
      )}

      {wt.note.trim() && (
        <p className="m-0 flex items-start gap-2 text-sub leading-relaxed text-muted">
          <Pencil size={14} className="mt-[3px] flex-none" aria-hidden />
          <span className="min-w-0 break-words">{wt.note}</span>
        </p>
      )}

      {/* The path sits in the action row, beside the button that acts on that
          folder, and truncates there (its `title` has the whole thing) rather
          than taking a line of its own as the old centred layouts did. */}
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
          className="detail-path ml-auto min-w-0 truncate text-code text-muted"
          title={wt.path}
        >
          {shortenPath(wt.path, homeDir)}
        </code>
      </div>
      {starting && (
        <p className="detail-sub -mt-2 m-0 text-sub text-muted">
          Starting up. This can take a few seconds for opencode.
        </p>
      )}
    </div>
  );
}
