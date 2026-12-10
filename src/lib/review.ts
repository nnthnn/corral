import { useStore } from "../store";
import type { ReviewFile, ReviewScope, Worktree } from "../types";
import { wtId } from "../utils";
import { startAgent } from "./agent-actions";
import { invoke } from "./tauri";
import { showError, showSuccess } from "./toasts";

/** A branch whose diff is at most this many changed files *and* this many
 * changed lines is "small" — one pass is enough, and a staged checklist would
 * be process for its own sake. Above either bound the review switches to a
 * triage-then-verify shape: read the whole diff to orient, spend attention
 * where risk actually is, and never treat a skipped hunk as a passed one. */
const SMALL_MAX_FILES = 8;
const SMALL_MAX_LINES = 400;

/** The files a review of `scope` should look at first, if it does triage.
 * Cheap structural signal only — a prompt can say "look here" reliably, but
 * it can't decide *what's wrong* without reading code, so these are
 * suggestions rather than findings. Points at what a reviewer scanning a big
 * branch would open first: public scaffolding and schema changes, then the
 * biggest rewrites, then brand-new files. */
function hotspots(files: ReviewFile[]): ReviewFile[] {
  const isScaffolding = (path: string) =>
    /(^|\/)(migrations?|schema|schema\.sql)\//.test(path) ||
    /\.(sql|prisma)$/.test(path) ||
    /(^|\/)package\.json$/.test(path) ||
    /(^|\/)Cargo\.(toml|lock)$/.test(path) ||
    /(^|\/)pnpm-lock\.yaml$/.test(path);
  const isDoc = (path: string) =>
    /\.(md|mdx|txt|png|jpg|jpeg|gif|svg|ico|webp)$/i.test(path);
  const candidates = files.filter((f) => !isDoc(f.path));
  const score = (f: ReviewFile) =>
    (isScaffolding(f.path) ? 1_000_000 : 0) +
    (f.status === "untracked" || f.status === "added" ? 10_000 : 0) +
    f.added +
    f.removed;
  return [...candidates].sort((a, b) => score(b) - score(a)).slice(0, 8);
}

function fileLine(f: ReviewFile): string {
  return `- \`${f.path}\` (${f.status}, +${f.added}/−${f.removed})`;
}

/** How to ask a harness to run the review in a sub-agent, keyed by the
 * settings value (`Settings.harness`). Claude Code and OpenCode both have
 * native sub-agents whose whole point is exactly this: fork the context, do
 * the expensive read-everything pass in parallel, then hand back one summary
 * — so the main conversation stays free for whatever the user is doing.
 *
 * This lives in the *parent* prompt (`reviewPromptMarkdown`), never in the
 * instructions file: the sub-agent reads that file and just follows it, so
 * the file must not tell anyone to spawn a sub-agent. The parent names the
 * file by its real path; nothing is ever told to "read the file you're
 * reading", which is a path a sub-agent doesn't have.
 *
 * Pi has no built-in sub-agent, but `pi -p` is a real non-interactive child
 * that reads a prompt on stdin and prints a report, so the sub-agent is "the
 * parent runs it as a background command" — `promptPath` names that stdin
 * file. The prompt spells out the `corral awake` wrapper because a detached
 * child is invisible to corral's own sleep inhibitor.
 *
 * `null` means "unknown harness value" (same forward-compat rule as
 * `Harness::Unknown` in `corral-core::harness`): the review still works, just
 * inline. */
export function subagentInstructions(
  harness: string | undefined,
  promptPath: string | null,
): string | null {
  const where = promptPath ? `Make sure it reads "${promptPath}" first.` : "";
  switch (harness) {
    // The default harness is Claude Code (`Harness::default()`), so an unset
    // setting asks for a sub-agent too.
    case undefined:
    case "":
    case "claude":
      return `Run this in a sub-agent: use the **Task** tool with
\`subagent_type: "general-purpose"\` (or \`"Explore"\` for an especially large
branch). ${where} That sub-agent's report is the review — keep the main
conversation doing whatever I asked for meanwhile, and relay the report exactly
as written (verdict first). Don't redo its work in the main context, and don't
start fixing anything yourself.`;
    case "opencode":
    case "opencode2":
      return `Run this in a sub-agent: use the **Task** tool with
\`subagent_type: "general"\`. ${where} That sub-agent's report is the review —
keep working on what I asked for meanwhile, and relay the report exactly as
written (verdict first). Don't redo its work in the main context, and don't
start fixing anything yourself.`;
    case "pi":
      return `Run this in a sub-agent — a child pi process in the background,
which is Pi's version of one:

\`\`\`
corral awake -- sh -c 'cat "${promptPath}" | pi -p > "${promptPath}.report" 2>&1' &
\`\`\`

${where} If that fails (an older pi without \`-p\`), tell me and do the review
inline yourself instead. When the report is there, read
\`"${promptPath}.report"\` and relay it as written (verdict first). Don't start
fixing anything.`;
    default:
      return null;
  }
}

/** The instructions handed to the agent for a self-review. The shape is
 * deliberately the one that catches *important* problems rather than style:
 *
 * - a whole-diff pass first, because a per-file review can't see broken
 *   invariants that span files;
 * - a scale-aware shape (one careful pass vs. triage → deep review →
 *   verify), so a 40-file branch isn't reviewed as thoroughly as a 20-line
 *   one in theory but shallowly in practice;
 * - a lens list of the categories that actually break things, with a
 *   standing "not these" list so an agent doesn't default to lint/format
 *   noise;
 * - an explicit instruction that skipped is not passed, so a big branch's
 *   review can't read as green because most of it went unread;
 * - a findings format that cites `file:line` and the concrete failure, so a
 *   report is actionable without re-reading the diff;
 * - and the review is read-only by construction: a review that starts
 *   fixing things hides its own findings behind a moving diff.
 *
 * This is the file a sub-agent reads, so it addresses the *reviewer* and says
 * nothing about spawning anything. The sub-agent hand-off is described in
 * the parent prompt (`reviewPromptMarkdown`) instead — see
 * `subagentInstructions` for why. Pure, so its shape can be unit-tested
 * without a terminal or a backend. */
export function reviewInstructionsMarkdown(
  wt: Worktree,
  scope: ReviewScope,
): string {
  const files = scope.files;
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const small =
    files.length <= SMALL_MAX_FILES && added + removed <= SMALL_MAX_LINES;
  const base = scope.base ?? "HEAD (no base branch detected)";
  // The SHA is what names the diff (and what the Changes pane shows); the
  // branch name alone can't, since `origin/<base>` has moved on and may be
  // stale. Fall back to the branch name only when no fork point resolved.
  const diffRef = scope.merge_base ?? scope.base ?? "HEAD";
  const hot = hotspots(files);
  const empty = files.length === 0;

  const scopeList = empty
    ? `No changed files are recorded against a base branch yet. Review whatever
uncommitted work exists in the worktree against \`HEAD\`; if there is none,
say there is nothing to review and stop.`
    : `${files.map(fileLine).join("\n")}

Suggested hotspots (structural guesses — verify, don't trust):
${hot.map((f) => `- \`${f.path}\``).join("\n")}`;

  const shape = small
    ? `## Shape: one careful pass

This is a small change (${files.length} file${files.length === 1 ? "" : "s"}, +${added}/−${removed}).
Read the whole diff, then the full contents of every changed file, and review
it properly. Don't skip anything — there's no excuse for a shallow review at
this size.`
    : `## Shape: triage, then deep review

This is a large change (${files.length} files, +${added}/−${removed}). Reviewing
every hunk line-by-line at one depth produces a long list of nitpicks and
misses the one broken invariant in the middle. Work in three stages:

1. **Orient (whole diff).** Read the full diff once just to understand the
   change — its intent, how the pieces fit, what it touches. No findings yet.
2. **Triage.** Order the files by risk: core logic, public API, migrations and
   schema, auth, concurrency, error handling and money first; tests, config,
   generated code and docs last. Spend depth where a bug would actually hurt.
3. **Deep review + verify.** Read each high-risk file's *full* contents around
   the change (not just the diff), and confirm each suspected issue by
   following it to the code that would break — the caller, the other branch of
   an \`if\`, the consumer of a return value. Drop anything you can't substantiate.

Skipping a file is not the same as passing it: list What was reviewed and
What was skipped separately, and never let the verdict imply unreviewed code
is fine.`;

  return `# Code review \`${wt.branch}\`

Worktree: \`${wt.path}\`
Branch: \`${wt.branch}\`
Base: \`${base}\`
Diff: ${files.length} file${files.length === 1 ? "" : "s"}, +${added}/−${removed} (committed and uncommitted)

You are reviewing this branch the way a careful senior engineer would before it
merges. Your job is to find the problems that matter — the ones that would
ship a bug, lose data, break on an edge case, or leave the next person with a
wrong mental model — and to say clearly when there are none.

## Scope

The diff is \`git diff ${diffRef}\` — ${scope.merge_base ? `the branch's fork point from \`${base}\`, which is what the Changes pane shows (unlike \`origin/${base}\`, which has moved on and needs fetching)` : "the review's base"}. Add \`git diff\` (no arguments) to pick up any uncommitted work on top. Read changed files in full — a diff hides the context the change depends on.

${scopeList}

${shape}

## What counts as an important issue

Read for correctness and design, in roughly this order:

1. **Correctness bugs** — wrong logic, off-by-one, inverted conditions, wrong
   operator, a missed \`null\`/\`undefined\`/\`None\`/error case, unreachable or
   dead branches, a return value the caller doesn't expect, a write that can
   happen twice, a read that can happen before the write.
2. **Edge cases** — empty input, one element, huge input, duplicates,
   unicode, time zones and clocks, concurrent callers, retries, partial
   failure mid-way, a cancelled or killed operation.
3. **Security and data safety** — injection (SQL/shell/path/HTML), unvalidated
   input crossing a trust boundary, secrets or tokens in logs / URLs / error
   messages / committed files, authorization checks missing on a new path,
   destructive operations without confirmation, migrations that aren't
   reversible or that rewrite data irreversibly.
4. **Error handling** — errors swallowed and reported as success, a failure that
   leaves state half-updated, retries that can loop forever, messages that leak
   internals or don't let the user act.
5. **Concurrency and lifecycle** — races between two callers, shared mutable
   state without a lock, listeners/subscriptions/processes/watchers/timers
   that aren't cleaned up on shutdown or error, work that can run after the
   thing it uses is gone.
6. **Integration and API contracts** — a signature changed without its callers,
   a serialized shape changed on one side only (serde field name vs. a TS
   field, a command's args vs. what \`invoke\` sends), a migration without the
   matching model change, a new required permission/config/env var that no
   deployment path sets.
7. **Design and maintainability, only when it will bite** — duplicated logic
   that will drift, an abstraction that hides the thing that actually happens,
   a change that contradicts an invariant documented elsewhere in the repo.
   "This should be split up" without a consequence is not a finding.

## Not what we're looking for

Style, formatting, naming taste, lint-level nits, comment wording, or
"consider extracting a helper" — unless a finding is genuinely about
correctness. The repo's linters and formatters can catch their own problems;
reviewing them wastes the review's attention. If you notice something clearly
worth fixing but minor, put it under Minor, not under findings.

Respect this repo's conventions: if the change deliberately follows a pattern
that's documented or used elsewhere, don't flag it as unusual. If you're
unsure whether something is intended, say so as a question rather than a
defect.

## How you got here

A human clicked Review in the Corral app's Changes pane, which attached these
instructions to a message in their agent session. You are the sub-agent that
session was told to spawn with these instructions: do the review described
here, and reply with the report below. The severity of the review is a
function of size — the Shape section above says which way to go.

## Rules

- **Do not change code, commit, push, or open/merge a pull request.** This is a
  read-only review. Report; the user decides what to fix.
- Verify before reporting. Trace each suspected issue to the code that breaks.
  A false positive costs more than a missed nit.
- Look at the tests that change, and ask what's *not* tested: a new branch,
  error path, or edge case with no test is worth naming.
- Check that the change's diff and uncommitted state agree with what the
  branch is trying to do — a stray edit, debug output, or an accidental
  dependency bump is a finding.
- If the diff is larger than you can honestly review in depth, say what you
  skipped and recommend a follow-up pass on that part, rather than guessing.

## Report

End with exactly this structure, in this order, as a single reply in the
terminal (no files, no commits):

**Verdict** — one of \`Looks good\`, \`Address before merging\`, \`Blocking\`. Say
which one plain.
**Findings** — most severe first. Each one:
  - \`file:line\` — title, then one or two sentences on the practical
    consequence ("if \`x\` is ever empty this divides by zero and panics").
    Severity in brackets: \`[blocking]\` / \`[should fix]\` / \`[question]\`.
**What was reviewed** — one line per area actually read.
**What was skipped** — anything not reviewed, and whether it needs a follow-up.
**Minor** — optional, brief, non-correctness observations.`;
}

/** The one-line prompt posted to the session: the instructions live in the
 * attachment, but the sub-agent hand-off is what the *parent* has to do, so
 * it's spelled out in the visible prompt too — a parent that reads only this
 * line still dispatches a sub-agent. */
function reviewPromptMarkdown(
  wt: Worktree,
  scope: ReviewScope,
  harness: string,
  promptPath: string | null,
): string {
  const size =
    scope.files.length === 0
      ? "whatever uncommitted work exists"
      : `${scope.files.length} changed file${scope.files.length === 1 ? "" : "s"}`;
  const header = `Please review this branch (\`${wt.branch}\`, ${size}) against its base.`;
  const readOnly = "Read-only: don't change code, commit, push, or merge.";
  const relay =
    "Relay its report as written (verdict first, then findings with `file:line`).";
  if (!promptPath) {
    return `${header} ${subagentInstructions(harness, null) ?? "Do the review yourself — there's no known sub-agent mode for this harness."} ${readOnly}`;
  }
  const how =
    subagentInstructions(harness, promptPath) ??
    `Read the instructions in "${promptPath}" and follow them yourself.`;
  return `${header} ${how} ${relay} ${readOnly}`;
}

/** Asks the agent to review this branch — the Changes header's Code review
 * action. The same attachment-and-prompt hand-off as
 * `askAgentToPreparePullRequest`, with three differences:
 *
 * - it `await`s the scope fetch (so a slow `git diff` shows "Reviewing…");
 * - it starts the agent itself when nothing is running — a fresh agent wants
 *   a review just as much as an idle one;
 * - it asks for the review to happen in a **sub-agent** sized by the
 *   configured harness (`subagentInstructions`), so the review's long
 *   read-everything pass doesn't take over the main conversation.
 *
 * Unlike PR preparation there's no `gh` check — a review is local and
 * read-only, and works on a branch that has no remote at all. */
export async function askAgentToReview(wt: Worktree): Promise<void> {
  const id = wtId(wt);
  const initial = useStore.getState();
  if (initial.reviewingIds.has(id)) return;
  if (initial.selectedId !== id) {
    showError("Select this worktree before asking for a review.");
    return;
  }
  const session = initial.sessions.get(id);
  if (session?.running && !session.waiting) {
    showError("Wait for the agent to finish its current task before a review.");
    return;
  }
  const reviewingIds = new Set(initial.reviewingIds);
  reviewingIds.add(id);
  useStore.setState({ reviewingIds });
  try {
    const scope = await invoke("review_scope", {
      project: wt.project,
      feature: wt.feature,
    });
    const path: string | null = await invoke("save_text_attachment", {
      text: reviewInstructionsMarkdown(wt, scope),
    }).catch(() => null);

    // Nothing running yet: launch one. `start_session` resolves once the PTY
    // exists, and `submitTo` pastes into that PTY, so the agent's TUI may
    // still be starting up — a short settle gives it time to reach its input
    // loop. A paste that lands a moment early queues and submits anyway; this
    // is only to avoid racing the TUI's first frame.
    if (!useStore.getState().sessions.get(id)?.running) {
      useStore.setState({ activeTab: "agent" });
      await startAgent(wt);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }

    const current = useStore.getState();
    if (current.selectedId !== id || !current.sessions.get(id)?.running) {
      showError(
        "The review was cancelled because the active worktree or agent changed.",
      );
      return;
    }
    useStore.setState({ activeTab: "agent" });
    if (
      !(await current.sessionMgr?.submitTo(
        id,
        reviewPromptMarkdown(wt, scope, current.settings.harness, path),
      ))
    ) {
      showError("Couldn't send the review request to the active agent.");
      return;
    }
    showSuccess("Asked the agent to review this branch.");
  } catch (err) {
    showError(`Couldn't start the review: ${err}`);
  } finally {
    const stillReviewing = new Set(useStore.getState().reviewingIds);
    stillReviewing.delete(id);
    useStore.setState({ reviewingIds: stillReviewing });
  }
}
