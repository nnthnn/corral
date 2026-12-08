//! Persistent secrets (today: just the Linear API key), stored in an
//! owner-only file in corral's config directory.
//!
//! This used to prefer the OS credential store — Secret Service on Linux,
//! the login Keychain on macOS, Credential Manager on Windows — and fall back
//! to the file. The fallback is what every target actually needs, so it is now
//! the only backend:
//!
//! - **macOS is where the store stopped paying for itself.** Every corral
//!   build is ad-hoc signed, so its code identity is a `cdhash` that changes
//!   on every compile. macOS authorizes a generic password by naming the exact
//!   binaries allowed to touch it, which means each rebuild had to be
//!   re-authorized with the login password — a prompt mid-session for an app
//!   the user already trusts. (And since macOS 26, the "trusted applications"
//!   list is ignored in favour of that partition list, so there is no stable
//!   way to opt out of it.)
//! - **Linux never guaranteed a store.** A bare WM, a headless/SSH session, or
//!   a distro without gnome-keyring/KWallet is the normal case there, not the
//!   exotic one, so the file was already the backend for many users.
//! - **Windows is a work in progress**, and a plain file keeps the three
//!   platforms honest about having the same threat model.
//!
//! What the file guarantees is the claim this module makes and the UI repeats
//! (see [`backend_description`]): the key is not in `settings.json`, which is
//! rewritten on every unrelated toggle and snapshotted to `.bak` beside it, and
//! the file itself is readable only by the owner (`0600`, [`crate::settings`]
//! writes it). It does *not* isolate the key from other programs running as
//! the same user — nothing short of a per-app store does, and the OS stores
//! didn't either on Linux (any same-user process can ask the session bus).
//!
//! Secrets are read and written with plain file I/O, so nothing here needs a
//! dedicated thread or runtime: every caller can read or write the key file
//! directly, from an `async` command body included.

use std::path::Path;

use crate::error::Result;

/// Read a secret by name, or `None` when nothing is stored.
pub fn get(name: &str, config_dir: &Path) -> Result<Option<String>> {
    crate::settings::read_secret_file(&secret_path(config_dir, name))
        .map(|v| v.filter(|v| !v.is_empty()))
}

/// Store `value` under `name`. A blank value clears, as it always has.
pub fn set(name: &str, config_dir: &Path, value: &str) -> Result<()> {
    let value = value.trim();
    if value.is_empty() {
        return clear(name, config_dir);
    }
    crate::settings::write_secret_file(&secret_path(config_dir, name), value)
}

/// Forget a secret. Idempotent: "remove key" must succeed when there is
/// nothing to remove.
pub fn clear(name: &str, config_dir: &Path) -> Result<()> {
    crate::settings::remove_secret_file(&secret_path(config_dir, name))
}

/// Wording for Settings' "where is this stored" hint, so the UI can be honest
/// about where the secret actually lives. A constant: there is one backend.
pub const BACKEND_DESCRIPTION: &str =
    "saved in an owner-only file in corral's config directory (mode 0600)";

/// [`BACKEND_DESCRIPTION`], for surfacing in the UI.
pub const fn backend_description() -> &'static str {
    BACKEND_DESCRIPTION
}

fn secret_path(config_dir: &Path, name: &str) -> std::path::PathBuf {
    config_dir.join(name)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn round_trips_through_the_file_backend() {
        let dir = tempfile::tempdir().unwrap();

        assert_eq!(get("linear_api_key", dir.path()).unwrap(), None);
        set("linear_api_key", dir.path(), " lin_api_x ").unwrap();
        assert_eq!(
            get("linear_api_key", dir.path()).unwrap().as_deref(),
            Some("lin_api_x")
        );

        clear("linear_api_key", dir.path()).unwrap();
        assert_eq!(get("linear_api_key", dir.path()).unwrap(), None);
        // Clearing twice is fine — "remove key" must be idempotent.
        clear("linear_api_key", dir.path()).unwrap();
    }

    #[test]
    fn file_backend_is_owner_only() {
        let dir = tempfile::tempdir().unwrap();
        set("linear_api_key", dir.path(), "lin_api_y").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join("linear_api_key"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn overwriting_a_loose_file_tightens_its_permissions() {
        // `0600` is the module's whole guarantee, and `OpenOptions::mode` only
        // applies when the file is *created*: a key file left behind by an
        // older build, or written by something else with a loose umask, kept
        // its mode across every rewrite. A write must re-assert it.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("linear_api_key");
            std::fs::write(&path, "lin_api_old\n").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o644
            );

            set("linear_api_key", dir.path(), "lin_api_new").unwrap();
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600,
                "a rewrite must not inherit an existing file's mode"
            );
            assert_eq!(
                get("linear_api_key", dir.path()).unwrap().as_deref(),
                Some("lin_api_new")
            );
        }
    }

    #[test]
    fn setting_an_empty_value_clears() {
        let dir = tempfile::tempdir().unwrap();
        set("linear_api_key", dir.path(), "lin_api_z").unwrap();
        set("linear_api_key", dir.path(), "   ").unwrap();
        assert_eq!(get("linear_api_key", dir.path()).unwrap(), None);
    }

    #[test]
    fn backend_description_names_the_file_not_a_keychain() {
        // Settings repeats this sentence verbatim; a stale "system keychain"
        // here would promise storage that does not exist any more.
        let text = backend_description();
        assert_eq!(text, BACKEND_DESCRIPTION);
        assert!(text.contains("owner-only file"), "{text}");
        assert!(!text.contains("keychain"), "{text}");
    }
}
