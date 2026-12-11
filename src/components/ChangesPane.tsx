import { openUrl } from "@tauri-apps/plugin-opener";
import clsx from "clsx";
import {
  AlertTriangle,
  ExternalLink,
  MessageSquare,
  ScanSearch,
  Undo2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { revertFile } from "../lib/changes";
import { openFileView } from "../lib/diff";
import { loadDir } from "../lib/files";
import { resolvePr } from "../lib/pr";
import { askAgentToReview, findingCount } from "../lib/review";
import { showError } from "../lib/toasts";
import { currentWt, useStore } from "../store";
import type { ChangedFile, PrInfo, Worktree } from "../types";
import { isMergeComplete, wtId } from "../utils";
import { Button } from "./Button";
import { ChangeStat, SyncIcon } from "./ChangeStatusBadges";
import { CopyPathMenu } from "./CopyPathMenu";
import { FileTree } from "./FileTree";
import { useMergeButtonContent } from "./MergeButton";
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

/** Three-part Changes header: PR controls at the left, the merge/status note
 * in the remaining space, and the git actions pinned to the right. */
function ChangesHeaderActions({
  wt,
  base,
  prInfo,
}: {
  wt: Worktree;
  base: string | null | undefined;
  prInfo: PrInfo | null;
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
      {prInfo && (
        <div className="changes-pr-controls flex items-center gap-0.5 shrink-0">
          <Tooltip label={`Open PR #${prInfo.number} tab`}>
            <Button
              variant="ghost"
              onClick={() => useStore.setState({ activeTab: "pr" })}
            >
              PR #{prInfo.number}
            </Button>
          </Tooltip>
          <Tooltip label="Open PR in browser">
            <Button
              variant="ghost"
              icon
              aria-label="Open PR in browser"
              onClick={() => openUrl(prInfo.url)}
            >
              <ExternalLink size={16} />
            </Button>
          </Tooltip>
        </div>
      )}
      <div className="changes-action-note flex-1 min-w-0">
        {note && (
          <Tooltip label={note}>
            <span className="block truncate text-muted text-label">{note}</span>
          </Tooltip>
        )}
      </div>
      <div className="changes-action-buttons flex items-center gap-1.5 shrink-0">
        {hasWork && (
          <Tooltip
            label={reviewing ? "Sending review request…" : "Code review"}
          >
            <Button
              variant="ghost"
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
        {action}
      </div>
    </>
  );
}

export function ChangesPane() {
  const wt = useStore(currentWt);
  const worktreeId = wt ? wtId(wt) : null;
  const changes = useStore((s) => s.changes);
  const changesCollapsed = useStore((s) => s.settings.changes_collapsed);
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
  /** Files left unmerged by a merge/rebase — must be resolved before the
   * branch can move on, so they get a distinct warning above the list. */
  const conflictCount = files.filter((f) => f.status === "conflict").length;
  /** Path of the file whose discard confirmation is currently open. */
  const [revertPath, setRevertPath] = useState<string | null>(null);
  const [reverting, setReverting] = useState(false);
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
      showError(`Couldn't discard ${f.path}: ${err}`);
    } finally {
      setReverting(false);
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
      showError(`Couldn't open ${f.path}: ${err}`),
    );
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
        className="changes-actions flex items-center gap-2 py-2 px-4 h-12 border-b border-border"
        data-tauri-drag-region
      >
        {wt && <ChangesHeaderActions wt={wt} base={base} prInfo={prInfo} />}
      </header>
      <div className="changes-head flex items-center gap-3 py-2 px-4 border-b border-border">
        <nav
          className="changes-panel-tabs flex gap-0.5 rounded-lg bg-bg p-0.5"
          aria-label="Panel"
        >
          <button
            type="button"
            className={clsx(
              "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md px-4 py-2 text-sub font-medium transition-colors duration-150",
              panelTab === "changes"
                ? "bg-surface-2 text-text shadow-sm"
                : "text-muted hover:text-text",
            )}
            onClick={() => switchPanelTab("changes")}
          >
            Changes
            {wt && files.length > 0 && (
              <span className="changes-tab-count inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-text/15 px-1.5 font-mono text-[10px] font-semibold leading-none text-text/80">
                {files.length}
              </span>
            )}
          </button>
          <button
            type="button"
            className={clsx(
              "inline-flex cursor-pointer items-center justify-center rounded-md px-4 py-2 text-sub font-medium transition-colors duration-150",
              panelTab === "files"
                ? "bg-surface-2 text-text shadow-sm"
                : "text-muted hover:text-text",
            )}
            onClick={() => switchPanelTab("files")}
          >
            Files
          </button>
        </nav>
        {/* The base + line totals used to be their own band under the tabs;
         * folding them into this row drops a whole horizontal stripe of chrome
         * above the file list. Still only on the Changes tab — "vs main" means
         * nothing over a Files listing. */}
        {panelTab === "changes" && wt && (
          <div className="changes-summary ml-auto flex items-center gap-2.5 min-w-0 font-mono text-label">
            <span className="changes-base whitespace-nowrap normal-case tracking-normal opacity-50 truncate">
              {base ? `vs ${base}` : "working tree"}
            </span>
            {files.length > 0 && (
              <span
                className="changes-total flex gap-1.5 whitespace-nowrap"
                title={`Total lines changed across ${files.length} file${
                  files.length === 1 ? "" : "s"
                }${base ? ` vs ${base}` : ""} — committed and uncommitted`}
              >
                <ChangeStat file={totals} />
              </span>
            )}
          </div>
        )}
      </div>
      {panelTab === "changes" && conflictCount > 0 && (
        <div className="changes-conflict-note flex items-center gap-1.5 px-4 py-1.5 border-b border-border text-label text-danger bg-danger/10">
          <AlertTriangle size={12} className="flex-none" />
          <span>
            {conflictCount} conflict{conflictCount === 1 ? "" : "s"} — resolve
            before continuing
          </span>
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
              files.map((f) => (
                // biome-ignore lint/a11y/useSemanticElements: nests the real copy <button> below, invalid inside a <button>
                <div
                  key={f.path}
                  className={clsx(
                    "change group w-full flex items-center gap-2 py-1 px-1.5 rounded-md hover:bg-surface-2 cursor-pointer",
                    f.path === openPath &&
                      "bg-surface-2 ring-1 ring-inset ring-primary/50",
                  )}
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
                    <PathLabel path={f.path} oldPath={f.old_path} />
                  </span>
                  {/* Review-comment marker: always visible (not in the
                      hover-revealed slot) so a file with comments is obvious
                      at a glance. */}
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
                          <MessageSquare size={12} />
                        </span>
                      ) : null;
                    })()}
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
                            is fully gone — layout, paint and hit-testing — the
                            moment the actions show; two stacked layers that
                            both still paint is what made the sync icon and the
                            discard icon collide. `group-focus-within` keeps a
                            keyboard user's tab into this row from showing no
                            actions at all. */}
                        <span className="change-stat-layer col-start-1 row-start-1 flex items-center gap-1 whitespace-nowrap group-hover:invisible group-focus-within:invisible">
                          <span className="change-stat flex flex-none gap-1.5 whitespace-nowrap font-mono text-label">
                            <ChangeStat file={f} />
                          </span>
                          {f.status === "conflict" ? (
                            <span
                              role="img"
                              aria-label="Merge conflict — resolve before continuing"
                              className="change-conflict flex-none text-danger"
                            >
                              <AlertTriangle size={12} />
                            </span>
                          ) : (
                            <SyncIcon state={f.sync_state} dirty={f.dirty} />
                          )}
                        </span>
                        {/* Action layer, the mirror of the stat layer above:
                            readable space, not a hover overlay. */}
                        <span className="change-action-layer col-start-1 row-start-1 flex items-center gap-1 invisible group-hover:visible group-focus-within:visible">
                          <CopyPathMenu wt={wt} path={f.path} />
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
              ))}
          </>
        ) : (
          wt && <FileTree />
        )}
      </div>
    </aside>
  );
}
