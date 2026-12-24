//! Worktree lifecycle + git-diff commands — adapters over `corral_core::worktree`
//! and `corral_core::git`.

use corral_core::worktree::{self, Worktree};
use tauri::Manager;

use super::StrErr;
use super::worktree_lock;
use crate::resolve_worktree_path as resolve;

/// `async` + `spawn_blocking` (see `merge_worktree` below): `worktree::list`
/// runs a full `git status` scan for every worktree across every project, and
/// a blocking command runs inline on the GTK main-loop thread — so a large
/// repo / many worktrees froze the UI on every refresh. The (cheap) PR-cache
/// lookup stays on the calling thread once the scan returns.
#[tauri::command]
pub async fn list_worktrees(
    pr_cache: tauri::State<'_, crate::pr_poll::PrPollCache>,
) -> Result<Vec<Worktree>, String> {
    let mut worktrees = tauri::async_runtime::spawn_blocking(worktree::list)
        .await
        .map_err(|e| e.to_string())?
        .str_err()?;
    // Hide worktrees whose removal is still finishing (the remote-branch
    // push). The frontend dropped those rows optimistically; without this a
    // reload landing before the deletion completes would put them back, and
    // they'd vanish a second time when the push finally returned.
    worktrees.retain(|wt| {
        let key = corral_core::agent_session::key(&wt.project, &wt.feature);
        !worktree_lock::is_removing(&key)
    });
    for wt in &mut worktrees {
        let id = corral_core::agent_session::key(&wt.project, &wt.feature);
        // Branch-checked: the poll cache is keyed `project/feature`, and a
        // re-created worktree can reuse that name on a different branch. See
        // `CachedPr::branch` — attaching the old PR here is how a card ends up
        // headlining someone else's PR.
        let branch = wt.status.as_ref().map(|s| s.branch.as_str());
        if let Some(cached) = branch.and_then(|b| pr_cache.get_for_branch(&id, b)) {
            wt.pr_state = Some(cached.info);
            wt.pr_checks = cached.checks;
        }
    }
    Ok(worktrees)
}

#[tauri::command]
pub fn set_worktree_note(project: String, feature: String, note: String) -> Result<(), String> {
    corral_core::worktree_notes::set(&corral_core::agent_session::key(&project, &feature), &note)
        .str_err()
}

/// The code-review findings the agent published for this worktree, rendered
/// inline in the Diff view. Read on every diff open, so it's a cheap store
/// read rather than a git scan.
#[tauri::command]
pub fn worktree_review_findings(
    project: String,
    feature: String,
) -> Result<Vec<corral_core::review_findings::Finding>, String> {
    corral_core::review_findings::get(&corral_core::agent_session::key(&project, &feature))
        .str_err()
}

/// Finding ids the user has dismissed for this worktree — filtered out of the
/// Diff view but kept in the store, so dismissing is reversible and a
/// re-publish doesn't resurrect anything.
#[tauri::command]
pub fn worktree_review_dismissed(project: String, feature: String) -> Result<Vec<String>, String> {
    corral_core::review_findings::dismissed(&corral_core::agent_session::key(&project, &feature))
        .str_err()
}

/// Dismiss one finding by its `finding_id` (`path:line:title:occurrence`).
#[tauri::command]
pub fn dismiss_review_finding(project: String, feature: String, id: String) -> Result<(), String> {
    corral_core::review_findings::dismiss(&corral_core::agent_session::key(&project, &feature), &id)
        .str_err()
}

/// Every file this branch changed relative to its base, for the Changes pane.
///
/// `async` + `spawn_blocking` for the same reason as `list_worktrees`:
/// `branch_changes` shells out to `git` several times (diff, numstat, log)
/// against the base, which must not run inline on the GTK main thread — on a
/// large worktree it froze the whole window, not just the pane waiting.
#[tauri::command]
pub async fn branch_changes(
    project: String,
    feature: String,
) -> Result<corral_core::git::BranchChanges, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = resolve(&project, &feature)?;
        corral_core::git::branch_changes(&path).str_err()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What a code review of this worktree covers: the branch the diff is taken
/// against and every file that's part of it, with line counts — the same
/// `branch_changes` scan the Changes pane renders, reshaped for the review
/// prompt. A self-review shouldn't have to infer the base branch or re-run
/// `git diff --stat` before it can start, and the file list (with sizes) is
/// what tells an agent where to spend its attention on a big branch.
///
/// `async` + `spawn_blocking` for the same reason as `list_worktrees`:
/// `branch_changes` shells out to `git` several times per call, which must not
/// run inline on the GTK main thread.
#[tauri::command]
pub async fn review_scope(
    project: String,
    feature: String,
) -> Result<corral_core::review::ReviewScope, String> {
    let wt = resolve(&project, &feature)?;
    tauri::async_runtime::spawn_blocking(move || corral_core::review::scope(&wt).str_err())
        .await
        .map_err(|e| e.to_string())?
}

/// Whether the Changes pane should preview `path` as an image rather than
/// open a (binary) text diff for it. Delegates to `files::is_image_path` so
/// the answer matches exactly what `read_worktree_file` returns as
/// `FileContent::Image`.
#[tauri::command]
pub fn is_image_file(path: String) -> bool {
    corral_core::files::is_image_path(&path)
}

/// One file's diff text. `async` + `spawn_blocking` because clicking through
/// the Changes list fires this per row, and each call is a `git diff`
/// subprocess — inline on the GTK main thread that meant every click stuttered.
#[tauri::command]
pub async fn file_diff(project: String, feature: String, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let wt = resolve(&project, &feature)?;
        corral_core::git::file_diff(&wt, &path).str_err()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Discard uncommitted changes to a single file (restoring it to `HEAD`, or
/// deleting it if untracked/new). Destructive — the frontend confirms with the
/// user before calling this.
///
/// `async` + `spawn_blocking`: reverting is a `git checkout`/`git restore`
/// subprocess, and this is the one command in the family that *writes* to the
/// repo — a frozen window during it also hides what failed.
#[tauri::command]
pub async fn revert_file(
    project: String,
    feature: String,
    path: String,
    old_path: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let wt = resolve(&project, &feature)?;
        corral_core::git::revert_file(&wt, &path, old_path.as_deref()).str_err()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stage a single file's whole working-tree change into the index (new,
/// modified, deleted, or a rename whose `old_path` is passed along). `async` +
/// `spawn_blocking` like `revert_file`: it writes to the repo via `git`.
#[tauri::command]
pub async fn stage_file(
    project: String,
    feature: String,
    path: String,
    old_path: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let wt = resolve(&project, &feature)?;
        corral_core::git::stage_file(&wt, &path, old_path.as_deref()).str_err()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Unstage a single file: put its index entry back to `HEAD`, leaving the
/// working-tree change alone. `async` + `spawn_blocking` like `stage_file`.
#[tauri::command]
pub async fn unstage_file(
    project: String,
    feature: String,
    path: String,
    old_path: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let wt = resolve(&project, &feature)?;
        corral_core::git::unstage_file(&wt, &path, old_path.as_deref()).str_err()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `async` + `spawn_blocking` (see `merge_worktree`): beyond listing the
/// directory, building the [`crate::files_cache::FilesIndexCache`] entry runs
/// `git` over the whole worktree, which is too much for the GTK main thread.
/// The index itself is cached (see `files_cache`), so only the first expand
/// pays for it.
#[tauri::command]
pub async fn list_worktree_dir(
    cache: tauri::State<'_, crate::files_cache::FilesIndexCache>,
    project: String,
    feature: String,
    path: String,
) -> Result<Vec<corral_core::files::FileEntry>, String> {
    let cache = cache.inner().clone();
    let key = corral_core::agent_session::key(&project, &feature);
    tauri::async_runtime::spawn_blocking(move || {
        let wt = resolve(&project, &feature)?;
        let index = cache.get_or_build(&key, &wt);
        corral_core::files::list_dir_in(&index, &wt, &path).str_err()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One file's contents for the File tab / diff viewer.
/// `async` + `spawn_blocking`: the read walks in from a user gesture and can
/// be a large file, so it belongs off the GTK main thread like the rest.
#[tauri::command]
pub async fn read_worktree_file(
    project: String,
    feature: String,
    path: String,
) -> Result<corral_core::files::FileContent, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let wt = resolve(&project, &feature)?;
        corral_core::files::read_file(&wt, &path).str_err()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Re-fetches just one worktree's `GitStatus` — the lightweight counterpart
/// to `list_worktrees` (which recomputes status for every worktree across
/// every project). Used by `worktree_watch.rs`'s file-watcher event so a
/// commit made inside the currently-selected worktree updates its
/// merge/PR-button state live, without the cost of a full reload.
/// `Ok(None)` (rather than an error) if the path isn't a readable git repo,
/// matching `Worktree.status`'s existing best-effort semantics.
/// `async` + `spawn_blocking` (see `merge_worktree` below): `git::status` walks
/// and stats the working tree, and this is invoked from the file-watcher on
/// every relevant fs event — running it inline on the GTK main thread made
/// file changes in a large worktree cause UI jank.
///
/// Also invalidates the worktree's cached
/// [`crate::files_cache::FilesIndexCache`] entry: this is what the watcher
/// calls when git metadata changes, and the Files tree's
/// tracked/untracked/ignored split is derived from exactly that.
///
/// The invalidate is order-independent for any scan whose git read *starts*
/// after the change is visible. `FilesIndexCache` keeps a per-key generation
/// that `invalidate` bumps, and a `list_worktree_dir` expand only caches the
/// index it built if that generation hasn't moved meanwhile (see
/// `files_cache`). So an expand already in flight can't re-insert an index
/// read from the pre-commit tree, whatever order this call and that scan run
/// in — and the scan no longer holds the cache lock, so an invalidate can't
/// park behind it. (A scan whose git child processes already read the old
/// tree before the change landed is inherently undetectable; the generation
/// only orders the *cache write* against the invalidate.)
#[tauri::command]
pub async fn refresh_worktree_status(
    cache: tauri::State<'_, crate::files_cache::FilesIndexCache>,
    project: String,
    feature: String,
) -> Result<Option<corral_core::git::GitStatus>, String> {
    let path = resolve(&project, &feature)?;
    let cache = cache.inner().clone();
    let key = corral_core::agent_session::key(&project, &feature);
    tauri::async_runtime::spawn_blocking(move || {
        let status = corral_core::git::status(&path).ok();
        cache.invalidate(&key);
        status
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn watch_worktree(
    state: tauri::State<crate::worktree_watch::WorktreeWatch>,
    project: String,
    feature: String,
) -> Result<(), String> {
    let root = resolve(&project, &feature)?;
    state.switch(project, feature, root);
    Ok(())
}

/// `async` + `spawn_blocking` for the same reason as `merge_worktree` below:
/// `worktree::create` does a best-effort network `git fetch` before branching
/// (see `worktree::create_under`), and Tauri runs a *non-async* command inline
/// on the GTK main-loop thread — so a slow or unreachable remote froze the
/// whole UI for the duration of the fetch. `spawn_blocking` moves the git work
/// onto tokio's blocking pool and frees the main thread to keep painting.
#[tauri::command]
pub async fn create_worktree(
    app: tauri::AppHandle,
    provision_registry: tauri::State<'_, crate::commands::provision::Registry>,
    project: String,
    feature: Option<String>,
) -> Result<Worktree, String> {
    let feature = match feature.filter(|f| !f.is_empty()) {
        Some(f) => f,
        None => corral_core::names::generate(&project).str_err()?,
    };
    let project_settings = corral_core::project_settings::get(&project).str_err()?;
    let setup_command = project_settings.setup_command.trim().to_string();
    // Only auto-start when the project hasn't opted out: the command stays
    // configured either way, and the Setup tab's Re-run button can still run
    // it on demand (see `rerun_provision`).
    let run_setup = project_settings.auto_setup && !setup_command.is_empty();
    let key = corral_core::agent_session::key(&project, &feature);

    let create_project = project.clone();
    let create_feature = feature.clone();
    // Under the lifecycle lock: a removal in flight must not pull the repo's
    // worktree registration out from under the `git worktree add` (see
    // `worktree_lock`). A bulk delete therefore queues creates behind itself,
    // much like git would queue its own ref updates.
    let wt = tauri::async_runtime::spawn_blocking(move || {
        let _lock = worktree_lock::hold();
        worktree::create(&create_project, &create_feature)
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()?;

    if run_setup {
        crate::commands::provision::start(app, &provision_registry, key, &wt.path, setup_command);
    }
    Ok(wt)
}

/// `async` + `spawn_blocking` for the same reason as `merge_worktree` below:
/// `worktree::remove` now shells out to real `git push` (network) and runs
/// opencode's `session list`/`session delete` to clear the harness's session
/// store, so it must not run on the GTK main-loop thread. The in-memory agent-session,
/// provision, and run registries are stopped first (fast, on the calling
/// thread) before any `.await`, since `State` handles can't be held across an
/// await point — and the running agent must be killed before its worktree
/// directory disappears out from under it.
///
/// **Bulk deletes queue here, and that is fine.** Every call takes the
/// per-machine [`worktree_lock`] around the git/fs half of the removal
/// (`worktree::Removal::mutate`), so N clicks fire N concurrent invokes that
/// serialize on that lock instead of racing git's worktree registration — and
/// only for the short part. Each one's slow cleanup (the remote-branch push,
/// opencode's session sweep) runs after the lock is released
/// (`Mutated::finish`), so removals don't queue behind each other's network
/// round-trips. A removal that fails puts its slug alias back and reports its
/// error without touching anything else.
///
/// Returns the branch the user asked to delete that git kept (unmerged, so
/// `git branch -d` refused), or `None`.
#[tauri::command]
pub async fn remove_worktree(
    app: tauri::AppHandle,
    session_registry: tauri::State<'_, crate::commands::session::SessionRegistry>,
    provision_registry: tauri::State<'_, crate::commands::provision::Registry>,
    run_registry: tauri::State<'_, crate::commands::run::Registry>,
    project: String,
    feature: String,
    delete_branch: bool,
) -> Result<Option<String>, String> {
    let key = corral_core::agent_session::key(&project, &feature);
    crate::commands::session::kill_session_best_effort(&app, &session_registry, &key);
    // A future worktree can reuse this key; its Files tree must not inherit
    // the removed one's git answers.
    app.state::<crate::files_cache::FilesIndexCache>()
        .invalidate(&key);
    crate::commands::provision::stop_and_remove(&provision_registry, &key);
    crate::commands::run::stop_and_remove(&run_registry, &key);

    // Claim the row before anything slow happens, so a `list_worktrees` that
    // races this call can't hand the row back to the sidebar. Released when
    // the removal ends, whichever way — a failure must reappear.
    let claim = worktree_lock::Claim::held(key.clone());

    // Plan first, outside the lock: a worktree that's already gone (a double
    // click, or a duplicate row) fails here instead of queueing behind every
    // other removal just to report it.
    let removal = tauri::async_runtime::spawn_blocking(move || {
        worktree::prepare_removal(&project, &feature, delete_branch)
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()?;

    // The whole removal — lock, git, then the unlocked cleanup — runs in one
    // blocking task, so a queued removal parks a blocking-pool thread, not a
    // Tokio worker (the pool grows past its base size when queued work
    // accumulates, which is exactly the bulk-delete case).
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let mut removal = removal;
        let lock = worktree_lock::hold();
        let result = removal.mutate();
        drop(lock);
        // The claim's job is done once the directory is gone: from here on
        // `list_worktrees` can't find the row to hand back, whether or not
        // `finish` is still running. Releasing it before `finish` keeps the
        // row hidden for the git/fs work only, not for the remote push's
        // network timeout — which on an unreachable remote can be many
        // seconds with nothing left to show the user anyway.
        match result {
            Ok(()) => {
                drop(claim);
                // Read before `finish` consumes the plan: the branch the user
                // asked to delete that git kept, for the frontend to report.
                let kept = removal.kept_branch().map(str::to_owned);
                removal.finish();
                Ok(kept)
            }
            Err(e) => {
                drop(claim);
                removal.abort();
                Err(e)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    joined.str_err()
}

/// `async` + `spawn_blocking` (see `merge_worktree`): renaming moves the
/// worktree directory on disk and renames its branch, both real `git`/fs work
/// that would otherwise run inline on the GTK main thread. The body stays a
/// single closure because `rename` already returns the new state.
#[tauri::command]
pub async fn rename_worktree(
    project: String,
    feature: String,
    new_name: String,
) -> Result<Worktree, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = worktree_lock::hold();
        worktree::rename(&project, &feature, &new_name)
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()
}

/// `async` + `spawn_blocking` rather than a plain synchronous command: Tauri
/// runs blocking commands inline on whatever thread dispatches the IPC
/// message (see `body_blocking` in `tauri-macros`, which calls the command
/// directly with no thread hop) — on Linux that's the same GTK main loop
/// thread the webview paints on. `merge_into_base` shells out to real `git`
/// (network fetch + push), so without this the whole UI freezes — no
/// repaints, no click handling, nothing — until the rebase/push completes.
/// `spawn_blocking` moves that work onto tokio's dedicated blocking-thread
/// pool, freeing the main thread to keep rendering while it runs.
#[tauri::command]
pub async fn merge_worktree(
    project: String,
    feature: String,
) -> Result<corral_core::merge::MergeResult, String> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        corral_core::merge::merge_into_base(&project, &feature)
    })
    .await
    .map_err(|e| e.to_string())?;
    joined.str_err()
}

/// See `merge_worktree`'s doc comment — same reasoning: `rebase_onto_base`
/// fetches from `origin`, a real network call that must not block the main
/// thread.
#[tauri::command]
pub async fn rebase_worktree(
    project: String,
    feature: String,
) -> Result<corral_core::merge::RebaseResult, String> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        corral_core::merge::rebase_worktree(&project, &feature)
    })
    .await
    .map_err(|e| e.to_string())?;
    joined.str_err()
}

/// See `merge_worktree`'s doc comment — same reasoning: `gh pr view` is a
/// real network call to the GitHub API and must not block the main thread.
///
/// `details: false` selects `read_pr_status`'s shorter `--json` field list.
/// Callers that only gate UI on "is there a PR, and is it open/merged/draft"
/// (worktree selection, session events) pass it so `gh` doesn't serialise a
/// PR's title/body/comments/reviews for an answer that gets dropped — the
/// details half comes back blank and those callers must not render it. Omitted
/// means `true`, so a caller that doesn't care still gets everything.
#[tauri::command]
pub async fn pr_read(
    project: String,
    feature: String,
    details: Option<bool>,
) -> Result<Option<corral_core::pr::PrRead>, String> {
    let want_details = details.unwrap_or(true);
    let who = format!("{project}/{feature}");
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let path = corral_core::config::worktree_path(&project, &feature)?;
        if want_details {
            corral_core::pr::read_pr(&path)
        } else {
            corral_core::pr::read_pr_status(&path)
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Err(e) = &joined {
        // The PR pane only says "couldn't refresh" for any failure, so a
        // failure nobody looked at while it happened left no trace anywhere
        // (no log line, no detail in the pane). Log it with the worktree it
        // was for; the error text is what `gh` itself said.
        tracing::warn!("pr_read failed for {who}: {e}");
    }
    joined.str_err()
}

/// Can GitHub features work for `project` right now, and if not, why? Backs
/// Settings' GitHub section, the PR pane's explanation when the PR tab never
/// appears, and the "Prepare a PR" pre-flight — all the places that would
/// otherwise show nothing, or an agent's terminal failure, for a `gh` that is
/// missing or signed out (DEV-69).
///
/// `project` is optional so Settings (which describes the *machine*) can ask
/// without naming a repo; with none, the answer is `gh`'s state alone. With
/// one, a repo that has no GitHub remote comes back as `no_remote` — a benign
/// "there are no PRs to show", which callers use to stay quiet instead of
/// blaming the user's `gh`.
///
/// One `gh --version` + `gh auth status` (both cached for a minute in
/// `corral_core::github`) plus a couple of local `git remote` calls, so it is
/// `async` + `spawn_blocking` like every other command that shells out — see
/// `merge_worktree`.
#[tauri::command]
pub async fn github_capability(
    project: Option<String>,
) -> Result<corral_core::github::GithubCapability, String> {
    tauri::async_runtime::spawn_blocking(move || match project {
        Some(project) => {
            let repo = corral_core::config::repo_path(&project)?;
            Ok::<_, corral_core::Error>(corral_core::github::capability(&repo))
        }
        // No repo named: `gh`'s machine-wide state. `capability` on an empty
        // path is exactly that (`probe`, plus no remote half).
        None => Ok(corral_core::github::capability("")),
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()
}

/// See `merge_worktree`'s doc comment — `gh pr checks` is a real network call
/// and must not block the main thread.
#[tauri::command]
pub async fn pr_checks(
    project: String,
    feature: String,
) -> Result<Vec<corral_core::checks::CheckRun>, String> {
    let who = format!("{project}/{feature}");
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let path = corral_core::config::worktree_path(&project, &feature)?;
        corral_core::checks::pr_checks(&path)
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Err(e) = &joined {
        tracing::warn!("pr_checks failed for {who}: {e}");
    }
    joined.str_err()
}

/// See `merge_worktree`'s doc comment — `gh run view` is a real network call.
#[tauri::command]
pub async fn check_log(
    project: String,
    feature: String,
    check_url: String,
) -> Result<String, String> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let path = corral_core::config::worktree_path(&project, &feature)?;
        corral_core::checks::check_log(&path, &check_url)
    })
    .await
    .map_err(|e| e.to_string())?;
    joined.str_err()
}

/// See `merge_worktree`'s doc comment — `gh pr merge` is a real network call.
#[tauri::command]
pub async fn merge_pr(
    project: String,
    feature: String,
    method: corral_core::checks::MergeMethod,
) -> Result<corral_core::checks::MergePrResult, String> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let path = corral_core::config::worktree_path(&project, &feature)?;
        corral_core::checks::merge_pr(&path, method)
    })
    .await
    .map_err(|e| e.to_string())?;
    joined.str_err()
}

/// The merge methods the PR's base repo allows — see
/// `corral_core::checks::merge_methods`. Any `gh` lookup failure falls back to
/// all three methods; this only errors if the worktree path can't be resolved.
/// Async + spawn_blocking because the lookup is a network call.
#[tauri::command]
pub async fn merge_methods(
    project: String,
    feature: String,
) -> Result<Vec<corral_core::checks::MergeMethod>, String> {
    let joined: Result<Vec<corral_core::checks::MergeMethod>, corral_core::error::Error> =
        tauri::async_runtime::spawn_blocking(move || {
            let path = corral_core::config::worktree_path(&project, &feature)?;
            Ok(corral_core::checks::merge_methods(&path))
        })
        .await
        .map_err(|e| e.to_string())?;
    joined.str_err()
}

/// See `merge_worktree`'s doc comment — `gh pr ready` is a real network call.
#[tauri::command]
pub async fn mark_pr_ready(project: String, feature: String) -> Result<(), String> {
    let joined = tauri::async_runtime::spawn_blocking(move || {
        let path = corral_core::config::worktree_path(&project, &feature)?;
        corral_core::checks::mark_pr_ready(&path)
    })
    .await
    .map_err(|e| e.to_string())?;
    joined.str_err()
}
