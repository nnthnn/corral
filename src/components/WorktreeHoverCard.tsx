import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  ArrowUpRight,
  CircleDot,
  Clock,
  Folder,
  GitBranch,
  Pencil,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { resolvePr } from "../lib/pr";
import { invoke } from "../lib/tauri";
import { showError, showSuccess } from "../lib/toasts";
import { setWorktreeNote } from "../lib/worktrees";
import { useStore } from "../store";
import type { Worktree } from "../types";
import {
  firstProseParagraph,
  formatBytes,
  formatUptime,
  isMergeComplete,
  relativeTime,
  shortenPath,
  summarizeText,
  worktreeTitle,
  wtId,
} from "../utils";
import { DiffBar } from "./DiffBar";
import { MergeButton } from "./MergeButton";
import { PrStatusBadge } from "./PrStatusBadge";
import { RebaseButton } from "./RebaseButton";
import { Tooltip } from "./Tooltip";

/** The PR verdict, spelled out — `PrInfo.review_decision` carries GitHub's
 * raw enum, which is not something to show a person. */
const REVIEW_DECISION_LABEL: Record<string, string> = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Review required",
};

/** Put the branch name on the clipboard, confirming it — a click that changes
 * nothing visible reads as broken, and the toast is the only feedback a
 * hover card can give. */
async function copyBranch(branch: string): Promise<void> {
  try {
    await writeText(branch);
    showSuccess(`Copied ${branch}`);
  } catch (err) {
    showError({ title: "Couldn't copy the branch name", output: err });
  }
}

interface WorktreeHoverCardProps {
  wt: Worktree;
  anchorRect: DOMRect;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}

/** The sidebar row's on-hover detail panel — everything that used to be
 * always-visible inline text (feature slug, activity summary, full git-stat
 * breakdown, editable note) now lives here instead. Positioned with
 * `position: fixed` from the trigger row's `getBoundingClientRect()`, to the
 * right of the sidebar (rows span its full width, so `anchorRect.right` is
 * the sidebar's right edge) — this both escapes the sidebar's
 * `overflow-y-auto` clipping and keeps the card off to the side rather than
 * covering the row below it. */
export function WorktreeHoverCard({
  wt,
  anchorRect,
  onMouseEnter,
  onMouseLeave,
}: WorktreeHoverCardProps) {
  const key = `${wt.project}/${wt.feature}`;
  const rawSummary = useStore((s) => s.sessions.get(key)?.last_summary ?? null);
  const summary = rawSummary ? summarizeText(rawSummary) : null;
  const sessionRunning = useStore((s) => s.sessions.get(key)?.running ?? false);
  const sessionStartedAt = useStore(
    (s) => s.sessions.get(key)?.started_at_ms ?? 0,
  );
  const sessionSeq = useStore((s) => s.sessions.get(key)?.session_seq ?? 0);
  // The card mounts per hover, so a one-shot fetch of this session's RSS is
  // enough — the number doesn't need to tick while the card is open, and
  // skipping a global 5s poll keeps the process walk off the steady-state
  // path (the sidebar footer's own `memory_usage` poll stays the always-on
  // total). Clear on spawn change so a replacement never shows the old
  // process's number alongside the new uptime, and re-fetch per `sessionSeq`.
  const [sessionMemory, setSessionMemory] = useState<number | null>(null);
  useEffect(() => {
    setSessionMemory(null);
    if (!sessionRunning) return;
    // Read so a replacement spawn re-fetches: a new spawn's RSS differs from
    // the one this card first measured.
    void sessionSeq;
    let cancelled = false;
    void invoke("session_memory_usage", { id: key })
      .then((bytes) => {
        if (!cancelled) setSessionMemory(bytes);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [key, sessionRunning, sessionSeq]);
  // Uptime ticks locally from the backend's `started_at_ms`; one minute is
  // the resolution `formatUptime` prints at, so no faster timer is needed.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!sessionRunning) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(t);
  }, [sessionRunning]);
  const sessionUptimeMs =
    sessionRunning && sessionStartedAt > 0 ? nowMs - sessionStartedAt : null;
  const prByWtId = useStore((st) => st.prByWtId);
  // A poll-only answer (`source: "poll"`, no live record yet) is shown at face
  // value — number, state and verdict — deliberately: `prDetailsMissing`'s
  // documented rule is that a worktree known only from the poll *does* have a
  // PR, worth showing before the live status fetch lands. The poll's `pr_state`
  // is branch-checked in the backend now (see `CachedPr::branch`), which is what
  // makes "which PR is this?" safe to answer from it. Only the title/body need
  // details, so a poll-only PR shows none until the read answers.
  const { info: prInfo, details } = resolvePr(wt, prByWtId);
  const justMerged = useStore((st) => st.justMergedIds.has(wtId(wt)));
  const mergeComplete = isMergeComplete(wt.status, prInfo, justMerged);
  const selected = useStore((st) => st.selectedId === wtId(wt));
  const homeDir = useStore((st) => st.homeDir);
  // The branch diff the Changes pane is showing. `store.changes` describes
  // **the selected worktree only**, so it is used for this card only when this
  // is that worktree — otherwise the card would describe a row with a
  // different branch's numbers. Same for `base`: it names the comparison
  // ("vs main").
  const changes = useStore((st) =>
    st.selectedId === wtId(wt) ? st.changes : null,
  );
  const [note, setNote] = useState(wt.note);
  // An existing note is edited in place (it's information, shown by default);
  // an empty one collapses to an "Add note" button so the card isn't a form
  // with a permanently empty field. The button is the only way in, so it has
  // to look like one.
  const [noteOpen, setNoteOpen] = useState(wt.note.trim().length > 0);
  const noteRef = useRef(note);
  noteRef.current = note;
  const savedNoteRef = useRef(wt.note);
  // The card unmounts on hover-out (see `WorktreeRow`'s `useHoverIntent`
  // wiring) without reliably firing the note input's native `blur` first —
  // relying on `onBlur` alone silently drops an in-progress edit. Flush
  // whatever's typed when the card itself goes away, in addition to the
  // normal on-blur save below.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional mount/unmount-only effect — a card instance is scoped to one worktree for its whole lifetime, so `wt` doesn't need to be a dependency
  useEffect(() => {
    return () => {
      if (noteRef.current !== savedNoteRef.current) {
        void setWorktreeNote(wt, noteRef.current);
      }
    };
  }, []);
  const s = wt.status;
  const dirty = s ? s.staged + s.modified + s.untracked : 0;
  /** `status`'s branch-vs-base delta: `merge-base..HEAD`, so committed work
   * only — uncommitted edits are in `dirty` instead. */
  const committedDelta = s
    ? { added: s.base_added, removed: s.base_removed }
    : null;
  /** The Changes pane's "vs <base>" figure for this worktree: every changed
   * file's line counts, dirty ones included — which is why it can exceed
   * `committedDelta`. The "N uncommitted" label spells that out, so the two
   * can't look like they disagree. A clean tree makes them equal. */
  const liveDelta = changes
    ? changes.files.reduce(
        (acc, f) => ({
          added: acc.added + f.added,
          removed: acc.removed + f.removed,
        }),
        { added: 0, removed: 0 },
      )
    : null;
  const delta = liveDelta ?? committedDelta;
  const hasDelta = !!delta && (delta.added > 0 || delta.removed > 0);
  const baseLabel = changes?.base ?? null;
  const dirtyFiles = changes?.files.filter((f) => f.dirty).length ?? 0;
  // One line of supporting prose, in priority order: the live PR's opening
  // description, then the newest commit subject, then the agent's own
  // activity summary. Never stacked — the headline already carries the
  // title, and three paragraphs of context is a page, not a hover card.
  // The first *prose* paragraph, not the first line: a description opening
  // with "## Summary" used to render as the literal word "Summary".
  const prBlurb = details?.body ? firstProseParagraph(details.body) : null;
  const blurb = prBlurb || s?.last_commit_message || summary;
  // A fresh worktree has no commits of its own yet (the backend reports an
  // empty `last_commit_message` for a branch still on its base's tip), so
  // say so rather than leaving the card blank when there's no PR or summary.
  const blurbText =
    blurb || (s && s.last_commit_time === 0 ? "No commits yet" : null);

  // Keep the card inside the viewport. Anchored at the row's top, a row near
  // the bottom of the sidebar (a long project list) put the card's footer —
  // the editable note and the Rebase/Merge actions — below the window edge,
  // where it was clipped. Measure the card and clamp its top into
  // `[margin, innerHeight - margin - height]` — both bounds, since the row's
  // own top can be below the window's (the last visible row in a scrolled
  // sidebar) as well as near the bottom. `maxHeight` + scrolling covers a
  // window too short for the card at all.
  const cardRef = useRef<HTMLDivElement>(null);
  const [cardTop, setCardTop] = useState(anchorRect.top);
  // Measure the card's own box (ResizeObserver + window resize) rather than a
  // fixed list of content inputs: a PR resolving, a note field opening or a
  // font landing all change the height without necessarily changing one of
  // them, and the observer catches them all. Re-clamp when the anchor row
  // moves too.
  const anchorTop = anchorRect.top;
  useEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const margin = 16;
    const clamp = () => {
      // `getBoundingClientRect().height` rather than `offsetHeight`: the
      // latter rounds to an integer, and the card's real height is
      // fractional once lines land on half-pixel metrics. Same choice as
      // `SettingsForm`'s sticky-offset measurement.
      const height = card.getBoundingClientRect().height;
      const maxTop = window.innerHeight - margin - height;
      const top = Math.max(margin, Math.min(anchorTop, maxTop));
      setCardTop((prev) => (prev === top ? prev : top));
    };
    clamp();
    const observer = new ResizeObserver(clamp);
    observer.observe(card, { box: "border-box" });
    window.addEventListener("resize", clamp);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", clamp);
    };
  }, [anchorTop]);

  return (
    // `role="group"`, not `tooltip`: this card contains an input, buttons and
    // a link, and a tooltip must not — browsers strip interactivity from
    // descendants of `role="tooltip"`, which left the branch-name copy button
    // unreachable by keyboard. `group` keeps the card a labelled region (via
    // `aria-label`) without promising it is a passive hint.
    // biome-ignore lint/a11y/useKeyWithClickEvents: onClick only stops propagation to the trigger row's onClick, not an interactive action
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would be the semantic `group`, but it is a form control container — this is a labelled panel of mixed content
    <div
      ref={cardRef}
      role="group"
      aria-label={`${worktreeTitle(wt)} details`}
      onClick={(e) => e.stopPropagation()}
      // `cursor-default` matters: the card is a DOM child of the row, which is
      // `cursor-pointer` for clicking — so without it, hovering the card body
      // showed a hand over plain text. Interactive children opt back in.
      //
      // `26rem` rather than the old 20rem (`w-80`): branch names, commit
      // subjects and worktree paths were truncating to a few characters.
      // `maxWidth` then shrinks it to fit a narrow window — the anchor is the
      // sidebar's right edge, so a fixed-width card already starts
      // mid-screen and a wider one is more likely to overhang.
      // Asymmetric vertical padding (18/14) with 14px gaps, so the footer's
      // button doesn't make the card read as bottom-heavy against the header.
      className="wt-hover-card fixed z-50 rounded-md border border-border bg-surface px-5 pt-[18px] pb-3.5 shadow-lg text-body flex flex-col gap-3.5 cursor-default"
      style={{
        top: cardTop,
        left: anchorRect.right + 8,
        width: "26rem",
        maxWidth: "calc(100vw - 2rem)",
        maxHeight: "calc(100vh - 2rem)",
        overflowY: "auto",
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {/* Header: the PR (state pill + number) when there is one, otherwise
          the worktree's git state; the last-activity time closes the row. */}
      <div className="flex items-center gap-2 text-[12px] leading-none">
        <PrStatusBadge info={prInfo} />
        {prInfo ? (
          <>
            {/* Muted, not primary: a red-orange number reads as an error
                state rather than a link. The row itself is the link. */}
            <button
              type="button"
              className="inline-flex items-center gap-1 bg-transparent border-none p-0 font-mono text-muted cursor-pointer hover:text-text"
              onClick={() => openUrl(prInfo.url)}
            >
              #{prInfo.number}
              <ArrowUpRight size={12} />
            </button>
            {prInfo.review_decision && (
              <span className="text-label text-muted">
                {REVIEW_DECISION_LABEL[prInfo.review_decision] ??
                  prInfo.review_decision}
              </span>
            )}
          </>
        ) : null}
        {s && s.last_commit_time > 0 && (
          <span className="ml-auto shrink-0 text-label text-muted">
            {relativeTime(s.last_commit_time)}
          </span>
        )}
      </div>
      {/* Headline. A live PR's title is the best sentence about this
          worktree; a worktree with no PR yet falls back to its own name. */}
      <p className="m-0 break-words text-base font-semibold leading-snug text-text">
        {details?.title || worktreeTitle(wt)}
      </p>
      {/* Supporting prose, chosen by what's known: the PR description's
          opening words, else the last commit subject, else the agent's own
          activity summary. One line of context, never all three. */}
      {blurbText && (
        <p className="m-0 line-clamp-3 text-sub leading-relaxed text-muted">
          {blurbText}
        </p>
      )}
      {s?.conflicts_with_base && !mergeComplete && (
        // Suppressed once merged: a squash merge rewrites the commit, so the
        // branch keeps "conflicting" with the base it already landed in. The
        // card only ever offers Remove at that point, and the rebase advice is
        // unactionable noise.
        // Outlined rather than filled, matching the badge treatment: a tinted
        // block at this size reads as a clickable call to action, and the
        // action it names is the Rebase button just below.
        <div className="flex items-center gap-2 rounded-[3px] border border-danger/50 px-2.5 py-1.5 text-sub">
          <AlertTriangle size={13} className="flex-none text-danger" />
          <span>
            <span className="font-semibold text-danger">
              {`Conflicts with ${baseLabel ?? "the base branch"}.`}
            </span>{" "}
            <span className="text-muted">Rebase to resolve.</span>
          </span>
        </div>
      )}
      {/* The facts block: branch + line delta, and where the worktree lives.
          Two dense rows on a recessed panel, so the identifying details read
          as reference rather than prose. */}
      {/* 12px, not body size: the branch previously truncated this early
          because the glyphs themselves were large. */}
      <div className="flex flex-col gap-1.5 rounded-[3px] bg-bg/60 px-3 py-2 font-mono text-[12px]">
        <div className="flex items-center gap-2">
          <GitBranch size={13} className="flex-none text-muted" />
          {/* The row is a fixed width and a long branch clips, so clicking is
              the way to get the whole name out. No tooltip: the card is itself
              a hover panel, and a second layer floating over it for the one
              control that already says what it does on click is noise. The
              pointer cursor is the cue. */}
          <button
            type="button"
            className="min-w-0 flex-1 cursor-pointer truncate border-none bg-transparent p-0 text-left font-mono text-text"
            aria-label={`Copy branch name ${wt.branch}`}
            onClick={(e) => {
              // The card sits inside the row, which selects on click.
              e.stopPropagation();
              void copyBranch(wt.branch);
            }}
          >
            {wt.branch}
          </button>
          {hasDelta && (
            <Tooltip
              label={
                baseLabel
                  ? `Lines changed vs ${baseLabel}${
                      dirtyFiles > 0
                        ? `, including ${dirtyFiles} uncommitted file${
                            dirtyFiles === 1 ? "" : "s"
                          }`
                        : ""
                    }`
                  : "Lines changed vs the base branch (committed only)"
              }
            >
              {/* `gap-1` rather than a space text node: the two counts are
                  separate spans (each tinted), and without an explicit gap
                  they rendered flush as "+118-1". */}
              <span className="inline-flex shrink-0 items-baseline gap-1 whitespace-nowrap">
                <span className="stat-add">{`+${delta.added}`}</span>
                <span className="stat-del">{`-${delta.removed}`}</span>
              </span>
            </Tooltip>
          )}
          {hasDelta && delta && (
            <DiffBar added={delta.added} removed={delta.removed} />
          )}
        </div>
        <div className="flex items-center gap-2 text-muted">
          <Folder size={13} className="flex-none" />
          <span className="shrink-0 text-text">{wt.feature}</span>
          <span className="min-w-0 truncate opacity-80" title={wt.path}>
            {shortenPath(wt.path, homeDir)}
          </span>
        </div>
        {sessionUptimeMs !== null && (
          <div className="flex items-center gap-2 text-muted">
            <Clock size={13} className="flex-none" />
            <span>{`running ${formatUptime(sessionUptimeMs)}`}</span>
            {sessionMemory !== null && (
              <>
                <span aria-hidden>·</span>
                <Tooltip label="Memory of this session's own process tree (agent + any paired opencode server)">
                  <span>{formatBytes(sessionMemory)}</span>
                </Tooltip>
              </>
            )}
          </div>
        )}
        {(dirty > 0 ||
          s?.ahead ||
          s?.behind ||
          // The uncommitted count can be non-zero while `status` reports a
          // clean tree (it's derived from the Changes pane's files), so it has
          // to be able to bring this row into existence on its own.
          (baseLabel && dirtyFiles > 0)) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-label text-muted">
            {/* The uncommitted total leads and is the only coloured piece:
                it's the number that means "there's work not in the branch yet",
                and `modified`/`untracked` are its parts rather than siblings. */}
            {dirty > 0 && (
              <span className="inline-flex items-center gap-1.5 text-warning">
                <CircleDot size={12} className="flex-none" />
                {`${dirty} uncommitted`}
              </span>
            )}
            {s?.modified ? <span>{`${s.modified} modified`}</span> : null}
            {s?.untracked ? <span>{`${s.untracked} untracked`}</span> : null}
            {s?.staged ? <span>{`${s.staged} staged`}</span> : null}
            {s?.ahead ? <span>{`↑${s.ahead}`}</span> : null}
            {s?.behind ? <span>{`↓${s.behind}`}</span> : null}
            {/* What the delta above measures. It used to read "9 files vs
                main" next to "9 uncommitted" — two different units (changed
                files in the branch diff vs file statuses in the tree) that
                happened to print the same number, which read as a miscount.
                Naming the metric instead of the count removes the collision. */}
            {baseLabel && hasDelta && <span>vs {baseLabel}</span>}
          </div>
        )}
      </div>
      <div className="flex flex-col gap-2 pt-2 border-t border-border">
        <div className="flex items-center gap-2">
          {noteOpen ? (
            // A bare underlined line rather than a boxed input, so the note
            // reads as part of the card. Blur saves; emptying it closes the
            // field again on the next render (see `setNoteOpen` below).
            <input
              type="text"
              aria-label="Worktree note"
              className="w-full min-w-0 border-0 border-b border-border bg-transparent px-0.5 py-1 text-sub text-text placeholder:text-muted/60 transition-colors focus:border-primary focus:outline-none focus-visible:outline-none hover:border-muted"
              value={note}
              placeholder="Add a note…"
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={(e) => {
                // Without this, the keydown bubbles up to the trigger row's own
                // onKeyDown (which treats Enter/Space as "select this row" and
                // calls preventDefault on them) — silently swallowing Space and
                // Enter as you type in the note field instead of the row.
                e.stopPropagation();
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  // Abandon the edit: restore what's saved and go back to the
                  // button, without writing.
                  setNote(savedNoteRef.current);
                  noteRef.current = savedNoteRef.current;
                  setNoteOpen(false);
                }
              }}
              onBlur={(e) => {
                const value = e.target.value;
                if (value !== savedNoteRef.current) {
                  savedNoteRef.current = value;
                  void setWorktreeNote(wt, value);
                }
                // An emptied note collapses back to the button, so the card
                // never keeps an empty field on screen.
                if (value.trim().length === 0) setNoteOpen(false);
              }}
            />
          ) : (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-1.5 bg-transparent border-none p-0 text-sub text-muted cursor-pointer hover:text-text"
              onClick={(e) => {
                // The card sits inside the row, which selects on click.
                e.stopPropagation();
                setNoteOpen(true);
              }}
            >
              <Pencil size={13} />
              Add note
            </button>
          )}
          <div className="ml-auto flex shrink-0 justify-end gap-1.5">
            <RebaseButton wt={wt} />
            <MergeButton wt={wt} allowAgentActions={selected} />
          </div>
        </div>
      </div>
    </div>
  );
}
