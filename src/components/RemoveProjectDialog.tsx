import { Bot, Check, PanelLeft } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { loadAll } from "../lib/data";
import { invoke } from "../lib/tauri";
import { showError, showSuccess } from "../lib/toasts";
import { useStore } from "../store";
import { plural } from "../utils";
import { Button } from "./Button";
import { DialogFrame, Fact, FactGroup } from "./DialogParts";

function close(): void {
  useStore.setState({ removeProjectTarget: null });
}

export function RemoveProjectDialog() {
  const project = useStore((s) => s.removeProjectTarget);
  const sessions = useStore((s) => s.sessions);
  const worktrees = useStore((s) => s.worktrees);
  const open = project !== null;
  const ref = useDialogRef(open);
  const [submitting, setSubmitting] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset-on-project-change
  useEffect(() => {
    setSubmitting(false);
  }, [project]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!project) return;
    setSubmitting(true);
    try {
      await invoke("remove_project", { project });
      close();
      if (useStore.getState().projectSettingsTarget === project) {
        useStore.setState({ projectSettingsTarget: null });
      }
      await loadAll();
      showSuccess(`Removed ${project}`);
    } catch (err) {
      showError({ title: `Couldn't remove ${project}`, output: err });
      setSubmitting(false);
    }
  }

  if (!project) return <dialog ref={ref} onClose={close} />;

  const runningCount = [...sessions.values()].filter(
    (s) => s.project === project && s.running,
  ).length;
  const worktreeCount = worktrees.filter((w) => w.project === project).length;

  return (
    <dialog ref={ref} onClose={close}>
      <DialogFrame
        title="Remove project"
        subject={<span className="truncate text-text">{project}</span>}
        onSubmit={handleSubmit}
        actions={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" disabled={submitting}>
              Remove
            </Button>
          </>
        }
      >
        <FactGroup label="Removed">
          <Fact Icon={PanelLeft} tone="muted">
            {project} leaves the sidebar
            {worktreeCount > 0 &&
              `, with its ${plural(worktreeCount, "worktree")}`}
          </Fact>
          {runningCount > 0 && (
            <Fact Icon={Bot} tone="warning">
              {plural(runningCount, "running agent")}{" "}
              {runningCount === 1 ? "is" : "are"} stopped first
            </Fact>
          )}
        </FactGroup>
        <FactGroup label="Kept">
          <Fact
            Icon={Check}
            tone="success"
            note="Add the project back any time to see them again."
          >
            The repo, its worktrees and their branches, all on disk
          </Fact>
        </FactGroup>
      </DialogFrame>
    </dialog>
  );
}
