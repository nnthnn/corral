import clsx from "clsx";
import {
  AlertTriangle,
  ArrowUpFromLine,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CircleDot,
  Folder,
  FolderTree,
  List,
  MessageSquare,
  Minus,
  Plus,
  ScanSearch,
  Undo2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { revertFile, stageFile, unstageFile } from "../lib/changes";
import { buildChangeTree, type ChangeNode } from "../lib/changeTree";
import { mergePr } from "../lib/checks";
import { openFileView } from "../lib/diff";
import { loadDir } from "../lib/files";
import { clearPaneError } from "../lib/pane-errors";
import { resolvePr } from "../lib/pr";
import { askAgentToReview, findingCount } from "../lib/review";
import { toggleSetting } from "../lib/settings";
import { showError } from "../lib/toasts";
import { currentWt, useStore } from "../store";
import type { ChangedFile, MergeMethodName, Worktree } from "../types";
import { basename, isMergeComplete, wtId } from "../utils";
import { Button } from "./Button";
import { ChangeStat } from "./ChangeStatusBadges";
import { CopyPathMenu } from "./CopyPathMenu";
import { FileTree } from "./FileTree";
import { useMergeButtonContent } from "./MergeButton";
import { PaneErrorBanner } from "./PaneError";
import { PathLabel } from "./PathLabel";
import { RebaseButton } from "./RebaseButton";
import { ResizeHandle } from "./ResizeHandle";
import { Tooltip } from "./Tooltip";

function CheckIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M8 12.5l2.5 2.5L16 9.5" />
    </svg>
  );
}

/** The Changes header: the git actions on one row (Review and Rebase at the
 * left, the merge/PR action pinned right), and the merge action's note, when
 * there is one, on its own line below. The note says why a merge is held
 * ("Waiting on checks…"), so it gets room to be read rather than a truncated
 * label squeezed between the buttons. The PR's own links live on the summary
 * row below the tabs. */
function ChangesHeaderActions({
  wt,
  base,
}: {
  wt: Worktree;
  base: string | null | undefined;
}) {
  const { note, action } = useMergeButtonContent(wt);
  const reviewId = wtId(wt);
  const reviewing = useStore((s) => s.reviewingIds.has(reviewId));
  // A review is worth offering whenever the branch *has* work in it — the
  // same signal that gives the merge/PR button something to do. It's not
  // tied to a PR (reviewing before opening one is the most useful time) and
  // not to a running agent: clicking starts one and hands it the review, in
  // a sub-agent (see `askAgentToReview`).
  const hasWork =
    !!wt.status &&
    (wt.status.commits_ahead_of_base > 0 ||
      wt.status.staged + wt.status.modified + wt.status.untracked > 0);

  return (
    <>
      <div className="changes-action-buttons flex min-h-8 items-center gap-1.5">
        {hasWork && (
          <Tooltip
            label={reviewing ? "Sending review request…" : "Code review"}
          >
            <Button
              disabled={reviewing}
              className="gap-1.5 px-2.5 py-1.5 text-sub"
              onClick={() => askAgentToReview(wt)}
            >
              <ScanSearch size={14} />
              {reviewing ? "Reviewing…" : "Review"}
            </Button>
          </Tooltip>
        )}
        <RebaseButton wt={wt} mode="chat" base={base} />
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {action}
        </div>
      </div>
      {note && (
        <p className="changes-action-note m-0 text-sub leading-snug text-muted">
          {note}
        </p>
      )}
    </>
  );
}

/** How the list groups a changed file: what's left to do with it, most
 * urgent first. A file with working-tree edits is "uncommitted" whatever its
 * committed copy's state, since those edits are the part still to commit. */
export type ChangeGroup = "conflict" | "uncommitted" | "unpushed" | "pushed";

const GROUP_ORDER: ChangeGroup[] = [
  "conflict",
  "uncommitted",
  "unpushed",
  "pushed",
];

export function changeGroup(f: ChangedFile): ChangeGroup {
  if (f.status === "conflict") return "conflict";
  if (f.dirty || f.sync_state === "uncommitted") return "uncommitted";
  return f.sync_state === "committed" ? "unpushed" : "pushed";
}

/** A group's heading. With no remote, "committed" is as far as a file can
 * go, so naming a push would claim a step that doesn't exist — and that
 * applies to *both* committed groups: `branch_changes` marks a file `pushed`
 * whenever its committed copy is already on `origin/<base>`, which with no
 * upstream means "it came from main", not "it was pushed from here". */
export function groupLabel(group: ChangeGroup, hasRemote: boolean): string {
  switch (group) {
    case "conflict":
      return "Conflicts";
    case "uncommitted":
      return "Uncommitted";
    case "unpushed":
      return hasRemote ? "Not pushed" : "Committed";
    case "pushed":
      return hasRemote ? "Pushed" : "In base";
    default:
      // Compile error, not `undefined` in a heading: a new ChangeGroup has to
      // come with a label (and a `GROUP_ORDER` entry) instead of silently
      // rendering an unnamed section.
      return assertNever(group);
  }
}

/** Compile-time exhaustiveness check for a `switch` over a closed union. */
function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}

/** Each heading leads with an icon in its tone, so a group reads as a
 * heading at a glance rather than as one more row of text: "Not pushed" in
 * plain text colour looked just like the file names under it. */
const GROUP_ICON: Record<ChangeGroup, typeof AlertTriangle> = {
  conflict: AlertTriangle,
  uncommitted: CircleDot,
  unpushed: ArrowUpFromLine,
  pushed: Check,
};

const GROUP_TONE: Record<ChangeGroup, string> = {
  conflict: "text-danger",
  uncommitted: "text-warning",
  unpushed: "text-text",
  pushed: "text-muted",
};

/** A row's path, file name first, then its folder muted. The folder gives
 * up space first, and from the *left*: its last segment (the file's own
 * parent) is the last part of it to truncate, and the rest gives way from
 * its start, since the folders nearest the file are what tell
 * `route/a/get.py` from `route/b/get.py`. The row's `title` still has the
 * whole path. A rename keeps `PathLabel`'s old → new form. */
function RowPath({ f }: { f: ChangedFile }) {
  if (f.old_path) return <PathLabel path={f.path} oldPath={f.old_path} />;
  const slash = f.path.lastIndexOf("/");
  const name = slash === -1 ? f.path : f.path.slice(slash + 1);
  const dir = slash === -1 ? "" : f.path.slice(0, slash);
  const parentAt = dir.lastIndexOf("/");
  const dirHead = parentAt === -1 ? "" : dir.slice(0, parentAt + 1);
  const parent = dir.slice(parentAt + 1);
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      {/* The name keeps its full width (the folder gives way first), up to
          three quarters of the row: past that it truncates too, so a name
          longer than the pane can't push the row's stats and hover actions
          out of it. */}
      <span className="max-w-[75%] shrink-0 overflow-hidden text-ellipsis whitespace-nowrap">
        {name}
      </span>
      {dir && (
        <span className="flex min-w-0 overflow-hidden font-sans text-[11.5px] text-muted">
          {/* The head gives way twenty times faster than the parent, so the
              parent only truncates once the head is gone. */}
          {/* The head truncates from its *start* ("…lantern/"), so the
              folders nearest the file, which tell `decks/lantern/web` from
              `decks/wick/web`, are the last to go. `rtl` puts the ellipsis
              on the left; the `ltr` isolate keeps the path itself in order. */}
          {dirHead && (
            <span className="min-w-0 shrink-[20] overflow-hidden text-ellipsis whitespace-nowrap [direction:rtl]">
              <bdi dir="ltr">{dirHead}</bdi>
            </span>
          )}
          <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">
            {parent}
          </span>
        </span>
      )}
    </span>
  );
}

const NO_DIRS: ReadonlySet<string> = new Set();

function setClosedDirs(worktreeId: string, dirs: ReadonlySet<string>): void {
  useStore.setState((s) => {
    const next = new Map(s.closedChangeDirs);
    next.set(worktreeId, dirs);
    return { closedChangeDirs: next };
  });
}

/** Every folder key in the groups' trees, for "Close/Open all folders". Walks
 * the same trees the pane renders, so the keys always match its rows.
 *
 * A folder's key is `group:path`, where `path` is its *deepest* path. For a
 * merged chain (`scripts/deck` shown as one row) that is `scripts/deck`, so
 * the key survives the chain splitting when a sibling appears under
 * `scripts/`: the `deck` row keeps its key and only the new `scripts` row is
 * open by default. The reverse (a split folder merging back) loses only the
 * parent's closed state, which is the row that disappears anyway. */
function allDirKeys(
  groups: { group: ChangeGroup; tree: ChangeNode[] }[],
): Set<string> {
  const keys = new Set<string>();
  const walk = (nodes: ChangeNode[], group: ChangeGroup) => {
    for (const n of nodes) {
      if (n.kind !== "dir") continue;
      keys.add(`${group}:${n.path}`);
      walk(n.children, group);
    }
  };
  for (const { group, tree } of groups) walk(tree, group);
  return keys;
}

/** How far each tree level indents, in px. */
const TREE_INDENT = 14;

export function ChangesPane() {
  const wt = useStore(currentWt);
  const worktreeId = wt ? wtId(wt) : null;
  const view = useStore((s) => (s.settings.changes_tree ? "tree" : "list"));
  // Closed folders, per worktree, as `group:path` (a folder can appear under
  // more than one group). In memory only: the tree opens fully again next
  // launch, which is the safe default for "what changed?".
  const closedDirs = useStore(
    (s) => (worktreeId && s.closedChangeDirs.get(worktreeId)) || NO_DIRS,
  );
  function toggleDir(key: string) {
    if (!worktreeId) return;
    const next = new Set(closedDirs);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setClosedDirs(worktreeId, next);
  }
  const changes = useStore((s) => s.changes);
  const changesCollapsed = useStore((s) => s.settings.changes_collapsed);
  const paneError = useStore((s) =>
    worktreeId ? s.paneErrors.get(worktreeId)?.changes : undefined,
  );
  const panelTab = useStore((s) => s.changesPanelTab);
  const fileTab = useStore((s) => s.fileTab);
  /** Known PR for this worktree, if the backend poll has fetched one — the
   * same condition that makes the center pane's PR tab appear, so this header
   * shortcut and that tab can't disagree about whether a PR exists. */
  const prByWtId = useStore((s) => s.prByWtId);
  const prInfo = wt ? resolvePr(wt, prByWtId).info : null;
  // Review comments per file (from `corral review`), so a row flags the files
  // that have findings without opening each one.
  const reviewFindings = useStore((s) => s.reviewFindings);
  const dismissedFindings = useStore((s) => s.dismissedFindings);
  const findingsForWt = worktreeId ? reviewFindings.get(worktreeId) : undefined;
  const dismissedForWt = worktreeId
    ? dismissedFindings.get(worktreeId)
    : undefined;
  const files = changes?.files ?? [];
  const base = changes?.base;
  /** Branch-wide line totals across every listed file — committed and
   * uncommitted alike, since the list is the whole branch diff. */
  const totals = files.reduce(
    (acc, f) => ({
      added: acc.added + f.added,
      removed: acc.removed + f.removed,
    }),
    { added: 0, removed: 0 },
  );
  /** The list, grouped by what's left to do with each file (`changeGroup`),
   * in the order to deal with it; empty groups are left out. Files keep the
   * backend's path order within a group. Conflicts lead, in their own red
   * group, in place of the banner that used to sit above the list. */
  const changedFiles = changes?.files;
  const groups = useMemo(
    () =>
      GROUP_ORDER.map((group) => {
        const members = (changedFiles ?? []).filter(
          (f) => changeGroup(f) === group,
        );
        // Built once per change list, for both the rows and "Close all".
        return { group, members, tree: buildChangeTree(members) };
      }).filter((g) => g.members.length > 0),
    [changedFiles],
  );
  const dirKeys = useMemo(() => allDirKeys(groups), [groups]);
  /** The header button closes every folder, or reopens them once all are
   * closed. Stale keys in `closedDirs` (folders that are gone) don't count. */
  const allClosed =
    dirKeys.size > 0 && [...dirKeys].every((k) => closedDirs.has(k));
  const hasRemote = wt?.status?.has_remote ?? false;
  /** Path of the file whose discard confirmation is currently open. */
  const [revertPath, setRevertPath] = useState<string | null>(null);
  const [reverting, setReverting] = useState(false);
  /** Path of the file whose stage/unstage call is in flight, so every row's
   * action is disabled until the refresh lands. Held per worktree id (like
   * `revertPath` above is reset on a switch) so a call still in flight for
   * worktree A doesn't leave worktree B's buttons dead after switching. */
  const [indexBusy, setIndexBusy] = useState<{
    worktreeId: string;
    path: string;
  } | null>(null);
  const justMerged = useStore((s) =>
    worktreeId ? s.justMergedIds.has(worktreeId) : false,
  );
  /** A merged worktree's *Changes list* is read-only: its work has landed, so
   * discarding a working-tree edit is pure loss with no way to get it back
   * from the branch. Copy-path and diff viewing stay available. Scope is
   * deliberate: the Files tab and the Diff view are untouched, and any edit
   * made *after* the merge keeps the worktree out of this state entirely
   * (`isMergeComplete`'s dirty veto), so it still offers Discard. */
  const merged = wt ? isMergeComplete(wt.status, prInfo, justMerged) : false;
  /** Whether this worktree has a stage/unstage call in flight (disables its
   * rows' actions; another worktree's call doesn't). */
  const indexBusyHere =
    indexBusy !== null && indexBusy.worktreeId === worktreeId;

  // A discard confirmation belongs to a file *in one worktree*, but the pane
  // isn't keyed by worktree — switching while one is open would leave it
  // pointing at a same-named file in the newly selected worktree, so a
  // confirm would discard the wrong file. Close it on any worktree change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset-on-worktree-change
  useEffect(() => {
    setRevertPath(null);
  }, [worktreeId]);

  // Same for the branch becoming merged while the prompt is open (e.g. the PR
  // poll lands): the affordance goes away, so the prompt must too.
  useEffect(() => {
    if (merged) setRevertPath(null);
  }, [merged]);

  function switchPanelTab(tab: "changes" | "files") {
    useStore.setState({ changesPanelTab: tab });
    if (tab === "files" && wt) loadDir(wt, "");
  }

  async function confirmRevert(f: ChangedFile) {
    // `merged` is re-checked here, not just at render: the stash is the last
    // line of defence if a confirm was somehow still reachable when the
    // branch's merged state landed.
    if (!wt || reverting || merged) return;
    setReverting(true);
    try {
      await revertFile(wt, f.path, f.old_path);
      setRevertPath(null);
    } catch (err) {
      showError({
        title: `Couldn't discard ${basename(f.path)}`,
        detail: f.path,
        subject: wtId(wt),
        output: err,
      });
    } finally {
      setReverting(false);
    }
  }

  /** Stage or unstage one file's whole change. A conflict has no meaningful
   * single side to stage, so the button isn't offered for it; a clean file
   * has nothing to do. */
  async function moveIndex(f: ChangedFile) {
    if (!wt) return;
    const owner = wtId(wt);
    // One index write at a time per worktree: every row's buttons are
    // disabled while a call is in flight for this worktree (not just the
    // clicked row's), so this guard is only a backstop.
    const busyHere = indexBusy !== null && indexBusy.worktreeId === owner;
    if (merged || busyHere) return;
    setIndexBusy({ worktreeId: owner, path: f.path });
    const staging = f.index_state === "unstaged" || f.index_state === "mixed";
    try {
      if (staging) await stageFile(wt, f.path, f.old_path);
      else await unstageFile(wt, f.path, f.old_path);
    } catch (err) {
      showError({
        title: `${staging ? "Couldn't stage" : "Couldn't unstage"} ${basename(f.path)}`,
        detail: f.path,
        subject: owner,
        output: err,
      });
    } finally {
      setIndexBusy((cur) =>
        cur && cur.worktreeId === owner && cur.path === f.path ? null : cur,
      );
    }
  }

  /** Path highlighted in the list below: the file open in the center File
   * tab, whichever body it's showing. Rows can only be opened from here (or
   * stepped to from the tab itself), so an open diff always matches one. */
  const openPath = fileTab?.path;
  // A file opened from the *Files* tree had no row to click in this list; one
  // opened from the Changes list keeps the Changes panel, so the row above is
  // still the one that was clicked. */

  function openRowDiff(f: ChangedFile) {
    setRevertPath(null);
    if (!wt) return;
    // `openFileView` picks the diff or preview body for this file; either way
    // it lands in the one File tab, so the row above stays the marked one.
    openFileView(wt, f.path).catch((err) =>
      showError({
        title: `Couldn't open ${basename(f.path)}`,
        detail: f.path,
        subject: wtId(wt),
        output: err,
      }),
    );
  }

  /** One file's row. In the tree, `name` replaces the path (the folder is
   * the row above) and `depth` indents it under its folders. */
  function renderRow(
    f: ChangedFile,
    group: ChangeGroup,
    name?: string,
    depth = 0,
  ) {
    return (
      // biome-ignore lint/a11y/useSemanticElements: nests the real copy <button> below, invalid inside a <button>
      <div
        key={f.path}
        className={clsx(
          "change group w-full flex items-center gap-2 py-1 px-1.5 rounded-md hover:bg-surface-2 cursor-pointer",
          f.path === openPath &&
            "bg-surface-2 ring-1 ring-inset ring-primary/50",
        )}
        style={
          name === undefined
            ? undefined
            : // Under its folder's name: past the folder's chevron.
              { paddingLeft: `${6 + depth * TREE_INDENT + 18}px` }
        }
        aria-current={f.path === openPath ? "true" : undefined}
        role="button"
        tabIndex={0}
        onClick={() => openRowDiff(f)}
        onKeyDown={(e) => {
          // Ignore keys bubbled from the nested copy/discard
          // buttons — otherwise our preventDefault() cancels their
          // Enter/Space activation.
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openRowDiff(f);
          }
        }}
      >
        <span
          className={clsx(
            "change-path flex-1 min-w-0 font-mono text-caption",
            f.status === "conflict" && "text-danger",
          )}
          title={f.old_path ? `${f.old_path} → ${f.path}` : f.path}
        >
          {name === undefined || f.old_path ? (
            <RowPath f={f} />
          ) : (
            <span className="block truncate">{name}</span>
          )}
        </span>
        {/* Review-comment marker: always visible (not in the
          hover-revealed slot) so a file with comments is
          obvious at a glance. */}
        {findingsForWt &&
          (() => {
            const comments = findingCount(
              findingsForWt,
              f.path,
              dismissedForWt,
            );
            return comments ? (
              <span
                className="change-comments flex-none text-text/80"
                title={`${comments} review comment${comments === 1 ? "" : "s"}`}
                aria-label={`${comments} review comment${comments === 1 ? "" : "s"}`}
                role="img"
              >
                <span className="inline-flex items-center gap-1 font-mono text-label">
                  <MessageSquare size={12} />
                  {comments}
                </span>
              </span>
            ) : null;
          })()}
        {/* A file can be in two states at once: committed but
          not pushed, *and* edited again since. It's listed
          once, under the more urgent group (Uncommitted), and
          carries the other state here, so listing it in both
          groups doesn't make the counts add up to more files
          than there are. `sync_state` is the committed copy's
          state whatever the remote, and it's what decides the
          *label* too: with no remote both groups are named
          after commits (Committed / In base), and a file can
          still be "committed, and edited since" there. */}
        {group === "uncommitted" &&
          f.status !== "conflict" &&
          f.sync_state !== "uncommitted" && (
            <span
              className="change-also-unpushed flex-none text-text/80"
              title="Also has commits that aren't pushed yet"
              aria-label="Also has commits that aren't pushed yet"
              role="img"
            >
              <ArrowUpFromLine size={12} />
            </span>
          )}
        <span className="change-slot grid flex-none justify-items-end items-center">
          {!merged && revertPath === f.path ? (
            <span className="change-revert col-start-1 row-start-1 flex items-center gap-1.5 rounded-md border border-border bg-surface-2 pl-2 pr-1 py-0.5 shadow-sm">
              <span className="text-caption text-muted whitespace-nowrap">
                Discard changes?
              </span>
              <Button
                variant="ghost"
                className="h-6 px-1.5 text-label"
                disabled={reverting}
                onClick={(e) => {
                  e.stopPropagation();
                  setRevertPath(null);
                }}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                className="h-6 px-2 text-label"
                disabled={reverting}
                onClick={(e) => {
                  e.stopPropagation();
                  void confirmRevert(f);
                }}
              >
                Discard
              </Button>
            </span>
          ) : (
            <>
              {/* Stat layer. `invisible` (not a fading opacity) so it
                is fully gone — layout, paint and hit-testing —
                the moment the actions show; two stacked layers
                that both still paint is what made the old sync
                icon and the discard icon collide.
                `group-focus-within` keeps a keyboard user's tab
                into this row from showing no actions at all. */}
              <span className="change-stat-layer col-start-1 row-start-1 flex items-center gap-1 whitespace-nowrap group-hover:invisible group-focus-within:invisible">
                <span className="change-stat flex flex-none gap-1.5 whitespace-nowrap font-mono text-label">
                  <ChangeStat file={f} />
                </span>
                {/* Part or all of this file's uncommitted change is in the
                    index. Shown on the stat layer (not only as a hover
                    action) so "is this staged?" is readable without
                    hovering; the hover action toggles it. */}
                {(f.index_state === "staged" || f.index_state === "mixed") &&
                  f.status !== "conflict" && (
                    <span
                      role="img"
                      aria-label={
                        f.index_state === "staged" ? "Staged" : "Partly staged"
                      }
                      title={
                        f.index_state === "staged"
                          ? "Staged"
                          : "Partly staged — some changes are still unstaged"
                      }
                      className="change-staged flex-none text-success"
                    >
                      <Check size={12} />
                    </span>
                  )}
                {/* The group says where the file stands, so
                    the row no longer needs a per-file sync
                    icon; the conflict keeps its marker, since
                    that one is a *row* state (resolve this
                    file), not just a group. */}
                {f.status === "conflict" && (
                  <span
                    role="img"
                    aria-label="Merge conflict: resolve before continuing"
                    className="change-conflict flex-none text-danger"
                  >
                    <AlertTriangle size={12} />
                  </span>
                )}
              </span>
              {/* Action layer: the hidden mirror of the stat layer,
                shown on hover. Its buttons (size-6, and CopyPathMenu's
                h-6 halves) hang into the row's py-1 by a negative
                margin, so they don't set the row's height while
                invisible. Without it every file row was 30px against a
                folder row's 25px. Coupled: py-1 row + 24px buttons →
                -my-1.5; change one, recheck the row heights. */}
              <span className="change-action-layer col-start-1 row-start-1 -my-1.5 flex items-center gap-1 invisible group-hover:visible group-focus-within:visible">
                {!merged &&
                  f.status !== "conflict" &&
                  (f.index_state === "staged" ||
                    f.index_state === "unstaged" ||
                    f.index_state === "mixed") && (
                    <>
                      {(f.index_state === "unstaged" ||
                        f.index_state === "mixed") && (
                        <Tooltip label={`Stage: ${f.path}`}>
                          <Button
                            variant="ghost"
                            square
                            className="size-6"
                            disabled={indexBusyHere}
                            aria-label={`Stage ${f.path}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              e.preventDefault();
                              void moveIndex(f);
                            }}
                          >
                            <Plus size={13} />
                          </Button>
                        </Tooltip>
                      )}
                      {(f.index_state === "staged" ||
                        f.index_state === "mixed") && (
                        <Tooltip label={`Unstage: ${f.path}`}>
                          <Button
                            variant="ghost"
                            square
                            className="size-6"
                            disabled={indexBusyHere}
                            aria-label={`Unstage ${f.path}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              e.preventDefault();
                              void moveIndex(f);
                            }}
                          >
                            <Minus size={13} />
                          </Button>
                        </Tooltip>
                      )}
                    </>
                  )}
                {wt && <CopyPathMenu wt={wt} path={f.path} />}
                {!merged && f.dirty && (
                  <Tooltip label={`Discard changes: ${f.path}`}>
                    <Button
                      variant="ghost-danger"
                      square
                      className="size-6"
                      aria-label={`Discard changes: ${f.path}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        setRevertPath(f.path);
                      }}
                    >
                      <Undo2 size={13} />
                    </Button>
                  </Tooltip>
                )}
              </span>
            </>
          )}
        </span>
      </div>
    );
  }

  /** The tree under one group: a folder row, then (unless closed) what's in
   * it, indented a step per level. */
  function renderTree(
    nodes: ChangeNode[],
    group: ChangeGroup,
    depth: number,
  ): React.ReactNode[] {
    return nodes.flatMap((node) => {
      if (node.kind === "file") {
        return [renderRow(node.file, group, node.name, depth)];
      }
      const key = `${group}:${node.path}`;
      const open = !closedDirs.has(key);
      return [
        <button
          key={`dir:${key}`}
          type="button"
          className="change-dir flex w-full items-center gap-1.5 rounded-md py-1 pr-1.5 text-left text-caption hover:bg-surface-2"
          style={{ paddingLeft: `${6 + depth * TREE_INDENT}px` }}
          aria-expanded={open}
          title={node.path}
          onClick={() => toggleDir(key)}
        >
          <ChevronRight
            size={12}
            className={clsx(
              "shrink-0 text-muted transition-transform duration-100",
              open && "rotate-90",
            )}
            aria-hidden
          />
          <Folder size={13} className="shrink-0 text-muted" aria-hidden />
          <span className="min-w-0 truncate font-mono text-text">
            {node.label}
          </span>
          <span className="shrink-0 font-mono text-label text-muted">
            {node.count}
          </span>
          <span className="ml-auto flex shrink-0 gap-1.5 whitespace-nowrap font-mono text-label">
            <ChangeStat file={node} />
          </span>
        </button>,
        ...(open ? renderTree(node.children, group, depth + 1) : []),
      ];
    });
  }

  return (
    <aside className="changes relative overflow-hidden flex flex-col border-l border-border bg-surface min-h-0">
      {!changesCollapsed && (
        <ResizeHandle
          settingsKey="changes_width"
          min={240}
          max={600}
          defaultWidth={384}
          side="left"
        />
      )}
      <header
        className="changes-actions flex min-h-12 flex-col justify-center gap-1.5 py-2 px-4 border-b border-border"
        data-tauri-drag-region
      >
        {wt && <ChangesHeaderActions wt={wt} base={base} />}
      </header>
      {wt && paneError && (
        // Under the buttons it came from. A refusal from GitHub (checks
        // failing, a review required) has no retry: merging again won't
        // help until its reason changes.
        <PaneErrorBanner
          error={paneError}
          onRetry={
            paneError.retry === "merge" && paneError.target
              ? () => void mergePr(wt, paneError.target as MergeMethodName)
              : undefined
          }
          retryLabel="Merge again"
          onDismiss={() => clearPaneError("changes", wtId(wt))}
        />
      )}
      {/* Underlined tabs, the center pane's `.tab` look, so the two tab
          rows read as one system. */}
      <nav
        className="changes-panel-tabs flex items-end gap-1 px-3 pt-2 border-b border-border"
        aria-label="Panel"
      >
        <button
          type="button"
          className={clsx(
            "tab px-4 py-1.5 text-sub",
            panelTab === "changes" && "active",
          )}
          onClick={() => switchPanelTab("changes")}
        >
          Changes
          {wt && files.length > 0 && (
            <span className="changes-tab-count font-mono text-label font-normal text-muted">
              {files.length}
            </span>
          )}
        </button>
        <button
          type="button"
          className={clsx(
            "tab px-4 py-1.5 text-sub",
            panelTab === "files" && "active",
          )}
          onClick={() => switchPanelTab("files")}
        >
          Files
        </button>
      </nav>
      {/* The branch summary gets a row of its own (it used to share the tab
          row and truncated to "vs m…"). The PR isn't linked here: the main
          header's PR badge opens its tab, and the PR pane links GitHub. No
          file count here: the tab already shows it, and at the pane's
          narrowest a second copy only squeezed "vs main".
          Changes tab only: "vs main" means nothing over a Files listing. */}
      {panelTab === "changes" && wt && (
        <div className="changes-summary flex min-h-9 items-center gap-2 px-4 py-1.5 border-b border-border text-sub text-muted">
          <span className="changes-base shrink-0 whitespace-nowrap">
            {base ? `vs ${base}` : "working tree"}
          </span>
          {files.length > 0 && (
            <span
              className="changes-total flex gap-1 whitespace-nowrap font-mono text-label"
              title={`Total lines changed across ${files.length} file${
                files.length === 1 ? "" : "s"
              }${base ? ` vs ${base}` : ""}, committed and uncommitted`}
            >
              <ChangeStat file={totals} />
            </span>
          )}
          {files.length > 0 && (
            <span className="ml-auto flex shrink-0 items-center gap-0.5">
              {view === "tree" && dirKeys.size > 0 && (
                <Tooltip
                  label={allClosed ? "Open all folders" : "Close all folders"}
                >
                  <Button
                    variant="ghost"
                    square
                    className="size-6"
                    aria-label={
                      allClosed ? "Open all folders" : "Close all folders"
                    }
                    onClick={() =>
                      worktreeId &&
                      setClosedDirs(worktreeId, allClosed ? NO_DIRS : dirKeys)
                    }
                  >
                    {allClosed ? (
                      <ChevronsUpDown size={13} />
                    ) : (
                      <ChevronsDownUp size={13} />
                    )}
                  </Button>
                </Tooltip>
              )}
              <Tooltip
                label={view === "tree" ? "Show as a list" : "Show as folders"}
              >
                <Button
                  variant="ghost"
                  square
                  className="size-6"
                  aria-label={
                    view === "tree" ? "Show as a list" : "Show as folders"
                  }
                  onClick={() => toggleSetting("changes_tree", view !== "tree")}
                >
                  {view === "tree" ? (
                    <List size={13} />
                  ) : (
                    <FolderTree size={13} />
                  )}
                </Button>
              </Tooltip>
            </span>
          )}
        </div>
      )}
      <div className="changes-list flex-1 overflow-y-auto p-2 min-h-0">
        {panelTab === "changes" ? (
          <>
            {wt && files.length === 0 && (
              <div className="changes-empty flex flex-col items-center gap-2 text-muted py-5 px-3 text-body text-center">
                <div className="empty-icon small w-6.5 h-6.5 text-muted opacity-60 mb-1 [&>svg]:w-full [&>svg]:h-full">
                  <CheckIcon />
                </div>
                <p className="m-0">Clean. Nothing to show.</p>
              </div>
            )}
            {wt &&
              groups.map(({ group, members, tree }, index) => {
                const GroupIcon = GROUP_ICON[group];
                return (
                  <section
                    key={group}
                    // A hairline between groups, so where one ends is plain
                    // even when two headings share a colour.
                    className={clsx(
                      "changes-group mb-2 last:mb-0",
                      index > 0 && "border-border border-t pt-2",
                    )}
                    aria-label={groupLabel(group, hasRemote)}
                  >
                    <h3
                      className={clsx(
                        "changes-group-head m-0 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1.5 py-1 text-label font-semibold uppercase tracking-wide",
                        GROUP_TONE[group],
                      )}
                    >
                      <GroupIcon size={12} className="flex-none" aria-hidden />
                      {groupLabel(group, hasRemote)}
                      <span className="font-mono font-normal text-muted">
                        {members.length}
                      </span>
                      {group === "conflict" && (
                        <span className="font-normal normal-case tracking-normal text-muted">
                          Resolve before continuing.
                        </span>
                      )}
                    </h3>
                    {view === "tree"
                      ? renderTree(tree, group, 0)
                      : members.map((f) => renderRow(f, group))}
                  </section>
                );
              })}
          </>
        ) : (
          wt && <FileTree />
        )}
      </div>
    </aside>
  );
}
