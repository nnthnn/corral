import { open } from "@tauri-apps/plugin-dialog";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { loadAll } from "../lib/data";
import { invoke } from "../lib/tauri";
import { showSuccess, showWarning } from "../lib/toasts";
import { createWorktree } from "../lib/worktrees";
import { useStore } from "../store";
import { wtId } from "../utils";
import { Button } from "./Button";
import { DialogFrame, Field } from "./DialogParts";

function close(): void {
  useStore.setState({ newProjectOpen: false });
}

/** "Start a brand-new project": names a folder, has corral create it and
 * initialize it as a git repo with one empty commit, then opens its first
 * worktree and starts the agent there. The repo starts empty on purpose — the
 * agent does all the scaffolding in a normal worktree, so Changes/Diff/Merge/PR
 * work from the very first session instead of needing a special
 * "not-a-repo-yet" state. */
export function NewProjectDialog() {
  const isOpen = useStore((s) => s.newProjectOpen);
  const ref = useDialogRef(isOpen);
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [brief, setBrief] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setName("");
    setParent("");
    setBrief("");
    setError(null);
    setSubmitting(false);
    requestAnimationFrame(() => nameRef.current?.focus());
  }, [isOpen]);

  async function pickParent() {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "Where should the project live?",
    });
    if (selected && !Array.isArray(selected)) setParent(selected);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const nameTrimmed = name.trim();
    if (!nameTrimmed || submitting) return;
    setSubmitting(true);
    try {
      // Use the name the backend registered (it normalizes/validates), not
      // the raw input — creating the first worktree against a stale spelling
      // would fail with "project not registered".
      const project = await invoke("create_project", {
        parent: parent.trim(),
        name: nameTrimmed,
      });
      close();
      showSuccess(`Created ${project}`);
      // Mirrors `addProject`: register first, then build the first pen and
      // start its agent. A failure here must not leave the new project
      // invisible in the sidebar, so reload regardless.
      const wt = await createWorktree(project).catch(async (err) => {
        showWarning({
          title: `Created ${project}, but its first pen didn't build`,
          detail: "Add a worktree from the sidebar to try again.",
          output: err,
        });
        await loadAll();
        return null;
      });
      const text = brief.trim();
      if (wt && text) {
        // Lands in the agent's input for review — the user presses Enter.
        useStore.getState().sessionMgr?.prefillWhenReady(wtId(wt), text);
      }
    } catch (err) {
      setError(String(err));
      setSubmitting(false);
    }
  }

  // Only an absolute or home-relative location is named in full: a relative
  // one is resolved by the backend, so the preview could name the wrong
  // directory.
  const loc = parent.trim();
  const where =
    !loc || loc.startsWith("/") || loc.startsWith("~/") || loc === "~"
      ? `${(loc || "~/source").replace(/\/+$/, "")}/${name.trim() || "my-app"}`
      : null;
  return (
    <dialog ref={ref} onClose={close}>
      <DialogFrame
        title="New project"
        onSubmit={handleSubmit}
        error={error}
        actions={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={submitting || !name.trim()}
            >
              {submitting ? "Creating…" : "Create"}
            </Button>
          </>
        }
      >
        <Field
          label="Name"
          help={
            <>
              Creates {where ? <code>{where}</code> : "it in that location"} as
              a git repo with one empty commit, then opens its first worktree so
              an agent can scaffold it there.
            </>
          }
        >
          {(control) => (
            <input
              {...control}
              ref={nameRef}
              name="name"
              required
              value={name}
              placeholder="my-app"
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        <Field label="Location">
          {(control) => (
            <div className="flex gap-2">
              <input
                {...control}
                className="min-w-0 flex-1"
                name="parent"
                value={parent}
                placeholder="~/source (default)"
                onChange={(e) => setParent(e.target.value)}
              />
              <Button
                type="button"
                variant="ghost"
                onClick={() => void pickParent()}
              >
                Choose…
              </Button>
            </div>
          )}
        </Field>
        <Field
          label="What are you building?"
          optional
          help="Put in the first agent's input for you to review. Nothing is sent until you press Enter."
        >
          {(control) => (
            <textarea
              {...control}
              name="brief"
              rows={3}
              value={brief}
              placeholder="e.g. A local-first notes app with a Tauri shell and a Rust core"
              onChange={(e) => setBrief(e.target.value)}
            />
          )}
        </Field>
      </DialogFrame>
    </dialog>
  );
}
