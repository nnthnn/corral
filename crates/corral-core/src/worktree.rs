//! Worktree lifecycle: list, create, rename, and remove.
//!
//! `feature` is the physical directory name under
//! `<worktrees_root>/<project>/<feature>` — assigned once at [`create`] and
//! never changed afterward, since it's the stable identity that session keys,
//! PTY `cwd`s, and `config::worktree_path` all key off. [`rename`] only ever
//! renames the git branch and swaps a cosmetic `slug` symlink
//! (`<worktrees_root>/<project>/<slug>` -> the physical dir), so a
//! running session's cwd is never invalidated by a rename.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use globset::{Glob, GlobSet, GlobSetBuilder};
use serde::{Deserialize, Serialize};

use crate::agent_session;
use crate::checks;
use crate::config;
use crate::error::{Error, Result};
use crate::git::{self, GitStatus};
use crate::log_err::LogErr;
use crate::names;
use crate::pr;

/// A single git worktree managed by corral.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Worktree {
    pub project: String,
    pub feature: String,
    /// The current rename slug — starts as the physical `feature` name and
    /// becomes `slugify(new_name)` on [`rename`]. Tracked via a slug symlink
    /// (`<project>/<slug>` -> the physical dir), so it's never
    /// persisted directly; it's reconstructed from that symlink on each
    /// [`list`]. Distinct from `title` (the human-readable name).
    pub slug: String,
    pub branch: String,
    pub path: PathBuf,
    /// `None` if the directory isn't a readable git worktree.
    pub status: Option<GitStatus>,
    /// Why `status` is `None` — the `git status` failure's message, for an
    /// unregistered leftover directory. `None` whenever `status` is `Some`,
    /// and for a path where `status` was simply never asked for. The UI shows
    /// this in place of a worktree's briefing (`FeatureStatusIcon`'s
    /// "broken"): the row exists only because a directory is on disk, so
    /// "no agent yet" would invite starting one in a folder that can't host a
    /// branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_error: Option<String>,
    /// Whether a prior Claude Code session id is on file for this worktree,
    /// so starting an agent here would `--resume` rather than start fresh.
    pub has_resumable_session: bool,
    /// Free-text note the user saved for this worktree (e.g. "blocked on
    /// review"), shown as a sidebar subtitle. Empty string if none is set.
    pub note: String,
    /// Human-readable title (e.g. "Fix Login Timeout"), set via [`rename`].
    /// Empty string if never set — the UI falls back to `slug` in that
    /// case. Unlike `slug`, this is pure display metadata: it never
    /// touches the branch name or filesystem.
    pub title: String,
    /// This worktree's GitHub PR state, if known — populated by the
    /// `corral-app` command layer from `pr_poll.rs`'s background cache
    /// (see `commands/worktrees.rs::list_worktrees`), never by
    /// `corral-core` itself (a live `gh` call per worktree is too slow to
    /// do inline on every `list()`). Always `None` from `worktree::list()`,
    /// `create()`, and `rename()` directly.
    #[serde(default)]
    pub pr_state: Option<pr::PrInfo>,
    /// Coarse CI status for the open PR above, when polled — same sourcing
    /// caveat as `pr_state`. `None` means "no PR, or checks not fetched yet";
    /// `Some` with `total == 0` means "PR open, no checks configured".
    #[serde(default)]
    pub pr_checks: Option<checks::ChecksSummary>,
    /// Whether this worktree's project has a non-empty `setup_command`
    /// configured. The Setup tab is always present, so this lets it show a
    /// "no setup command configured" hint instead of offering a Re-run that
    /// would just error. Computed for free from the already-loaded project
    /// registry (see `filter_to_registered_projects`).
    #[serde(default)]
    pub has_setup_command: bool,
}

impl Worktree {
    /// The worktree whose directory contains `path`, as [`list`] would report
    /// it — current `slug`, branch, title and all.
    ///
    /// [`config::resolve_worktree_from_path`] can only recover the physical
    /// `(project, feature)` pair from a path, and a renamed worktree keeps its
    /// *original* directory name — so that pair alone is a stale way to name
    /// it (the same `(project, feature)` still points at the right row here,
    /// because `feature` is what the stores are keyed by).
    pub fn from_path(path: &Path) -> Result<Worktree> {
        let root = config::worktrees_root()?;
        Self::from_path_under(&root, path)
    }

    /// [`from_path`] with an explicit worktrees root, so it's testable
    /// without touching `$HOME`.
    fn from_path_under(worktrees_root: &Path, path: &Path) -> Result<Worktree> {
        let (project, feature) = config::resolve_worktree_from_path_under(worktrees_root, path)?;
        list_under(worktrees_root)?
            .into_iter()
            .find(|w| w.project == project && w.feature == feature)
            .ok_or_else(|| Error::WorktreeNotFound(format!("{project}/{feature}")))
    }
}

/// `git::status`, logging (rather than propagating) a failure — used wherever
/// a missing/unreadable status shouldn't block returning the rest of a
/// [`Worktree`] — plus the failure's message, which is what the [`Worktree`]
/// reports as its `status_error`. `(Some(status), None)` on success;
/// `(None, Some(reason))` on failure.
fn best_effort_status_or_reason(path: &Path, context: &str) -> (Option<GitStatus>, Option<String>) {
    match git::status(path) {
        Ok(status) => (Some(status), None),
        Err(e) => {
            tracing::warn!("{context}: git status failed for {path:?}: {e}");
            (None, Some(e.to_string()))
        }
    }
}

/// Whether git lists a registration for `path` under `worktree list
/// --porcelain`'s `prunable` marker — a record whose git metadata is
/// incomplete enough that git itself won't remove or use it.
fn is_prunable_record(repo: &Path, path: &Path) -> bool {
    let Ok(out) = git::git(repo, &["worktree", "list", "--porcelain"]) else {
        return false;
    };
    let path_canon = std::fs::canonicalize(path).ok();
    worktree_records(&out)
        .iter()
        .any(|record| record.prunable && path_canon.as_deref() == Some(Path::new(&record.worktree)))
}

/// Whether `repo` has a remote named `origin` configured.
fn has_origin_remote(repo: &Path) -> bool {
    git::git(repo, &["remote", "get-url", "origin"]).is_ok()
}

/// Whether the remote `origin` has `branch`. Three answers, because "can't
/// tell" must not be read as "no":
///
/// - `Some(true)` — the remote lists it.
/// - `Some(false)` — there is no `origin`, or it answered and doesn't list it.
/// - `None` — an `origin` exists but didn't answer (offline, auth, a dead
///   path), so the caller must keep the branch rather than guess.
///
/// `ls-remote`, not the local `refs/remotes/origin/<branch>`: a tracking ref
/// only says "this clone fetched it once", so a branch pushed from another
/// machine (never fetched here) would read as unpushed.
fn remote_has_branch(repo: &Path, branch: &str) -> Option<bool> {
    if !has_origin_remote(repo) {
        return Some(false);
    }
    match git::git(repo, &["ls-remote", "--heads", "origin", branch]) {
        Ok(out) => Some(!out.trim().is_empty()),
        Err(e) => {
            tracing::debug!("remove: couldn't ask the remote about {branch}: {e}");
            None
        }
    }
}

/// A worktree found on disk, before its (potentially slow) git status has
/// been fetched.
struct FoundWorktree {
    project: String,
    feature: String,
    path: PathBuf,
    slug: String,
    created: std::time::SystemTime,
}

/// The worktree directory's birth time, so worktrees can be listed in
/// creation order — falls back to the Unix epoch (sorting last-ish, but
/// stably) if the filesystem doesn't report one.
fn created_time(path: &Path) -> std::time::SystemTime {
    std::fs::metadata(path)
        .and_then(|m| m.created())
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH)
}

/// List every worktree under `<worktrees_root>/<project>/<feature>`,
/// filtered to only those whose project is currently registered.
pub fn list() -> Result<Vec<Worktree>> {
    let registered = crate::project_settings::all()?;
    Ok(filter_to_registered_projects(
        list_under(&config::worktrees_root()?)?,
        &registered,
    ))
}

/// The physical feature names (directory names) directly under `project`'s
/// worktree dir — a cheap "which names are taken" query for `names::generate`
/// that avoids [`list`]'s per-worktree git status spawns. Slug symlinks are
/// included too: they're not worktrees, but they still occupy a directory
/// name under `<project>/`, so a generated name matching one would make
/// [`create`] fail with `WorktreeExists` (its `path.exists()` follows the
/// symlink).
pub(crate) fn list_feature_names(project: &str) -> Result<std::collections::HashSet<String>> {
    list_feature_names_under(&config::worktrees_root()?, project)
}

/// [`list_feature_names`] with an explicit worktrees root, so it's testable
/// without touching `$HOME`.
fn list_feature_names_under(
    root: &Path,
    project: &str,
) -> Result<std::collections::HashSet<String>> {
    let project_root = root.join(project);
    let mut names = std::collections::HashSet::new();
    let Ok(entries) = std::fs::read_dir(&project_root) else {
        return Ok(names);
    };
    for entry in entries.flatten() {
        if entry
            .file_type()
            .map(|t| t.is_dir() || t.is_symlink())
            .unwrap_or(false)
        {
            names.insert(entry.file_name().to_string_lossy().into_owned());
        }
    }
    Ok(names)
}

/// Drop any worktree whose project isn't currently registered — e.g. one
/// left behind on disk after `project_settings::unregister` (via
/// `remove_project`), which deliberately never touches worktree
/// directories. Pure and independently testable, unlike `list()` itself
/// (which touches the real registry store).
fn filter_to_registered_projects(
    worktrees: Vec<Worktree>,
    registered: &crate::project_settings::Store,
) -> Vec<Worktree> {
    worktrees
        .into_iter()
        .filter(|w| registered.contains_key(&w.project))
        .map(|mut w| {
            w.has_setup_command = registered
                .get(&w.project)
                .is_some_and(|s| !s.setup_command.trim().is_empty());
            w
        })
        .collect()
}

/// [`list`] with an explicit worktrees root, so it's testable without
/// touching `$HOME`.
fn list_under(root: &Path) -> Result<Vec<Worktree>> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    // Loaded once rather than per-worktree: avoids re-reading and re-parsing
    // the same session store file on every iteration below.
    let resumable_keys = agent_session::resumable_keys().unwrap_or_else(|e| {
        tracing::warn!(
            "list: failed to read session store, no worktree will show as resumable: {e}"
        );
        Default::default()
    });
    let notes = crate::worktree_notes::all().unwrap_or_else(|e| {
        tracing::warn!(
            "list: failed to read worktree notes store, no worktree will show a note: {e}"
        );
        Default::default()
    });
    let titles = crate::worktree_settings::all_titles().unwrap_or_else(|e| {
        tracing::warn!(
            "list: failed to read worktree settings store, no worktree will show a title: {e}"
        );
        Default::default()
    });

    let mut found = Vec::new();
    for project_entry in std::fs::read_dir(root)? {
        let project_entry = project_entry?;
        if !project_entry.file_type()?.is_dir() {
            continue;
        }
        let project = project_entry.file_name().to_string_lossy().into_owned();
        let project_root = project_entry.path();
        let slugs = slug_symlinks(&project_root)?;

        for feature_entry in std::fs::read_dir(&project_root)? {
            let feature_entry = feature_entry?;
            if !feature_entry.file_type()?.is_dir() {
                continue;
            }
            let path = feature_entry.path();
            let feature = feature_entry.file_name().to_string_lossy().into_owned();
            // `slugs` is keyed by the *canonical* target path (each slug
            // symlink is resolved in [`slug_symlinks`]), so look it up by the
            // canonical feature path too — otherwise a worktrees root that
            // itself traverses a symlink (`~/source` -> external drive) would
            // spell the feature path differently than the resolved symlink
            // target, and every rename slug would silently fall back to the
            // physical `feature` name.
            let slug = std::fs::canonicalize(&path)
                .ok()
                .and_then(|canon| slugs.get(&canon).cloned())
                .unwrap_or_else(|| feature.clone());
            let created = created_time(&path);
            found.push(FoundWorktree {
                project: project.clone(),
                feature,
                path,
                slug,
                created,
            });
        }
    }

    // Projects stay alphabetical (so the sidebar's project sections don't
    // reorder as worktrees come and go); within a project, oldest-created
    // worktree first.
    found.sort_by(|a, b| {
        (a.project.as_str(), a.created, a.feature.as_str()).cmp(&(
            b.project.as_str(),
            b.created,
            b.feature.as_str(),
        ))
    });

    // Each worktree's status is an independent `git` process spawn/wait;
    // fetch them concurrently rather than one at a time — but bounded to a
    // fixed number of worker threads, since one thread per worktree (each of
    // which itself spawns several `git` subprocesses) would thrash for a
    // project with a large number of worktrees.
    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(1, 16);

    // Shared atomic cursor for the workers below. Declared outside the scope
    // so the spawned threads can borrow it (threads may only borrow data that
    // outlives the scope, not locals declared inside it).
    let next = std::sync::atomic::AtomicUsize::new(0);

    let statuses: Vec<(Option<GitStatus>, Option<String>)> = std::thread::scope(|scope| {
        // Work-stealing over the shared cursor: each worker grabs the next
        // unclaimed index until the list is exhausted, then reports its
        // results back by index so the final vector stays in `found` order
        // and exactly `found.len()` long.
        let handles: Vec<_> = (0..worker_count.min(found.len()))
            .map(|_| {
                scope.spawn(|| {
                    let mut results = Vec::new();
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if i >= found.len() {
                            break;
                        }
                        results.push((i, best_effort_status_or_reason(&found[i].path, "list")));
                    }
                    results
                })
            })
            .collect();

        // A panicked worker (which `best_effort_status_or_reason` shouldn't
        // cause) must not silently drop worktrees from the list — its slots
        // stay `None`.
        // (A worker whose job *returned* never reports a `None` status: the
        // inner option is what a failed `git status` looks like.)
        let mut out = vec![(None, None); found.len()];
        for handle in handles {
            for (i, status) in handle.join().unwrap_or_default() {
                out[i] = status;
            }
        }
        out
    });

    let mut out = Vec::with_capacity(found.len());
    for (w, (status, status_error)) in found.into_iter().zip(statuses) {
        let branch = status
            .as_ref()
            .map(|s| s.branch.clone())
            .unwrap_or_else(|| config::branch_name(&w.feature));
        let key = agent_session::key(&w.project, &w.feature);
        let has_resumable_session = resumable_keys.contains(&key);
        let note = notes.get(&key).cloned().unwrap_or_default();
        let title = titles.get(&key).cloned().unwrap_or_default();

        out.push(Worktree {
            project: w.project,
            feature: w.feature,
            slug: w.slug,
            branch,
            path: w.path,
            status,
            status_error,
            has_resumable_session,
            note,
            title,
            pr_state: None,
            pr_checks: None,
            has_setup_command: false,
        });
    }

    Ok(out)
}

/// Map of physical worktree path -> slug, from every symlink directly under
/// `project_root` (each is a rename alias for the worktree it points at).
fn slug_symlinks(project_root: &Path) -> Result<HashMap<PathBuf, String>> {
    let mut map = HashMap::new();
    for entry in std::fs::read_dir(project_root)? {
        let entry = entry?;
        let path = entry.path();
        if path.symlink_metadata()?.file_type().is_symlink()
            && let Ok(target) = std::fs::canonicalize(&path)
        {
            map.insert(target, entry.file_name().to_string_lossy().into_owned());
        }
    }
    Ok(map)
}

/// Whichever symlink under `project_root` currently aliases `target`, if any
/// (there's at most one at a time — [`rename`] replaces it in place).
fn find_slug_symlink(project_root: &Path, target: &Path) -> Result<Option<PathBuf>> {
    if !project_root.exists() {
        return Ok(None);
    }
    // Canonicalize `target` once so it compares equal to each symlink's own
    // canonicalized target even when `target` itself is spelled through a
    // symlinked ancestor (see `list_under`'s slug lookup for the same issue).
    let resolved_target = std::fs::canonicalize(target).ok();
    for entry in std::fs::read_dir(project_root)? {
        let entry = entry?;
        let path = entry.path();
        if path.symlink_metadata()?.file_type().is_symlink() {
            match std::fs::canonicalize(&path) {
                Ok(resolved) if resolved_target.as_deref() == Some(resolved.as_path()) => {
                    return Ok(Some(path));
                }
                Ok(_) => {}
                Err(e) => tracing::debug!(
                    "find_slug_symlink: couldn't resolve symlink {path:?}, leaving it in place: {e}"
                ),
            }
        }
    }
    Ok(None)
}

/// Remove whichever symlink under `project_root` currently aliases `target`,
/// if any (there's at most one at a time — [`rename`] replaces it in place).
fn remove_slug_symlink(project_root: &Path, target: &Path) -> Result<()> {
    if let Some(alias) = find_slug_symlink(project_root, target)? {
        std::fs::remove_file(alias)?;
    }
    Ok(())
}

/// How many times [`remove_dir_settling`] tries, and how long it waits between
/// tries. The total (~2.4s) has to outlast the macOS window server's ~1.5s
/// grip on a deleted directory — a budget shorter than the window would leave
/// exactly the case this exists for still failing.
const DIR_REMOVE_ATTEMPTS: u32 = 12;
const DIR_REMOVE_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(200);

/// `std::fs::remove_dir_all`, retried for a couple of seconds.
///
/// A removal often starts while something else still has a cwd inside the
/// doomed directory — an agent's own shell, a `pnpm dev`/Vite watcher, and on
/// macOS the window server, which keeps a handle on a directory for roughly
/// 1.5s *after* it's deleted. A process holding a directory *outright* just
/// makes it vanish, so those deletes succeed on the first try; the failures
/// are the `ENOTEMPTY`/`EBUSY` ones where a handle was released between
/// `remove_dir_all` reading the directory and unlinking its last child. Those
/// clear on their own within a second or two, and left alone they hard-fail
/// the removal — which puts the row back and leaves a non-git directory
/// behind for the next `list()` to report as unregistered.
///
/// Only the *retryable* errno set is retried; anything else (permissions, a
/// path that's gone) returns at once so a genuinely stuck directory isn't
/// hidden behind seconds of sleeping. Every attempt re-walks the tree, so a
/// partially-deleted directory is finished rather than abandoned.
fn remove_dir_settling(path: &Path) -> std::io::Result<()> {
    let mut attempt = 1;
    loop {
        match std::fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) if retryable_remove_error(&e) && attempt < DIR_REMOVE_ATTEMPTS => {
                tracing::debug!(
                    "remove: deleting {path:?} failed (attempt {attempt}/{DIR_REMOVE_ATTEMPTS}), \
                     something still holds it; retrying: {e}"
                );
                std::thread::sleep(DIR_REMOVE_RETRY_DELAY);
                attempt += 1;
            }
            Err(e) => return Err(e),
        }
    }
}

/// The errno values that mean "something still has this directory open"
/// rather than "you may not delete this". The numbers are not
/// platform-exclusive — `ENOTEMPTY` is 66 on both targets here, while
/// `EBUSY` (16) and macOS's `EMPTY` (93) each mean the same thing on the
/// other one — so this matches by value on every platform rather than
/// `cfg`-ing two sets that would just overlap.
fn retryable_remove_error(e: &std::io::Error) -> bool {
    // 16 = EBUSY, 66 = ENOTEMPTY, 93 = macOS EMPTY. `ErrorKind::DirectoryNotEmpty`
    // is unstable, so this is the stable spelling of the same test.
    matches!(e.raw_os_error(), Some(16 | 66 | 93))
}

/// Builds a matcher from `patterns`, skipping (and logging) any individual
/// pattern that fails to parse rather than failing the whole build — a
/// typo'd glob shouldn't block worktree creation.
fn build_globset(patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        match Glob::new(pattern) {
            Ok(glob) => {
                builder.add(glob);
            }
            Err(e) => tracing::warn!("create: skipping unparsable copy glob {pattern:?}: {e}"),
        }
    }
    builder.build().unwrap_or_else(|e| {
        tracing::warn!("create: failed to build glob matcher, no files will be copied: {e}");
        GlobSetBuilder::new()
            .build()
            .expect("empty GlobSet always builds")
    })
}

/// Copy every file under `repo` matching one of `patterns` into the same
/// relative path under `worktree_path`, creating parent directories as
/// needed. Best-effort, like `link_claude_dir` — a single file failing to
/// copy is logged, not propagated, so it never fails worktree creation.
/// Always skips `.git/`, regardless of how permissive `patterns` is (e.g.
/// `**/*`), since copying git's internal directory would corrupt the new
/// worktree's own git state.
fn copy_matching_files(repo: &Path, worktree_path: &Path, patterns: &[String]) {
    let globset = build_globset(patterns);
    if globset.is_empty() {
        return;
    }
    let mut builder = ignore::WalkBuilder::new(repo);
    builder
        .hidden(false)
        .git_ignore(false)
        .git_exclude(false)
        // Prune `.git` during traversal rather than enumerating its whole
        // object store and skipping each entry afterward: the per-entry check
        // below would still prevent *copying* from it, but a broad glob
        // (`**/*`) would otherwise walk every loose object/pack of a large
        // repo for nothing. `filter_entry` skips the directory outright, so
        // the walker never descends into it.
        .filter_entry(|entry| !entry.path().components().any(|c| c.as_os_str() == ".git"));
    let walker = builder.build();
    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                tracing::warn!("create: error walking {repo:?} for file copy: {e}");
                continue;
            }
        };
        let path = entry.path();
        if path.components().any(|c| c.as_os_str() == ".git") {
            continue;
        }
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let Ok(rel) = path.strip_prefix(repo) else {
            continue;
        };
        if !globset.is_match(rel) {
            continue;
        }
        let dest = worktree_path.join(rel);
        if let Some(parent) = dest.parent()
            && std::fs::create_dir_all(parent)
                .log_warn(&format!(
                    "create: failed to create {parent:?} for copied file"
                ))
                .is_none()
        {
            continue;
        }
        std::fs::copy(path, &dest).log_warn(&format!(
            "create: failed to copy {rel:?} into new worktree {worktree_path:?}"
        ));
    }
}

/// Whether worktree creation should symlink `.claude` into the worktree.
///
/// Only Claude Code reads it — the OpenCode and Pi harnesses get an empty
/// symlink that just clutters the repo and its git status — so link only
/// while Claude is the configured harness. `settings::load` falling back to
/// the default harness on a missing/corrupt settings file matches the GUI's
/// fresh-install default (Claude).
///
/// Tests never read the developer's real `settings.json` (as with
/// `settings::retain_pinned`): the `create_under_*` tests skip the symlink
/// expectations rather than depend on whatever harness the developer uses,
/// and the `.claude` linking tests call [`create_under_with_claude_link`]
/// directly with an explicit answer.
fn link_claude_dir_enabled() -> bool {
    if cfg!(test) {
        return true;
    }
    crate::settings::load()
        .map(|s| s.harness == crate::harness::Harness::Claude)
        .unwrap_or(true)
}

/// Symlink `<worktree>/.claude` to `<repo>/.claude`, creating the latter if
/// needed, so every worktree of a project shares one settings/permissions
/// file instead of accumulating separate ones. Best-effort, like the
/// glob-based file copy above — a failure here shouldn't fail worktree
/// creation.
fn link_claude_dir(repo: &Path, worktree_path: &Path) {
    let src = repo.join(".claude");
    if !src.exists()
        && std::fs::create_dir_all(&src)
            .log_warn(&format!("create: failed to create {src:?}"))
            .is_none()
    {
        return;
    }
    let dest = worktree_path.join(".claude");
    if dest.exists() {
        return;
    }
    std::os::unix::fs::symlink(&src, &dest).log_warn(&format!(
        "create: failed to symlink .claude into new worktree {dest:?}"
    ));
    exclude_claude_symlink(worktree_path);
}

/// Keep corral's own `.claude` symlink out of git status, so a worktree
/// whose project doesn't gitignore `.claude` doesn't show corral's
/// shared-settings link as an untracked change in the Changes pane for its
/// whole life. Writes `.claude` into the repo's `.git/info/exclude` —
/// untracked repo metadata, never committed, and (via the shared `.git`
/// dir) applied to every worktree of the repo, which matches corral
/// symlinking `.claude` into each of them. Only called when this function
/// actually creates the symlink; a worktree where `.claude` already existed
/// (e.g. the project tracks it in git) is left alone. Best-effort like the
/// rest of `link_claude_dir` — a failure to exclude is logged, not
/// propagated, and the symlink itself is what matters.
fn exclude_claude_symlink(worktree_path: &Path) {
    let Ok(exclude_path) = git::git(worktree_path, &["rev-parse", "--git-path", "info/exclude"])
    else {
        return;
    };
    let exclude_path = PathBuf::from(exclude_path);
    let existing = std::fs::read_to_string(&exclude_path).unwrap_or_default();
    if existing.lines().any(|line| line.trim() == ".claude") {
        return;
    }
    if let Some(parent) = exclude_path.parent()
        && std::fs::create_dir_all(parent)
            .log_warn(&format!(
                "create: failed to create {parent:?} for .git/info/exclude"
            ))
            .is_none()
    {
        return;
    }
    let mut updated = existing;
    if !updated.is_empty() && !updated.ends_with('\n') {
        updated.push('\n');
    }
    updated.push_str(".claude\n");
    if let Err(e) = std::fs::write(&exclude_path, updated) {
        tracing::warn!("create: failed to write {exclude_path:?}: {e}");
    }
}

/// Create a worktree for `project`/`feature` on branch `feat/<feature>`.
///
/// Creates the branch if it doesn't exist, otherwise checks out the existing
/// branch. Copies files matching the project's configured glob patterns
/// (none for a project with no saved settings — `ProjectSettings::default()`
/// has an empty `copy_globs` list) from the main repo, and symlinks
/// `.claude` back to the main repo so settings are shared.
pub fn create(project: &str, feature: &str) -> Result<Worktree> {
    let project_settings = crate::project_settings::get(project)?;
    let repo = config::repo_path(project)?;
    create_under(
        &repo,
        &config::worktrees_root()?,
        project,
        feature,
        &project_settings,
    )
}

/// [`create`] with explicit repo/worktrees roots and project settings, so
/// it's testable without touching `$HOME` or the real settings store. Takes
/// the registered repo path directly (rather than reconstructing it from a
/// source root + project name) so `create` never operates on a path derived
/// from the unvalidated `name == basename(path)` invariant.
fn create_under(
    repo: &Path,
    worktrees_root: &Path,
    project: &str,
    feature: &str,
    project_settings: &crate::project_settings::ProjectSettings,
) -> Result<Worktree> {
    create_under_with_claude_link(
        repo,
        worktrees_root,
        project,
        feature,
        project_settings,
        link_claude_dir_enabled(),
    )
}

/// [`create_under`] with the harness decision passed in explicitly, so the
/// `.claude` symlink can be tested without a real settings file.
fn create_under_with_claude_link(
    repo: &Path,
    worktrees_root: &Path,
    project: &str,
    feature: &str,
    project_settings: &crate::project_settings::ProjectSettings,
    link_claude: bool,
) -> Result<Worktree> {
    if !repo.join(".git").exists() {
        return Err(Error::NotAGitRepo(repo.to_path_buf()));
    }

    let path = worktrees_root.join(project).join(feature);
    if path.exists() {
        return Err(Error::WorktreeExists(path));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let branch = config::branch_name(feature);
    let path_str = path.to_string_lossy();

    // Best-effort fetch so a fresh worktree branches off the latest fetched
    // code, not whatever `repo` happened to have checked out locally.
    let start_point = git::fetch_and_resolve_head(repo);

    // Decide up front whether the branch already exists (e.g. a prior
    // worktree of this feature was removed with `--keep-branch`) rather than
    // treating *any* `worktree add -b` failure as "branch exists": doing the
    // latter runs the fallback for unrelated failures (a bad start point, a
    // locked index, permissions) and then reports the fallback's error, hiding
    // the real cause.
    if git::git(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .is_ok()
    {
        // Branch already exists — check it out instead of recreating it.
        git::git(repo, &["worktree", "add", &path_str, &branch])?;
    } else {
        // Fresh branch, off the latest fetched base. `--no-track` is required
        // because `start_point` is usually a remote-tracking ref (`origin/main`
        // when it exists) and git's `branch.autoSetupMerge` default would
        // otherwise set `branch.<name>.merge` to the base branch, so a bare
        // `git pull`/`git push` would target the base instead of the fresh
        // branch. `force_push_branch`'s `-u` sets the real upstream on first
        // push.
        git::git(
            repo,
            &[
                "worktree",
                "add",
                "--no-track",
                "-b",
                &branch,
                &path_str,
                &start_point,
            ],
        )?;
    }

    copy_matching_files(repo, &path, &project_settings.copy_globs);

    if link_claude {
        link_claude_dir(repo, &path);
    }

    let (status, status_error) = best_effort_status_or_reason(&path, "create");
    tracing::info!("created worktree {project}/{feature} at {path:?}");
    Ok(Worktree {
        project: project.to_string(),
        feature: feature.to_string(),
        slug: feature.to_string(),
        branch,
        path,
        status,
        status_error,
        has_resumable_session: false,
        note: String::new(),
        title: String::new(),
        pr_state: None,
        pr_checks: None,
        has_setup_command: !project_settings.setup_command.trim().is_empty(),
    })
}

/// Rename `project`/`feature`'s branch, swap its slug alias, and save
/// `new_name` as its human-readable title.
///
/// The physical worktree directory and its git worktree registration are
/// never touched — only `git branch -m`, a cosmetic slug symlink,
/// and the saved title change — so a running session's cwd (and any
/// editor/shell already pointed at the physical path) stays valid across a
/// rename.
pub fn rename(project: &str, feature: &str, new_name: &str) -> Result<Worktree> {
    rename_under(&config::worktrees_root()?, project, feature, new_name)
}

/// What [`rename_under`] did to the slug alias, so a failed branch rename can
/// undo exactly that and nothing more. Keeping it an explicit three-way value
/// (rather than inferring the rollback from the paths) makes "re-add the alias
/// we removed" a distinct case from "remove the alias we created".
enum AliasChange {
    /// No alias touched — the slug already pointed where it should.
    Unchanged,
    /// A new alias was created at this path; rollback removes it.
    Created(PathBuf),
    /// An existing (now-stale) alias was removed; rollback re-creates it at
    /// [`previous_alias`](AliasChange::rollback)'s location.
    Removed,
}

impl AliasChange {
    /// Restore the pre-rename alias state, best-effort. `previous_alias` is
    /// where the old alias lived (if any), `physical_path` what it pointed at.
    fn rollback(
        &self,
        previous_alias: &Option<PathBuf>,
        physical_path: &Path,
    ) -> std::io::Result<()> {
        match self {
            AliasChange::Unchanged => Ok(()),
            AliasChange::Created(path) => std::fs::remove_file(path),
            AliasChange::Removed => match previous_alias {
                Some(alias) => std::os::unix::fs::symlink(physical_path, alias),
                None => Ok(()),
            },
        }
    }
}

/// [`rename`] with an explicit worktrees root, so the git/filesystem side
/// is testable without touching `$HOME` — the note and title side-stores
/// still read/write the real `~/.local/share/corral` store, since they
/// aren't parameterized by a root the way the worktree path is.
fn rename_under(
    worktrees_root: &Path,
    project: &str,
    feature: &str,
    new_name: &str,
) -> Result<Worktree> {
    let new_slug = names::slugify(new_name);
    if new_slug.is_empty() {
        return Err(Error::InvalidName(new_name.to_string()));
    }

    let physical_path = worktrees_root.join(project).join(feature);
    if !physical_path.exists() {
        return Err(Error::WorktreeNotFound(format!("{project}/{feature}")));
    }
    let project_root = worktrees_root.join(project);

    // Only the current branch name is needed — a full `git::status` would
    // shell out to conflict-simulation/base-detection subprocesses just to
    // read one ref, and would fail outright on a detached HEAD. Read it
    // *before* mutating anything: it's fallible, and once it has succeeded
    // the only remaining fallible step is the branch rename below, which the
    // alias swap rolls back. Reading it after the swap would leave a failed
    // read pointing the alias at the new slug while the branch kept its old
    // name — the exact half-renamed state this function exists to avoid.
    let current_branch = git::git(&physical_path, &["branch", "--show-current"])?;
    let new_branch = config::branch_name(&new_slug);

    // The alias to replace is whichever symlink currently points at
    // `physical_path` (at most one), not `project_root/feature`: the physical
    // directory keeps its *original* name across renames, so a second rename
    // has no `feature`-named alias to remove at all.
    let previous_alias = find_slug_symlink(&project_root, &physical_path)?;

    // Claim the new slug alias now, so the two mutating steps are
    // all-or-nothing: `rename(2)` of an existing alias onto the new name is
    // atomic and fails cleanly with `EEXIST` (possibly at an occupied
    // *physical* worktree directory too — POSIX `rename` refuses to clobber a
    // non-empty directory), and a failed `git branch -m` below then rolls the
    // alias back.
    //
    // Renaming back to the physical dir's own name needs no alias, and the
    // existing one must be *removed* (not left behind): the physical
    // directory already spells that name, so a leftover alias from an earlier
    // rename would otherwise keep `list_under` reporting the old slug.
    let alias_change: AliasChange = if new_slug == feature {
        match &previous_alias {
            Some(alias) => {
                std::fs::remove_file(alias)?;
                AliasChange::Removed
            }
            None => AliasChange::Unchanged,
        }
    } else {
        let new_slug_path = project_root.join(&new_slug);
        if previous_alias.as_deref() == Some(new_slug_path.as_path()) {
            AliasChange::Unchanged
        } else {
            if new_slug_path.symlink_metadata().is_ok() {
                return Err(Error::WorktreeExists(new_slug_path));
            }
            match &previous_alias {
                Some(alias) => std::fs::rename(alias, &new_slug_path)?,
                None => std::os::unix::fs::symlink(&physical_path, &new_slug_path)?,
            }
            AliasChange::Created(new_slug_path)
        }
    };

    // Undo the alias change if the branch rename fails, so a failed rename
    // leaves the worktree exactly as it was. Best-effort: the branch error is
    // the one worth reporting, so a rollback failure is only warned.
    if new_branch != current_branch
        && let Err(e) = git::git(
            &physical_path,
            &["branch", "-m", &current_branch, &new_branch],
        )
    {
        if let Err(rollback) = alias_change.rollback(&previous_alias, &physical_path) {
            tracing::warn!("rename: failed to restore the old slug alias: {rollback}");
        }
        return Err(e);
    }

    let (status, status_error) = best_effort_status_or_reason(&physical_path, "rename");
    let branch = status
        .as_ref()
        .map(|s| s.branch.clone())
        .unwrap_or(new_branch);
    let has_resumable_session = agent_session::has(&agent_session::key(project, feature))
        .inspect_err(|e| tracing::warn!("rename: failed to check resumable session: {e}"))
        .unwrap_or(false);
    let note = crate::worktree_notes::get(&agent_session::key(project, feature))
        .inspect_err(|e| tracing::warn!("rename: failed to read worktree note: {e}"))
        .unwrap_or_default();
    // Use the trimmed input directly rather than reading the title back from
    // the store: a separate read-back would need its own lock acquisition
    // (set_title's lock is released before this point), leaving a window
    // where a concurrent rename of the same worktree (e.g. two corral
    // windows, or the GUI and the CLI) could interleave and hand this call
    // back someone else's title. Best-effort like `note` above — a
    // persistence failure here is warned, not propagated, since the branch
    // rename itself already succeeded.
    let title = new_name.trim().to_string();
    if let Err(e) =
        crate::worktree_settings::set_title(&agent_session::key(project, feature), &title)
    {
        tracing::warn!("rename: failed to save worktree title: {e}");
    }
    // Best-effort: a failed settings read just means the Setup tab's hint is
    // conservative (Re-run enabled), never that the rename itself failed.
    let has_setup_command = crate::project_settings::get(project)
        .map(|s| !s.setup_command.trim().is_empty())
        .unwrap_or(false);
    Ok(Worktree {
        project: project.to_string(),
        feature: feature.to_string(),
        slug: new_slug,
        branch,
        path: physical_path,
        status,
        status_error,
        has_resumable_session,
        note,
        title,
        pr_state: None,
        pr_checks: None,
        has_setup_command,
    })
}

/// Remove `project`/`feature`'s worktree (and any slug alias),
/// optionally deleting its branch (safe `git branch -d`).
pub fn remove(project: &str, feature: &str, delete_branch: bool) -> Result<()> {
    let repo = config::repo_path(project)?;
    let worktrees_root = config::worktrees_root()?;
    remove_under(&repo, &worktrees_root, project, feature, delete_branch)
}

/// The two halves of a removal, for the Tauri layer's process-wide lifecycle
/// lock (`commands/worktree_lock.rs`). [`Removal::mutate`] is everything that
/// touches the repo's worktree set and refs and must be serialized;
/// [`Removal::finish`] is the cleanup that can be slow (a network push, the
/// harness's session sweep) and doesn't need the lock — so a bulk delete
/// never serializes on the network.
pub struct Removal {
    repo: PathBuf,
    worktrees_root: PathBuf,
    project: String,
    feature: String,
    /// `None` for a stale non-git directory, or when the branch ref couldn't
    /// be read; [`Finishing::branch`] carries nothing to clean up then.
    branch: Option<String>,
    /// Whether the user asked for the branch (local *and* remote) to go.
    delete_branch: bool,
    /// The slug alias [`Removal::mutate`] removes before
    /// `git worktree remove`; restored by [`Mutated::abort`] so a failed
    /// removal leaves no trace of the attempt.
    removed_alias: Option<PathBuf>,
    /// The branch the user asked to delete that `git branch -d` refused, set
    /// by [`mutate`](Self::mutate) (reset at its start, so it only ever
    /// describes the latest attempt). Unmerged is the usual reason, but any
    /// refusal counts: the fact reported is only that the branch still
    /// exists, here and on origin, not why.
    kept_branch: Option<String>,
}

impl Removal {
    /// The branch the user asked to delete that git kept, once
    /// [`mutate`](Self::mutate) has run. `None` when nothing was asked or the
    /// delete went through.
    pub fn kept_branch(&self) -> Option<&str> {
        self.kept_branch.as_deref()
    }

    /// Everything that mutates the repo: drop the slug alias, delete the
    /// harness's persisted sessions for the directory, run
    /// `git worktree remove`, and delete the local branch. Serialized by the
    /// caller's lock.
    ///
    /// Takes `&mut self` so the caller still owns the plan when this fails:
    /// then it holds the alias this removed, which [`abort`](Self::abort)
    /// puts back (a `git worktree remove` that failed before touching
    /// anything left the directory in place, so nothing else needs undoing).
    pub fn mutate(&mut self) -> Result<()> {
        self.kept_branch = None;
        let path = self.path();

        // Decide *what* this removal is before anything touches the disk, so
        // the answer describes the state the user confirmed rather than a
        // half-removed one — and so the leftover side knows whether git still
        // claims the path.
        //
        // "A git worktree" means *registered*, not "has a `.git` file": a live
        // checkout whose `.git` was deleted or corrupted is still someone's
        // worktree, full of their files, and it must go through
        // `git worktree remove` (which refuses unregistered paths anyway)
        // rather than the direct delete below. Only a path git does not know at
        // all is a leftover.
        let record = self.registration(&path);

        // Clear the harness's (opencode2's) own persisted sessions for this
        // directory *before* removing it, so a future worktree reusing the
        // same feature name (and thus the same path) doesn't resurface this
        // worktree's old agent conversations. Deleting first is the
        // belt-and-braces order: an earlier opencode2 build resolved the
        // session's directory via `FileSystem.realPath` and refused to delete
        // a session whose directory was already gone (ENOENT). The installed
        // 2.0.3 succeeds either way (verified), but there's no upside to
        // removing first — so keep deleting first. Best-effort; see
        // `opencode::remove_sessions_for_directory`.
        crate::opencode::remove_sessions_for_directory(&path);

        let project_root = self.worktrees_root.join(&self.project);
        self.removed_alias = find_slug_symlink(&project_root, &path)?;
        remove_slug_symlink(&project_root, &path)?;

        if record.is_none() {
            // A leftover directory: not a git worktree at all (no registration
            // — usually a removal that deleted the checkout but not the folder).
            //
            // A checkout's `.git` missing while git still has the path
            // registered is *not* in this branch: that's a damaged real
            // worktree, and `git worktree remove --force` is the only path that
            // keeps its contents from being dropped as a plain folder.
            remove_dir_settling(&path)?;
            self.forget_leftover_git_state(&path);
            self.branch = None;
            return Ok(());
        }

        // `--force` is required whenever the worktree has modified or
        // untracked files — `git worktree remove` refuses otherwise. The
        // frontend already warns the user that uncommitted changes will be
        // lost and requires explicit confirmation before calling this, so
        // proceed unconditionally. If git refuses anyway (a registration whose
        // record is stale enough that even `--force` won't remove it), fall
        // back to deleting the directory and pruning the record: refusing
        // outright would leave a row the user can't clear, which is the state
        // this whole path exists to stop producing.
        match git::git(
            &self.repo,
            &["worktree", "remove", "--force", &path.to_string_lossy()],
        ) {
            Ok(_) => {}
            Err(e) if path.exists() => {
                // A refusal is a decision, not a stale record: git refuses a
                // worktree it can't remove *on purpose* (`worktree lock`, a
                // held handle, an operation in progress), and force-deleting
                // the directory would destroy the checkout that refusal
                // protects. So only a record git itself calls prunable is
                // cleared with the directory.
                if !is_prunable_record(&self.repo, &path) {
                    return Err(e);
                }
                tracing::warn!(
                    "remove: `git worktree remove --force {path:?}` failed for a prunable \
                     record, deleting the directory directly and pruning it: {e}"
                );
                remove_dir_settling(&path)?;
                self.forget_leftover_git_state(&path);
            }
            Err(e) => return Err(e),
        }

        // Best-effort: an unmerged branch refuses `-d`. The remote half is
        // owed to `finish` only if the local delete succeeded *and* the user
        // asked for it, so a future worktree reusing this feature name
        // doesn't see a stale `origin/<branch>`.
        //
        // `delete_branch` gates the local half too — the flag means "the branch
        // goes", not "a branch I happened to refuse to delete elsewhere goes".
        //
        let local_deleted = self.delete_branch
            && self.branch.as_ref().is_some_and(|branch| {
                match git::git(&self.repo, &["branch", "-d", branch]) {
                    Ok(_) => true,
                    Err(e) => {
                        // `info`: the UI reports the kept branch, and this is
                        // where the reason for it is.
                        tracing::info!("remove: git branch -d {branch} refused, keeping it: {e}");
                        self.kept_branch = Some(branch.clone());
                        false
                    }
                }
            });
        if !local_deleted || !self.delete_branch {
            self.branch = None;
        }
        Ok(())
    }

    /// Put back the slug alias [`mutate`](Self::mutate) removed, so a failed
    /// removal leaves the repo exactly as it was — without it the row would be
    /// unreachable by its displayed name.
    pub fn abort(&mut self) {
        if let Some(alias) = self.removed_alias.take() {
            let path = self.path();
            if let Err(e) = std::os::unix::fs::symlink(&path, &alias) {
                tracing::warn!("remove: failed to restore slug alias {alias:?}: {e}");
            }
        }
    }

    /// The parts of a removal that don't touch the worktree set: the network
    /// push of the deleted branch, then the worktree's session id, note, and
    /// title. Runs after [`mutate`](Self::mutate) and outside the caller's
    /// lock, so a bulk delete doesn't serialize on the network.
    ///
    /// Best-effort throughout — the worktree is already gone, so nothing here
    /// can fail the removal.
    pub fn finish(self) {
        if let Some(branch) = self.branch {
            // Local branch was merged and deleted — mirror that on the remote
            // so a future worktree reusing this feature name doesn't see a
            // stale `origin/<branch>`. Best-effort: no remote configured, an
            // unpushed branch, or a dead network all just log here.
            //
            // `--no-verify` is load-bearing, not just tidiness: a repo with a
            // `pre-push` hook (e.g. a local CI gate running lint/build/clippy)
            // otherwise runs that entire gate before this throwaway cleanup
            // push. Its output is swallowed by `git::git`'s captured
            // `Command::output()`, so from the UI the "Remove worktree" confirm
            // would just spin for however long the hook takes (minutes, or
            // forever if it prompts). Deleting a remote branch is pure
            // cleanup — it must never be gated behind the user's local pre-push
            // checks, which can also fail for reasons unrelated to this
            // deletion and leave a stale remote branch.
            if let Err(e) = git::git(
                &self.repo,
                &["push", "--no-verify", "origin", "--delete", &branch],
            ) {
                tracing::debug!("remove: git push origin --delete {branch} failed: {e}");
            }
        }

        // Otherwise a later worktree reusing this project/feature slug would
        // inherit this session id and offer to `--resume` an unrelated
        // worktree, or show its leftover note and name.
        clear_worktree_state(&[agent_session::key(&self.project, &self.feature)]);
        tracing::info!("removed worktree {}/{}", self.project, self.feature);
    }

    fn path(&self) -> PathBuf {
        self.worktrees_root.join(&self.project).join(&self.feature)
    }

    /// Git's record for `path`, if it has one. `None` means "leftover": git
    /// knows nothing about this directory, so `git worktree remove` can't act
    /// on it. `None` also when the answer can't be read (no repo, a git
    /// failure) — the caller treats that as a leftover and asks
    /// [`forget_leftover_git_state`], which re-checks the same things and
    /// bails out rather than deleting a branch on a guess.
    fn registration(&self, path: &Path) -> Option<WorktreeRecord> {
        let records = self.worktree_records()?;
        let path_canon = std::fs::canonicalize(path).ok();
        records.into_iter().find(|record| {
            // `git worktree list` spells paths as registered; compare
            // canonical rather than textual so a symlinked worktrees root
            // (`~/source` -> an external drive) doesn't read as "gone".
            path_canon.as_deref() == Some(Path::new(&record.worktree))
        })
    }

    /// `git worktree list --porcelain`, parsed; `None` (logged) when the repo
    /// doesn't exist or git fails.
    fn worktree_records(&self) -> Option<Vec<WorktreeRecord>> {
        if !self.repo.exists() {
            tracing::debug!(
                "remove: no repo at {:?} to read git worktree state from",
                self.repo
            );
            return None;
        }
        match git::git(&self.repo, &["worktree", "list", "--porcelain"]) {
            Ok(out) => Some(worktree_records(&out)),
            Err(e) => {
                tracing::debug!("remove: couldn't list worktrees: {e}");
                None
            }
        }
    }

    /// Best-effort cleanup after deleting a *leftover* directory (see
    /// [`mutate`](Self::mutate)): prune any git worktree record that still
    /// points at `path`, and — only when the user asked for the branch to go —
    /// delete an orphaned local branch with this worktree's name.
    ///
    /// The branch is only touched when it is provably orphaned: a clean
    /// `feat/…` ref, no other registered worktree is on it, and the *remote*
    /// doesn't have it (checked with `ls-remote`, so a branch pushed from
    /// elsewhere but never fetched here still counts as pushed). A merely
    /// *unpushed* branch can hold real work that `git branch -d` won't catch —
    /// it only checks ancestry *within this repo*, and a branch that was
    /// merged before its checkout was wiped is an ancestor of base — so it
    /// stays unless the user explicitly asked to delete the branch. Never a
    /// force delete.
    fn forget_leftover_git_state(&self, path: &Path) {
        if !self.repo.exists() {
            return;
        }
        // Prunes every record whose worktree directory is gone, which is the
        // one for this path (possibly registered under an old, renamed path).
        if let Err(e) = git::git(&self.repo, &["worktree", "prune"]) {
            tracing::warn!("remove: git worktree prune failed: {e}");
            return;
        }
        if !self.delete_branch {
            return;
        }

        let branch = config::branch_name(&self.feature);
        let still_registered = self.worktree_records().is_some_and(|records| {
            let path_canon = std::fs::canonicalize(path).ok();
            records.iter().any(|record| {
                record.branch.as_deref() == Some(&branch)
                    || path_canon.as_deref() == Some(Path::new(&record.worktree))
            })
        });
        if still_registered {
            // `prune` had nothing to say, and deleting the branch would take
            // work out from under a live checkout.
            return;
        }
        // The remote is the authority on "was this ever pushed": `Some(true)`
        // or an unanswered `None` keeps the branch — a dead remote is "can't
        // tell", not "unpushed".
        if remote_has_branch(&self.repo, &branch) != Some(false) {
            tracing::debug!("remove: {branch} may be on the remote, keeping it");
            return;
        }
        match git::git(&self.repo, &["branch", "-d", &branch]) {
            Ok(_) => tracing::info!("remove: deleted orphaned branch {branch}"),
            Err(e) => tracing::debug!("remove: git branch -d {branch} failed, keeping it: {e}"),
        }
    }
}

/// One worktree record from `git worktree list --porcelain`, parsed just far
/// enough to answer "is this path or branch still registered?".
#[derive(Debug, Default, PartialEq)]
struct WorktreeRecord {
    worktree: String,
    branch: Option<String>,
    /// Git marked the record `prunable` — its metadata is gone, so git won't
    /// act on it and the caller may clear it with the directory.
    prunable: bool,
}

/// Split `git worktree list --porcelain` output into records (`worktree
/// <path>` opens one; `branch refs/heads/<name>` names it; a blank line ends
/// it). A detached or bare record simply has no branch.
fn worktree_records(porcelain: &str) -> Vec<WorktreeRecord> {
    let mut records = Vec::new();
    for block in porcelain.split("\n\n") {
        let mut record = WorktreeRecord::default();
        for line in block.lines() {
            if let Some(path) = line.strip_prefix("worktree ") {
                record.worktree = path.to_string();
            } else if let Some(branch) = line.strip_prefix("branch refs/heads/") {
                record.branch = Some(branch.to_string());
            } else if line == "prunable" || line.starts_with("prunable ") {
                record.prunable = true;
            }
        }
        if !record.worktree.is_empty() {
            records.push(record);
        }
    }
    records
}

/// Plan removing `project`/`feature`, failing up front if there is nothing
/// to remove (so a bulk delete reports it without ever taking the lock).
pub fn prepare_removal(project: &str, feature: &str, delete_branch: bool) -> Result<Removal> {
    let repo = config::repo_path(project)?;
    let worktrees_root = config::worktrees_root()?;
    removal_under(&repo, &worktrees_root, project, feature, delete_branch)
}

/// [`prepare_removal`] with explicit repo/worktrees roots, so it's testable
/// without touching `$HOME`.
fn removal_under(
    repo: &Path,
    worktrees_root: &Path,
    project: &str,
    feature: &str,
    delete_branch: bool,
) -> Result<Removal> {
    let path = worktrees_root.join(project).join(feature);
    if !path.exists() {
        return Err(Error::WorktreeNotFound(format!("{project}/{feature}")));
    }
    // Capture the *live* branch before removal — it may differ from the
    // feature-derived name if this worktree was renamed. `git::current_branch`
    // (one ref read), not `git::status` (a ~10-subprocess working-tree scan):
    // removal runs under the repo-wide lifecycle lock, and a full status per
    // worktree would hold that lock for seconds at a time during a bulk
    // delete. A detached HEAD or unreadable ref falls back to the derived
    // name, which is what the old `status`-failure path did.
    let branch = git::current_branch(&path)
        .inspect_err(|e| {
            tracing::warn!(
                "remove: couldn't read the branch for {path:?}, falling back to derived branch name: {e}"
            );
        })
        .ok()
        .or_else(|| Some(config::branch_name(feature)));
    Ok(Removal {
        repo: repo.to_path_buf(),
        worktrees_root: worktrees_root.to_path_buf(),
        project: project.to_string(),
        feature: feature.to_string(),
        branch,
        delete_branch,
        removed_alias: None,
        kept_branch: None,
    })
}

/// [`prepare_removal`] then the whole removal in one go — the CLI's path (it
/// has no in-memory state to share) and the tests' handle on the complete
/// operation.
fn remove_under(
    repo: &Path,
    worktrees_root: &Path,
    project: &str,
    feature: &str,
    delete_branch: bool,
) -> Result<()> {
    let mut removal = removal_under(repo, worktrees_root, project, feature, delete_branch)?;
    removal.mutate()?;
    removal.finish();
    Ok(())
}

/// Forget everything corral remembers about the given worktrees — their agent
/// session ids (so a recreated worktree can't offer to `--resume` an unrelated
/// conversation), their sidebar notes, and their titles. Used when a whole
/// project is unregistered: its worktree directories stay on disk, so nothing
/// else would ever clear these, and re-adding the project would otherwise
/// resurrect the old state onto worktrees that may since have been reused.
///
/// All three stores are cleared in one locked write each, rather than one
/// round trip per worktree. Best-effort per store: a failure is warned (the
/// same way [`remove`] treats its own cleanup) and the others still run.
pub fn clear_worktree_state(keys: &[String]) {
    if keys.is_empty() {
        return;
    }
    let cleared = [
        ("session ids", agent_session::remove_keys(keys)),
        ("notes", crate::worktree_notes::remove_keys(keys)),
        ("titles", crate::worktree_settings::remove_keys(keys)),
        ("review findings", crate::review_findings::remove_keys(keys)),
        (
            "dismissed review findings",
            crate::review_findings::remove_dismissed_keys(keys),
        ),
        (
            "pins",
            crate::settings::retain_pinned(|id| !keys.iter().any(|k| k == id)).map(drop),
        ),
    ];
    for (what, result) in cleared {
        if let Err(e) = result {
            tracing::warn!(
                "clear_worktree_state: failed to clear {what} for {} worktree(s): {e}",
                keys.len()
            );
        }
    }
}

/// Drop every per-worktree entry belonging to `project` from all the stores
/// [`clear_worktree_state`] covers, in one locked write each. The sibling of
/// [`clear_worktree_state`] for *project* removal: that function needs the
/// worktree keys up front, but `worktree::list()` only sees *registered*
/// projects — so a project whose worktree directories are already gone (or
/// that is re-added under the same name) left its entries behind, and a new
/// feature reusing an old slug inherited them. Keying by the `"<project>/"`
/// prefix reaches every entry regardless of what's on disk.
///
/// Must run *before* the project is unregistered. Best-effort per store, like
/// [`clear_worktree_state`].
///
/// Callers should hold `commands::worktree_lock` around this *and*
/// [`clear_worktree_state`], the way `remove_worktree` guards its git half.
/// That lock is **not re-entrant** (a second `hold()` from another thread in
/// the same process blocks), and nothing called under it re-takes it today —
/// so don't nest it, and don't add a `hold()` inside a store write.
pub fn clear_project_state(project: &str) {
    let prefix = format!("{project}/");
    let cleared = [
        ("session ids", agent_session::remove_prefix(&prefix)),
        ("notes", crate::worktree_notes::remove_prefix(&prefix)),
        ("titles", crate::worktree_settings::remove_prefix(&prefix)),
        (
            "review findings",
            crate::review_findings::remove_prefix(&prefix),
        ),
        (
            "dismissed review findings",
            crate::review_findings::remove_dismissed_prefix(&prefix),
        ),
        (
            "pins",
            crate::settings::retain_pinned(|id| !id.starts_with(&prefix)),
        ),
    ];
    for (what, result) in cleared {
        if let Err(e) = result {
            tracing::warn!("clear_project_state: failed to clear {what} for {project}: {e}");
        }
    }
}

/// Drop any session-store, worktree-note, and worktree-title entries left
/// behind by a worktree that no longer exists on disk — e.g. one removed
/// out-of-band (`git worktree remove` run directly, or by an agent
/// bypassing corral) rather than through [`remove`], which already clears
/// its own entries. Meant to run once at app startup as a self-healing
/// sweep; scans the worktree list once and shares it across all three
/// prunes, rather than each running its own independent `list()` (dir walk
/// + a `git status` spawn per worktree). Returns `(sessions_pruned,
/// notes_pruned, titles_pruned)`.
pub fn prune_orphaned_state() -> Result<(usize, usize, usize, usize, usize)> {
    let live_keys = live_session_keys(&list()?);
    // Not part of the returned counts (the caller logs those per store); a
    // pin left for a gone worktree would otherwise reattach to a new one of
    // the same name.
    match crate::settings::retain_pinned(|id| live_keys.contains(id)) {
        Ok(0) => {}
        Ok(n) => tracing::info!("prune_orphaned_state: dropped {n} orphaned pin(s)"),
        Err(e) => tracing::warn!("prune_orphaned_state: failed to prune pins: {e}"),
    }
    Ok((
        agent_session::retain_keys(&live_keys)?,
        crate::worktree_notes::retain_keys(&live_keys)?,
        crate::worktree_settings::retain_keys(&live_keys)?,
        crate::review_findings::retain_keys(&live_keys)?,
        crate::review_findings::retain_dismissed_keys(&live_keys)?,
    ))
}

/// The session-store keys for every worktree currently on disk, so
/// [`agent_session::retain_keys`] knows which entries are still live.
fn live_session_keys(worktrees: &[Worktree]) -> std::collections::HashSet<String> {
    worktrees
        .iter()
        .map(|w| agent_session::key(&w.project, &w.feature))
        .collect()
}

/// Find a worktree by feature name across all projects.
///
/// Used by the CLI's `open` / `done`, which take only a feature. Errors if the
/// feature is ambiguous across multiple projects.
pub fn find_by_feature(feature: &str) -> Result<Worktree> {
    let mut matches: Vec<Worktree> = list()?
        .into_iter()
        .filter(|w| w.feature == feature)
        .collect();

    if matches.len() > 1 {
        return Err(Error::AmbiguousFeature {
            feature: feature.to_string(),
            projects: matches
                .iter()
                .map(|w| w.project.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        });
    }
    matches
        .pop()
        .ok_or_else(|| Error::WorktreeNotFound(feature.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_git(dir: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?} failed");
    }

    /// Clears a worktree's title in the real (un-parameterized) settings
    /// store on drop, including on panic (e.g. a failed assertion) — used by
    /// any test whose `rename_under`/`remove_under` call writes through to
    /// the developer's actual `~/.local/share/corral` store, since that
    /// store isn't parameterized by a test's tempdir the way the
    /// filesystem/`worktrees_root` side is.
    struct RealTitleStoreGuard {
        key: String,
    }

    impl Drop for RealTitleStoreGuard {
        fn drop(&mut self) {
            let _ = crate::worktree_settings::set_title(&self.key, "");
        }
    }

    /// A bare `~/source/<project>` main repo with one commit on `main`.
    fn init_repo(source_root: &Path, project: &str) -> PathBuf {
        let repo = source_root.join(project);
        std::fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init", "--quiet", "--initial-branch=main"]);
        run_git(&repo, &["config", "user.email", "test@example.com"]);
        run_git(&repo, &["config", "user.name", "Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "--quiet", "-m", "initial"]);
        repo
    }

    #[test]
    fn create_under_makes_a_worktree_on_a_new_branch() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");

        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        assert_eq!(wt.project, "corral");
        assert_eq!(wt.feature, "weeding");
        assert_eq!(wt.branch, "feat/weeding");
        assert!(wt.path.exists());
        assert!(wt.status.is_some());
    }

    #[test]
    fn create_under_branches_off_the_latest_fetched_remote_commit() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");

        // Give `repo` a remote whose `main` has a commit `repo`'s local
        // `main` doesn't have yet — simulates another machine having pushed
        // since this repo was last pulled.
        let origin = tempfile::tempdir().unwrap();
        std::fs::remove_dir(origin.path()).unwrap();
        run_git(
            &repo,
            &[
                "clone",
                "--quiet",
                "--bare",
                ".",
                origin.path().to_str().unwrap(),
            ],
        );
        run_git(
            &repo,
            &["remote", "add", "origin", origin.path().to_str().unwrap()],
        );

        let clone_dir = tempfile::tempdir().unwrap();
        run_git(
            clone_dir.path(),
            &["clone", "--quiet", origin.path().to_str().unwrap(), "."],
        );
        run_git(
            clone_dir.path(),
            &["config", "user.email", "test@example.com"],
        );
        run_git(clone_dir.path(), &["config", "user.name", "Test"]);
        std::fs::write(clone_dir.path().join("remote-only.txt"), "new\n").unwrap();
        run_git(clone_dir.path(), &["add", "."]);
        run_git(
            clone_dir.path(),
            &["commit", "--quiet", "-m", "remote-only commit"],
        );
        run_git(clone_dir.path(), &["push", "--quiet", "origin", "main"]);

        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        assert!(wt.path.join("remote-only.txt").exists());

        // Regression: the new worktree's Changes pane must not report the
        // remote-only commit as a change, even though the main repo's local
        // `main` is still behind `origin/main` — the diff base is
        // `origin/<base>`, not the local branch ref (see `resolve_diff_base`
        // in git.rs).
        let changes = crate::git::branch_changes(&wt.path).unwrap();
        assert_eq!(changes.base.as_deref(), Some("main"));
        assert!(
            changes.files.is_empty(),
            "a fresh worktree branched off the fetched remote must be clean, got: {:?}",
            changes.files
        );
    }

    #[test]
    fn create_under_leaves_a_new_branch_without_an_upstream() {
        // Regression: git's `branch.autoSetupMerge` default makes
        // `worktree add -b <branch> origin/main` configure the new branch to
        // track `origin/main`. A fresh corral worktree must instead start out
        // with no upstream, so `git status`/`git pull`/`git push` don't target
        // the base branch before `force_push_branch`'s `-u` sets the real one.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");

        // Give `repo` an `origin` so `create_under` branches off the
        // remote-tracking `origin/main` rather than local `main`.
        let origin = tempfile::tempdir().unwrap();
        std::fs::remove_dir(origin.path()).unwrap();
        run_git(
            &repo,
            &[
                "clone",
                "--quiet",
                "--bare",
                ".",
                origin.path().to_str().unwrap(),
            ],
        );
        run_git(
            &repo,
            &["remote", "add", "origin", origin.path().to_str().unwrap()],
        );

        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        let output = std::process::Command::new("git")
            .args(["config", "--get", "branch.feat/weeding.merge"])
            .current_dir(&wt.path)
            .output()
            .unwrap();
        assert!(
            !output.status.success(),
            "fresh worktree branch must have no upstream, but branch.feat/weeding.merge was {:?}",
            String::from_utf8_lossy(&output.stdout)
        );
    }

    #[test]
    fn create_under_keeps_its_claude_symlink_out_of_the_changes_pane() {
        // Regression: corral symlinks `<worktree>/.claude` back to the main
        // repo's shared settings dir at creation. For a project that doesn't
        // gitignore `.claude` itself, that symlink would otherwise show up as
        // an untracked change in the Changes pane for the whole life of the
        // worktree. Masked on machines with a global `.claude` ignore; caught
        // on CI, which has none (see
        // create_under_branches_off_the_latest_fetched_remote_commit).
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");

        let wt = create_under_with_claude_link(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
            true,
        )
        .unwrap();

        assert!(wt.path.join(".claude").symlink_metadata().is_ok());
        let changes = crate::git::changed_files(&wt.path).unwrap();
        assert!(
            !changes.iter().any(|f| f.path == ".claude"),
            "corral's own .claude symlink must not show as an untracked change, got: {:?}",
            changes
        );
    }

    #[test]
    fn create_under_skips_the_claude_symlink_when_the_harness_is_not_claude() {
        // Only Claude Code reads `.claude`; a worktree created for OpenCode or
        // Pi must not get an empty `.claude` symlink (nor cause the main
        // repo's `.claude` to be created).
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");

        let wt = create_under_with_claude_link(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
            false,
        )
        .unwrap();

        assert!(wt.path.join(".claude").symlink_metadata().is_err());
        assert!(!repo.join(".claude").exists());
    }

    #[test]
    fn create_under_copies_configured_files_from_the_repo() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        std::fs::write(repo.join("CLAUDE.md"), "notes\n").unwrap();

        let project_settings = crate::project_settings::ProjectSettings {
            path: PathBuf::new(),
            copy_globs: vec!["CLAUDE.md".into()],
            setup_command: String::new(),
            ..Default::default()
        };
        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &project_settings,
        )
        .unwrap();

        assert_eq!(
            std::fs::read_to_string(wt.path.join("CLAUDE.md")).unwrap(),
            "notes\n"
        );
    }

    #[test]
    fn create_under_copies_files_matching_a_nested_glob_pattern() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        std::fs::create_dir_all(repo.join("docs")).unwrap();
        std::fs::write(repo.join("docs").join("guide.md"), "guide\n").unwrap();
        std::fs::write(repo.join("docs").join("notes.txt"), "skip me\n").unwrap();

        let project_settings = crate::project_settings::ProjectSettings {
            path: PathBuf::new(),
            copy_globs: vec!["docs/*.md".into()],
            setup_command: String::new(),
            ..Default::default()
        };
        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &project_settings,
        )
        .unwrap();

        assert_eq!(
            std::fs::read_to_string(wt.path.join("docs").join("guide.md")).unwrap(),
            "guide\n"
        );
        assert!(!wt.path.join("docs").join("notes.txt").exists());
    }

    #[test]
    fn create_under_never_copies_the_git_directory_even_with_a_catch_all_glob() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");

        let project_settings = crate::project_settings::ProjectSettings {
            path: PathBuf::new(),
            copy_globs: vec!["**/*".into()],
            setup_command: String::new(),
            ..Default::default()
        };
        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &project_settings,
        )
        .unwrap();

        // `git worktree add` already creates its own `.git` file/pointer;
        // the copy step must never overwrite it with the main repo's real
        // `.git` directory contents.
        assert!(wt.path.join(".git").exists());
        assert!(!wt.path.join(".git").is_dir());
    }

    #[test]
    fn create_under_checks_out_an_existing_branch_instead_of_recreating_it() {
        // Regression: the old create path treated *any* `worktree add -b`
        // failure as "branch exists" and retried with a plain checkout,
        // masking unrelated failures behind the fallback's error. Now the
        // branch-existence check is explicit, so a pre-existing branch (e.g.
        // from a prior worktree removed with `--keep-branch`) checks out its
        // current content rather than branching fresh off main.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        run_git(&repo, &["checkout", "--quiet", "-b", "feat/weeding"]);
        std::fs::write(repo.join("existing.txt"), "existing\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "--quiet", "-m", "existing branch work"]);
        run_git(&repo, &["checkout", "--quiet", "main"]);

        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        assert_eq!(wt.branch, "feat/weeding");
        // The worktree checked out the existing branch's content, which a
        // fresh branch off `main` would not have.
        assert!(wt.path.join("existing.txt").exists());
    }

    #[test]
    fn create_under_errors_if_repo_is_not_a_git_repo() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(source_root.path().join("corral")).unwrap();

        let result = create_under(
            &source_root.path().join("corral"),
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        );
        assert!(matches!(result, Err(Error::NotAGitRepo(_))));
    }

    #[test]
    fn create_under_errors_if_worktree_path_already_exists() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        std::fs::create_dir_all(worktrees_root.path().join("corral").join("weeding")).unwrap();

        let result = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        );
        assert!(matches!(result, Err(Error::WorktreeExists(_))));
    }

    #[test]
    fn list_under_returns_empty_for_a_missing_root() {
        let missing = tempfile::tempdir().unwrap();
        let root = missing.path().join("does-not-exist");
        assert!(list_under(&root).unwrap().is_empty());
    }

    #[test]
    fn list_under_finds_a_created_worktree() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        let found = list_under(worktrees_root.path()).unwrap();

        assert_eq!(found.len(), 1);
        assert_eq!(found[0].project, "corral");
        assert_eq!(found[0].feature, "weeding");
        assert_eq!(found[0].branch, "feat/weeding");
        assert_eq!(found[0].slug, "weeding");
    }

    #[test]
    fn list_under_returns_every_worktree_in_order_across_many_worktrees() {
        // Exercises the bounded status-fetch worker pool: every worktree must
        // come back, in `found` order, with a status — a dropped or reordered
        // slot (e.g. a panicked worker shrinking the results vec) would show
        // up here.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        let features = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
        for f in features {
            create_under(
                &repo,
                worktrees_root.path(),
                "corral",
                f,
                &crate::project_settings::ProjectSettings::default(),
            )
            .unwrap();
        }

        let found = list_under(worktrees_root.path()).unwrap();

        let got: Vec<&str> = found.iter().map(|w| w.feature.as_str()).collect();
        assert_eq!(got, features);
        assert!(found.iter().all(|w| w.status.is_some()));
    }

    #[test]
    fn list_feature_names_under_lists_physical_dirs_and_slug_symlinks() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "herding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        // A slug symlink (as `rename` creates) occupies a directory name under
        // `<project>/`, so it must be treated as "taken": `names::generate`
        // must not pick it, or a subsequent `create` of that name would fail
        // `WorktreeExists` (its `path.exists()` follows the symlink).
        std::os::unix::fs::symlink(
            worktrees_root.path().join("corral").join("weeding"),
            worktrees_root.path().join("corral").join("pretty-alias"),
        )
        .unwrap();

        let names = list_feature_names_under(worktrees_root.path(), "corral").unwrap();

        let expected: std::collections::HashSet<String> = [
            "weeding".to_string(),
            "herding".to_string(),
            "pretty-alias".to_string(),
        ]
        .into_iter()
        .collect();
        assert_eq!(names, expected);
    }

    #[test]
    fn list_under_includes_an_empty_note_for_a_fresh_worktree() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        let found = list_under(worktrees_root.path()).unwrap();

        assert_eq!(found[0].note, "");
    }

    /// Builds a minimal registered-projects `Store` containing exactly
    /// `names`, with otherwise-default `ProjectSettings` — enough for
    /// `filter_to_registered_projects`, which only inspects key membership.
    fn registered(names: &[&str]) -> crate::project_settings::Store {
        names
            .iter()
            .map(|name| {
                (
                    name.to_string(),
                    crate::project_settings::ProjectSettings::default(),
                )
            })
            .collect()
    }

    #[test]
    fn filter_to_registered_projects_keeps_worktrees_of_a_registered_project() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let found = list_under(worktrees_root.path()).unwrap();

        let filtered = filter_to_registered_projects(found, &registered(&["corral"]));

        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].project, "corral");
    }

    #[test]
    fn filter_to_registered_projects_drops_worktrees_of_an_unregistered_project() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let found = list_under(worktrees_root.path()).unwrap();

        // Simulates `remove_project` unregistering "corral" while its
        // worktree directory is deliberately left on disk.
        let filtered = filter_to_registered_projects(found, &registered(&["other-project"]));

        assert!(filtered.is_empty());
    }

    #[test]
    fn filter_to_registered_projects_with_empty_registry_drops_everything() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let found = list_under(worktrees_root.path()).unwrap();

        let filtered = filter_to_registered_projects(found, &registered(&[]));

        assert!(filtered.is_empty());
    }

    #[test]
    fn filter_to_registered_projects_drops_all_worktrees_of_the_same_unregistered_project() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "herding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let found = list_under(worktrees_root.path()).unwrap();
        assert_eq!(found.len(), 2);

        let filtered = filter_to_registered_projects(found, &registered(&["other-project"]));

        assert!(filtered.is_empty());
    }

    #[test]
    fn live_session_keys_matches_worktrees_on_disk() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        let found = list_under(worktrees_root.path()).unwrap();
        let keys = live_session_keys(&found);

        assert_eq!(keys.len(), 1);
        assert!(keys.contains(&agent_session::key("corral", "weeding")));
        // A worktree removed out-of-band no longer appears here, so
        // `agent_session::retain_keys` would drop its now-orphaned entry.
        assert!(!keys.contains(&agent_session::key("corral", "gone")));
    }

    #[test]
    fn list_under_orders_by_creation_time_not_name() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        // Named so alphabetical order would be the reverse of creation order.
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "zebra",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(10));
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "apple",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        let found = list_under(worktrees_root.path()).unwrap();

        let features: Vec<&str> = found.iter().map(|w| w.feature.as_str()).collect();
        assert_eq!(features, vec!["zebra", "apple"]);
    }

    #[test]
    fn rename_under_renames_branch_and_adds_a_slug_symlink() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        // `rename_under` below writes a real title into the developer's
        // actual `~/.local/share/corral` settings store (see the guard's
        // doc comment) — this guard clears it on drop, even if an
        // assertion below panics.
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };

        let renamed =
            rename_under(worktrees_root.path(), "corral", "weeding", "Herding Cats").unwrap();

        assert_eq!(renamed.slug, "herding-cats");
        assert_eq!(renamed.branch, "feat/herding-cats");
        assert_eq!(renamed.title, "Herding Cats");
        // Physical path is unchanged — only the branch and a cosmetic alias moved.
        assert_eq!(
            renamed.path,
            worktrees_root.path().join("corral").join("weeding")
        );
        assert!(
            worktrees_root
                .path()
                .join("corral")
                .join("herding-cats")
                .symlink_metadata()
                .is_ok()
        );
    }

    #[test]
    fn rename_through_a_symlinked_root_is_reflected_by_list() {
        // Regression: `list_under` looked up slug aliases by the raw
        // `read_dir` path, while `slug_symlinks` keyed them by the *resolved*
        // (canonicalized) symlink target. When the worktrees root itself
        // traverses a symlink (e.g. `~/source` -> an external drive), those
        // two spellings differ and every rename slug silently fell back to the
        // physical feature name.
        let real_root = tempfile::tempdir().unwrap();
        let link_parent = tempfile::tempdir().unwrap();
        let link_root = link_parent.path().join("worktrees");
        std::os::unix::fs::symlink(real_root.path(), &link_root).unwrap();

        let source_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            &link_root,
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };

        rename_under(&link_root, "corral", "weeding", "Herding Cats").unwrap();

        let found = list_under(&link_root).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].slug, "herding-cats");
    }

    #[test]
    fn rename_under_can_rename_the_same_worktree_twice() {
        // Regression: the second rename removed the *old slug*'s symlink,
        // but the physical directory keeps its original name, so there was no
        // `feature`-named link to remove — the first rename's alias survived,
        // `symlink()` hit `EEXIST`, and the branch had already moved. The
        // worktree ended up half-renamed. A rename from inside the same
        // directory (`corral rename` with no `--feature`) must work again.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };

        rename_under(
            worktrees_root.path(),
            "corral",
            "weeding",
            "Ticket Picker Sources",
        )
        .unwrap();
        let renamed =
            rename_under(worktrees_root.path(), "corral", "weeding", "Ticket Picker").unwrap();

        assert_eq!(renamed.slug, "ticket-picker");
        assert_eq!(renamed.branch, "feat/ticket-picker");
        assert_eq!(renamed.title, "Ticket Picker");
        // The second rename replaced the first alias rather than adding one.
        let project_root = worktrees_root.path().join("corral");
        let aliases: Vec<String> = std::fs::read_dir(&project_root)
            .unwrap()
            .map(|e| e.unwrap())
            .filter(|e| {
                e.path()
                    .symlink_metadata()
                    .unwrap()
                    .file_type()
                    .is_symlink()
            })
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(aliases, vec!["ticket-picker"]);

        let found = list_under(worktrees_root.path()).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].slug, "ticket-picker");
    }

    #[test]
    fn rename_under_to_the_current_slug_only_updates_the_title() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };

        rename_under(worktrees_root.path(), "corral", "weeding", "Herding Cats").unwrap();
        // Same slug, different capitalization — a pure title change must not
        // read as "worktree already exists" (its own alias occupies the path).
        let renamed =
            rename_under(worktrees_root.path(), "corral", "weeding", "herding CATS").unwrap();

        assert_eq!(renamed.slug, "herding-cats");
        assert_eq!(renamed.branch, "feat/herding-cats");
        assert_eq!(renamed.title, "herding CATS");
    }

    #[test]
    fn rename_under_back_to_the_physical_name_clears_the_stale_alias() {
        // Regression: renaming to a name whose slug is the physical `feature`
        // took an early branch that left any earlier alias in place, so
        // `list_under` (which derives the slug from the alias) kept reporting
        // the *old* renamed slug while `rename_under` returned the new one.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };

        rename_under(worktrees_root.path(), "corral", "weeding", "Herding Cats").unwrap();
        // Now back to a name whose slug equals the physical dir's own name.
        let renamed = rename_under(worktrees_root.path(), "corral", "weeding", "Weeding").unwrap();

        assert_eq!(renamed.slug, "weeding");
        assert_eq!(renamed.branch, "feat/weeding");
        assert_eq!(renamed.title, "Weeding");
        // The stale `herding-cats` alias is gone, not just ignored.
        let project_root = worktrees_root.path().join("corral");
        let has_alias = std::fs::read_dir(&project_root)
            .unwrap()
            .map(|e| e.unwrap())
            .any(|e| {
                e.path()
                    .symlink_metadata()
                    .unwrap()
                    .file_type()
                    .is_symlink()
            });
        assert!(
            !has_alias,
            "a slug alias should not survive a rename back to the physical name"
        );

        // And the list agrees with what the rename reported.
        let found = list_under(worktrees_root.path()).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].slug, "weeding");
    }

    #[test]
    fn from_path_finds_a_renamed_worktree_by_its_physical_directory() {
        // A renamed worktree is reachable from its original directory, which
        // is what `corral rename` (no `--feature`) resolves from.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };
        rename_under(worktrees_root.path(), "corral", "weeding", "Herding Cats").unwrap();

        let physical = worktrees_root.path().join("corral").join("weeding");
        let nested = physical.join("src");
        std::fs::create_dir_all(&nested).unwrap();
        let wt = Worktree::from_path_under(worktrees_root.path(), &nested).unwrap();
        assert_eq!(wt.feature, "weeding");
        assert_eq!(wt.slug, "herding-cats");
    }

    #[test]
    fn rename_under_errors_if_worktree_is_missing() {
        let worktrees_root = tempfile::tempdir().unwrap();
        let result = rename_under(worktrees_root.path(), "corral", "missing", "new-name");
        assert!(matches!(result, Err(Error::WorktreeNotFound(_))));
    }

    #[test]
    fn rename_under_refuses_a_slug_that_collides_with_a_sibling_before_mutating() {
        // Regression: the branch rename and slug-symlink swap aren't atomic,
        // so renaming onto a sibling's occupied name used to move the branch
        // and remove the old alias, then fail creating the new alias — leaving
        // the worktree half-renamed. The collision must be rejected up front.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "herding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };

        // "herding" is another worktree's physical directory.
        let result = rename_under(worktrees_root.path(), "corral", "weeding", "herding");
        assert!(matches!(result, Err(Error::WorktreeExists(_))));

        // Nothing mutated: the original branch and alias are intact.
        let found = list_under(worktrees_root.path()).unwrap();
        let weeding = found.iter().find(|w| w.feature == "weeding").unwrap();
        assert_eq!(weeding.branch, "feat/weeding");
        assert_eq!(weeding.slug, "weeding");
    }

    #[test]
    fn remove_under_deletes_the_worktree_directory() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        remove_under(&repo, worktrees_root.path(), "corral", "weeding", false).unwrap();

        assert!(
            !worktrees_root
                .path()
                .join("corral")
                .join("weeding")
                .exists()
        );
    }

    /// The two-phase split exists so the Tauri layer can hold its
    /// process-wide lifecycle lock only across `mutate`. `mutate` alone must
    /// therefore already leave the worktree gone (that's what every other
    /// removal in a queue waits on), while `finish` is the only part doing
    /// the slow cleanup — so a second removal can start the moment the first
    /// one's directory is gone, not when its network push is.
    #[test]
    fn removal_reports_a_branch_git_refused_to_delete() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        std::fs::write(wt.path.join("work.txt"), "unmerged").unwrap();
        run_git(&wt.path, &["add", "work.txt"]);
        run_git(&wt.path, &["commit", "--quiet", "-m", "work"]);

        let mut removal =
            removal_under(&repo, worktrees_root.path(), "corral", "weeding", true).unwrap();
        removal.mutate().unwrap();
        assert_eq!(removal.kept_branch(), Some(wt.branch.as_str()));
        removal.finish();
        // Still there: `-d` refused it, and nothing forced it.
        run_git(&repo, &["rev-parse", "--verify", "--quiet", &wt.branch]);
    }

    #[test]
    fn removal_reports_nothing_kept_for_a_merged_branch_or_when_not_asked() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        let settings = crate::project_settings::ProjectSettings::default();
        create_under(&repo, worktrees_root.path(), "corral", "merged", &settings).unwrap();
        let unmerged =
            create_under(&repo, worktrees_root.path(), "corral", "kept", &settings).unwrap();
        std::fs::write(unmerged.path.join("work.txt"), "unmerged").unwrap();
        run_git(&unmerged.path, &["add", "work.txt"]);
        run_git(&unmerged.path, &["commit", "--quiet", "-m", "work"]);

        // Nothing on the branch beyond main: `-d` takes it.
        let mut removal =
            removal_under(&repo, worktrees_root.path(), "corral", "merged", true).unwrap();
        removal.mutate().unwrap();
        assert_eq!(removal.kept_branch(), None);
        removal.finish();

        // Not asked to delete it: nothing was refused.
        let mut removal =
            removal_under(&repo, worktrees_root.path(), "corral", "kept", false).unwrap();
        removal.mutate().unwrap();
        assert_eq!(removal.kept_branch(), None);
        removal.finish();
    }

    #[test]
    fn removal_mutate_deletes_the_worktree_before_finish_runs() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        let mut removal =
            removal_under(&repo, worktrees_root.path(), "corral", "weeding", false).unwrap();
        removal.mutate().unwrap();

        assert!(
            !wt.path.exists(),
            "mutate must remove the directory itself, not defer it to finish"
        );
        // `finish` is best-effort cleanup and must not panic or undo anything.
        removal.finish();
        assert!(!wt.path.exists());
    }

    /// A failed `mutate` restores the slug alias it removed, so the row stays
    /// reachable by its displayed name and the repo is left as it was. A
    /// locked git worktree (`git worktree lock`) makes `git worktree remove`
    /// refuse without touching the directory — the realistic mid-removal
    /// failure.
    #[test]
    fn removal_abort_restores_the_slug_alias_after_a_failed_removal() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        let _title_guard = RealTitleStoreGuard {
            key: crate::agent_session::key("corral", "weeding"),
        };
        rename_under(worktrees_root.path(), "corral", "weeding", "Weeding Out").unwrap();
        let alias = worktrees_root.path().join("corral").join("weeding-out");
        assert!(alias.symlink_metadata().is_ok());

        run_git(&repo, &["worktree", "lock", wt.path.to_str().unwrap()]);
        // Asked to delete the branch too, so the failure below also shows a
        // removal that never got that far reports nothing kept.
        let mut removal =
            removal_under(&repo, worktrees_root.path(), "corral", "weeding", true).unwrap();
        assert!(
            removal.mutate().is_err(),
            "a locked worktree must refuse `git worktree remove`"
        );
        assert_eq!(removal.kept_branch(), None);
        // The alias was cleared by the time git failed...
        assert!(alias.symlink_metadata().is_err());
        // ...and a refusal must never fall back to deleting the directory:
        // `git worktree remove` refuses a *locked* worktree on purpose, and
        // force-deleting it would destroy exactly the checkout that lock
        // exists to protect.
        assert!(
            wt.path.exists(),
            "a refused removal must not delete the worktree's contents"
        );

        removal.abort();
        assert!(
            alias.symlink_metadata().is_ok(),
            "abort must put the slug alias back"
        );
        assert!(wt.path.exists(), "a refused removal leaves the worktree");
    }

    /// Regression: the remote-branch cleanup push must bypass `pre-push`
    /// hooks. `git push --delete` runs them too, and a repo whose hook runs a
    /// local CI gate (lint/build/clippy) would otherwise turn the Remove
    /// action into an apparent hang — the hook's output is captured by
    /// `git::git`, so the UI just spins with nothing to explain why. A hook
    /// that rejects the push would also leave the remote branch behind even
    /// though the local branch was already deleted.
    #[test]
    fn remove_under_deletes_remote_branch_without_running_pre_push_hooks() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let remote_root = tempfile::tempdir().unwrap();
        let remote = remote_root.path().join("origin.git");

        let repo = init_repo(source_root.path(), "corral");
        run_git(
            remote_root.path(),
            &["init", "--quiet", "--bare", remote.to_str().unwrap()],
        );
        run_git(
            &repo,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        run_git(&repo, &["push", "--quiet", "origin", "main"]);

        // Installed after the setup pushes so only the remove-path push is
        // subject to it. `exit 1` makes any hook-running push fail outright.
        let hook = repo.join(".git").join("hooks").join("pre-push");
        std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        std::fs::write(wt.path.join("work.txt"), "work\n").unwrap();
        run_git(&wt.path, &["add", "."]);
        run_git(&wt.path, &["commit", "--quiet", "-m", "work"]);
        // `-u` gives the branch an upstream equal to its own tip, so
        // `git branch -d` treats it as merged and the remote-delete push is
        // actually reached (`--no-verify` bypasses the failing hook here).
        run_git(
            &wt.path,
            &[
                "push",
                "--quiet",
                "--no-verify",
                "-u",
                "origin",
                "feat/weeding",
            ],
        );
        assert!(
            git::git(
                &repo,
                &["rev-parse", "--verify", "refs/remotes/origin/feat/weeding"]
            )
            .is_ok(),
            "precondition: remote branch exists"
        );

        remove_under(&repo, worktrees_root.path(), "corral", "weeding", true).unwrap();

        // Registered and readable — a real checkout, not a leftover — so the
        // local branch goes even though the remote has it: "Also delete
        // branch" for a live worktree is informed consent, and `finish`
        // mirrors the deletion on the remote (no `origin/` ref is left to
        // point at a deleted remote branch).
        assert!(
            git::git(
                &repo,
                &["rev-parse", "--verify", "refs/remotes/origin/feat/weeding"]
            )
            .is_err(),
            "the remote cleanup is `finish`'s, and it must run without the pre-push hook"
        );
    }

    #[test]
    fn remove_under_removes_a_stale_non_git_directory_directly() {
        let worktrees_root = tempfile::tempdir().unwrap();
        let stale = worktrees_root.path().join("corral").join("weeding");
        std::fs::create_dir_all(&stale).unwrap();
        // No repo needed for this path: a directory with no `.git` is deleted
        // outright, without shelling out to `git worktree remove`.
        let unused_repo = worktrees_root.path().join("unused-repo");

        remove_under(
            &unused_repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            false,
        )
        .unwrap();

        assert!(!stale.exists());
    }

    #[test]
    fn remove_under_removes_a_stale_non_git_directory_that_still_has_contents() {
        // The shape every one of these leftovers actually has: some ignored
        // build directory (a Vite dep cache, a `target/`) survived whatever
        // deleted the checkout. Uses a real repo so the cleanup is observable:
        // an orphaned branch left over from the deleted checkout must be gone
        // afterwards, which a test with a non-existent repo could never tell
        // (it would pass with the cleanup deleted entirely).
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        // `branch -d` is a merge check: an orphan only proves deletion if it
        // is merged (which the real case — a wiped merged worktree — is).
        run_git(&repo, &["branch", "feat/weeding", "main"]);
        let stale = worktrees_root.path().join("corral").join("weeding");
        std::fs::create_dir_all(stale.join("node_modules/.vite/deps")).unwrap();
        std::fs::write(stale.join("node_modules/.vite/deps/chunk.js"), "x\n").unwrap();

        remove_under(&repo, worktrees_root.path(), "corral", "weeding", true).unwrap();

        assert!(!stale.exists());
        assert!(
            git::git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/heads/feat/weeding"
                ]
            )
            .is_err(),
            "the orphaned branch should have been deleted"
        );
    }

    #[test]
    fn remove_under_keeps_a_leftover_directorys_branch_when_not_asked_to_delete_it() {
        // "Also delete branch" is hidden for a leftover row (the UI says "Just
        // a delete; no branch."), and its default is checked — so the guard
        // must read `delete_branch`, or the UI's promise is a lie.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        run_git(&repo, &["branch", "feat/weeding", "main"]);
        let stale = worktrees_root.path().join("corral").join("weeding");
        std::fs::create_dir_all(&stale).unwrap();

        remove_under(&repo, worktrees_root.path(), "corral", "weeding", false).unwrap();

        assert!(!stale.exists());
        assert!(
            git::git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/heads/feat/weeding"
                ]
            )
            .is_ok(),
            "the branch must survive when delete_branch is false"
        );
    }

    #[test]
    fn remove_under_keeps_a_branch_the_remote_has_but_this_clone_never_fetched() {
        // Regression: the push probe used to read the *local*
        // `refs/remotes/origin/<branch>`, so a branch pushed from another
        // machine (never fetched here) read as unpushed and was deleted —
        // leaving the remote's branch unmirrored and `finish`'s push a no-op.
        // The remote is the authority, so this must survive with the local
        // tracking ref removed.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let remote_root = tempfile::tempdir().unwrap();
        let remote = remote_root.path().join("origin.git");

        let repo = init_repo(source_root.path(), "corral");
        run_git(
            remote_root.path(),
            &["init", "--quiet", "--bare", remote.to_str().unwrap()],
        );
        run_git(
            &repo,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        run_git(&repo, &["push", "--quiet", "origin", "main"]);
        run_git(&repo, &["branch", "feat/weeding", "main"]);
        // On the remote, but no local `origin/feat/weeding` ref exists.
        run_git(&repo, &["push", "--quiet", "origin", "feat/weeding"]);

        let stale = worktrees_root.path().join("corral").join("weeding");
        std::fs::create_dir_all(&stale).unwrap();
        remove_under(&repo, worktrees_root.path(), "corral", "weeding", true).unwrap();

        assert!(
            git::git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/heads/feat/weeding"
                ]
            )
            .is_ok(),
            "a branch the remote has must not be deleted"
        );
    }

    #[test]
    fn remove_under_refuses_to_delete_a_branch_when_the_remote_is_unreachable() {
        // "Can't tell" is not "unpushed": a dead remote (network down, expired
        // auth) must leave the branch alone rather than guess.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        run_git(&repo, &["branch", "feat/weeding", "main"]);
        run_git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                worktrees_root.path().join("gone.git").to_str().unwrap(),
            ],
        );
        let stale = worktrees_root.path().join("corral").join("weeding");
        std::fs::create_dir_all(&stale).unwrap();

        remove_under(&repo, worktrees_root.path(), "corral", "weeding", true).unwrap();

        assert!(
            git::git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/heads/feat/weeding"
                ]
            )
            .is_ok(),
            "an unreachable remote must keep the branch"
        );
    }

    #[test]
    fn remove_under_takes_a_damaged_checkout_through_git_not_a_plain_delete() {
        // Regression: classification used to be `!path/.git exists`, so a
        // *registered* checkout whose `.git` file was lost had its whole
        // directory deleted as if it were a leftover — uncommitted work
        // included. It's still a worktree to git, so removal goes through
        // `git worktree remove`, which also forgets the registration by
        // itself.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        std::fs::write(wt.path.join("unsaved.txt"), "note to self\n").unwrap();
        // Lose the `.git` pointer, keep everything else — the damaged shape.
        std::fs::remove_file(wt.path.join(".git")).unwrap();

        remove_under(&repo, worktrees_root.path(), "corral", "weeding", false).unwrap();

        assert!(!wt.path.exists());
        assert!(
            !git::git(&repo, &["worktree", "list"])
                .unwrap()
                .contains("weeding"),
            "git's own removal should have dropped the registration"
        );
    }

    #[test]
    fn remove_under_deletes_a_pushed_leftover_branch_when_asked() {
        // The real-world shape (registration still there, checkout's `.git`
        // gone) with "Also delete branch" checked: the local branch goes
        // *and* `finish` is still owed the remote cleanup, because `mutate`
        // must route this branch into `finish` rather than silently nulling
        // it — the bug an earlier `rev-parse refs/remotes/origin/...` guard
        // introduced by refusing the delete.
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let remote_root = tempfile::tempdir().unwrap();
        let remote = remote_root.path().join("origin.git");

        let repo = init_repo(source_root.path(), "corral");
        run_git(
            remote_root.path(),
            &["init", "--quiet", "--bare", remote.to_str().unwrap()],
        );
        run_git(
            &repo,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        );
        run_git(&repo, &["push", "--quiet", "origin", "main"]);

        let wt = create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();
        run_git(
            &wt.path,
            &["push", "--quiet", "-u", "origin", "feat/weeding"],
        );
        std::fs::remove_file(wt.path.join(".git")).unwrap();

        remove_under(&repo, worktrees_root.path(), "corral", "weeding", true).unwrap();

        // The registry entry is dropped (that is what made this a leftover
        // rather than a checkout), and so is the branch — `delete_branch` was
        // asked for, and `finish` mirrors that on the remote.
        assert!(
            !git::git(&repo, &["worktree", "list"])
                .unwrap()
                .contains("weeding"),
            "the stale registration should be pruned"
        );
        assert!(
            git::git(
                &repo,
                &[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    "refs/heads/feat/weeding"
                ]
            )
            .is_err(),
            "an explicitly-deleted branch goes even if it was pushed"
        );
    }

    #[test]
    fn worktree_serializes_its_status_error_for_the_ui() {
        // The middle pane's "What git said" is this field crossing IPC as
        // `status_error` — a rename or a `skip_serializing_if` here would leave
        // that card empty with nothing else failing.
        let json = serde_json::to_value(Worktree {
            project: "corral".into(),
            feature: "grading".into(),
            slug: "grading".into(),
            branch: "feat/grading".into(),
            path: PathBuf::from("/tmp/grading"),
            status: None,
            status_error: Some("git failed: fatal: not a git repository".into()),
            has_resumable_session: false,
            note: String::new(),
            title: String::new(),
            pr_state: None,
            pr_checks: None,
            has_setup_command: false,
        })
        .unwrap();
        assert_eq!(
            json["status_error"],
            "git failed: fatal: not a git repository"
        );
        assert!(json["status"].is_null());
    }

    #[test]
    fn worktree_omits_an_absent_status_error() {
        // A healthy worktree's payload (which the poll cache and the frontend's
        // fixtures are full of) must stay exactly as it was.
        let json = serde_json::to_value(Worktree {
            project: "corral".into(),
            feature: "grading".into(),
            slug: "grading".into(),
            branch: "feat/grading".into(),
            path: PathBuf::from("/tmp/grading"),
            status: None,
            status_error: None,
            has_resumable_session: false,
            note: String::new(),
            title: String::new(),
            pr_state: None,
            pr_checks: None,
            has_setup_command: false,
        })
        .unwrap();
        assert!(json.get("status_error").is_none());
    }

    #[test]
    fn worktree_parses_without_a_status_error() {
        // Old on-disk/emitted payloads predate the field: `#[serde(default)]`
        // must keep them readable.
        let json = r#"{
            "project": "corral", "feature": "grading", "slug": "grading",
            "branch": "feat/grading", "path": "/tmp/grading", "status": null,
            "has_resumable_session": false, "note": "", "title": ""
        }"#;
        let wt: Worktree = serde_json::from_str(json).unwrap();
        assert_eq!(wt.status_error, None);
    }

    #[test]
    fn list_under_reports_why_a_leftover_directory_has_no_status() {
        // What the UI's "not a git repository" state is built from: the
        // directory is listed (the user can still remove it from the sidebar),
        // with no git status and the git error saying why.
        let worktrees_root = tempfile::tempdir().unwrap();
        let stale = worktrees_root.path().join("corral").join("weeding");
        std::fs::create_dir_all(&stale).unwrap();

        let found = list_under(worktrees_root.path()).unwrap();

        assert_eq!(found.len(), 1);
        assert!(found[0].status.is_none());
        let reason = found[0]
            .status_error
            .as_deref()
            .expect("a statusless worktree should say why");
        assert!(
            reason.contains("not a git repository"),
            "unexpected reason: {reason}"
        );
    }

    #[test]
    fn list_under_reports_no_error_for_a_real_worktree() {
        let source_root = tempfile::tempdir().unwrap();
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = init_repo(source_root.path(), "corral");
        create_under(
            &repo,
            worktrees_root.path(),
            "corral",
            "weeding",
            &crate::project_settings::ProjectSettings::default(),
        )
        .unwrap();

        let found = list_under(worktrees_root.path()).unwrap();

        assert!(found[0].status.is_some());
        assert_eq!(found[0].status_error, None);
    }

    #[test]
    fn worktree_records_parses_paths_and_branches() {
        let porcelain = "worktree /Users/me/source/corral\nHEAD abc\nbranch refs/heads/main\n\n\
                         worktree /Users/me/corral/corral/weeding\nHEAD def\n\
                         branch refs/heads/feat/weeding\n\n\
                         worktree /Users/me/corral/corral/detached\nHEAD 111\ndetached\n\n\
                         worktree /Users/me/corral/corral/gone\nHEAD 222\n\
                         branch refs/heads/feat/gone\nprunable gitdir file points to non-existent location\n\n";
        assert_eq!(
            worktree_records(porcelain),
            vec![
                WorktreeRecord {
                    worktree: "/Users/me/source/corral".into(),
                    branch: Some("main".into()),
                    prunable: false,
                },
                WorktreeRecord {
                    worktree: "/Users/me/corral/corral/weeding".into(),
                    branch: Some("feat/weeding".into()),
                    prunable: false,
                },
                WorktreeRecord {
                    worktree: "/Users/me/corral/corral/detached".into(),
                    branch: None,
                    prunable: false,
                },
                // `prunable <reason>` — a record git itself won't act on.
                WorktreeRecord {
                    worktree: "/Users/me/corral/corral/gone".into(),
                    branch: Some("feat/gone".into()),
                    prunable: true,
                },
            ]
        );
    }

    #[test]
    fn remove_under_errors_if_worktree_is_missing() {
        let worktrees_root = tempfile::tempdir().unwrap();
        let repo = worktrees_root.path().join("unused-repo");
        let result = remove_under(&repo, worktrees_root.path(), "corral", "missing", false);
        assert!(matches!(result, Err(Error::WorktreeNotFound(_))));
    }

    #[test]
    fn slug_symlinks_maps_target_to_alias_name() {
        let dir = tempfile::tempdir().unwrap();
        let worktree = dir.path().join("physical-feature");
        std::fs::create_dir(&worktree).unwrap();
        std::os::unix::fs::symlink(&worktree, dir.path().join("pretty-alias")).unwrap();

        let map = slug_symlinks(dir.path()).unwrap();
        assert_eq!(
            map.get(&std::fs::canonicalize(&worktree).unwrap()),
            Some(&"pretty-alias".to_string())
        );
    }

    #[test]
    fn slug_symlinks_ignores_plain_directories() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("not-a-symlink")).unwrap();

        let map = slug_symlinks(dir.path()).unwrap();
        assert!(map.is_empty());
    }

    #[test]
    fn slug_symlinks_skips_dangling_symlink() {
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(
            dir.path().join("does-not-exist"),
            dir.path().join("dangling"),
        )
        .unwrap();

        let map = slug_symlinks(dir.path()).unwrap();
        assert!(map.is_empty());
    }

    #[test]
    fn remove_slug_symlink_removes_matching_alias_only() {
        let dir = tempfile::tempdir().unwrap();
        let target_a = dir.path().join("worktree-a");
        let target_b = dir.path().join("worktree-b");
        std::fs::create_dir(&target_a).unwrap();
        std::fs::create_dir(&target_b).unwrap();
        std::os::unix::fs::symlink(&target_a, dir.path().join("alias-a")).unwrap();
        std::os::unix::fs::symlink(&target_b, dir.path().join("alias-b")).unwrap();

        remove_slug_symlink(dir.path(), &target_a).unwrap();

        assert!(!dir.path().join("alias-a").exists());
        assert!(dir.path().join("alias-b").symlink_metadata().is_ok());
    }

    #[test]
    fn remove_slug_symlink_on_missing_root_is_a_noop() {
        let dir = tempfile::tempdir().unwrap();
        let missing_root = dir.path().join("does-not-exist");
        remove_slug_symlink(&missing_root, &dir.path().join("whatever")).unwrap();
    }

    #[test]
    fn remove_slug_symlink_no_match_leaves_symlinks_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("worktree");
        std::fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, dir.path().join("alias")).unwrap();

        remove_slug_symlink(dir.path(), &dir.path().join("some-other-target")).unwrap();

        assert!(dir.path().join("alias").symlink_metadata().is_ok());
    }

    #[test]
    fn remove_slug_symlink_resolves_a_target_spelled_through_a_symlinked_root() {
        // Regression: `remove_slug_symlink` compared each symlink's
        // canonicalized target against the raw `target` passed in, so a target
        // spelled through a symlinked ancestor never matched and the alias was
        // left behind (dangling) after the worktree was removed.
        let real = tempfile::tempdir().unwrap();
        let link_parent = tempfile::tempdir().unwrap();
        let link = link_parent.path().join("root");
        std::os::unix::fs::symlink(real.path(), &link).unwrap();
        let project_root = link.join("corral");
        std::fs::create_dir_all(&project_root).unwrap();
        let target = link.join("corral").join("weeding");
        std::fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(&target, project_root.join("alias")).unwrap();

        remove_slug_symlink(&project_root, &target).unwrap();

        assert!(!project_root.join("alias").exists());
    }
}
