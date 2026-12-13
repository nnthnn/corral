//! Long-lived "Run" command per worktree (e.g. `pnpm dev`), shown in its own
//! tab next to Agent/Diff. Thin wrapper over `pty_process`'s shared
//! one-shot-PTY core — see its module docs for the streaming/registry
//! mechanics this reuses verbatim from `provision.rs`. Unlike Setup, a Run
//! process is expected to be long-lived (a dev server); it's only ever
//! started/stopped by explicit user action in the Run tab, never
//! auto-started or tied to the agent session's own lifecycle.

use tauri::{AppHandle, State};

use super::StrErr;
use super::pty_process::{self, PtyProcessState};
use super::run_detect::detect_run_command;
use super::run_targets::{self, RunTargets};

const EVENT_PREFIX: &str = "run";

/// Retained output for this registry's runs. Matches the Run tab's own
/// `MAX_RUN_OUTPUT_BYTES` (`src/lib/output-buffer.ts`): the panel trims to that
/// cap anyway, so retaining the shared 32 MB maximum only made every reattach
/// snapshot copy, encode, and ship megabytes the store discards.
const MAX_RUN_OUTPUT_BUFFER: usize = 1024 * 1024;

/// Registry of Run-tab processes, keyed like `agent_session::key`
/// (`<project>/<feature>`). Held as Tauri managed state, distinct from
/// `provision::Registry` even though both wrap `pty_process::Registry` —
/// Tauri's `State<T>` extraction is by type, so Setup and Run never share a
/// process or collide on key.
#[derive(Default, Clone)]
pub struct Registry(pty_process::Registry);

pub type RunState = PtyProcessState;

impl Registry {
    /// A cheap, independent handle for moving into a `spawn_blocking` body
    /// (e.g. `remove_project`'s teardown). The clone shares the same process
    /// table.
    pub fn handle(&self) -> Self {
        self.clone()
    }
}

/// Kill a still-running Run process (if any) and drop its registry entry —
/// called from `remove_worktree` alongside `provision::stop_and_remove`, so
/// a deleted worktree doesn't leave an orphaned dev server behind.
pub fn stop_and_remove(registry: &Registry, key: &str) {
    pty_process::stop_and_remove(&registry.0, key);
}

/// Start (or restart) this worktree's Run command. Persists `command` as
/// the project's `run_command` override whenever it differs from what's
/// already saved, so the next time the Run tab is opened it prefills with
/// what was actually run rather than re-guessing.
#[tauri::command]
pub fn start_run(
    app: AppHandle,
    registry: State<Registry>,
    project: String,
    feature: String,
    command: String,
) -> Result<(), String> {
    let mut settings = corral_core::project_settings::get(&project).str_err()?;
    if settings.run_command != command {
        settings.run_command = command.clone();
        corral_core::project_settings::set(&project, &settings).str_err()?;
    }
    let cwd = corral_core::config::worktree_path(&project, &feature).str_err()?;
    let key = corral_core::agent_session::key(&project, &feature);
    pty_process::start(
        app,
        &registry.0,
        key,
        &cwd,
        command,
        EVENT_PREFIX,
        MAX_RUN_OUTPUT_BUFFER,
    );
    Ok(())
}

#[tauri::command]
pub fn stop_run(registry: State<Registry>, key: String) -> Result<(), String> {
    pty_process::stop(&registry.0, &key)
}

/// `async` + `spawn_blocking` (see `worktrees.rs`'s `merge_worktree` reasoning):
/// this copies the whole retained buffer (up to `MAX_RUN_OUTPUT_BUFFER`) onto
/// a `Vec` before serializing it, and a non-`async` command runs inline on the
/// GTK main-loop thread — a multi-megabyte dev-server log would freeze the UI
/// every time the Run tab mounts. The registry's `Arc` clone keeps this safe
/// to move into the blocking closure.
#[tauri::command]
pub async fn get_run_output(
    registry: State<'_, Registry>,
    key: String,
) -> Result<Option<RunState>, String> {
    let registry = registry.handle();
    tauri::async_runtime::spawn_blocking(move || pty_process::get_output(&registry.0, &key))
        .await
        .map_err(|e| e.to_string())
}

/// Resize a running Run command's PTY to match the frontend's terminal
/// viewer. See `pty_process::resize`.
#[tauri::command]
pub fn resize_run(
    registry: State<Registry>,
    key: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    pty_process::resize(&registry.0, &key, rows, cols)
}

/// Resolve the command the Run tab should prefill for this worktree: the
/// project's saved `run_command` override if one exists, else a best-effort
/// auto-detected guess (see `run_detect`), else an empty string meaning
/// "nothing to suggest, wait for the user to type one".
///
/// `async` + `spawn_blocking`: plain detection is filesystem reads, but a
/// Rust project's fallback now shells out to `cargo metadata` (see
/// `detect::cargo_run_command`), which on a large workspace is seconds of
/// work. A non-`async` command runs inline on the GTK main thread, i.e. on
/// the very path that fills the Run tab.
#[tauri::command]
pub async fn resolve_run_command(project: String, feature: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = corral_core::project_settings::get(&project).str_err()?;
        if !settings.run_command.trim().is_empty() {
            return Ok(settings.run_command);
        }
        let cwd = corral_core::config::worktree_path(&project, &feature).str_err()?;
        Ok(detect_run_command(&cwd).unwrap_or_default())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// List this worktree's one-click run targets for the Run tab: a justfile's
/// public recipes, else the `package.json` scripts (see `run_targets`). Empty
/// when neither exists — the tab then falls back to its plain command field.
///
/// `async` + `spawn_blocking` for the same reason as `resolve_run_command`:
/// this reads a justfile and/or `package.json` for a project the user may be
/// opening for the first time, on a cold cache, from the main thread.
#[tauri::command]
pub async fn list_run_targets(project: String, feature: String) -> Result<RunTargets, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cwd = corral_core::config::worktree_path(&project, &feature).str_err()?;
        Ok(run_targets::list_targets(&cwd))
    })
    .await
    .map_err(|e| e.to_string())?
}
