import { create } from "zustand";
import type { FileBody } from "./lib/files";
import { type PrEntry, resolvePr } from "./lib/pr";
import type { SessionInfo, SessionManager } from "./session";
import type {
  BranchChanges,
  CheckRun,
  FileContent,
  FileEntry,
  GithubCapability,
  MergeMethodName,
  PlatformDefaults,
  ProvisionState,
  ReviewFinding,
  RunState,
  Settings,
  Worktree,
} from "./types";
import { matchesWorktreeFilter, orderedWorktreeIds, wtId } from "./utils";

export const DEFAULT_SETTINGS: Settings = {
  notifications_enabled: true,
  terminal_font_size: 13,
  diff_font_size: 16,
  collapsed_groups: [],
  project_order: [],
  pinned_worktrees: [],
  sidebar_collapsed: false,
  changes_collapsed: false,
  changes_tree: true,
  diff_split: false,
  sidebar_width: 320,
  changes_width: 384,
  extra_instructions: "",
  skip_permissions: false,
  co_author_trailer: false,
  sound_enabled: false,
  sound_choice: "chime",
  terminal_font_family: "",
  scrollback_kb: 256,
  delete_branch_default: true,
  caffeinate_enabled: true,
  worktrees_root: "",
  open_with_editor: "",
  open_with_terminal: "",
  open_with_kind: "",
  pr_merge_method: "",
  idle_timeout_enabled: false,
  idle_timeout_minutes: 30,
  claude_executable_path: "",
  harness: "claude",
  opencode_executable_path: "",
  opencode2_executable_path: "",
  pi_executable_path: "",
  browser_enabled: true,
  dock_badge_enabled: true,
  linear_api_key: "",
  linear_api_key_set: false,
};

/** Alias for `PlatformDefaults` (the backend's compile-time platform facts,
 * reported once at startup by `bootstrap()`). `AppState.platform` is `null`
 * until `platform_defaults` answers, so a caller must treat unknown as
 * "don't assume macOS". */
export type PlatformFacts = PlatformDefaults;

/** `AppState.github`: a capability plus the project it answers for. */
export interface GithubSlot {
  /** The project asked about, or `null` for the machine-wide probe. */
  project: string | null;
  cap: GithubCapability;
}

export type TabId = "agent" | "run" | "setup" | "pr" | "file";

/** A pane that shows its own failures rather than toasting them. `pr` is the
 * PR tab; `changes` is the Changes pane on the right, whose header holds
 * Merge. */
export type ErrorPane = "run" | "setup" | "pr" | "changes";

/** What a pane error's retry button does again. The pane maps it to its own
 * handler at render time, so the button never runs a stale closure. */
export type PaneRetry =
  | "start"
  | "stop"
  | "restart"
  | "reload"
  | "merge"
  | "ready"
  | "checkLog";

export interface PaneError {
  kind: "error" | "warning";
  title: string;
  detail?: string;
  /** Raw output, behind "Show details". */
  output?: string;
  retry?: PaneRetry;
  /** The command a failed start ran, so retrying runs the same one. */
  command?: string;
  /** What else the retry needs: the merge method for `merge`, the check's
   * URL for `checkLog`. */
  target?: string;
}

export type PaneErrors = Partial<Record<ErrorPane, PaneError>>;

/** How serious a toast is, which sets its icon and how long it stays:
 * `error` until dismissed, the rest on a timer (see `lib/toasts.ts`). */
export type ToastKind = "error" | "warning" | "info" | "success";

/** The one next step a toast offers, as a button. Running it dismisses the
 * toast. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: string;
  kind: ToastKind;
  /** What happened, in a few words. */
  title: string;
  /** One line on what it means or what to do about it. */
  detail?: string;
  /** Worktree id the toast is about, shown when it isn't the selected one. */
  subject?: string;
  /** Raw output (git's, the backend's), shown on request in monospace. */
  output?: string;
  action?: ToastAction;
  /** How many times this same toast has fired; shown as ×N past 1. */
  count: number;
}

export interface PrPreparation {
  token: number;
  kind: "create" | "update";
  initialAhead?: number;
  /** True once a working -> waiting pause has been seen without unpushed
   * work; it lets a dirty-only update complete on the next pause. Reset when
   * a pause shows unpushed work (the agent is mid-task). */
  clarified?: boolean;
}

export interface AppState {
  worktrees: Worktree[];
  /** All known projects (git repos under `~/source`), alphabetically —
   * independent of `worktrees` so a project with no active worktrees still
   * gets a sidebar row, and only disappears once its repo checkout is gone.
   * Populated by `loadAll()`. */
  projects: string[];
  sessions: Map<string, SessionInfo>;
  /** Sessions already pinged for the current waiting period; cleared when
   * you type into them (a new turn) so we notify at most once per turn. */
  notifiedWaiting: Set<string>;
  /** Worktrees you've already been alerted about since you last looked at the
   * app and then looked away. While an id is in here, further alerts for it
   * update the existing banner instead of posting another — see
   * `notifications.ts::alertWorktree`. Cleared wholesale by
   * `resetAllAlertLatches` on refocus (after a blur), and per-worktree when a
   * session starts working again or goes away. */
  alertedWorktrees: Set<string>;
  selectedId: string | null;
  notifyIcon: string | undefined;
  /** Fetched once at startup; used to shorten displayed paths to `~/...`. */
  homeDir: string | undefined;
  /** Backend compile-time platform facts, fetched once at startup (see
   * `bootstrap()`); `null` until it lands. */
  platform: PlatformFacts | null;
  settings: Settings;
  collapsedGroups: Set<string>;
  /** Auto-detected project icon (a `data:` URI) or `null` if none was found —
   * absent from the map entirely means "not fetched yet". Populated by
   * `loadAll()`'s `ensureProjectIcons`. */
  projectIcons: Map<string, string | null>;
  activeTab: TabId;
  /** The one file open in the center "File" tab. Its body is a diff when the
   * file has text changes and the preview/rendered view when it doesn't (an
   * image, a markdown/SVG preview flipped to Source, a plain unversioned
   * file) — see `viewFor` in `lib/files.ts`. */
  fileTab: {
    path: string;
    /** Which body was resolved for this file (`auto` until the first load
     * decides). Kept so a watcher-driven reload re-fetches the same body —
     * a diff stays a diff after an edit on disk. */
    body?: FileBody;
  } | null;
  /** Loaded diff text (or a formatted error string) for the active
   * `fileTab`, when its view is the diff kind. */
  diffContent: string | null;
  /** Set instead of `diffContent` when `file_diff` fails. */
  diffError: string | null;
  /** Code-review findings per worktree (keyed like `wtId`), as the reviewing
   * agent published them (`corral review`) — rendered inline in the Diff
   * view. Absent means "not loaded yet"; an empty list means "loaded, none".
   * Refreshed by `refreshReviewFindings` on worktree selection, on opening a
   * diff, and when a session settles (the agent has probably just
   * published). */
  reviewFindings: Map<string, ReviewFinding[]>;
  /** Finding ids the user dismissed per worktree (keyed like `wtId`), so a
   * hand-waved comment stays out of the Diff view on later visits. The
   * findings themselves stay in `reviewFindings` — dismissing filters, it
   * doesn't delete. Loaded beside the findings, cleared by a fresh review. */
  dismissedFindings: Map<string, Set<string>>;
  /** Which mode the right-hand panel (`ChangesPane`) is showing — the git
   * Changes list, or the Files tree. Independent of `activeTab`, which
   * governs the center-pane tab strip. */
  changesPanelTab: "changes" | "files";
  /** Changes-tree folders the user closed, per worktree id, as
   * `group:path` keys. Not persisted. */
  closedChangeDirs: Map<string, ReadonlySet<string>>;
  /** Failures shown inside the Run and Setup panes, by worktree id (see
   * `lib/pane-errors.ts`). In memory only. */
  paneErrors: Map<string, PaneErrors>;
  /** Cached directory listings for the Files tree, keyed
   * `<wtId>:<relativePath>` (empty path = worktree root) — populated by
   * `loadDir` in `lib/files.ts`. Absent means "not fetched yet"; present
   * (even if empty) means "fetched, don't refetch on re-expand". */
  fileTree: Map<string, FileEntry[]>;
  /** Directories currently expanded in the Files tree, keyed the same way
   * as `fileTree`. Session-only, not persisted. */
  expandedDirs: Set<string>;
  /** Loaded preview content (text/image/binary) for the active `fileTab`,
   * when its view is the preview kind. */
  fileContent: FileContent | null;
  /** Set instead of `fileContent` when `read_worktree_file` fails — mirrors
   * `diffError`. */
  fileError: string | null;
  /** Settings is an app-level full-window overlay, independent of the
   * worktree-scoped Agent/Diff tab strip — not itself a tab. */
  settingsOpen: boolean;
  /** Whether the command palette (Ctrl/Cmd+K) is open — a full-window
   * overlay for type-ahead worktree switching and a few global actions. */
  paletteOpen: boolean;
  /** Whether the Linear ticket picker is open. See `LinearIssueDialog`. */
  linearDialogOpen: boolean;
  /** Whether the keyboard shortcuts sheet (Ctrl/Cmd+/) is open. See
   * `ShortcutsDialog`. */
  shortcutsOpen: boolean;
  /** Which section Settings opens scrolled to, or `null` for the top. Set by
   * `openGithubSettings` so the GitHub warning and the PR pane's empty state
   * land the user on the row that explains the problem; `SettingsForm` clears
   * it once it has scrolled. */
  settingsSection: "github" | null;
  /** The most recent "can GitHub work here?" answer, tagged with the project
   * it was asked about (`null` = the machine-wide question Settings asks).
   * Filled by `refreshGithubCapability` (lib/github.ts) on selection and when
   * Settings opens. It is one slot and probes settle out of order, so a
   * worktree-facing surface must read it through `githubFor(slot, project)` —
   * never as if it described whatever worktree is selected now (DEV-69). */
  github: GithubSlot | null;
  /** The backend says this platform gives the window **no OS close
   * affordance**, so `WindowControls` must draw one (known Linux tiling WMs —
   * `lib.rs::window_chrome_kind`'s `"close-only"`). Set once at startup by
   * `bootstrap()`, from the same `window_chrome` answer as
   * `macosOverlayTitleBar`; the two are mutually exclusive. */
  needsCustomChrome: boolean;
  /** macOS's overlay title bar (`"macos"`): the window is titled with its real
   * decorations, but the title bar is transparent under the webview, so the
   * system's traffic lights float over the sidebar's toolbar row (`styles.css`'s
   * `has-macos-overlay` rules). Same startup source as `needsCustomChrome`. */
  macosOverlayTitleBar: boolean;
  filterText: string;
  attentionOnly: boolean;
  /** Worktree ids that produced output while backgrounded, not yet viewed —
   * distinct from the fading bell attention cue, which only lights up once a
   * backgrounded session settles into "waiting". */
  unreadOutput: Set<string>;
  /** Worktree ids that were successfully merged into base this session —
   * an ephemeral client-side bridge state so `MergeButton` can show
   * "Remove" right after a merge, before the backend's `merged_into_base`
   * status signal can distinguish "just merged" from "never diverged".
   * Cleaned up whenever the worktree is actually removed. */
  justMergedIds: Set<string>;
  /** Worktree ids with a merge currently in flight — guards against
   * double-clicking "Merge to main" while the first request is pending. */
  mergingIds: Set<string>;
  /** Worktree ids currently inside `start_session`'s invoke — mirrors
   * `mergingIds`. Claude sessions resolve near-instantly so this rarely
   * renders, but an opencode session spawns a second headless process and
   * blocks on its HTTP readiness (can take several seconds), so `Detail`
   * shows a loading state instead of a dead-looking button click. */
  startingIds: Set<string>;
  /** Worktree ids with a rebase currently in flight — mirrors `mergingIds`,
   * guarding against double-clicking "Rebase" while the first request is
   * pending. */
  rebasingIds: Set<string>;
  /** Worktree ids currently playing their sidebar-row removal animation —
   * see `removeWorktree` in `lib/actions.ts`. The row stays in `worktrees`
   * (and hence stays mounted) until the animation window elapses, and a
   * failed removal leaves the id here until the row has slid back in (see
   * `rowResurrection`). */
  removingIds: Set<string>;
  /** Ids of worktrees whose removal was undone by `removeWorktree` — the
   * sidebar row slides back out of its collapse instead of popping in, and
   * `WorktreeTree` drops the id from `removingIds` once the slide-in has
   * played. */
  rowResurrection: Set<string>;
  /** Set briefly by `removeWorktree` when it had to auto-reselect after
   * removing the currently-selected worktree — `MainPane` reads this to
   * play a short opacity cue instead of jump-cutting to the new selection,
   * then clears it back to `false` once the cue has played. Deliberately not
   * touched when a removal *fails*: the row never left, so there is no
   * jump-cut to soften. */
  reselectFlash: boolean;
  /** Set by `focusFirstProjectCreate` (the homepage's "New worktree" card)
   * to the first project in sidebar order — `WorktreeTree` reads this to
   * scroll to and briefly flash its own per-project `+` button, then
   * clears it back to `null` once the flash has played. `null` means no
   * nudge is pending. */
  worktreeNudgeTarget: string | null;
  /** The single per-worktree PR record — status plus its matching details —
   * keyed like `wtId`. This app-run's live answers: `info` is only populated
   * for worktrees whose `status.has_remote` is true and while that worktree is
   * selected (see `selectWorktree` in `lib/actions.ts`), `details` only when
   * its PR tab was opened. Absent from the map means "not fetched yet"; a
   * record whose `info` is `null` means "fetched, no PR exists". Read it only
   * through `resolvePr` (`lib/pr.ts`). */
  prByWtId: Map<string, PrEntry>;
  /** Worktrees whose details a *rendering* writer is reading right now — the
   * PR pane's own refresh, a manual Refresh, a forced post-mutation re-read
   * (`mergePr`, `markPrReady`). Raised by `syncPrTracked` (`lib/pr.ts`) and
   * refcounted, so it stays up until the last concurrent writer settles. A
   * write that ends without details is only "still coming" while this names
   * the worktree; the poll's failures are `prDetailsParked` instead. Read it
   * through `prDetailsFetching`. */
  prDetailsRefreshing: Set<string>;
  /** Worktrees whose details read the sidebar poll attempted and failed for
   * the version on record (`usePrChecksPolling`'s backoff), keyed by
   * `prParkedKey` (`<id>\0<detailsKey>`) so a new PR version supersedes the
   * park. Set/cleared by the hook; when it names the current version nothing
   * is running for it and "Loading…" would be a lie — see
   * `prDetailsFetching`. */
  prDetailsParked: Set<string>;
  /** Active agent-driven PR tasks, keyed by worktree id. The token protects
   * newer tasks from stale async cleanup; kind and progress fields determine
   * whether a wait means clarification or actual completion. */
  preparingPr: Map<string, PrPreparation>;
  /** Worktrees with a self-review prompt being assembled and sent — the
   * double-click guard for the Changes header's Code review action, same
   * shape as `mergingPrIds`. */
  reviewingIds: Set<string>;
  /** Live CI check-run status for a worktree's open PR, keyed like `wtId`.
   * Populated by `fetchPrChecks` in `lib/checks.ts`; polled while any check
   * is pending by `usePrChecksPolling` (only for the active/focused
   * workspace — see that hook's doc comment). Absent means "not fetched
   * yet"; an empty array means "no checks configured". */
  checksByWtId: Map<string, CheckRun[]>;
  /** Merge methods the PR's base repo allows, keyed by worktree id — filled by
   * `fetchMergeMethods` (`lib/checks.ts`) only on a successful lookup, so an
   * absent key means "unknown, offer all three". `undefined` from the backend
   * (lookup failed) is never stored. */
  mergeMethodsByWtId: Map<string, MergeMethodName[]>;
  /** Worktree ids whose `pr_checks` fetch has succeeded at least once this
   * app-run. Absent-but-cached (from the background poll's `summarizeChecks`)
   * and absent-because-never-fetched are indistinguishable in `checksByWtId`,
   * so this is what lets `PrPane` tell "no CI configured" from "still
   * loading". */
  fetchedChecksIds: Set<string>;
  /** Why the most recent `pr_checks` for a worktree failed, keyed like
   * `wtId`. Set by `fetchPrChecks`'s error arm and cleared by a success;
   * the PR pane's error banner appends it so "check your connection" names
   * what actually happened (a timeout, a rate limit, a missing `gh`). */
  checksErrors: Map<string, string>;
  /** Worktree ids with a `merge_pr` call currently in flight — mirrors
   * `mergingIds`, guarding against double-clicks. */
  mergingPrIds: Set<string>;
  /** Worktree ids with a `mark_pr_ready` call currently in flight — same
   * double-click guard as `mergingPrIds`. */
  markingPrReadyIds: Set<string>;
  /** Set once by TerminalHost's mount effect; read imperatively (via
   * `useStore.getState().sessionMgr`) by lib/agent-actions.ts and
   * lib/settings.ts, which run outside any component's render. */
  sessionMgr: SessionManager | null;
  /** Bumped by `SessionManager` every time it creates or disposes a
   * terminal entry. `sessionMgr.has(id)` itself isn't reactive — it reads a
   * plain `Map` owned by a class instance, not store state — so a component
   * calling it directly (`AgentPane`'s `hasTerminal`) would only ever see a
   * stale answer until something *else* happened to trigger a re-render.
   * For Claude that "something else" is usually near-immediate (the
   * injected onboarding prompt kicks off hook events quickly); a freshly
   * created opencode session sends no message and can sit with no SSE event
   * at all, so nothing ever forced a re-render and the loading `Detail`
   * overlay stuck around forever, reading as "no xterm shows up." Depending
   * on this counter (its value is never read) forces the recompute right
   * after the entry actually exists, regardless of what else fires. */
  terminalsVersion: number;
  changes: BranchChanges | null;
  /** Set when the last `loadAll()` failed. `worktrees` then still holds the
   * previous, valid list — so "the list is empty" only means "removed" while
   * this is `null`. */
  loadError: string | null;
  deleteTarget: Worktree | null;
  renameTarget: Worktree | null;
  /** Project name currently shown in `ProjectSettingsDialog`, or `null` if
   * closed. */
  projectSettingsTarget: string | null;
  /** Bumped whenever the backend announces a project-settings save (the
   * `project-settings-changed` event). Setup tabs subscribe to it so a newly
   * edited setup command shows up in every open tab — not just the one whose
   * dialog was used. */
  projectSettingsVersion: number;
  /** Project name currently shown in `RemoveProjectDialog`, or `null` if
   * closed. */
  removeProjectTarget: string | null;
  /** Whether `NewProjectDialog` is open — the "start a brand-new project"
   * flow (create folder, git init, first pen). */
  newProjectOpen: boolean;
  /** Post-create setup-command output, keyed like `wtId` (`<project>/<feature>`)
   * — populated by `provisioning-events.ts`'s listeners and by
   * `ProvisionPanel`'s reattach fetch. */
  provisioning: Map<string, ProvisionState>;
  /** Run-tab dev-server output, keyed like `wtId` (`<project>/<feature>`) —
   * populated by `run-events.ts`'s listeners and by `RunPanel`'s reattach
   * fetch. Mirrors `provisioning` exactly; kept separate because Setup and
   * the Run tab are independent processes that can both be live for the
   * same worktree at once. */
  run: Map<string, RunState>;
  /** Non-blocking toasts, oldest first, shown by `ToastHost` and pushed via
   * `lib/toasts.ts`. */
  toasts: Toast[];
  /** Worktree ids whose current waiting period has already been viewed —
   * keeps the fading bell attention cue cleared after you've selected a
   * waiting session, even once you navigate away again. Cleared whenever
   * the session starts working again, so the next waiting period re-alerts. */
  acknowledgedWaiting: Set<string>;
  /** Per worktree id, the failed-checks round (`checkFailureKey`) the user
   * has already seen by opening it, so the home screen stops listing it as
   * needing them until the checks change. In memory only. */
  seenCheckFailures: Map<string, string>;
}

export const useStore = create<AppState>(() => ({
  worktrees: [],
  projects: [],
  sessions: new Map(),
  notifiedWaiting: new Set(),
  alertedWorktrees: new Set(),
  selectedId: null,
  notifyIcon: undefined,
  homeDir: undefined,
  platform: null,
  settings: { ...DEFAULT_SETTINGS },
  collapsedGroups: new Set(),
  projectIcons: new Map(),
  activeTab: "agent",
  fileTab: null,
  diffContent: null,
  diffError: null,
  reviewFindings: new Map(),
  dismissedFindings: new Map(),
  changesPanelTab: "changes",
  closedChangeDirs: new Map(),
  paneErrors: new Map(),
  fileTree: new Map(),
  expandedDirs: new Set(),
  fileContent: null,
  fileError: null,
  settingsOpen: false,
  paletteOpen: false,
  linearDialogOpen: false,
  shortcutsOpen: false,
  settingsSection: null,
  github: null,
  needsCustomChrome: false,
  macosOverlayTitleBar: false,
  filterText: "",
  attentionOnly: false,
  unreadOutput: new Set(),
  justMergedIds: new Set(),
  mergingIds: new Set(),
  startingIds: new Set(),
  rebasingIds: new Set(),
  removingIds: new Set(),
  rowResurrection: new Set(),
  reselectFlash: false,
  worktreeNudgeTarget: null,
  prByWtId: new Map(),
  prDetailsRefreshing: new Set(),
  prDetailsParked: new Set(),
  preparingPr: new Map(),
  reviewingIds: new Set(),
  checksByWtId: new Map(),
  mergeMethodsByWtId: new Map(),
  fetchedChecksIds: new Set(),
  checksErrors: new Map(),
  mergingPrIds: new Set(),
  markingPrReadyIds: new Set(),
  sessionMgr: null,
  terminalsVersion: 0,
  changes: null,
  loadError: null,
  deleteTarget: null,
  renameTarget: null,
  projectSettingsTarget: null,
  projectSettingsVersion: 0,
  removeProjectTarget: null,
  newProjectOpen: false,
  provisioning: new Map(),
  run: new Map(),
  toasts: [],
  acknowledgedWaiting: new Set(),
  seenCheckFailures: new Map(),
}));

export function currentWt(s: AppState): Worktree | undefined {
  return s.worktrees.find((w) => wtId(w) === s.selectedId);
}

/** The center-pane tab strip for the selected worktree, in left-to-right
 * order: Agent, Run, and Setup are always present once a worktree is
 * selected; PR and File appear only when there's something to show.
 * Single source of truth for tab membership + order — `TabBar` renders it
 * (deriving labels/closable per id) and the tab-cycling shortcut walks it,
 * so the two surfaces can't drift apart.
 *
 * Setup is deliberately unconditional (rather than gated on a `provisioning`
 * entry, as the old docked panel was): provisioning output is retained only
 * in memory, so after an app restart a worktree whose setup already ran had
 * no entry and lost its panel entirely. An always-present tab keeps the
 * re-run affordance reachable regardless. */
export function worktreeTabIds(s: AppState): TabId[] {
  const wt = currentWt(s);
  if (!wt) return [];
  const ids: TabId[] = ["agent", "run", "setup"];
  if (resolvePr(wt, s.prByWtId).info) ids.push("pr");
  if (s.fileTab) ids.push("file");
  return ids;
}

/** Derive a session's display status, or null if there's no session. */
export function sessionStatus(
  s: AppState,
  id: string,
): { cls: string; label: string } | null {
  const sess = s.sessions.get(id);
  if (!sess) return null;
  if (!sess.running) {
    if (sess.killed) return { cls: "stopped", label: "stopped" };
    if (sess.exit_code === 0) return { cls: "done", label: "done" };
    return {
      cls: "stopped",
      label: sess.exit_code != null ? `exited (${sess.exit_code})` : "exited",
    };
  }
  if (!sess.waiting) return { cls: "working", label: "working" };
  return { cls: "waiting", label: "waiting at the gate" };
}

/** Ids of the worktree rows the sidebar is currently showing, in the exact
 * order it renders them (pinned first, then the custom project order, then
 * the text / attention filter). Single source of truth for `Ctrl+1–9`,
 * `Ctrl+[`/`]`, and the hold-Ctrl shortcut hint. */
export function visibleWorktreeIds(s: AppState): string[] {
  return orderedWorktreeIds(s.worktrees, s.projects, s.settings.project_order, {
    isVisible: (wt) =>
      matchesWorktreeFilter(wt, s.filterText) &&
      (!s.attentionOnly || wantsAttention(s, wtId(wt))),
    pinned: s.settings.pinned_worktrees,
  });
}

/** A backgrounded, waiting agent wants your attention — shared by the swinging
 * bell cue and the "show only waiting worktrees" triage toggle. */
export function wantsAttention(s: AppState, id: string): boolean {
  return (
    sessionStatus(s, id)?.cls === "waiting" &&
    id !== s.selectedId &&
    !s.acknowledgedWaiting.has(id)
  );
}

/** Count of sessions currently running, for the sidebar header. */
export function runningSessionCount(s: AppState): number {
  let count = 0;
  for (const sess of s.sessions.values()) {
    if (sess.running) count++;
  }
  return count;
}
