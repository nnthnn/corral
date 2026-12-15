import { useStore } from "../store";
import type {
  ReviewFile,
  ReviewFinding,
  ReviewScope,
  Worktree,
} from "../types";
import { wtId } from "../utils";
import { startAgent } from "./agent-actions";
import { invoke } from "./tauri";
import { showError, showInfo, showSuccess } from "./toasts";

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
  const finish = `Wait for the sub-agent to finish and post its report here, verbatim
(verdict first). Don't redo its work in this conversation, and don't start
fixing anything. If the Task tool is unavailable, do the review inline in this
conversation instead — never just acknowledge this request without a report.`;
  switch (harness) {
    // The default harness is Claude Code (`Harness::default()`), so an unset
    // setting asks for a sub-agent too.
    case undefined:
    case "":
    case "claude":
      return `Run this review in a sub-agent: use the **Task** tool with
\`subagent_type: "general-purpose"\` (or \`"Explore"\` for an especially large
branch). ${where} ${finish}`;
    case "opencode":
    case "opencode2":
      return `Run this review in a sub-agent: use the **Task** tool with
\`subagent_type: "general"\`. ${where} ${finish}`;
    case "pi":
      return `Run this review in a sub-agent — a child pi process, which is Pi's
version of one:

\`\`\`
corral awake -- sh -c 'cat "${promptPath}" | pi -p > "${promptPath}.report" 2>&1' &
\`\`\`

${where} When it finishes, read \`"${promptPath}.report"\` and post it here
verbatim (verdict first). Don't start fixing anything. If that fails (an older
pi without \`-p\`), tell me and do the review inline yourself instead — never
just acknowledge this request without a report.`;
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
 * without a terminal or a backend.
 *
 * `projectInstructions` is the project's own standing review checklist
 * (`ProjectSettings.review_instructions`). When non-empty it becomes its own
 * section after the shared review sections, so the reviewer sees the
 * project's asks as separate from Corral's generic brief; blank leaves the
 * text identical to the shared brief. */
export function reviewInstructionsMarkdown(
  wt: Worktree,
  scope: ReviewScope,
  projectInstructions = "",
): string {
  const files = scope.files;
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const small =
    files.length <= SMALL_MAX_FILES && added + removed <= SMALL_MAX_LINES;
  const base = scope.base ?? "HEAD (no base branch detected)";
  const hot = hotspots(files);
  const empty = files.length === 0;

  // `base: null` can't name the diff, so spell out which of its two causes
  // applies. Saying "no base detected" for a worktree that is simply checked
  // out *on* its base read as a whole-branch review that found nothing, when
  // there really is a working-tree diff to review. The comparison itself
  // lives in Rust (`ReviewScope::on_base`); this only words it.
  const what = scope.on_base
    ? `Worktree: \`${wt.path}\`
Branch: \`${wt.branch}\` (this *is* the base branch)
Base: \`${scope.head ?? scope.base ?? wt.branch}\` — the worktree is on it, so it can't be diffed against itself
Diff: ${files.length} file${files.length === 1 ? "" : "s"}, +${added}/−${removed} (uncommitted, relative to \`HEAD\`)`
    : `Worktree: \`${wt.path}\`
Branch: \`${wt.branch}\`
Base: \`${base}\`
Diff: ${files.length} file${files.length === 1 ? "" : "s"}, +${added}/−${removed}`;

  // The SHA is what names the diff (and what the Changes pane shows); the
  // branch name alone can't, since `origin/<base>` has moved on and may be
  // stale. Fall back to the branch name only when no fork point resolved.
  const diffRef = scope.merge_base ?? scope.base ?? "HEAD";
  const diffLine = scope.on_base
    ? `The diff is \`git diff HEAD\` — the uncommitted work in a checkout of the base branch itself. There is no branch history to review here, only what hasn't been committed yet. \`git diff --cached\` adds anything staged. Read changed files in full — a diff hides the context the change depends on.`
    : `The diff is \`git diff ${diffRef}\` — ${scope.merge_base ? `the branch's fork point from \`${base}\`, which is what the Changes pane shows (unlike \`origin/${base}\`, which has moved on and needs fetching)` : "the review's base"}. Add \`git diff\` (no arguments) to pick up any uncommitted work on top. Read changed files in full — a diff hides the context the change depends on.`;

  const nothingYet = scope.on_base
    ? `No uncommitted changes are recorded, and the worktree is checked out on its base
branch — there is no branch diff to review.`
    : `No changed files are recorded against a base branch yet. Review whatever
uncommitted work exists in the worktree against \`HEAD\`; if there is none,
say there is nothing to review and stop.`;
  const scopeList = empty
    ? nothingYet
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

  const projectSection = projectInstructions.trim()
    ? `\n\n## Project review instructions\n\nThe project has its own standing review checklist. Check it as part of the review — a miss against it is a finding like any other, and say plainly if you couldn't run or verify something it asks for.\n\n${projectInstructions.trim()}`
    : "";

  return `# Code review \`${wt.branch}\`

${what}

You are reviewing this branch the way a careful senior engineer would before it
merges. Your job is to find the problems that matter — the ones that would
ship a bug, lose data, break on an edge case, or leave the next person with a
wrong mental model — and to say clearly when there are none.

## Scope

${diffLine}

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
7. **Tests that can't fail** — a test whose assertions can't disagree with the
   code it claims to check: a loop over the same list the code iterates, an
   assertion restating a constant, a name/comment promising coverage it
   doesn't exercise (e.g. "every flag the parser accepts" in a test that never
   calls the parser). This is the most expensive kind of bug: it looks like
   protection and isn't. Confirm it by tracing what the test would do if the
   code were wrong.
8. **Design and maintainability, only when it will bite** — duplicated logic
   that would drift (e.g. the same string or rule built in two places), an
   abstraction that hides the thing that actually happens, a change that
   contradicts an invariant documented elsewhere in the repo. "This should be
   split up" without a consequence is not a finding.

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

- **Do not change the project's code, commit, push, or open/merge a pull
  request.** This is a read-only review. Report; the user decides what to fix.
  (The one write you make is optional scratch JSON for publishing findings —
  see "Publishing findings" below — never a source file.)
- Verify before reporting. Trace each suspected issue to the code that breaks.
  A false positive costs more than a missed nit.
- Look at the tests that change, and ask what's *not* tested: a new branch,
  error path, or edge case with no test is worth naming.
- **Try to check it mechanically, then say what you couldn't.** Run the
  repo's own verification command for what you can (e.g. the project's test /
  check / lint recipe or script, \`cargo test\`, \`pnpm test\`), and treat a
  failure the change caused as a finding. If the system can't run them (a
  missing native dependency, a different OS, no build toolchain), say which
  ones you skipped and why — don't silently review from code alone.
- Check that the change's diff and uncommitted state agree with what the
  branch is trying to do — a stray edit, debug output, or an accidental
  dependency bump is a finding.
- If the diff is larger than you can honestly review in depth, say what you
  skipped and recommend a follow-up pass on that part, rather than guessing.${projectSection}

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
**What was skipped** — anything not reviewed (files, and checks you couldn't
run), and whether it needs a follow-up.
**Minor** — optional, brief, non-correctness observations.

## Publishing findings

Besides replying with the report, publish each finding to the Corral app so it
renders inline in the Diff view at the line it's about — the local equivalent
of PR review comments. Pipe a JSON array straight into the CLI (it resolves
this worktree from the current directory, and stdin avoids a shared temp file
that two concurrent reviews would clobber). Use \`"$CORRAL_CLI"\` — this
session's environment names corral's own CLI there, so it works even when
\`corral\` isn't first on \`PATH\`:

\`\`\`
"$CORRAL_CLI" review <<'JSON'
[ … ]
JSON
\`\`\`

(\`--file <path>\` works too, but give it a per-worktree name, e.g.
\`/tmp/review-findings-<feature>.json\`, never a shared one.)

The value is an array; one object per finding:

\`\`\`json
[
  {
    "path": "src/cli.rs",
    "line": 369,
    "severity": "should-fix",
    "title": "Test name promises coverage it doesn't exercise",
    "body": "The loop checks OPTIONS against help, which is built from OPTIONS, so it can never fail. Consequence: ..."
  }
]
\`\`\`

- \`path\` is repo-relative, as it appears in the diff; \`line\` is required —
  the 1-based new-side line, i.e. the line number as the file reads *now*, not
  its old-side number from a deleted hunk. Use \`0\` for a file-level finding
  (one about the file as a whole); a missing \`line\` is an error. The CLI
  rejects any finding whose line isn't in that file's diff, so pick a line
  that is a context or added row.
- \`severity\` is one of \`blocking\`, \`should-fix\`, \`question\` — the same three
  as the report.
- Publish the same findings you put in the report (plus any Minor items worth
  anchoring), and pass an empty array \`[]\` if there are none, so stale
  comments from an earlier review don't linger. Do this before you reply.
- **Check that it worked.** The command prints
  \`saved N review finding…\` (or \`cleared review findings…\`). If it errors —
  an unknown subcommand, a missing binary — don't treat the review as
  published: say so in one line after the report ("inline comments couldn't be
  published: <reason>") so the user knows to look at the report, not the Diff
  view. Don't retry more than once.`;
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
  // Read-only, with the one exception the instructions file now needs:
  // publishing findings writes a scratch JSON and calls the CLI. Saying a flat
  // "don't change code" here contradicted that file.
  const readOnly =
    "Read-only: don't change the project's code, commit, push, or merge. Report findings with `file:line`, and publish them as the instructions file describes.";
  // No separate relay sentence: `subagentInstructions` already ends with
  // "post its report here, verbatim" — appending a second copy read as two
  // competing instructions in the first prompt that reached a session.
  if (!promptPath) {
    return `${header} ${subagentInstructions(harness, null) ?? "Do the review yourself — there's no known sub-agent mode for this harness."} ${readOnly}`;
  }
  const how =
    subagentInstructions(harness, promptPath) ??
    `Read the instructions in "${promptPath}" and follow them yourself, then post the report here.`;
  return `${header} ${how} ${readOnly}`;
}

/** The stable id the backend uses to remember a dismissed finding. Must match
 * `corral_core::review_findings::finding_id` exactly
 * (`path:line:title:occurrence`). `occurrence` disambiguates findings that
 * share a path, line and title. */
export function findingId(f: ReviewFinding, occurrence = 0): string {
  return `${f.path}:${f.line}:${f.title}:${occurrence}`;
}

/** Each finding paired with its unique id. Findings sharing a `(path, line,
 * title)` are numbered `:0`, `:1`, … in the order they appear — so two
 * different comments on one line dismiss independently. The numbering keys on
 * the exact content, so a re-publish that merely reorders the *other* findings
 * leaves these ids alone. */
export function findingIds(
  findings: ReviewFinding[] | undefined,
): { finding: ReviewFinding; id: string }[] {
  const seen = new Map<string, number>();
  return (Array.isArray(findings) ? findings : []).map((finding) => {
    const base = `${finding.path}:${finding.line}:${finding.title}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { finding, id: findingId(finding, occurrence) };
  });
}

/** The findings for `path` that aren't dismissed, each with its id — what the
 * Diff view and the per-file badges render. */
export function visibleFindings(
  findings: ReviewFinding[] | undefined,
  dismissed: Set<string> | undefined,
  path?: string,
): { finding: ReviewFinding; id: string }[] {
  return findingIds(findings).filter(
    ({ finding, id }) =>
      (path === undefined || finding.path === path) &&
      !(dismissed?.has(id) ?? false),
  );
}

/** How many findings a path has, for the per-file comment badges (the File
 * tab header and the Changes list). Dismissed findings don't count — the
 * badge shows what's left to look at. */
export function findingCount(
  findings: ReviewFinding[] | undefined,
  path: string,
  dismissed?: Set<string>,
): number {
  return visibleFindings(findings, dismissed, path).length;
}

/** Bumped per worktree on every `refreshReviewFindings` call, so an earlier
 * read that settles late can't overwrite a newer one's answer — two
 * selections (or a selection plus a re-affirm from `loadAll`) race otherwise,
 * and the stale list would restore findings the user just dismissed. Same
 * generation idea as `PrPane`'s `refreshSeq`. */
const refreshSeq = new Map<string, number>();

/** Load the code-review findings the agent published for `wt` into the store,
 * keyed like `wtId`. Fire-and-forget: findings are decoration on the diff, so
 * a failed read leaves the last known list rather than surfacing an error. */
export async function refreshReviewFindings(wt: Worktree): Promise<void> {
  const id = wtId(wt);
  const seq = (refreshSeq.get(id) ?? 0) + 1;
  refreshSeq.set(id, seq);
  try {
    const [findings, dismissed] = await Promise.all([
      invoke("worktree_review_findings", {
        project: wt.project,
        feature: wt.feature,
      }),
      invoke("worktree_review_dismissed", {
        project: wt.project,
        feature: wt.feature,
      }),
    ]);
    // A newer refresh started while this one was in flight: its answer is the
    // current one, so record nothing.
    if (refreshSeq.get(id) !== seq) return;
    const reviewFindings = new Map(useStore.getState().reviewFindings);
    reviewFindings.set(id, findings);
    const dismissedFindings = new Map(useStore.getState().dismissedFindings);
    dismissedFindings.set(id, new Set(dismissed));
    useStore.setState({ reviewFindings, dismissedFindings });
  } catch {
    // Leave whatever was there; the Diff view simply shows no annotations.
  }
}

/** Dismiss one finding — hides it from the Diff view for good (until a fresh
 * review). Optimistic: the store updates immediately so the annotation
 * vanishes on click, and the write is fire-and-forget with the previous state
 * restored if it fails. */
export async function dismissReviewFinding(
  wt: Worktree,
  id: string,
): Promise<void> {
  const key = wtId(wt);
  const before = new Map(useStore.getState().dismissedFindings);
  const dismissed = new Set(before.get(key) ?? []);
  dismissed.add(id);
  const optimistic = new Map(before);
  optimistic.set(key, dismissed);
  useStore.setState({ dismissedFindings: optimistic });
  try {
    await invoke("dismiss_review_finding", {
      project: wt.project,
      feature: wt.feature,
      id,
    });
  } catch (err) {
    useStore.setState({ dismissedFindings: before });
    showError({
      title: "Couldn't dismiss the comment",
      detail: "It's back in the diff.",
      subject: key,
      output: err,
    });
  }
}

/** "Add to chat" for a review comment: switches to the Agent tab and submits
 * the finding — with its location and context — to *this worktree's* agent,
 * so it never lands in whatever session happens to be focused. The agent is
 * not obligated to fix it; the prompt leaves the decision to the user, same
 * as the PR tab's comment actions. */
export async function addReviewFindingToChat(
  wt: Worktree,
  finding: ReviewFinding,
): Promise<void> {
  const id = wtId(wt);
  const where =
    finding.line > 0
      ? `\`${finding.path}:${finding.line}\``
      : `\`${finding.path}\``;
  const severity =
    finding.severity === "blocking"
      ? "blocking"
      : finding.severity === "should-fix"
        ? "should fix"
        : finding.severity;
  const prompt = `Review comment on ${where}${severity ? ` (${severity})` : ""}:\n\n**${finding.title}**${
    finding.body.trim() ? `\n\n${finding.body}` : ""
  }\n\nThis came from a code review of this branch. Address it if you agree it's a real problem; if not, say why.`;
  if (!useStore.getState().sessions.get(id)?.running) {
    useStore.setState({ activeTab: "agent" });
    await startAgent(wt);
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  const current = useStore.getState();
  if (current.selectedId !== id || !current.sessions.get(id)?.running) {
    showInfo({
      title: "Start the agent first",
      detail: "Then add the comment to chat again.",
      subject: id,
    });
    return;
  }
  useStore.setState({ activeTab: "agent" });
  if (!(await current.sessionMgr?.submitTo(id, prompt))) {
    showError({
      title: "Couldn't reach the agent",
      detail: "The comment didn't send. Try again.",
      subject: id,
    });
  }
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
    showInfo({
      title: "Select the worktree first",
      detail: "A review runs in the worktree you're looking at.",
      subject: id,
    });
    return;
  }
  const session = initial.sessions.get(id);
  if (session?.running && !session.waiting) {
    showInfo({
      title: "Wait for the agent to finish",
      detail: "It's mid-task. Ask for the review once it's waiting.",
      subject: id,
    });
    return;
  }
  const reviewingIds = new Set(initial.reviewingIds);
  reviewingIds.add(id);
  useStore.setState({ reviewingIds });
  try {
    // The project's own review checklist rides alongside the scope fetch.
    // Best-effort: a settings read that fails must not block a review — the
    // agent still gets Corral's shared brief (same as a project that never
    // set one).
    const [scope, projectSettings] = await Promise.all([
      invoke("review_scope", {
        project: wt.project,
        feature: wt.feature,
      }),
      invoke("get_project_settings", { project: wt.project }).catch(() => null),
    ]);
    const path: string | null = await invoke("save_text_attachment", {
      text: reviewInstructionsMarkdown(
        wt,
        scope,
        projectSettings?.review_instructions ?? "",
      ),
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
      showInfo({
        title: "Review cancelled",
        detail: "The worktree or its agent changed before it started.",
        subject: id,
      });
      return;
    }
    useStore.setState({ activeTab: "agent" });
    if (
      !(await current.sessionMgr?.submitTo(
        id,
        reviewPromptMarkdown(wt, scope, current.settings.harness, path),
      ))
    ) {
      showError({
        title: "Couldn't reach the agent",
        detail: "The review request didn't send. Try again.",
        subject: id,
      });
      return;
    }
    showSuccess({ title: "Asked the agent for a review", subject: id });
  } catch (err) {
    showError({ title: "Couldn't start the review", subject: id, output: err });
  } finally {
    const stillReviewing = new Set(useStore.getState().reviewingIds);
    stillReviewing.delete(id);
    useStore.setState({ reviewingIds: stillReviewing });
  }
}
