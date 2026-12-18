import { useStore } from "../store";
import type {
  CheckRun,
  ChecksSummary,
  MergeMethodName,
  MergePrResult,
  PrComment,
  PrReviewThread,
  Worktree,
} from "../types";
import { wtId } from "../utils";
import { sendToAgent } from "./agent-chat";
import { loadAll } from "./data";
import { errorText, syncPr, syncPrTracked } from "./pr";
import { invoke } from "./tauri";
import { showError, showSuccess } from "./toasts";

/** In-flight `fetchPrChecks` per worktree: the polling hook and the PR pane's
 * auto-retry can both ask for the same worktree's checks at once, and they
 * are one question — share the call instead of spawning two `gh pr checks`. */
const inFlightChecks = new Map<string, Promise<boolean>>();

/** Per-worktree generation, bumped by `forgetChecksState` and carried forward
 * by `moveChecksState` — mirrors `syncPr`'s generation guard. A `pr_checks`
 * that resolves after its worktree was removed (or the id was renamed) must
 * not repopulate the store for the dead id. */
const checksGenerations = new Map<string, number>();

/** Whether `generation` is still the current one for `id`. */
function checksGenerationCurrent(id: string, generation: number): boolean {
  return (checksGenerations.get(id) ?? 0) === generation;
}

/** Fire-and-forget by default (callers MAY await the returned promise, e.g.
 * to track in-flight state for a manual refresh): fetch and cache CI
 * check-run status for `wt`'s open PR, keyed by `wtId`. Only meaningful for
 * a worktree with an open PR — callers gate on that before calling this
 * (see `usePrChecksPolling`, `PrPane`). Resolves `true`/`false` rather than
 * rejecting so a fire-and-forget caller (the background poll) never needs a
 * `.catch` — `PrPane`'s manual refresh is the one caller that reads the
 * result, to show an inline error instead of failing silently like the
 * poll does. */
export function fetchPrChecks(wt: Worktree): Promise<boolean> {
  const id = wtId(wt);
  const shared = inFlightChecks.get(id);
  if (shared) return shared;
  const generation = checksGenerations.get(id) ?? 0;
  const pending = invoke("pr_checks", {
    project: wt.project,
    feature: wt.feature,
  })
    .then((checks: CheckRun[]) => {
      if (!checksGenerationCurrent(id, generation)) return false;
      const checksByWtId = new Map(useStore.getState().checksByWtId);
      checksByWtId.set(id, checks);
      // Records the list as *real*, so consumers can tell "fetched, no CI
      // configured" (empty array + this) from "not fetched yet". Only a
      // success qualifies: the error arm leaves the previous list in place.
      const fetchedChecksIds = new Set(useStore.getState().fetchedChecksIds);
      fetchedChecksIds.add(id);
      const checksErrors = new Map(useStore.getState().checksErrors);
      checksErrors.delete(id);
      useStore.setState({ checksByWtId, fetchedChecksIds, checksErrors });
      return true;
    })
    .catch((err) => {
      console.error("fetchPrChecks failed:", err);
      if (!checksGenerationCurrent(id, generation)) return false;
      // Remember the reason for the pane's banner; the list itself stays at
      // its previous (possibly empty) value, as before.
      const checksErrors = new Map(useStore.getState().checksErrors);
      checksErrors.set(id, errorText(err));
      useStore.setState({ checksErrors });
      return false;
    })
    .finally(() => {
      if (inFlightChecks.get(id) === pending) inFlightChecks.delete(id);
    });
  inFlightChecks.set(id, pending);
  return pending;
}

/** Forgets `id`'s check state — called when a worktree is removed, so a
 * worktree later reusing the same `project/feature` starts from nothing and
 * a `pr_checks` still in flight for the removed one can no longer write under
 * that id (the generation bump makes its write stale, as `forgetPrState`
 * does for `syncPr`). */
export function forgetChecksState(id: string): void {
  inFlightChecks.delete(id);
  checksGenerations.set(id, (checksGenerations.get(id) ?? 0) + 1);
}

/** Carries `from`'s check caches across a rename to `to`, and bumps the
 * generations of both ids so no `pr_checks` still in flight can write under
 * either (nor share a call with the other): a fetch started under `from` must
 * not land under the old id, and one already in flight for `to` (e.g. a
 * removed worktree's row-exit not yet fired, renamed onto) must not land on
 * the renamed worktree's cache with a stale answer. Mirrors `movePrState`'s
 * rename half for the checks stores. */
export function moveChecksState(from: string, to: string): void {
  inFlightChecks.delete(from);
  inFlightChecks.delete(to);
  const fromGen = checksGenerations.get(from) ?? 0;
  const toGen = checksGenerations.get(to) ?? 0;
  checksGenerations.set(from, fromGen + 1);
  // Bump `to` too: a fetch in flight for `to` captured `toGen` and must no
  // longer pass `checksGenerationCurrent`. Carry the higher of the two
  // counters so the new id doesn't restart from zero and match an old one.
  checksGenerations.set(to, Math.max(fromGen, toGen) + 1);
  useStore.setState((s) => {
    const checksByWtId = new Map(s.checksByWtId);
    const list = checksByWtId.get(from);
    checksByWtId.delete(from);
    if (list !== undefined) checksByWtId.set(to, list);

    const fetchedChecksIds = new Set(s.fetchedChecksIds);
    if (fetchedChecksIds.delete(from)) fetchedChecksIds.add(to);

    const checksErrors = new Map(s.checksErrors);
    const error = checksErrors.get(from);
    checksErrors.delete(from);
    if (error !== undefined) checksErrors.set(to, error);

    return { checksByWtId, fetchedChecksIds, checksErrors };
  });
}

/** Fire-and-forget by default (callers MAY await the returned promise, e.g.
 * to track in-flight state for a manual refresh): make sure `wt`'s PR
 * details (title/body/comments) are in `prByWtId`, fetching them only when
 * the cached record doesn't already describe the PR. A thin wrapper over
 * `syncPr` (lib/pr.ts), the one PR fetch — it issues a single `pr_read`, which
 * the backend answers with one `gh pr view` for both halves.
 *
 * Resolves `true`/`false` rather than rejecting — see `fetchPrChecks`'s doc
 * comment for why. A `null` details result ("no PR yet") resolves `true`
 * too, since it's the normal state for a fresh PR GitHub hasn't indexed yet,
 * not a failure worth surfacing; only a genuine failure (on either call) or
 * a dropped write resolves `false`. */
export function fetchPrDetails(wt: Worktree): Promise<boolean> {
  return syncPr(wt).then(
    (result) => result.info !== undefined && result.stored,
  );
}

/** Whether any known check is still pending or failing — gates the Merge PR
 * button. `undefined`/empty means "no data yet or nothing configured",
 * which never blocks (GitHub's own branch protection is the real
 * enforcement regardless). */
export function checksAreBlocking(checks: CheckRun[] | undefined): boolean {
  if (!checks || checks.length === 0) return false;
  return checks.some((c) => c.bucket !== "pass" && c.bucket !== "skipping");
}

/** Whether any known check is still queued/running — drives
 * `usePrChecksPolling`'s "poll while pending" loop. */
export function checksArePending(checks: CheckRun[] | undefined): boolean {
  return (checks ?? []).some((c) => c.bucket === "pending");
}

/** Fold a live check-run list into the coarse summary the sidebar renders —
 * the frontend mirror of `summarize_checks` in `crates/corral-core/src/checks.rs`,
 * so the selected worktree's live data looks the same as the backend poll's
 * `Worktree.pr_checks`. `cancel` counts as failed (a terminal non-pass), and
 * `pass`/`skipping` count toward neither. */
export function summarizeChecks(checks: CheckRun[]): ChecksSummary {
  const summary: ChecksSummary = {
    total: checks.length,
    pending: 0,
    failed: 0,
  };
  for (const check of checks) {
    if (check.bucket === "pending") summary.pending++;
    else if (check.bucket === "fail" || check.bucket === "cancel") {
      summary.failed++;
    }
  }
  return summary;
}

/** Short muted note explaining why CI is blocking a merge, shown next to the
 * Merge PR action. A terminal check (failed or cancelled) wins over a
 * still-pending one: once something has definitively not passed, saying
 * "waiting" would be misleading even if other checks are still running. Only
 * meaningful when `checksAreBlocking` is true. */
export function checksBlockedNote(checks: CheckRun[] | undefined): string {
  const all = checks ?? [];
  if (all.some((c) => c.bucket === "fail")) return "Checks failed";
  if (all.some((c) => c.bucket === "cancel")) return "Checks cancelled";
  return "Waiting on checks…";
}

/** The merge methods `wt`'s PR base repo allows (see
 * `corral_core::checks::merge_methods`). Resolves all three on any failure
 * (the command itself already falls back; this catches the invoke rejection
 * too), so callers never need a `.catch`. No cache: the allowed set changes
 * rarely, and the button asks once per open PR. */
export async function fetchMergeMethods(
  wt: Worktree,
): Promise<MergeMethodName[]> {
  try {
    const methods = await invoke("merge_methods", {
      project: wt.project,
      feature: wt.feature,
    });
    // An empty list is a real answer ("no method is allowed") and is kept as
    // is; only a rejection falls back to all three.
    return methods;
  } catch (err) {
    console.error("fetchMergeMethods failed:", err);
    return ["merge", "squash", "rebase"];
  }
}

/** Merges `wt`'s open PR on GitHub with `method` (see
 * `corral_core::checks::merge_pr`). Mirrors `mergeWorktree`
 * in `lib/worktrees.ts`: guards against a double-click re-entering while a
 * call is already in flight, and reloads worktree state afterward either
 * way (a rejection can still leave the PR worth re-reading).
 *
 * The post-call PR read is a *forced* `syncPr`: the cached record says
 * "open", which is exactly what's now out of date. Forcing it also takes a
 * new generation, so a poll that started before the merge can't land its
 * pre-merge answer afterwards and flip the UI back to "open". */
export async function mergePr(
  wt: Worktree,
  method: MergeMethodName,
): Promise<void> {
  const id = wtId(wt);
  if (useStore.getState().mergingPrIds.has(id)) return;
  const mergingPrIds = new Set(useStore.getState().mergingPrIds);
  mergingPrIds.add(id);
  useStore.setState({ mergingPrIds });
  try {
    const result: MergePrResult = await invoke("merge_pr", {
      project: wt.project,
      feature: wt.feature,
      method,
    });
    if (result.outcome === "merged") {
      showSuccess({ title: "Merged the PR on GitHub", subject: id });
    } else {
      showError({
        title: "GitHub didn't merge the PR",
        detail: result.reason,
        subject: id,
      });
    }
  } catch (err) {
    showError({ title: "Couldn't merge the PR", subject: id, output: err });
  } finally {
    await syncPrTracked(wt, { force: true });
    const stillMerging = new Set(useStore.getState().mergingPrIds);
    stillMerging.delete(id);
    useStore.setState({ mergingPrIds: stillMerging });
    await loadAll();
  }
}

/** Marks `wt`'s draft PR as ready for review — `gh pr ready`. Mirrors
 * `mergePr`'s in-flight guard, forced post-call `syncPr` (the change resets
 * the record, so asking GitHub again is the point) and `loadAll()` refresh
 * (so the draft badge clears once GitHub confirms the change). */
export async function markPrReady(wt: Worktree): Promise<void> {
  const id = wtId(wt);
  if (useStore.getState().markingPrReadyIds.has(id)) return;
  const markingPrReadyIds = new Set(useStore.getState().markingPrReadyIds);
  markingPrReadyIds.add(id);
  useStore.setState({ markingPrReadyIds });
  try {
    await invoke("mark_pr_ready", { project: wt.project, feature: wt.feature });
    showSuccess({ title: "PR marked ready for review", subject: id });
  } catch (err) {
    showError({
      title: "Couldn't mark the PR ready",
      subject: id,
      output: err,
    });
  } finally {
    await syncPrTracked(wt, { force: true });
    const stillMarking = new Set(useStore.getState().markingPrReadyIds);
    stillMarking.delete(id);
    useStore.setState({ markingPrReadyIds: stillMarking });
    await loadAll();
  }
}

/** Fetches a failed check's job log, switches to the Agent tab, and pastes +
 * submits a troubleshooting prompt into the active session's terminal — the
 * "Add to chat" action next to a failed check row in `PrPane`'s Checks
 * view. A CI log can run to thousands of lines, so it's written to a temp
 * file and referenced by path (which Claude Code reads itself) rather than
 * pasted inline and flooding the terminal — falls back to an inline paste
 * if the write fails for any reason. */
export async function addCheckToChat(
  wt: Worktree,
  check: CheckRun,
): Promise<void> {
  try {
    const log: string = await invoke("check_log", {
      project: wt.project,
      feature: wt.feature,
      checkUrl: check.url,
    });
    const path = await invoke("save_text_attachment", { text: log }).catch(
      () => null,
    );
    const prompt = path
      ? `Check "${check.name}" failed on this branch. See the failing job's log at "${path}" for details. Please diagnose and fix.`
      : `Check "${check.name}" failed on this branch. Here's the failing job's log:\n\n${log}\n\nPlease diagnose and fix.`;
    await sendToAgent(wt, prompt);
  } catch (err) {
    showError({
      title: "Couldn't fetch the failing log",
      detail: `For ${check.name}. GitHub may be slow; try again.`,
      subject: wtId(wt),
      output: err,
      action: { label: "Try again", run: () => void addCheckToChat(wt, check) },
    });
  }
}

export function formatPrCommentLocation(
  location: NonNullable<PrComment["location"]>,
): string {
  const { path, line, base_side: baseSide, outdated } = location;
  const file = line === null ? path : `${path}:${line}`;
  const diff = baseSide ? "base diff" : "diff";
  if (outdated) return `${file} (outdated ${diff})`;
  return baseSide ? `${file} (${diff})` : file;
}

/** Switches to the Agent tab, then pastes and submits one or more PR
 * comments into `wt`'s agent (`sendToAgent`) — the per-row "Add to chat" /
 * bulk "Add all comments to chat" actions in `PrPane`. Multiple comments are
 * concatenated into a single paste rather than one paste per comment. */
export async function addCommentsToChat(
  wt: Worktree,
  comments: PrComment[],
): Promise<void> {
  await addFeedbackToChat(wt, comments);
}

/** Everything an inline review thread says — its root finding and every
 * reply — flattened in the order `addCommentsToChat` expects (each with its
 * file/line location), so "Add to chat" on a thread hands the agent the same
 * conversation the pane shows. */
export function reviewThreadComments(thread: PrReviewThread): PrComment[] {
  return thread.comments;
}

/** Switches to the Agent tab and pastes/submits an arbitrary list of PR
 * comments (issue comments, review bodies, inline findings) — the shared
 * hand-off behind `addCommentsToChat` and a thread's own "Add to chat". */
export async function addFeedbackToChat(
  wt: Worktree,
  feedback: PrComment[],
): Promise<void> {
  if (feedback.length === 0) return;
  const body = (comment: PrComment) =>
    comment.location
      ? `${formatPrCommentLocation(comment.location)}\nGitHub comment: ${comment.url}\n\n${comment.body}`
      : comment.body;
  const prompt =
    feedback.length === 1
      ? `PR comment from ${feedback[0].author}:\n\n${body(feedback[0])}\n\nPlease address this feedback.`
      : `PR comments:\n\n${feedback
          .map((c) => `From ${c.author}:\n${body(c)}`)
          .join("\n\n")}\n\nPlease address this feedback.`;
  await sendToAgent(wt, prompt);
}
