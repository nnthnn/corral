export interface GitStatus {
  branch: string;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  untracked: number;
  added: number;
  removed: number;
  conflicts: number;
  commits_ahead_of_base: number;
  merged_into_base: boolean;
  conflicts_with_base: boolean;
  has_remote: boolean;
  last_commit_message: string;
  last_commit_time: number;
  base_added: number;
  base_removed: number;
}

export interface Worktree {
  project: string;
  feature: string;
  /** Current rename slug — starts as `feature` and becomes the kebab slug
   * on rename. Drives the branch name and a slug symlink alias; distinct
   * from the human-readable `title`. */
  slug: string;
  branch: string;
  path: string;
  status: GitStatus | null;
  /** Why `status` is `null` — the `git status` error, for a leftover
   * directory whose worktree registration is gone (the sidebar's "broken"
   * row). Optional because fixtures and non-list constructors don't set it;
   * `isUnregistered()` in `utils.ts` is the predicate (a null status with no
   * reason is an under-specified fixture, not a broken worktree). */
  status_error?: string | null;
  has_resumable_session: boolean;
  note: string;
  /** Human-readable name set via rename, e.g. "Fix Login Timeout". Empty
   * or absent means unset — display code should fall back to
   * `slug`. Optional (rather than required like the other fields)
   * so existing test fixtures that don't care about it don't all need
   * updating; real worktrees from the backend always include it. */
  title?: string;
  /** This worktree's GitHub PR state, if the backend's 5-minute poll has
   * fetched it (`pr_poll.rs`) — `undefined`/`null` means "not known yet,"
   * not "no PR exists." `deriveLifecycleState` in `utils.ts` falls back to
   * local git state in either case. */
  pr_state?: PrInfo | null;
  /** Coarse CI status for the open PR above, from the same background poll —
   * `undefined`/`null` means "no PR or not fetched yet". A summary with
   * `total === 0` means "PR open, no checks configured". Drives the
   * sidebar's CI indicator for rows other than the selected one; the
   * selected worktree's live `checksByWtId` takes precedence when present. */
  pr_checks?: ChecksSummary | null;
  /** Whether this worktree's project has a `setup_command` configured.
   * Optional so test fixtures needn't set it; the Setup tab treats a
   * missing/`false` value as "nothing configured to re-run". */
  has_setup_command?: boolean;
}

/** Aggregate CI status for a PR's check runs — see `ChecksSummary` in
 * `corral-core/src/checks.rs`. */
export interface ChecksSummary {
  total: number;
  pending: number;
  /** Terminal non-pass runs — failed plus cancelled. */
  failed: number;
}

export type SyncState = "uncommitted" | "committed" | "pushed";

/** Where a file's uncommitted changes sit relative to the index — see
 * `IndexState` in `corral-core/src/git.rs`. */
export type IndexState = "clean" | "staged" | "unstaged" | "mixed";

export interface ChangedFile {
  path: string;
  status: string;
  /** The file's path before the rename/copy, if `status` is "renamed" or
   * "copied". `null` otherwise. */
  old_path: string | null;
  staged: boolean;
  index_state: IndexState;
  sync_state: SyncState;
  /** True if the file has uncommitted working-tree changes (staged,
   * unstaged, or untracked). Orthogonal to `sync_state`: a file that's
   * already committed/pushed but edited again keeps its `sync_state` and
   * reports `dirty`, so the Changes pane can list it under Uncommitted while
   * still saying its committed part is committed/pushed. */
  dirty: boolean;
  added: number;
  removed: number;
}

export interface BranchChanges {
  base: string | null;
  files: ChangedFile[];
}

/** One file in a self-review's scope (`review_scope`) — a narrower
 * `ChangedFile`: the review prompt needs a path, a status and a size, not
 * sync state. */
export interface ReviewFile {
  path: string;
  status: string;
  added: number;
  removed: number;
}

/** What a self-review of a worktree covers. `base: null` means there's no
 * branch-with-base diff; `merge_base` is the fork point SHA that actually
 * names the diff (see `corral_core::review::ReviewScope::merge_base`), and
 * `head` is the checked-out branch (`null` when detached). `on_base` says the
 * worktree is *sitting on* its base branch — why `base: null` isn't the same
 * as "no base exists" (see `corral_core::review::ReviewScope::on_base`). */
export interface ReviewScope {
  base: string | null;
  merge_base: string | null;
  head: string | null;
  on_base: boolean;
  files: ReviewFile[];
}

/** One code-review finding an agent published with `corral review` — rendered
 * inline in the Diff view at `path:line`. */
export interface ReviewFinding {
  path: string;
  /** 1-based new-side line; `0` means the file as a whole. */
  line: number;
  /** `blocking` / `should-fix` / `question`; unknown values render plain. */
  severity: string;
  title: string;
  body: string;
}

/** A file entry's relationship to git's index — drives the Files tree's
 * coloring. `not_a_repo` covers a folder outside any repository (or git
 * couldn't be asked). */
export type GitState = "tracked" | "untracked" | "ignored" | "not_a_repo";

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  /** A symlink. `is_dir` is false for a symlinked directory (the backend
   * doesn't follow links), so this is what draws it as a link and keeps the
   * tree from expanding into a link loop. */
  is_symlink: boolean;
  git_state: GitState;
}

export type FileContent =
  | { kind: "text"; text: string }
  /** A raster image the preview renders directly — `data` is base64 file
   * bytes, wrapped in a `data:<mime>;base64,` URL by `imageDataUrl`. SVG
   * arrives as `text` instead (see `isSvgPath`). */
  | { kind: "image"; mime: string; data: string }
  | { kind: "binary" }
  | { kind: "too_large"; size: number };

export type MergeResult =
  | { outcome: "merged"; pushed: boolean }
  | { outcome: "conflict" }
  | { outcome: "dirty" }
  | { outcome: "no_base_branch" }
  | { outcome: "base_diverged"; base: string }
  | { outcome: "merged_push_failed"; error: string }
  | { outcome: "not_on_base_branch"; current: string; base: string };

export type RebaseResult =
  | { outcome: "rebased" }
  | { outcome: "conflict" }
  | { outcome: "dirty" }
  | { outcome: "no_base_branch" };

export type PrState = "open" | "merged" | "closed";

/** `gh`'s usability — `corral_core::github::GhState`, serialised as
 * `snake_case`. */
export type GhState =
  | "ready"
  | "missing"
  | "unauthenticated"
  | "no_remote"
  | "broken";

/** `corral_core::github::GithubCapability` — what one probe of `gh` (and,
 * when a project was named, that repo's remotes) found. Every GitHub surface
 * derives its explanation from this, so Settings, the PR pane and "Prepare a
 * PR" can't disagree about whether GitHub is available (DEV-69). */
export interface GithubCapability {
  state: GhState;
  /** Where `gh` resolved to, when it did. */
  path: string | null;
  /** `gh --version`'s number, when it answered. */
  version: string | null;
  /** The fix — or, for `no_remote`, why there's nothing to fix. */
  detail: string;
  /** The signed-in account, when exactly one is logged in. */
  account: string | null;
}

export interface PrInfo {
  number: number;
  url: string;
  state: PrState;
  is_draft: boolean;
  /** The PR's current head commit (`headRefOid`), or `null` when `gh` didn't
   * report one. A push moves it without changing the number.
   * Informational: it is **not** part of the details cache key (DEV-84) — a
   * message-only amend or no-op rebase moves it while GitHub keeps the approval
   * — so nothing decides freshness from it. */
  version: string | null;
  /** GitHub's review decision for `version`: `APPROVED`, `CHANGES_REQUESTED`,
   * `REVIEW_REQUIRED`, or `""` when no review is required.
   *
   * Part of the **status**, not the details: a push can change it without
   * changing the number or state, and a status-only sync must carry the fresh
   * verdict or a dismissed approval would keep gating Merge. Every surface reads
   * the verdict from here (DEV-84). */
  review_decision: string;
}

/** Everything one `gh pr view` said about a worktree's PR — the status the
 * app gates its UI on, and the details it renders. The backend reads both in
 * one request (`corral_core::pr::read_pr`), so the two halves always describe
 * the same PR; there is no shape here that could pair one PR's status with
 * another's (or no) details. */
export interface PrRead {
  info: PrInfo;
  details: PrDetails;
}

export type CheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel";

export interface CheckRun {
  name: string;
  workflow: string;
  bucket: CheckBucket;
  url: string;
}

/** One file/line location a review comment points at. */
export interface PrCommentLocation {
  path: string;
  line: number | null;
  base_side?: boolean;
  outdated?: boolean;
}

export interface PrComment {
  /** Stable list key: the issue comment's URL, `review:<id>` for a review
   * (`gh` exposes no per-review URL), or the review thread comment's node id. */
  id: string;
  author: string;
  body: string;
  created_at: string;
  /** Link to the comment on GitHub. Empty for reviews. */
  url: string;
  /** Empty for an ordinary issue comment; otherwise GitHub's review state
   * (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`) — reviews
   * with a body appear in the same timeline on github.com. */
  review_state: string;
  location?: PrCommentLocation;
}

/** One inline review thread — github.com's collapsible conversation box:
 * the file/line it points at, the root comment and every reply, and whether
 * a reviewer resolved it. Inline review comments live here, not inside a
 * review's card: a Bugbot-style review makes one thread per finding, and the
 * replies to each belong with that finding, not folded into the review body. */
export interface PrReviewThread {
  id: string;
  resolved: boolean;
  path: string;
  line: number | null;
  original_line?: number | null;
  outdated?: boolean;
  base_side?: boolean;
  resolved_by?: string | null;
  /** Root comment first, then replies oldest first. */
  comments: PrComment[];
}

export interface PrReview {
  /** `review:<node id>`, the same id as the review's card in
   * `PrDetails.comments` when it has one. Optional: fixtures and records from
   * before it existed don't carry it. */
  id?: string;
  author: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, or `DISMISSED`. */
  state: string;
  submitted_at: string;
}

export interface PrDetails {
  /** The PR these details describe. Carried on the details themselves so a
   * consumer can tell whether they still belong to the PR that's open — a
   * branch can close a PR and open a new one under a new number. */
  number: number;
  /** The head commit these details describe, from the same `gh pr view` that
   * produced them — or `null` when `gh` didn't report one. Compared with
   * `PrInfo.version` by `detailsAreCurrent` (DEV-84). */
  head_sha: string | null;
  title: string;
  body: string;
  /** GitHub login of the PR's author. */
  author: string;
  /** The verdict from the same `gh pr view` a details read made. Survives on a
   * retained details answer, but is **not** where surfaces read the current
   * verdict — `PrInfo.review_decision` is, because it also rides a status-only
   * sync (DEV-84). */
  review_decision: string;
  comments: PrComment[];
  /** Every submitted review, oldest first — the Approvals panel folds them
   * down to each reviewer's latest state. Separate from `comments` because a
   * review may have no body. */
  reviews: PrReview[];
  /** When the PR was opened (ISO 8601 UTC). Optional on this side because a
   * status-only placeholder (`statusOnlyRead`) and older stored records have
   * none; the backend always sends it, possibly empty. */
  created_at?: string;
  /** The PR's commits, oldest first, for the timeline. Optional for the same
   * reason as `created_at`. */
  commits?: PrCommit[];
  /** When the PR was merged (ISO 8601 UTC); empty for an open or closed PR,
   * or when `gh` didn't say. Optional for the same reason as `created_at`. */
  merged_at?: string;
  /** GitHub login of whoever merged it, or `null`/absent when `gh` reported
   * no actor (auto-merge, deleted account, unmerged PR). */
  merged_by?: string | null;
  /** The commit the PR was merged into (`mergeCommit.oid`), empty for an
   * unmerged PR. */
  merge_commit?: string;
  /** Branch the PR targets (`baseRefName`), empty when `gh` didn't say. */
  base_ref?: string;
  /** Inline review threads, oldest first. Optional because a status-only
   * placeholder and records stored before threads were read on their own
   * have none. */
  review_threads?: PrReviewThread[];
  /** Why the review-thread read failed, when it did — so an empty
   * `review_threads` reads as "couldn't load" rather than "no inline
   * comments". Absent on a successful read. */
  review_threads_error?: string;
  /** True when the thread list stopped at the page cap and may be missing
   * later threads. */
  review_threads_capped?: boolean;
}

/** One commit on a PR (`gh pr view --json commits`). */
export interface PrCommit {
  oid: string;
  /** The commit message's first line. */
  headline: string;
  committed_at: string;
  /** First author's GitHub login, else git name; may be empty. */
  author: string;
}

/** How `gh pr merge` merges the PR (the Merge button's pick, remembered in
 * `Settings.pr_merge_method`). */
export type MergeMethodName = "merge" | "squash" | "rebase";

export type MergePrResult =
  | { outcome: "merged" }
  | { outcome: "rejected"; reason: string };

export type SoundChoice = "chime" | "whistle" | "holler" | "moo";

export interface Settings {
  notifications_enabled: boolean;
  terminal_font_size: number;
  /** Diff viewer font size in pixels. Independently zoomable from the
   * terminal via Ctrl/Cmd +/-/0 while the diff tab is active. */
  diff_font_size: number;
  collapsed_groups: string[];
  /** User-customized sidebar project order (drag-to-reorder). Projects not
   * listed here fall back to alphabetical, appended after the ones listed. */
  project_order: string[];
  /** Worktrees pinned to the top of the sidebar, by `project/feature` id, in
   * pin order. May hold ids of worktrees that are gone: see
   * `pinnedWorktrees`. */
  pinned_worktrees: string[];
  sidebar_collapsed: boolean;
  changes_collapsed: boolean;
  /** The Changes list as a folder tree (true) or a flat list of paths. */
  changes_tree: boolean;
  /** Whether the diff viewer shows base and worktree side by side. */
  diff_split: boolean;
  sidebar_width: number;
  changes_width: number;
  extra_instructions: string;
  skip_permissions: boolean;
  co_author_trailer: boolean;
  sound_enabled: boolean;
  /** Which synthesized sound to play — see `SOUND_CHOICES` in
   * `lib/notifications.ts`. */
  sound_choice: SoundChoice;
  terminal_font_family: string;
  scrollback_kb: number;
  delete_branch_default: boolean;
  caffeinate_enabled: boolean;
  worktrees_root: string;
  /** The editor the header's "Open with" split button opens by default,
   * recalled from the last menu pick. Empty = never picked; the catalog's
   * first editor (Zed) is the fallback. */
  open_with_editor: string;
  /** The terminal half's last pick, same shape as `open_with_editor`. */
  open_with_terminal: string;
  /** Which group the button's main half opens: that of the last menu pick.
   * Empty = none yet, which opens the editor. */
  open_with_kind: "" | "editor" | "terminal";
  /** The merge method the "Merge PR" split button's main half uses, recalled
   * from the last pick in its menu. Empty (or unrecognized) means `"merge"`. */
  pr_merge_method: MergeMethodName | "";
  idle_timeout_enabled: boolean;
  idle_timeout_minutes: number;
  /** Path or command name used to spawn agent sessions. Empty = default
   * (`claude`, resolved via PATH). */
  claude_executable_path: string;
  /** Which agent harness new sessions launch. */
  harness: "claude" | "opencode" | "opencode2" | "pi";
  /** Path or command name used to spawn OpenCode v1 (legacy) sessions when
   * `harness === "opencode"`. Empty = default (`opencode`, resolved via
   * PATH) — but the current `opencode` is v2, so legacy users usually set
   * this explicitly. */
  opencode_executable_path: string;
  /** Path or command name used to spawn the OpenCode v2 agent server when
   * `harness === "opencode2"`. Empty = default (`opencode`, resolved via
   * PATH); the old `opencode2` alias is no longer shipped. */
  opencode2_executable_path: string;
  /** Path or command name used to spawn Pi sessions when `harness === "pi"`.
   * Empty = default (`pi`, resolved via PATH). */
  pi_executable_path: string;
  /** Attach corral's embedded browser host to OpenCode v2 sessions, which is
   * what enables OpenCode's `browser.*` tools. On by default. */
  browser_enabled: boolean;
  /** Show a red badge on the macOS Dock icon when a notification is sent. */
  dock_badge_enabled: boolean;
  /** Always empty in the webview: the backend never sends the key itself
   * (it lives in its own owner-only file and is read only by the Linear
   * commands). `#[serde(skip)]` on the Rust side means it doesn't travel with
   * this blob in *either* direction — a new key is set with
   * `linear_set_api_key` and removed with `linear_clear_api_key`, so nothing
   * here is ever blank-as-a-signal. */
  linear_api_key: string;
  /** Whether a Linear API key is stored — what the ticket picker gates on. */
  linear_api_key_set: boolean;
}

/** One row in the ticket picker from GitHub (`corral_core::issue::GhIssueSummary`). */
export interface GithubIssueSummary {
  number: number;
  title: string;
  /** `gh`'s upper-case vocabulary: `OPEN` / `CLOSED`. */
  state: string;
  url: string;
  labels: string[];
}

/** A full GitHub issue (`corral_core::issue::GhIssue`), body included. */
export interface GithubIssue {
  number: number;
  title: string;
  body: string | null;
  url: string;
  state: string;
  labels: string[];
  author: string | null;
}

/** A named thing Linear gives a color (`WorkflowState`, `Project`). Nesting the
 * name with its color means a row can't pair one field's name with another's
 * color. `color` is a hex string, or null when Linear omitted it. */
export interface LinearNamedColor {
  name: string;
  color: string | null;
  /** The workflow category (`completed`, `started`, …) when Linear sent one.
   * Only a workflow state has it; projects omit it. The picker filters
   * finished tickets out in the backend, so nothing here re-checks it. */
  kind?: string | null;
}

/** One row in the Linear ticket picker. */
export interface LinearIssueSummary {
  id: string;
  identifier: string;
  title: string;
  url: string;
  /** Workflow state (e.g. "In Progress"), when Linear returned one. */
  state: LinearNamedColor | null;
  team: string | null;
  /** The issue's project; null for issues that aren't in a project. */
  project: LinearNamedColor | null;
}

/** A full Linear ticket, including the description attached to the agent. */
export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  state: LinearNamedColor | null;
  team: string | null;
  project: LinearNamedColor | null;
  assignee: string | null;
  priority: string | null;
  labels: string[];
}

export interface ProjectSettings {
  copy_globs: string[];
  setup_command: string;
  /** Whether `setup_command` starts automatically when a worktree is created
   * — the Setup tab can still run it on demand with Re-run. */
  auto_setup: boolean;
  run_command: string;
  project_prompt: string;
  /** Per-project environment variables injected into every agent session,
   * one `KEY=VALUE` per entry. */
  env: string[];
  /** Project-specific review checklist appended to the code-review
   * instructions when Corral asks an agent to review a branch. Empty means
   * the shared review brief alone. */
  review_instructions: string;
}

export interface ProvisionState {
  /** The retained window of the PTY stream, in read order. A `Uint8Array`
   * rather than a `number[]` so an append is a bulk copy instead of a
   * per-byte widening — see `lib/output-buffer.ts`. */
  output: Uint8Array;
  /** Bytes trimmed from the front of `output` once it hit its cap — see
   * `lib/output-buffer.ts`. Absent on backend snapshots (nothing was trimmed
   * there), which reads as 0. */
  dropped?: number;
  running: boolean;
  exit_code: number | null;
  /** Whether the process had written anything when this snapshot was taken.
   * Only backend snapshots carry it (live events append, so their output is
   * non-empty by construction); see `decodeSnapshot` in
   * `lib/output-buffer.ts`. */
  has_output?: boolean;
}

export interface RunState {
  /** See `ProvisionState.output`. */
  output: Uint8Array;
  /** See `ProvisionState.dropped`. */
  dropped?: number;
  running: boolean;
  exit_code: number | null;
  /** See `ProvisionState.has_output`. */
  has_output?: boolean;
}

/** One clickable Run-tab target: a public `justfile` recipe or a
 * `package.json` script, listed by `list_run_targets`. */
export interface RunTarget {
  /** Chip text (`build`). */
  label: string;
  /** What ▶ actually runs (`just build`, `pnpm run build`). */
  command: string;
  /** Recipe doc comment, or the package script's body. Button tooltip. */
  doc: string | null;
  /** Parameters with no default — clicking this target prefills the command
   * instead of running it. Empty for package scripts. */
  required_params: string[];
}

/** The Run tab's target row: which source it came from (the row's prefix
 * label: `just`, `pnpm`, `yarn`, `npm`, `bun`) plus the targets themselves. */
export interface RunTargets {
  source: string | null;
  targets: RunTarget[];
}

/** Compile-time platform facts from Rust (see
 * `commands::system::platform_defaults`). */
export interface PlatformDefaults {
  /** Whether this platform has the macOS `/usr/local/bin/corral` link
   * action (Settings' CLI row). Compile-time fact from Rust, like
   * `window_chrome`; false on Linux/Windows. */
  cli_link_supported: boolean;
  /** The `Co-Authored-By` trailer agent commits carry when the co-author
   * trailer setting is on (`corral_core::onboarding::CO_AUTHOR_TRAILER`). */
  co_author_trailer: string;
  /** Whether the agent terminal pulls PTY output with `read_session_output`
   * instead of receiving `session-output` events: true on macOS, where
   * WKWebView drops per-event `evaluateJavaScript` calls while the main
   * thread is busy. Compile-time fact from Rust. */
  session_output_pull: boolean;
  /** Whether this is macOS: ⌘ is the copy/paste modifier (the agent terminal
   * treats ⌘V as paste, with the clipboard-image fallback) and shortcuts are
   * rendered with ⌘/⇧. Compile-time fact from Rust — never guessed from a UA. */
  is_macos: boolean;
}

/** State of the macOS `/usr/local/bin/corral` symlink, from
 * `cli_link_status`. */
export type CliLinkState = "missing" | "linked" | "stale" | "foreign";

export interface CliLinkStatus {
  /** macOS only: false on platforms where the `.deb`/`.rpm` already put
   * `/usr/bin/corral` on PATH. */
  supported: boolean;
  /** The bundled CLI this install would link; `null` for an unbundled build
   * with no sibling `corral` (a bare `cargo build -p corral-app`). */
  target: string | null;
  /** `/usr/local/bin/corral`. */
  link: string;
  state: CliLinkState;
  /** What the link currently points at, when it is a symlink (even a stale
   * one). */
  current_target: string | null;
  /** Copyable `sudo rm …` for a `foreign` entry (`-r` for a directory),
   * built and quoted by the backend; `null` otherwise. */
  foreign_rm_command: string | null;
  /** Whether `/usr/local/bin` is writable by this process, so "Install CLI"
   * can create the link without `sudo`. */
  can_install: boolean;
  /** The copyable `sudo ln -sf …` command for the no-write-access case; `null`
   * when unsupported or there is no bundled CLI to link. */
  sudo_command: string | null;
}

export interface InstallCliLinkOutcome {
  linked: boolean;
  /** Why not, when the click couldn't create the link (e.g. a regular file is
   * in the way, or `/usr/local/bin` is root-owned). */
  message: string | null;
  status: CliLinkStatus;
}
