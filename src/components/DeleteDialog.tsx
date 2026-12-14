import {
  AlertTriangle,
  Bot,
  Cloud,
  Eraser,
  Folder,
  GitBranch,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { removeWorktree } from "../lib/actions";
import { resolvePr } from "../lib/pr";
import { showError } from "../lib/toasts";
import { useStore } from "../store";
import type { Worktree } from "../types";
import {
  branchDeletable,
  isUnregistered,
  listJoin,
  plural,
  shortenPath,
  tracksOrigin,
  worktreeTitle,
  wtId,
} from "../utils";
import { Button } from "./Button";
import { DialogFrame, Fact, FactGroup } from "./DialogParts";

function close(): void {
  useStore.setState({ deleteTarget: null });
}

export function DeleteDialog() {
  const target = useStore((s) => s.deleteTarget);
  const homeDir = useStore((s) => s.homeDir);
  const deleteBranchDefault = useStore((s) => s.settings.delete_branch_default);
  const [wt, setWt] = useState<Worktree | null>(null);
  const [deleteBranch, setDeleteBranch] = useState(deleteBranchDefault);
  // Selected, not read from `getState()`: a session event (start, exit, or a
  // status change) replaces only the `sessions` map — none of the slices this
  // dialog already subscribes to (`deleteTarget`, `homeDir`, settings) change
  // with it, so a `getState()` read would go stale while the dialog sits open
  // and its warning would lag or miss. Deriving it from the store keeps the
  // warning in step with the agent it describes.
  const agentRunning = useStore((s) =>
    wt ? (s.sessions.get(wtId(wt))?.running ?? false) : false,
  );
  const prByWtId = useStore((s) => s.prByWtId);
  const prInfo = wt ? resolvePr(wt, prByWtId).info : null;
  const pinned = useStore((s) =>
    wt ? s.settings.pinned_worktrees.includes(wtId(wt)) : false,
  );
  const open = target !== null;
  const ref = useDialogRef(open);

  useEffect(() => {
    if (!target) return;
    setWt(target);
    setDeleteBranch(deleteBranchDefault);
  }, [target, deleteBranchDefault]);

  // Confirming removes the worktree optimistically — its row collapses and the
  // dialog closes immediately, and the delete itself finishes in the
  // background (see `removeWorktree`). A failure slides the row back in and
  // surfaces as a toast, so nothing here waits on the backend.
  //
  // No re-entrancy guard here: `removeWorktree` already dedupes on
  // `removingIds`, and a submit that closes nothing is exactly the
  // dead-button bug this replaced. The dialog closes as soon as
  // `deleteTarget` clears, which `removeWorktree` does before anything else.
  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    // Unreachable today — the store never holds a `deleteTarget` with no
    // `wt` behind it — but Enter on the fallback branch below would otherwise
    // leave an empty, clickable modal up with nothing to act on. Dismissing is
    // the safe answer: a dialog that closes beats one that looks broken.
    if (!wt) {
      close();
      return;
    }
    // `deleteBranch` alone would ask git for a delete it's known to refuse.
    const branchGoes =
      deleteBranch && !!wt.status && branchDeletable(wt.status) !== "no";
    void removeWorktree(wt, branchGoes).catch((err) =>
      showError(`Couldn't clear it out: ${err}`),
    );
  }

  if (!wt) return <dialog ref={ref} onClose={close} />;

  const st = wt.status;
  const dirty = st ? st.staged + st.modified + st.untracked : 0;
  const pr = prInfo;
  const merged = pr?.state === "merged" || !!st?.merged_into_base;
  // `git branch -d` refuses a branch it can't see merged, and Corral then
  // skips the origin delete too. Ask only when the delete can go through,
  // and when it can't, say the branch stays and why: a checkbox that quietly
  // does nothing is worse than none. See `branchDeletable` for when the
  // answer is only "maybe".
  const branch = st && wt.branch ? wt.branch : null;
  const deletable = st && branch ? branchDeletable(st) : "no";
  const offered = !!branch && deletable !== "no";
  const ticked = offered && deleteBranch;
  const cleared = [
    wt.note.trim() && "notes",
    wt.title?.trim() && "title",
    pinned && "pin",
    wt.has_resumable_session && "saved agent session",
  ].filter((x): x is string => !!x);

  const kept: ReactNode[] = [];
  if (branch && !ticked) {
    kept.push(
      <Fact
        key="branch"
        Icon={GitBranch}
        tone="text"
        note={
          offered ? undefined : (
            <>
              {/* Only reached with an upstream: without one the answer is
               * "maybe", and the branch is offered. */}
              <span className="text-warning">
                {plural(st?.ahead ?? 0, "commit")} on it{" "}
                {st?.ahead === 1 ? "isn't" : "aren't"} pushed, so git keeps it.
              </span>{" "}
              Delete it yourself if you're sure.
            </>
          )
        }
      >
        The branch <code>{branch}</code>
      </Fact>,
    );
  }
  // What's on origin comes from the branch's upstream being there; a branch
  // tracked on another remote, or not pushed, claims nothing.
  const onOrigin = !!st && tracksOrigin(st) && !ticked;
  if (pr) {
    kept.push(
      <Fact key="pr" Icon={Cloud} tone="success">
        PR #{pr.number}, {pr.state}
        {onOrigin && ", and the branch on origin"}
      </Fact>,
    );
  } else if (onOrigin) {
    kept.push(
      <Fact key="origin" Icon={Cloud} tone="success">
        The branch on origin
      </Fact>,
    );
  }

  return (
    <dialog ref={ref} onClose={close}>
      <DialogFrame
        title="Remove worktree"
        subject={
          <>
            <span className="truncate text-text">{worktreeTitle(wt)}</span>
            <span>{wt.project}</span>
          </>
        }
        onSubmit={handleSubmit}
        actions={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="danger">
              Remove
            </Button>
          </>
        }
      >
        <FactGroup label="Removed">
          <Fact
            Icon={Folder}
            tone="danger"
            note={
              isUnregistered(wt)
                ? "Git no longer knows it as a worktree, so this only deletes the folder."
                : undefined
            }
          >
            The folder <code>{shortenPath(wt.path, homeDir)}</code>
          </Fact>
          {dirty > 0 && (
            <Fact
              Icon={AlertTriangle}
              tone="warning"
              note="They aren't committed anywhere, so they're gone for good."
            >
              {plural(dirty, "uncommitted change")} in it
            </Fact>
          )}
          {agentRunning && (
            <Fact Icon={Bot} tone="warning">
              Its running agent, which is stopped first
            </Fact>
          )}
          {offered && (
            <li className="fact flex items-start gap-2.5 text-body leading-snug">
              <label className="checkbox-row text-body">
                <input
                  type="checkbox"
                  checked={deleteBranch}
                  onChange={(e) => setDeleteBranch(e.target.checked)}
                />
                <span>
                  The branch <code>{branch}</code>
                  {st && tracksOrigin(st) && ", here and on origin"}
                  <span className="mt-0.5 block text-sub text-muted">
                    {deletable === "maybe" ? (
                      "Only if git sees it merged into the branch your main checkout is on. If not, git keeps it."
                    ) : merged ? (
                      "Merged."
                    ) : (
                      <span className="text-warning">
                        Not merged yet, so its commits go with it.
                        {pr?.state === "open" &&
                          ` PR #${pr.number} closes when its branch goes.`}
                      </span>
                    )}
                  </span>
                </span>
              </label>
            </li>
          )}
          {cleared.length > 0 && (
            <Fact Icon={Eraser} tone="muted" muted>
              Its {listJoin(cleared)}
            </Fact>
          )}
        </FactGroup>
        {kept.length > 0 && <FactGroup label="Kept">{kept}</FactGroup>}
      </DialogFrame>
    </dialog>
  );
}
