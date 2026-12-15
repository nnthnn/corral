import { AlertTriangle, Bot, Cloud, Eraser, Folder } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { removeWorktree } from "../lib/actions";
import { resolvePr } from "../lib/pr";
import { showError } from "../lib/toasts";
import { useStore } from "../store";
import type { Worktree } from "../types";
import {
  isUnregistered,
  listJoin,
  plural,
  shortenPath,
  worktreeTitle,
  wtId,
} from "../utils";
import { Button } from "./Button";
import { CheckFact, DialogFrame, Fact, FactGroup } from "./DialogParts";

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
    void removeWorktree(wt, deleteBranch).catch((err) =>
      showError({
        title: `Couldn't clear out ${wt.feature}`,
        detail: "It's back in the sidebar.",
        output: err,
      }),
    );
  }

  if (!wt) return <dialog ref={ref} onClose={close} />;

  const st = wt.status;
  const dirty = st ? st.staged + st.modified + st.untracked : 0;
  const pr = prInfo;
  // A leftover folder has no status, and no branch of its own to offer:
  // the backend decides alone whether an orphaned branch can go (see
  // `forget_leftover_git_state`), with the default setting as the ask.
  const branch = st && wt.branch ? wt.branch : null;
  const cleared = [
    wt.note.trim() && "notes",
    wt.title?.trim() && "title",
    pinned && "pin",
    wt.has_resumable_session && "saved agent session",
  ].filter((x): x is string => !!x);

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
          {branch && (
            <CheckFact
              checked={deleteBranch}
              onChange={setDeleteBranch}
              note={
                // `git branch -d` decides, and only Corral's origin delete
                // follows it: say that rather than predict git's answer.
                <>
                  Git deletes it only if it's fully merged (into its upstream,
                  when it has one) and keeps it otherwise.
                  {st?.has_remote &&
                    " Corral deletes it on origin only if git deleted it here."}
                  {pr?.state === "open" && (
                    <span className="text-warning">
                      {" "}
                      That closes PR #{pr.number}.
                    </span>
                  )}
                </>
              }
            >
              Also delete the branch <code>{branch}</code>
            </CheckFact>
          )}
          {cleared.length > 0 && (
            <Fact Icon={Eraser} tone="muted" muted>
              Its {listJoin(cleared)}
            </Fact>
          )}
        </FactGroup>
        {pr && (
          <FactGroup label="Kept">
            <Fact Icon={Cloud} tone="success">
              PR #{pr.number} on GitHub
            </Fact>
          </FactGroup>
        )}
      </DialogFrame>
    </dialog>
  );
}
