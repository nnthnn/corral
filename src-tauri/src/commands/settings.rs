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

/// Whether a pre-upgrade build left the Linear key in the **login Keychain**
/// that this build can't read any more.
///
/// The keychain store was dropped in favour of the owner-only file (see
/// `corral_core::secret`), so a user upgrading from a release that stored the
/// key there has a key *somewhere* on their machine but nothing corral can
/// read: Linear search would 401 with no explanation. This lets Settings say
/// "re-enter your key" instead.
///
/// The service name mirrors what `secret::service_name` used to write
/// (`dev.corral.desktop`, or `dev.corral.desktop.dev.<profile>`); the one form
/// searched here is the live app's, which is the one an upgrade from a release
/// build left behind. `security` only *looks*; it never prompts (reading an
/// item owned by another code identity would, which is exactly why the probe
/// is metadata-only — no `-w`, so the secret is never even fetched).
///
/// macOS only: Linux's Secret Service has no shell-free metadata probe, and a
/// missed hint there is no worse than the status quo (the user sees Linear
/// stop working and re-enters the key). `spawn_blocking` because this is a
/// process spawn, not a syscall.
#[tauri::command]
pub async fn linear_key_in_system_keychain() -> bool {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(|| {
            std::process::Command::new("security")
                .args(["find-generic-password", "-s", "dev.corral.desktop"])
                .output()
                .is_ok_and(|out| out.status.success())
        })
        .await
        .unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}
