import { type FormEvent, useEffect, useRef, useState } from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { holdThroughRename, moveWorktreeState } from "../lib/actions";
import { loadAll } from "../lib/data";
import { invoke } from "../lib/tauri";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { worktreeTitle } from "../utils";
import { Button } from "./Button";
import { DialogFrame, Field } from "./DialogParts";

function close(): void {
  useStore.setState({ renameTarget: null });
}

export function RenameDialog() {
  const target = useStore((s) => s.renameTarget);
  const [wt, setWt] = useState<Worktree | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const open = target !== null;
  const ref = useDialogRef(open);

  useEffect(() => {
    if (!target) return;
    setWt(target);
    setName(worktreeTitle(target));
    setError(null);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [target]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!wt) return;
    const newName = name.trim();
    if (!newName) return;
    const release = holdThroughRename(`${wt.project}/${wt.feature}`);
    try {
      const renamed = await invoke("rename_worktree", {
        project: wt.project,
        feature: wt.feature,
        newName,
      });
      close();
      // The PR record is keyed by `project/feature`, so without carrying it
      // across, the renamed worktree would read as having no PR at all (no PR
      // tab) until selection happens to re-fetch it.
      moveWorktreeState(
        `${wt.project}/${wt.feature}`,
        `${renamed.project}/${renamed.feature}`,
      );
      await loadAll();
    } catch (err) {
      setError(String(err));
    } finally {
      release();
    }
  }

  if (!wt) return <dialog ref={ref} onClose={close} />;

  return (
    <dialog ref={ref} onClose={close}>
      <DialogFrame
        title="Rename worktree"
        subject={
          <>
            <span className="truncate text-text">{worktreeTitle(wt)}</span>
            <span>{wt.project}</span>
          </>
        }
        onSubmit={handleSubmit}
        error={error}
        actions={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary">
              Rename
            </Button>
          </>
        }
      >
        <Field
          label="Name"
          help={
            <>
              The branch is renamed to match (now <code>{wt.branch}</code>). The
              folder and any running agent stay as they are.
            </>
          }
        >
          {(control) => (
            <input
              {...control}
              ref={inputRef}
              name="name"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
      </DialogFrame>
    </dialog>
  );
}
