import { listen } from "@tauri-apps/api/event";
import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { loadChanges } from "./changes";
import { currentFileLoad, reloadFileView } from "./files";
import { invoke } from "./tauri";

interface WorktreeChangedPayload {
  project: string;
  feature: string;
  /** True when the event was a git-metadata change (commit/checkout/stage)
   * — those move the merge/PR-button state, so they warrant a full
   * `git::status` refresh. Ordinary file edits only move the Changes pane,
   * so they skip that (expensive) refresh. */
  git_changed: boolean;
  /** Working-tree paths (relative to the worktree root) the burst touched.
   * An empty list means a git-metadata-only burst (or an event with no
   * working-tree path); an *absent* field means an older backend that doesn't
   * send the list at all, in which case the open file is reloaded regardless
   * (the conservative choice). With a list, an edit elsewhere in the worktree
   * leaves the open diff/preview alone instead of re-fetching and
   * re-rendering it. */
  paths?: string[];
}

/** Backend emits this whenever the selected worktree's watched files change
 * (debounced ~200ms) — see `src-tauri/src/worktree_watch.rs`. Refresh the
 * Changes pane immediately rather than waiting on the PTY-output debounce,
 * which misses changes made outside the agent's own session. */
export async function initWorktreeWatch(): Promise<void> {
  await listen<WorktreeChangedPayload>("worktree-changed", (event) => {
    const { project, feature, git_changed, paths } = event.payload;
    const s = useStore.getState();
    const id = `${project}/${feature}`;
    if (s.selectedId !== id) return;
    const wt = s.worktrees.find((w) => wtId(w) === id);
    if (!wt) return;
    loadChanges(wt);
    // The open file's body was fetched once when it was opened, so an agent
    // editing the very file the user is reading left the Diff/File tab stale
    // until they clicked away and back — until now. Only when the burst
    // actually touched that file (or git metadata, which moves the diff's
    // base): an edit to some other file shouldn't re-fetch and re-render the
    // diff/preview the user is reading. A payload without `paths` (older
    // backend) keeps the old always-reload behavior.
    const open = s.fileTab?.path;
    if (open && openFileTouched(open, paths, git_changed)) {
      queueOpenFileReload(wt, open);
    }
    if (git_changed) refreshStatus(wt.project, wt.feature);
  });
}

/** Normalize a repo-relative path for comparison: drop `./` prefixes and
 * compare case-insensitively. The backend and the open file can spell the
 * same path differently (a `./`-prefixed path from a tool, a case mismatch on
 * a case-insensitive filesystem like macOS/APFS). Matching case-insensitively
 * on a case-sensitive filesystem can only over-match — a spurious reload of
 * the open file, harmless — never miss a real change. */
function samePath(a: string, b: string): boolean {
  const strip = (p: string) => p.replace(/^(\.\/)+/, "").toLowerCase();
  return strip(a) === strip(b);
}

/** Whether a watcher burst touched the open file: its path is among the
 * burst's changed paths, or git metadata changed (a commit/checkout moves
 * what the file's diff is against). A burst with no path list at all (an
 * older backend that doesn't send one) is treated as possibly touching the
 * file — the conservative answer, keeping the old reload-whenever behavior. */
export function openFileTouched(
  path: string,
  paths: string[] | undefined,
  gitChanged: boolean,
): boolean {
  if (gitChanged) return true;
  // An absent list is an older backend (see `WorktreeChangedPayload.paths`);
  // an empty list is a git-only burst that touched no working-tree path.
  if (paths === undefined) return true;
  return paths.some((p) => samePath(p, path));
}

/** Commits (unlike ordinary file edits) also change a worktree's
 * `GitStatus` — `ahead`/`commits_ahead_of_base`/etc. — which drives the
 * header's merge/PR button. That status only otherwise refreshes via
 * `loadAll()` (app start, worktree create/rename/remove, or a manual
 * sidebar refresh), so without this a commit made inside an already-open
 * worktree could leave that button stale indefinitely. Cheap by design:
 * `refresh_worktree_status` re-fetches just this one worktree instead of
 * `loadAll`'s full re-scan of every worktree in every project. */
async function refreshStatus(project: string, feature: string): Promise<void> {
  const id = `${project}/${feature}`;
  const isStillSelected = () => useStore.getState().selectedId === id;
  try {
    const status = await invoke("refresh_worktree_status", {
      project,
      feature,
    });
    if (!isStillSelected()) return;
    const worktrees = useStore
      .getState()
      .worktrees.map((w) => (wtId(w) === id ? { ...w, status } : w));
    useStore.setState({ worktrees });
  } catch {
    // Best-effort, matches `loadChanges`' failure handling — a stale
    // status is preferable to surfacing an error for a background refresh.
  }
}

/** How long to wait after the last watcher event before re-reading the open
 * file. The same trailing debounce `scheduleChangesRefresh` uses: a rapid
 * edit (an agent saving repeatedly, a build rewriting generated code) fires
 * a burst of events, and this must become one refetch, not one per event. */
export const RELOAD_DEBOUNCE_MS = 1500;

/** Pending reload per worktree+path. A newer event for the same file restarts
 * its timer, so a burst becomes one refetch. */
const reloadTimers = new Map<string, number>();

/** Forget any queued reload — lets a test's timer be dropped instead of firing
 * into the next test. */
export function resetQueuedReloads(): void {
  for (const timer of reloadTimers.values()) window.clearTimeout(timer);
  reloadTimers.clear();
}

/** Queue a re-read of `path` (the currently open file) once the changes
 * settle. `run` is injectable for tests; the real one is `reloadOpenFile`. */
export function queueOpenFileReload(
  wt: Worktree,
  path: string,
  run: (wt: Worktree, path: string) => Promise<void> = reloadOpenFile,
): void {
  const key = `${wtId(wt)}:${path}`;
  const pending = reloadTimers.get(key);
  if (pending !== undefined) window.clearTimeout(pending);
  reloadTimers.set(
    key,
    window.setTimeout(() => {
      reloadTimers.delete(key);
      void run(wt, path);
    }, RELOAD_DEBOUNCE_MS),
  );
}

/** Re-read the open file from disk, keeping the reader in place: the body's
 * scroll offset is restored once the new text lands, since the whole point is
 * that the file changing under them must not move what they're reading. A
 * native text selection in a preview is dropped by the re-render; that is
 * accepted rather than faked. `reloadFileView` drops the answer if the user
 * has opened something else by the time it resolves. */
export async function reloadOpenFile(
  wt: Worktree,
  path: string,
): Promise<void> {
  // The diff body and a preview's source `<pre>` both carry `diff-body`
  // (see `FilePreview`), so one selector covers both; rendered markdown and
  // images have no such scroller and nothing to restore.
  const scrollers = [".diff-body"];
  const before = scrollers.map(
    (sel) => document.querySelector<HTMLElement>(sel)?.scrollTop ?? 0,
  );
  const result = await reloadFileView(wt, path);
  scrollers.forEach((sel, i) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) el.scrollTop = before[i];
  });
  // Our answer was superseded by a load of the same file. Two shapes:
  //
  // - exactly one newer load (`before + 1`) — the very next one, the one whose
  //   read we raced. Its body may have been decided before the disk changed,
  //   so it can be showing pre-change text with nothing scheduled to fix it.
  // - anything further along (`> before + 1`) — later loads, each starting
  //   after that one, so the newest has the freshest state.
  //
  // Only the first needs a retry. (Through the current callers that state
  // can't arise: a reload only re-reads once the body is resolved, which is
  // after the reload that resolved it has landed. The rule is written for the
  // shape rather than left as an unreachable branch, so the queue stays
  // correct if a caller ever reloads while a first load is in flight.)
  if (result && !result.applied) {
    if (currentFileLoad(wt, path) === result.before + 1) {
      queueOpenFileReload(wt, path);
    }
  }
}
