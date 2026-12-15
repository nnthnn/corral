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

/// The macOS CLI link: whether `/usr/local/bin/corral` points at this app's
/// bundled CLI, or what happens to be there instead.
///
/// `async` + `spawn_blocking`: this does filesystem calls (`symlink_metadata`,
/// `read_link`, `canonicalize`, `access`), and a non-`async` command body runs
/// inline on the GTK main thread (see `start_session`'s dispatch note).
///
/// Reads only: it never creates or changes anything. The link only exists
/// after the user clicks Install (or runs the copied `sudo` command), the
/// same consent model Zed's `cli` uses when you pick "Install CLI".
#[tauri::command]
pub async fn cli_link_status() -> corral_core::cli_install::CliLinkStatus {
    tauri::async_runtime::spawn_blocking(cli_link_status_now)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!("cli_link_status: task panicked: {e}");
            unsupported_status()
        })
}

/// Create or refresh `/usr/local/bin/corral` -> this app's bundled CLI. Only
/// works when `/usr/local/bin` is writable by this process; a foreign regular
/// file at the link path is left alone and reported in the message (see
/// `corral_core::cli_install::install_in`).
///
/// Returns the fresh status alongside whether the link now points at this
/// install, so the row updates on the answer rather than a second round trip
/// racing the click.
#[tauri::command]
pub async fn install_cli_link() -> corral_core::cli_install::InstallOutcome {
    tauri::async_runtime::spawn_blocking(install_cli_link_now)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!("install_cli_link: task panicked: {e}");
            corral_core::cli_install::InstallOutcome {
                linked: false,
                message: Some("Something broke on my end. Restart and try again.".into()),
                status: unsupported_status(),
            }
        })
}

/// The status the app can honestly report on a platform without the action.
fn unsupported_status() -> corral_core::cli_install::CliLinkStatus {
    corral_core::cli_install::status_in(
        std::path::Path::new(corral_core::cli_install::LINK_DIR),
        None,
        false,
    )
}

/// Whether this platform has the link action at all: macOS only. Delegates
/// to the one definition in `corral_core::cli_install::supported`, which
/// `platform_defaults.cli_link_supported` reads too, so the row's visibility
/// and these commands' behavior can't disagree.
fn cli_link_supported() -> bool {
    corral_core::cli_install::supported()
}

/// The status, split out from the command so it can be called from tests
/// without a Tauri runtime.
fn cli_link_status_now() -> corral_core::cli_install::CliLinkStatus {
    let supported = cli_link_supported();
    let target = supported
        .then(corral_core::bin::bundled_cli)
        .flatten()
        .filter(|t| !t.as_os_str().is_empty());
    corral_core::cli_install::status_in(
        std::path::Path::new(corral_core::cli_install::LINK_DIR),
        target.as_deref(),
        supported,
    )
}

fn install_cli_link_now() -> corral_core::cli_install::InstallOutcome {
    if !cli_link_supported() {
        return corral_core::cli_install::InstallOutcome {
            linked: false,
            message: Some("Installing the CLI link is only supported on macOS.".into()),
            status: unsupported_status(),
        };
    }
    let Some(target) = corral_core::bin::bundled_cli() else {
        return corral_core::cli_install::InstallOutcome {
            linked: false,
            message: Some(
                "This build has no bundled corral CLI to link. Build the CLI first \
                 (just build), or install from a packaged app."
                    .into(),
            ),
            status: cli_link_status_now(),
        };
    };
    let dir = std::path::Path::new(corral_core::cli_install::LINK_DIR);
    let message = match corral_core::cli_install::install_in(dir, &target) {
        Ok(()) => None,
        Err(e) => Some(e.to_string()),
    };
    let status = corral_core::cli_install::status_in(dir, Some(&target), true);
    corral_core::cli_install::InstallOutcome {
        linked: status.state == corral_core::cli_install::LinkState::Linked,
        message,
        status,
    }
}
