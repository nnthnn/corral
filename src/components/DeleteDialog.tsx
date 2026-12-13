import { type FormEvent, useEffect, useState } from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { removeWorktree } from "../lib/actions";
import { showError } from "../lib/toasts";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { isUnregistered, shortenPath, wtId } from "../utils";
import { Button } from "./Button";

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
    void removeWorktree(wt, deleteBranch).catch((err) =>
      showError(`Couldn't clear it out: ${err}`),
    );
  }

  if (!wt) return <dialog ref={ref} onClose={close} />;

  const st = wt.status;
  const dirty = st ? st.staged + st.modified + st.untracked : 0;
  const warnings: string[] = [];
  // The backend stops the agent as part of the removal (see `openDeleteDialog`),
  // so confirming while it's live is fine — but it must not be silent. A live
  // agent can be mid-edit, and whatever it hadn't committed is in `dirty`
  // above; say it's about to be stopped so "Remove" isn't a surprise.
  if (agentRunning) {
    warnings.push("Its agent is running and will be stopped.");
  }
  if (dirty > 0) {
    warnings.push(
      `${dirty} uncommitted change${dirty === 1 ? "" : "s"} will be lost.`,
    );
  }
  if (st && st.ahead > 0) {
    warnings.push(
      `${st.ahead} commit${st.ahead === 1 ? "" : "s"} not merged upstream.`,
    );
  }
  // A leftover directory with no git status has no branch to delete and no
  // changes to lose — offering "Also delete branch" over a branch that isn't
  // this folder's (or may not exist) would be a checkbox with nothing behind
  // it. Say what it is instead of showing an empty warning set.
  const unregistered = isUnregistered(wt);
  if (unregistered) {
    warnings.push(
      "Not a git worktree — its folder has no git registration. Removing deletes the folder.",
    );
  }

  return (
    <dialog ref={ref} onClose={close}>
      <form onSubmit={handleSubmit}>
        <h2>Remove worktree?</h2>
        <p className="hint">This one's not coming back.</p>
        <p className="hint">
          {wt.project}/{wt.feature}
          <br />
          <code className="detail-path text-muted text-code">
            {shortenPath(wt.path, homeDir)}
          </code>
        </p>
        {warnings.length > 0 && <p className="warn">{warnings.join(" ")}</p>}
        {st && (
          <>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={deleteBranch}
                onChange={(e) => setDeleteBranch(e.target.checked)}
              />
              <span className="whitespace-nowrap">Also delete branch</span>
            </label>
            <p className="hint">
              <code className="whitespace-normal break-all">{wt.branch}</code>
            </p>
          </>
        )}
        <menu>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="danger">
            Remove
          </Button>
        </menu>
      </form>
    </dialog>
  );
}
