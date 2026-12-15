import { Trash2 } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useDialogRef } from "../hooks/useDialogRef";
import { openRemoveProjectDialog } from "../lib/projects";
import { invoke } from "../lib/tauri";
import { useStore } from "../store";
import { Button } from "./Button";
import { DialogFrame, Field } from "./DialogParts";

function close(): void {
  useStore.setState({ projectSettingsTarget: null });
}

function handleRemove(project: string): void {
  close();
  openRemoveProjectDialog(project);
}

function parseLines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function ProjectSettingsDialog() {
  const project = useStore((s) => s.projectSettingsTarget);
  const [globsText, setGlobsText] = useState("");
  const [setupCommand, setSetupCommand] = useState("");
  const [autoSetup, setAutoSetup] = useState(true);
  const [runCommand, setRunCommand] = useState("");
  const [projectPrompt, setProjectPrompt] = useState("");
  const [envText, setEnvText] = useState("");
  const [reviewInstructions, setReviewInstructions] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const firstInputRef = useRef<HTMLTextAreaElement | null>(null);
  const open = project !== null;
  const ref = useDialogRef(open);

  useEffect(() => {
    if (!project) return;
    setError(null);
    setLoading(true);
    invoke("get_project_settings", { project })
      .then((settings) => {
        setGlobsText(settings.copy_globs.join("\n"));
        setSetupCommand(settings.setup_command);
        // `!== false` rather than a truthy check: a project saved before this
        // field existed deserializes to the backend's default (true), and an
        // older backend that doesn't send it at all should read the same way.
        setAutoSetup(settings.auto_setup !== false);
        setRunCommand(settings.run_command);
        setProjectPrompt(settings.project_prompt);
        setEnvText(settings.env.join("\n"));
        // A settings object from an older backend may not carry the field
        // at all; blank is the same as "no project checklist".
        setReviewInstructions(settings.review_instructions ?? "");
      })
      .catch((err) => setError(String(err)))
      .finally(() => setLoading(false));
  }, [project]);

  useEffect(() => {
    if (open) firstInputRef.current?.focus();
  }, [open]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!project) return;
    try {
      await invoke("save_project_settings", {
        project,
        settings: {
          copy_globs: parseLines(globsText),
          setup_command: setupCommand,
          auto_setup: autoSetup,
          run_command: runCommand,
          project_prompt: projectPrompt,
          env: parseLines(envText),
          review_instructions: reviewInstructions,
        },
      });
      close();
      // The backend announces the save over `project-settings-changed`; its
      // listener (provisioning-events.ts) bumps the settings version so open
      // Setup tabs re-read their command and reloads the worktree list so
      // `has_setup_command` follows the edit. One path for every save, whether
      // from this dialog or another window.
    } catch (err) {
      setError(String(err));
    }
  }

  if (!project)
    return <dialog id="project-settings-dialog" ref={ref} onClose={close} />;

  return (
    <dialog id="project-settings-dialog" ref={ref} onClose={close}>
      <DialogFrame
        title="Project settings"
        subject={<span className="truncate text-text">{project}</span>}
        onSubmit={handleSubmit}
        error={error}
        secondary={
          <Button
            variant="ghost-danger"
            className="gap-1.5"
            onClick={() => handleRemove(project)}
          >
            <Trash2 size={14} /> Remove project…
          </Button>
        }
        actions={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={loading}>
              Save
            </Button>
          </>
        }
      >
        {loading ? (
          <p className="hint">Loading…</p>
        ) : (
          <>
            <Section title="New worktrees">
              <Field
                label="Files to copy"
                help="One path or glob per line, copied from the repo into each new worktree."
              >
                {(control) => (
                  <textarea
                    {...control}
                    ref={firstInputRef}
                    className="font-mono"
                    rows={3}
                    value={globsText}
                    placeholder={"e.g. CLAUDE.md\ndocs/*.md"}
                    onChange={(e) => setGlobsText(e.target.value)}
                  />
                )}
              </Field>
              <Field
                label="Setup command"
                help={
                  <>
                    Runs in the new worktree after the copy. To link a file
                    instead of copying it, put an <code>ln -s</code> here.
                  </>
                }
              >
                {(control) => (
                  <textarea
                    {...control}
                    className="font-mono"
                    rows={4}
                    value={setupCommand}
                    placeholder="e.g. pnpm install && cargo fetch"
                    onChange={(e) => setSetupCommand(e.target.value)}
                  />
                )}
              </Field>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={autoSetup}
                  onChange={(e) => setAutoSetup(e.target.checked)}
                />
                <span>
                  Run setup when a worktree is created
                  <span className="mt-0.5 block text-muted">
                    Off: start it from the Setup tab when you're ready.
                  </span>
                </span>
              </label>
            </Section>
            <Section title="Run tab">
              <Field
                label="Run command"
                help="Leave blank to detect it from package.json, Cargo.toml or pyproject.toml. Can span several lines."
              >
                {(control) => (
                  <textarea
                    {...control}
                    className="font-mono"
                    rows={2}
                    value={runCommand}
                    placeholder={"e.g. pnpm dev\n(or several lines)"}
                    onChange={(e) => setRunCommand(e.target.value)}
                  />
                )}
              </Field>
            </Section>
            <Section title="Code review">
              <Field
                label="Review instructions"
                help="Added to the review brief whenever Corral asks the agent to review this project's branches — your own standing checks, like a file to read first or an invariant to verify. Leave blank for the shared brief alone."
              >
                {(control) => (
                  <textarea
                    {...control}
                    rows={4}
                    value={reviewInstructions}
                    placeholder="e.g. Run the extra linting tool. Check that migrations are reversible."
                    onChange={(e) => setReviewInstructions(e.target.value)}
                  />
                )}
              </Field>
            </Section>
            <Section title="Agent">
              <Field
                label="Intro prompt"
                help="Project-specific context, added to every new session's intro."
              >
                {(control) => (
                  <textarea
                    {...control}
                    rows={5}
                    value={projectPrompt}
                    placeholder="e.g. This repo's project-specific context for the agent"
                    onChange={(e) => setProjectPrompt(e.target.value)}
                  />
                )}
              </Field>
              <Field
                label="Environment variables"
                help="One KEY=VALUE per line, set in every agent session for this project."
              >
                {(control) => (
                  <textarea
                    {...control}
                    className="font-mono"
                    rows={3}
                    value={envText}
                    placeholder={"e.g. API_KEY=sk-...\nFEATURE_FLAGS=beta"}
                    onChange={(e) => setEnvText(e.target.value)}
                  />
                )}
              </Field>
            </Section>
          </>
        )}
      </DialogFrame>
    </dialog>
  );
}

/** One group of project settings: its title in a left column, its fields on
 * the right, ruled off from the next group. In a narrow window the title
 * stacks above the fields instead of squeezing them. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section
      aria-label={title}
      className="grid grid-cols-1 gap-3 sm:grid-cols-[150px_1fr] sm:gap-5 border-border border-b pb-4 last:border-b-0 last:pb-0"
    >
      <h3 className="m-0 pt-0.5 text-sub font-semibold text-text">{title}</h3>
      <div className="flex min-w-0 flex-col gap-3.5">{children}</div>
    </section>
  );
}
