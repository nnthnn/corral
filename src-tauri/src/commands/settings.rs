//! App-settings commands — adapters over `corral_core::settings`.

use super::StrErr;

/// `async` + `spawn_blocking`: `settings::load` reads `settings.json` and the
/// Linear key file, and a non-`async` command runs inline on the GTK main
/// thread. See `start_session`'s comment for the dispatch split.
#[tauri::command]
pub async fn get_settings() -> Result<corral_core::settings::Settings, String> {
    tauri::async_runtime::spawn_blocking(corral_core::settings::load)
        .await
        .map_err(|e| e.to_string())?
        .str_err()
}

/// See `get_settings`: the save is a JSON write plus its `.bak`, and
/// `sync_caffeinate` reloads settings. Both run inside one `spawn_blocking`
/// closure rather than one after the other on the async worker: an `async`
/// command's body *is* a Tokio task, so a blocking call left in it stalls a
/// runtime worker for its duration. `sync_caffeinate` only takes locks, reads
/// app state, and starts/stops the sleep inhibitor, so it's thread-agnostic.
#[tauri::command]
pub async fn save_settings(
    app: tauri::AppHandle,
    settings: corral_core::settings::Settings,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        corral_core::settings::save(&settings)?;
        super::session::sync_caffeinate(&app);
        Ok::<_, corral_core::Error>(())
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()
}

/// Where the Linear API key is actually stored — today, always the owner-only
/// file in the config dir. Settings shows this instead of implying storage
/// corral doesn't have.
///
/// Synchronous on purpose: the answer is a compile-time constant, so there is
/// no I/O to keep off the GTK main thread and no reason to hop a Tokio worker.
/// (The other settings commands need `spawn_blocking` because they read and
/// write files; this one stopped doing that when the file became the only
/// secret backend.)
#[tauri::command]
pub fn linear_key_storage() -> &'static str {
    corral_core::settings::linear_api_key_storage_description()
}
