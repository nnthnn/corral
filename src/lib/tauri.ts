import { invoke as rawInvoke } from "@tauri-apps/api/core";
import type { Attach, SessionInfo } from "../session";
import type {
  BranchChanges,
  CheckRun,
  CliLinkStatus,
  FileContent,
  FileEntry,
  GithubCapability,
  GithubIssue,
  GithubIssueSummary,
  GitStatus,
  InstallCliLinkOutcome,
  LinearIssue,
  LinearIssueSummary,
  MergeMethodName,
  MergePrResult,
  MergeResult,
  PlatformDefaults,
  ProjectSettings,
  PrRead,
  RebaseResult,
  ReviewFinding,
  ReviewScope,
  RunTargets,
  Settings,
  Worktree,
} from "../types";
import type { SnapshotWire } from "./output-buffer";

/** Reply from `read_session_output` — the pull transport for agent output on
 * macOS. `data` is base64; `contiguous` is false when the caller fell behind
 * the retained backlog or the spawn changed (resync by attaching). */
export interface SessionOutputChunk {
  session_seq: number;
  cursor: number;
  contiguous: boolean;
  data: string;
}

/**
 * One entry per `#[tauri::command]` in src-tauri/src/commands/ — keep in
 * sync with the Rust signatures there. Argument keys are camelCase to match
 * Tauri's default snake_case-to-camelCase conversion of Rust parameter names.
 */
interface CommandMap {
  list_worktrees: { args: undefined; result: Worktree[] };
  branch_changes: {
    args: { project: string; feature: string };
    result: BranchChanges;
  };
  review_scope: {
    args: { project: string; feature: string };
    result: ReviewScope;
  };
  worktree_review_findings: {
    args: { project: string; feature: string };
    result: ReviewFinding[];
  };
  worktree_review_dismissed: {
    args: { project: string; feature: string };
    result: string[];
  };
  dismiss_review_finding: {
    args: { project: string; feature: string; id: string };
    result: undefined;
  };
  file_diff: {
    args: { project: string; feature: string; path: string };
    result: string;
  };
  is_image_file: { args: { path: string }; result: boolean };
  revert_file: {
    args: {
      project: string;
      feature: string;
      path: string;
      oldPath: string | null;
    };
    result: undefined;
  };
  stage_file: {
    args: {
      project: string;
      feature: string;
      path: string;
      oldPath: string | null;
    };
    result: undefined;
  };
  unstage_file: {
    args: {
      project: string;
      feature: string;
      path: string;
      oldPath: string | null;
    };
    result: undefined;
  };
  list_worktree_dir: {
    args: { project: string; feature: string; path: string };
    result: FileEntry[];
  };
  read_worktree_file: {
    args: { project: string; feature: string; path: string };
    result: FileContent;
  };
  watch_worktree: {
    args: { project: string; feature: string };
    result: undefined;
  };
  refresh_worktree_status: {
    args: { project: string; feature: string };
    result: GitStatus | null;
  };
  create_worktree: {
    args: { project: string; feature: string | null };
    result: Worktree;
  };
  remove_worktree: {
    args: { project: string; feature: string; deleteBranch: boolean };
    /** The branch asked to be deleted that git kept (unmerged), else null. */
    result: string | null;
  };
  rename_worktree: {
    args: { project: string; feature: string; newName: string };
    result: Worktree;
  };
  set_worktree_note: {
    args: { project: string; feature: string; note: string };
    result: undefined;
  };
  merge_worktree: {
    args: { project: string; feature: string };
    result: MergeResult;
  };
  rebase_worktree: {
    args: { project: string; feature: string };
    result: RebaseResult;
  };
  pr_read: {
    /** `details: false` asks for the status fields only — the details half
     * comes back blank (see `corral_core::pr::read_pr_status`). */
    args: { project: string; feature: string; details?: boolean };
    result: PrRead | null;
  };
  pr_checks: {
    args: { project: string; feature: string };
    result: CheckRun[];
  };
  github_capability: {
    /** `project` omitted asks about the machine's `gh` alone (Settings); a
     * project adds that repo's `no_remote` verdict — see
     * `corral_core::github::capability`. */
    args: { project?: string | null };
    result: GithubCapability;
  };
  check_log: {
    args: { project: string; feature: string; checkUrl: string };
    result: string;
  };
  merge_methods: {
    args: { project: string; feature: string };
    result: MergeMethodName[];
  };
  merge_pr: {
    args: { project: string; feature: string; method: MergeMethodName };
    result: MergePrResult;
  };
  mark_pr_ready: {
    args: { project: string; feature: string };
    result: undefined;
  };
  get_settings: { args: undefined; result: Settings };
  list_monospace_fonts: { args: undefined; result: string[] };
  save_settings: { args: { settings: Settings }; result: undefined };
  get_project_settings: {
    args: { project: string };
    result: ProjectSettings;
  };
  save_project_settings: {
    args: { project: string; settings: ProjectSettings };
    result: undefined;
  };
  get_provision_output: {
    args: { key: string };
    /** `null` when the backend holds no setup run for this key. Output is
     * base64 — pass it through `decodeSnapshot`. */
    result: SnapshotWire | null;
  };
  resize_provision: {
    args: { key: string; rows: number; cols: number };
    result: undefined;
  };
  rerun_provision: {
    args: { project: string; feature: string };
    result: undefined;
  };
  stop_provision: {
    args: { key: string };
    result: undefined;
  };
  start_run: {
    args: { project: string; feature: string; command: string };
    result: undefined;
  };
  stop_run: {
    args: { key: string };
    result: undefined;
  };
  get_run_output: {
    args: { key: string };
    /** `null` when the backend holds no run for this key. Output is base64 —
     * pass it through `decodeSnapshot`. Rejects if the backend's blocking
     * task panicked (see the command). */
    result: SnapshotWire | null;
  };
  resize_run: {
    args: { key: string; rows: number; cols: number };
    result: undefined;
  };
  resolve_run_command: {
    args: { project: string; feature: string };
    result: string;
  };
  list_run_targets: {
    args: { project: string; feature: string };
    result: RunTargets;
  };
  list_sessions: { args: undefined; result: SessionInfo[] };
  start_session: {
    args: { project: string; feature: string; fresh?: boolean };
    result: SessionInfo;
  };
  attach_session: { args: { id: string }; result: Attach };
  write_session: { args: { id: string; data: string }; result: undefined };
  /** macOS only: tell the backend to stop emitting `session-output` events
   * and let the frontend pull batches with `read_session_output` instead
   * (WebKit drops event evaluations while the main thread is busy). */
  set_output_transport: {
    args: { macos: boolean };
    result: undefined;
  };
  /** Pull everything the session produced since byte offset `after`. */
  read_session_output: {
    args: { id: string; after: number; sessionSeq?: number | null };
    result: SessionOutputChunk;
  };
  resize_session: {
    args: { id: string; rows: number; cols: number };
    result: undefined;
  };
  dump_session_terminal: { args: { report: string }; result: string };
  kill_session: { args: { id: string }; result: undefined };
  close_session: { args: { id: string }; result: undefined };
  notify_icon: { args: undefined; result: string | null };
  send_notification: {
    args: {
      title: string;
      body: string;
      icon: string | null;
      /** An id from an earlier `send_notification`, to rewrite that banner. */
      replaceKey: string | null;
    };
    /** The banner's id where the platform can replace it, else `null`. */
    result: string | null;
  };
  /** The macOS Dock tile's red badge label (`null` clears it); other platforms
   * ignore it. Set by `lib/notifications.ts` when a notification goes out,
   * and cleared when the window regains focus. */
  set_dock_badge: { args: { label: string | null }; result: undefined };

  home_dir: { args: undefined; result: string | null };
  /** Which close affordance the platform provides — `"none"` (real
   * decorations), `"macos"` (overlay title bar, real traffic lights) or
   * `"close-only"` (undecorated, `WindowControls` draws it). Decided in Rust
   * because the platform is a compile-time fact there; see
   * `lib.rs::window_chrome_kind`. */
  window_chrome: {
    args: undefined;
    result: "none" | "macos" | "close-only";
  };
  memory_usage: { args: undefined; result: number | null };
  /** RSS of one session's own process tree, in bytes (`null` when it isn't
   * running). Used by the hover card's per-session readout. */
  session_memory_usage: { args: { id: string }; result: number | null };
  /** Compile-time platform facts: whether the macOS CLI link row applies and
   * the co-author trailer string. */
  platform_defaults: { args: undefined; result: PlatformDefaults };
  copy_diagnostics: { args: undefined; result: string };
  save_pasted_image: { args: { bytes: number[] }; result: string };
  save_text_attachment: { args: { text: string }; result: string };
  // No `apiKey` argument: the key is a credential the webview never holds —
  // each command reads it from the config dir on the Rust side.
  linear_search: {
    args: { query: string; limit?: number };
    result: LinearIssueSummary[];
  };
  linear_recent: {
    args: { limit?: number };
    result: LinearIssueSummary[];
  };
  linear_issue: { args: { id: string }; result: LinearIssue };
  // GitHub issues, via `gh` in the project's repo. No credential of corral's:
  // `gh` owns auth, and the Rust side asks `corral_core::github` first so a
  // not-ready answer explains itself instead of returning an empty list.
  github_issue_list: {
    args: { project: string; query: string; limit?: number };
    result: GithubIssueSummary[];
  };
  github_issue_get: {
    args: { project: string; number: number };
    result: GithubIssue;
  };
  /** A remote image referenced from markdown, fetched by the backend (GitHub
   * attachments via `gh api`, other hosts via a plain GET) so the webview can
   * show it from a `data:` URL. */
  fetch_markdown_image: {
    args: { url: string; project?: string | null };
    result: { mime: string; data: string };
  };
  /** The one way a new key reaches the backend. It's a separate argument
   * rather than part of `save_settings`, since `Settings.linear_api_key` is
   * `#[serde(skip)]` and never travels with the settings blob. */
  linear_set_api_key: { args: { key: string }; result: undefined };
  linear_clear_api_key: { args: undefined; result: undefined };
  /** Where the key is stored ("owner-only file in corral's config directory"). */
  linear_key_storage: { args: undefined; result: string };
  /** macOS only, best-effort: whether a pre-upgrade build left the key in the
   * login Keychain, which this build can't read. Drives the "re-enter it"
   * hint in Settings. */
  linear_key_in_system_keychain: { args: undefined; result: boolean };
  /** Whether `/usr/local/bin/corral` points at this app's bundled CLI (or
   * what is in its place). Read-only; `supported` is true on macOS and
   * false on other platforms. */
  cli_link_status: { args: undefined; result: CliLinkStatus };
  /** Create or refresh `/usr/local/bin/corral` -> the bundled CLI when
   * `/usr/local/bin` is writable. A foreign regular file is never replaced;
   * the outcome says so. */
  install_cli_link: { args: undefined; result: InstallCliLinkOutcome };
  open_in_zed: {
    args: { path: string; editorCommand: string };
    result: undefined;
  };
  open_terminal: {
    args: { path: string; terminalCommand: string };
    result: undefined;
  };
  list_projects: { args: undefined; result: string[] };
  project_icon: { args: { project: string }; result: string | null };
  add_project: { args: { path: string }; result: string };
  create_project: { args: { parent: string; name: string }; result: string };
  remove_project: { args: { project: string }; result: undefined };
}

type Args<K extends keyof CommandMap> = CommandMap[K]["args"];

/** Typed wrapper over Tauri's `invoke` — the command name and argument shape
 * are checked against `CommandMap`, so a typo'd command or a mismatched arg
 * only shows up as a compiler error instead of a runtime "not found". */
export function invoke<K extends keyof CommandMap>(
  cmd: K,
  ...args: Args<K> extends undefined ? [] : [Args<K>]
): Promise<CommandMap[K]["result"]> {
  return rawInvoke<CommandMap[K]["result"]>(
    cmd,
    args[0] as Record<string, unknown> | undefined,
  );
}
