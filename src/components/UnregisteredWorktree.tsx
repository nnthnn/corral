import { AlertTriangle, FolderSearch, Trash2 } from "lucide-react";
import { settledPrInfo } from "../lib/pr";
import { openDeleteDialog } from "../lib/worktrees";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { shortenPath, worktreeTitle } from "../utils";
import { Button } from "./Button";

/** What the middle pane shows for a worktree whose directory isn't (or is no
 * longer) a git worktree — `Worktree.status === null`, the sidebar's warn
 * triangle. That row only exists because a directory is on disk; its git
 * registration is gone, usually because a removal deleted the checkout but
 * something (on macOS, the window server holding a cwd; anywhere, a dev
 * server) kept a handle and failed the directory delete, which puts the row
 * back.
 *
 * So this shows why and offers the one thing that helps — removing it — rather
 * than the briefing's "No agent in this pen." + Start agent, which is advice
 * that cannot work: `git worktree` can't start in a folder with no repo, and
 * the user's real question is "what is this row, and can I get rid of it?".
 * The rest of the app treats it usefully too: the Changes pane reads clean,
 * the hover card still has the path and Remove. */
export function UnregisteredWorktree({ wt }: { wt: Worktree }) {
  const homeDir = useStore((s) => s.homeDir);
  const prByWtId = useStore((s) => s.prByWtId);
  // A PR that merged already names itself: with no checkout left, the only
  // question worth answering is "did this land?". A closed PR says the other
  // thing ("abandoned", which is also why the folder is still here), and an
  // open one is a removal racing its own PR, so neither is named.
  const settled = settledPrInfo(wt, prByWtId);
  const mergedPr = settled?.state === "merged" ? settled : null;

  return (
    <div className="detail absolute inset-0 flex overflow-y-auto bg-bg">
      <div className="detail-inner m-auto flex w-[30rem] max-w-full flex-col gap-4 px-6 py-6 text-left">
        <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sub">
          <AlertTriangle
            size={14}
            className="flex-none text-danger"
            aria-hidden
          />
          <span className="text-danger">Not a git worktree anymore.</span>
          <span className="text-muted">An empty folder was left behind.</span>
        </p>
        <div className="flex flex-col gap-1.5">
          <h2 className="m-0 break-words text-[20px] font-semibold leading-tight text-text">
            {worktreeTitle(wt)}
          </h2>
          <div className="flex min-w-0 items-center gap-2 font-mono text-[12px]">
            <FolderSearch
              size={13}
              className="flex-none text-muted"
              aria-hidden
            />
            <span className="min-w-0 truncate text-text/80" title={wt.path}>
              {shortenPath(wt.path, homeDir)}
            </span>
          </div>
        </div>

        <div className="flex flex-col rounded-md border border-border bg-surface">
          <ul className="m-0 flex list-none flex-col gap-2 px-3.5 py-3 text-sub">
            <li className="flex items-start gap-2 text-text">
              <AlertTriangle
                size={14}
                className="mt-[3px] flex-none text-danger"
                aria-hidden
              />
              <span>
                Its git registration is gone, so nothing here can run an agent,
                show a diff, or hold a branch.
              </span>
            </li>
            {mergedPr && (
              <li className="flex items-start gap-2 text-text">
                <span>
                  Its work landed in PR{" "}
                  <a href={mergedPr.url} className="text-primary">
                    #{mergedPr.number}
                  </a>
                  .
                </span>
              </li>
            )}
            {/* One paragraph, wrapping: the global `code` rule is `nowrap`, so
                the multi-line git error would have been painted past the
                card's right edge (invisible, not merely clipped). */}
            {wt.status_error && (
              <li className="flex flex-col gap-1">
                <span className="text-label uppercase tracking-wide text-muted">
                  What git said
                </span>
                <p className="m-0 text-sub leading-relaxed break-words text-muted">
                  {wt.status_error}
                </p>
              </li>
            )}
          </ul>
        </div>

        <div className="mt-1 flex items-center gap-2">
          <Button
            variant="danger"
            className="inline-flex items-center gap-1.5"
            onClick={() => openDeleteDialog(wt)}
          >
            <Trash2 size={14} aria-hidden />
            Remove folder
          </Button>
          <span className="text-sub text-muted">Just a delete; no branch.</span>
        </div>
      </div>
    </div>
  );
}
