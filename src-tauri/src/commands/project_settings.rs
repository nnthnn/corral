//! Per-project provisioning-rule commands — adapters over
//! `corral_core::project_settings`.

use tauri::Emitter;

use super::StrErr;

#[tauri::command]
pub fn get_project_settings(
    project: String,
) -> Result<corral_core::project_settings::ProjectSettings, String> {
    corral_core::project_settings::get(&project).str_err()
}

/// `async` + `spawn_blocking`: `project_settings::set` is a locked
/// read-modify-write of `projects.json`, which a non-async command would run
/// inline on the GTK main thread. After the write lands it emits
/// `project-settings-changed`, which the frontend listens for: every open
/// Setup tab re-reads its command, and the worktree list is reloaded so each
/// worktree's `has_setup_command` flag follows the edit without a restart.
#[tauri::command]
pub async fn save_project_settings(
    app: tauri::AppHandle,
    project: String,
    settings: corral_core::project_settings::ProjectSettings,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        corral_core::project_settings::set(&project, &settings)
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()?;
    // The frontend listens for this: it bumps the settings version so any open
    // Setup tab re-reads its command, then reloads the worktree list so every
    // worktree's `has_setup_command` (which drives Run vs. Add) follows the
    // edit. Best-effort: the settings are saved either way, and an emit
    // failure shouldn't turn a successful save into an error.
    let _ = app.emit("project-settings-changed", ());
    Ok(())
}
