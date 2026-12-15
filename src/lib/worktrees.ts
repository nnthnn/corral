import { useStore } from "../store";
import type { PrInfo, Worktree } from "../types";
import { orderProjects, togglePinned, wtId } from "../utils";
import { selectWorktree } from "./actions";
import { startAgent } from "./agent-actions";
import { loadAll } from "./data";
import {
  githubFor,
  githubHeadline,
  githubNeedsGh,
  openGithubSettings,
} from "./github";
import { syncPr } from "./pr";
import { toggleSetting } from "./settings";
import { invoke } from "./tauri";
import { showError, showInfo, showSuccess } from "./toasts";

/** Create a worktree with an auto-picked placeholder feature name — used by
 * the sidebar's per-group "+" button, which already knows the project and
 * skips the "New worktree" dialog entirely, and by `addProject()`
 * (`./projects.ts`) to auto-create a new project's first worktree right
 * after it's registered. */
export async function createWorktree(project: string): Promise<Worktree> {
  const wt = await invoke("create_worktree", {
    project,
    feature: null,
  });
  selectWorktree(wtId(wt));
  await loadAll();
  void startAgent(wt);
  showSuccess({ title: "New pen's ready", subject: wtId(wt) });
  return wt;
}

/** Drives the user to the sidebar's existing "+" button instead of
 * duplicating worktree creation — used by the homepage empty state's "New
 * worktree" card. Expands the sidebar if it's collapsed, then sets
 * `worktreeNudgeTarget` to the first project in sidebar order; `WorktreeTree`
 * does the actual scroll-to/flash and clears the field afterward. */
export function focusFirstProjectCreate(): void {
  const s = useStore.getState();
  if (s.settings.sidebar_collapsed) {
    toggleSetting("sidebar_collapsed", false);
  }
  const [first] = orderProjects(s.projects, s.settings.project_order);
  if (!first) return;
  useStore.setState({ worktreeNudgeTarget: first });
}

/** Opens the remove-worktree confirm for `wt` — including while its agent is
 * still running. A live agent is no reason to block the dialog: the backend
 * kills the session before it touches the directory (`remove_worktree` →
 * `kill_session_best_effort`), and the dialog says so in its warnings
 * (`DeleteDialog`), so the user confirms with that fact in front of them
 * instead of being sent to stop the agent by hand first. Refusing here made
 * the X feel broken on exactly the row they wanted gone.
 *
 * Open from the row's own status — no `loadAll()` first. That re-read was a
 * full `git status` scan of every worktree on every X click, just to catch "an
 * agent committed via its own PTY shell since the last fetch", and it made the
 * click *feel* dead: the dialog only appeared once the scan finished, and the
 * scan queues behind any in-flight worktree removal (`worktree_lock`). A
 * slightly stale warning is acceptable — it's advisory, and the removal is
 * `--force` regardless. */
export function openDeleteDialog(wt: Worktree): void {
  useStore.setState({ deleteTarget: wt });
}

export function openRenameDialog(wt: Worktree): void {
  useStore.setState({ renameTarget: wt });
}

/** Saves a worktree's note, optimistically updating the local store so the
 * sidebar reflects it immediately rather than waiting on a full reload. */
export async function setWorktreeNote(
  wt: Worktree,
  note: string,
): Promise<void> {
  const id = wtId(wt);
  const trimmed = note.trim();
  const worktrees = useStore
    .getState()
    .worktrees.map((w) => (wtId(w) === id ? { ...w, note: trimmed } : w));
  useStore.setState({ worktrees });
  try {
    await invoke("set_worktree_note", {
      project: wt.project,
      feature: wt.feature,
      note: trimmed,
    });
  } catch (err) {
    showError({
      title: "Couldn't save the note",
      detail: "It shows here, but will be gone after a restart.",
      subject: id,
      output: err,
    });
  }
}

export function openProjectSettingsDialog(project: string): void {
  useStore.setState({ projectSettingsTarget: project });
}

export function toggleGroup(project: string): void {
  const collapsedGroups = new Set(useStore.getState().collapsedGroups);
  if (collapsedGroups.has(project)) collapsedGroups.delete(project);
  else collapsedGroups.add(project);
  useStore.setState({ collapsedGroups });
  toggleSetting("collapsed_groups", [...collapsedGroups]);
}

/** Persists a full drag-or-keyboard reorder of the sidebar's project list —
 * `order` should already be the complete, freshly-computed project order
 * (see `orderProjects`/`moveProject`/`reorderProjects` in utils.ts). */
export function setProjectOrder(order: string[]): void {
  toggleSetting("project_order", order);
}

/** Pins `id` to the top of the sidebar, or unpins it if it already is. */
export function togglePin(id: string): void {
  const s = useStore.getState();
  toggleSetting(
    "pinned_worktrees",
    togglePinned(s.settings.pinned_worktrees, id, s.worktrees.map(wtId)),
  );
}

export async function mergeWorktree(wt: Worktree): Promise<void> {
  const id = wtId(wt);
  // The button disables itself once `mergingIds` includes `id`, but that's
  // a render away — a click landing before the DOM updates (e.g. a fast
  // double-click) would otherwise re-enter this function and fire a second
  // concurrent merge.
  if (useStore.getState().mergingIds.has(id)) return;
  const mergingIds = new Set(useStore.getState().mergingIds);
  mergingIds.add(id);
  useStore.setState({ mergingIds });
  try {
    const result = await invoke("merge_worktree", {
      project: wt.project,
      feature: wt.feature,
    });
    switch (result.outcome) {
      case "merged": {
        showSuccess({
          title: result.pushed
            ? "Merged into main and pushed"
            : "Merged into main",
          subject: id,
        });
        const justMergedIds = new Set(useStore.getState().justMergedIds);
        justMergedIds.add(id);
        useStore.setState({ justMergedIds });
        break;
      }
      case "conflict":
        showError({
          title: "Two of them hit the same ground",
          detail:
            "The merge conflicted. Resolve it in the terminal, then merge again.",
          subject: id,
        });
        break;
      case "dirty":
        showInfo({
          title: "Commit or stash first",
          detail:
            "This worktree has uncommitted changes, so it can't merge yet.",
          subject: id,
        });
        break;
      case "no_base_branch":
        showError({
          title: "No base branch to merge into",
          detail: "Set one in the project's settings.",
          subject: id,
          action: {
            label: "Project settings",
            run: () => openProjectSettingsDialog(wt.project),
          },
        });
        break;
      case "base_diverged":
        showError({
          title: `${result.base} has drifted from origin`,
          detail: `Reconcile ${result.base} in the main repo (git pull --rebase), then merge again.`,
          subject: id,
        });
        break;
      case "merged_push_failed":
        // An error, so it stays: origin is behind until someone pushes.
        showError({
          title: "Merged, but couldn't push",
          detail:
            "The merge is in main locally. Push it once git's complaint is fixed.",
          subject: id,
          output: result.error,
        });
        break;
      case "not_on_base_branch":
        showError({
          title: `Main repo is on ${result.current}`,
          detail: `Check out ${result.base} there, then merge again.`,
          subject: id,
        });
        break;
    }
  } catch (err) {
    showError({
      title: "Merge didn't go through",
      detail: "Git refused it. The details say why.",
      subject: id,
      output: err,
    });
  } finally {
    const stillMerging = new Set(useStore.getState().mergingIds);
    stillMerging.delete(id);
    useStore.setState({ mergingIds: stillMerging });
    await loadAll();
  }
}

export async function rebaseWorktree(wt: Worktree): Promise<void> {
  const id = wtId(wt);
  if (useStore.getState().rebasingIds.has(id)) return;
  const rebasingIds = new Set(useStore.getState().rebasingIds);
  rebasingIds.add(id);
  useStore.setState({ rebasingIds });
  try {
    const result = await invoke("rebase_worktree", {
      project: wt.project,
      feature: wt.feature,
    });
    switch (result.outcome) {
      case "rebased":
        showSuccess({ title: "Rebased onto the base branch", subject: id });
        break;
      case "conflict":
        showError({
          title: "Rebase hit a conflict",
          detail: "Resolve it in the terminal, then rebase again.",
          subject: id,
        });
        break;
      case "dirty":
        showInfo({
          title: "Commit or stash first",
          detail:
            "This worktree has uncommitted changes, so it can't rebase yet.",
          subject: id,
        });
        break;
      case "no_base_branch":
        showError({
          title: "No base branch to rebase onto",
          detail: "Set one in the project's settings.",
          subject: id,
          action: {
            label: "Project settings",
            run: () => openProjectSettingsDialog(wt.project),
          },
        });
        break;
    }
  } catch (err) {
    showError({
      title: "Rebase didn't go through",
      detail: "Git refused it. The details say why.",
      subject: id,
      output: err,
    });
  } finally {
    const stillRebasing = new Set(useStore.getState().rebasingIds);
    stillRebasing.delete(id);
    useStore.setState({ rebasingIds: stillRebasing });
    await loadAll();
  }
}

function rebaseInstructionsMarkdown(wt: Worktree, base: string): string {
  return `# Rebase \`${wt.branch}\` onto \`${base}\`

This branch conflicts with \`${base}\` (its base branch) — a plain merge would
fail, so it needs a rebase with the conflicts resolved by hand.

1. \`git fetch origin ${base}\`
2. \`git rebase origin/${base}\`
3. For each conflict git stops on: open the listed files, resolve the
   \`<<<<<<<\`/\`=======\`/\`>>>>>>>\` markers, then \`git add\` the resolved files
   and run \`git rebase --continue\`. Repeat until the rebase finishes.
4. If this branch already has commits pushed to a remote (check with
   \`git status -sb\` — it'll show an \`origin/${wt.branch}\` upstream), finish
   with \`git push --force-with-lease\` to update it safely. A rebase rewrites
   commits the remote already has, so a plain \`git push\` will be rejected.

Don't use \`git merge\` — a rebase keeps history linear, matching how this
branch's other history was built.`;
}

/** Asks the active agent session to perform a rebase, instead of corral
 * doing it directly — unlike `rebaseWorktree` (which shells out to `git
 * rebase` and auto-aborts on the first conflict, leaving the worktree
 * untouched), this lets Claude actually work through conflicts. Only wired
 * up for `RebaseButton`'s `"chat"` mode (`ChangesPane`, always the active
 * worktree) — pasting into "the active session" isn't meaningful for a
 * worktree that isn't currently selected. Writes the how-to as a temp-file
 * attachment (see `addCheckToChat`'s doc comment for why: same reasoning
 * applies to a multi-step how-to as to a long log) and falls back to an
 * inline summary if that write fails. */
export async function askClaudeToRebase(
  wt: Worktree,
  base: string,
): Promise<void> {
  const instructions = rebaseInstructionsMarkdown(wt, base);
  const path = await invoke("save_text_attachment", {
    text: instructions,
  }).catch(() => null);
  const prompt = path
    ? `This branch has conflicts with its base branch (\`${base}\`). Please rebase it, resolving any conflicts that come up. See "${path}" for step-by-step instructions.`
    : `This branch has conflicts with its base branch (\`${base}\`). Please rebase onto it (\`git rebase origin/${base}\`), resolving any conflicts that come up, then force-push with lease if it already has a remote.`;
  useStore.setState({ activeTab: "agent" });
  useStore.getState().sessionMgr?.pasteToActive(prompt);
}

type PrPreparationKind = "create" | "update";

function pullRequestInstructionsMarkdown(
  wt: Worktree,
  kind: PrPreparationKind,
): string {
  const status = wt.status;
  const snapshot = `## Status snapshot

- Commits ahead of base: ${status?.commits_ahead_of_base ?? "unknown"}
- Staged files: ${status?.staged ?? "unknown"}
- Modified files: ${status?.modified ?? "unknown"}
- Untracked files: ${status?.untracked ?? "unknown"}
- Conflicts: ${status?.conflicts ?? "unknown"}
`;
  // "Push updates" (an open PR with unpushed work) and "Open PR" (no PR yet)
  // are different jobs, and a single "create or update" instruction makes the
  // former read as "open another PR" — which is exactly the DEV-73 report.
  if (kind === "update") {
    return `# Push updates to the pull request for \`${wt.branch}\`

Worktree: \`${wt.path}\`

## Instructions

This branch already has an open pull request. Push the local commits to it.
Inspect the complete diff and current repository state before acting.

- If there are uncommitted files, explain what they are and ask the user whether
  they should be included. Do not commit them without confirmation.
- Do **not** create a new pull request and do **not** rebase onto the base
  branch: this is an update to an existing PR, not a fresh PR.
- Run appropriate tests and checks before pushing.
- Push the branch with \`git push\` (use \`--force-with-lease\` only if the
  history genuinely needs rewriting). Do not force-push over a rebase this task
  did not perform.
- Do not open a second PR, and do not merge the pull request.
- Report what was pushed, any decisions requested from the user, and the PR URL.

${snapshot}`;
  }
  return `# Prepare a pull request for \`${wt.branch}\`

Worktree: \`${wt.path}\`
Base branch: detect the appropriate base branch before rebasing.

## Instructions

Prepare this branch for a pull request. Inspect the complete diff and current
repository state before acting.

- If there are uncommitted files, explain what they are and ask the user whether
  they should be included. Do not commit them without confirmation.
- Fetch \`origin\`, detect the base branch, and rebase onto its latest remote ref
  (\`origin/<base>\` when available), resolving conflicts carefully rather than
  aborting automatically. Do not merge the base branch into this branch.
- Run appropriate tests and checks after resolving conflicts.
- Push the branch with \`git push --force-with-lease\` when a rebase requires it.
- Create the GitHub pull request with \`gh\`, generating a concise, specific
  title and a Markdown description with Summary, Changes, and Testing sections.
- Do not merge the pull request.
- Report the actions taken, any decisions requested from the user, and the PR
  URL when available.

${snapshot}`;
}

let nextPrPreparationToken = 0;
const PR_PREPARATION_TIMEOUT_MS = 30 * 60 * 1000;

function clearPrPreparation(id: string, token: number): void {
  const current = useStore.getState().preparingPr.get(id);
  if (current?.token !== token) return;
  const preparingPr = new Map(useStore.getState().preparingPr);
  preparingPr.delete(id);
  useStore.setState({ preparingPr });
}

/** Hands PR preparation to the active agent instead of duplicating an AI
 * integration in Corral's PR shell command. `kind` distinguishes the two
 * buttons that call this: `"create"` (Open PR — no PR yet) asks the agent to
 * open one, `"update"` (Push updates — an open PR with unpushed commits) asks
 * it to just push, never to open a second PR (DEV-73). */
export async function askAgentToPreparePullRequest(
  wt: Worktree,
  kind: PrPreparationKind = "create",
): Promise<void> {
  const id = wtId(wt);
  const initial = useStore.getState();
  if (initial.preparingPr.has(id)) return;
  // A `gh` that is missing or signed out can't create a PR, so "prepare one"
  // would hand the agent a job whose last step fails inside the terminal —
  // the user watching a push succeed and then an opaque auth error. Say it up
  // front instead, and point at Settings. Only the fixable states block: a
  // usable `gh` (whether or not a remote exists — the agent may be about to
  // add one) and an unprobed machine both proceed, because by the time the
  // agent reaches `gh pr create`, a freshly-installed and signed-in CLI
  // (which is exactly what the user may be doing in another window) works.
  // `githubFor`, not the raw slot: an answer for some *other* project must not
  // block this worktree's preparation.
  const cap = githubFor(initial.github, wt.project);
  if (cap && githubNeedsGh(cap)) {
    showError({
      title: githubHeadline(cap) ?? "GitHub isn't ready",
      detail: "Fix it in Settings, then prepare the PR again.",
      subject: id,
      action: { label: "Open Settings", run: openGithubSettings },
    });
    return;
  }
  const session = initial.sessions.get(id);
  if (initial.selectedId !== id || !session?.running) {
    showInfo({
      title: "Start the agent first",
      detail: "The agent prepares the PR, so it needs to be running.",
      subject: id,
    });
    return;
  }
  if (!session.waiting) {
    showInfo({
      title: "Wait for the agent to finish",
      detail: "It's mid-task. Prepare the PR once it's waiting.",
      subject: id,
    });
    return;
  }
  const token = ++nextPrPreparationToken;
  const preparingPr = new Map(initial.preparingPr);
  preparingPr.set(id, {
    token,
    // The caller owns this decision now, not a second guess from the PR read:
    // MergeButton only reaches `push_updates` when the live record says the PR
    // is open, so "update" here means exactly "push to the PR that exists".
    kind,
    initialAhead: wt.status?.ahead ?? 0,
    waits: 0,
  });
  useStore.setState({ preparingPr });
  window.setTimeout(
    () => clearPrPreparation(id, token),
    PR_PREPARATION_TIMEOUT_MS,
  );

  const path = await invoke("save_text_attachment", {
    text: pullRequestInstructionsMarkdown(wt, kind),
  }).catch(() => null);
  const prompt =
    kind === "update"
      ? path
        ? `Push my local commits to the pull request that already exists for this branch, using the instructions in "${path}". Ask me before including any uncommitted files, and do not open a new PR.`
        : "Push my local commits to the pull request that already exists for this branch. Inspect the diff, ask before including uncommitted files, run checks, and push — do not create a new PR or merge it."
      : path
        ? `Prepare this branch for a pull request using the instructions in "${path}". Ask me before including any uncommitted files.`
        : "Prepare this branch for a pull request. Inspect the diff, ask before including uncommitted files, rebase and resolve conflicts, run checks, push safely, then create the PR without merging it.";
  const current = useStore.getState();
  if (current.selectedId !== id || !current.sessions.get(id)?.running) {
    clearPrPreparation(id, token);
    showInfo({
      title: "PR preparation cancelled",
      detail: "You switched worktrees before it started.",
      subject: id,
    });
    return;
  }
  useStore.setState({ activeTab: "agent" });
  if (!(await current.sessionMgr?.submitTo(id, prompt))) {
    clearPrPreparation(id, token);
    showError({
      title: "Couldn't reach the agent",
      detail: "The PR instructions didn't send. Try again.",
      subject: id,
    });
    return;
  }
  showSuccess({
    title:
      kind === "update"
        ? "Asked the agent to update the PR"
        : "Asked the agent to prepare a PR",
    subject: id,
  });
}

/** Fetch and cache PR state for `wt`, keyed by `wtId`.
 * Status only: a thin wrapper over `syncPr(wt, { details: false })` (lib/pr.ts),
 * the one PR fetch. Its callers ask "is there a PR, and is it open/draft/
 * merged" — worktree selection, session events, the post-preparation check —
 * and none of them need title/body/comments. The `gh pr view` costs the same
 * whether or not details are stored, so `details: false` skips *keeping* them
 * rather than skipping the request: the record retains details already read
 * for this same PR version, and otherwise stores status only. `PrPane` and
 * `usePrChecksPolling` read them back on demand (`prDetailsMissing`).
 * Anything that renders the record (`PrPane`, the polling hook) or follows a
 * mutation (merge/ready) calls `syncPr` directly instead.
 * Only meaningful for a worktree with a remote — callers gate on
 * `wt.status?.has_remote` before calling this (see `selectWorktree`). */
export function fetchPrStatus(
  wt: Worktree,
): Promise<PrInfo | null | undefined> {
  return syncPr(wt, { details: false }).then((result) => result.info);
}
