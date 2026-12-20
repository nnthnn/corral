//! Keep macOS's notification identity pointing at *this* copy of Corral.
//!
//! macOS resolves a notification's left-side icon through LaunchServices:
//! `usernoted` / NotificationCenter look up the record for the app's bundle
//! identifier, and IconServices draws that record's icon (cached by app
//! identity + version). On this machine the `dev.corral.desktop` identifier
//! accumulated **106** LaunchServices records across months of local
//! `tauri build`s, worktrees and DMG mounts — including still-mounted
//! `/Volumes/dmg.*` copies from before the red-tile icon landed (v0.7 with
//! the old transparent Buck cut-out). A release notification could resolve
//! to one of those and show the old icon on a light tile, while a `just run`
//! dev binary (attributed to `com.apple.Terminal`) always looked right.
//!
//! So on startup, when running from an `.app` bundle, we:
//!   1. force-register the running bundle (`lsregister -f`) so its record is
//!      current, and
//!   2. unregister every *other* record carrying our identifier whose path is
//!      not the running bundle (dead DMG copies, old worktree builds, test
//!      bundles) so a lookup can only land on the installed app.
//!
//! Only records with our own bundle identifier are touched; unrelated apps'
//! records are left alone. Best-effort: every failure is logged, never fatal.

#[cfg(target_os = "macos")]
mod imp {
    use std::path::PathBuf;
    use std::process::Command;

    const LSREGISTER: &str = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

    /// Run `lsregister` with `args`, returning its stdout only on success.
    /// A non-zero exit yields `None` so callers don't act on a failed step
    /// (a failed `-f` shouldn't go on to sweep, a failed `-u` shouldn't count
    /// as removed).
    fn lsregister(args: &[&str]) -> Option<String> {
        let out = Command::new(LSREGISTER).args(args).output().ok()?;
        if !out.status.success() {
            tracing::debug!(
                "notification_registration: lsregister {:?} exited {}",
                args,
                out.status
            );
            return None;
        }
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// The running `.app` bundle path, when the binary is inside one
    /// (`.../Corral.app/Contents/MacOS/corral-app`). `None` for a loose
    /// dev binary — there is no bundle record to fix up then.
    pub(super) fn running_bundle() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?;
        let text = exe.to_string_lossy();
        let marker = ".app/Contents/MacOS/";
        // `rfind`: the bundle is the `.app` closest to the executable, even if
        // some parent directory happens to contain `.app` in its name.
        let idx = text.rfind(marker)?;
        let bundle = &text[..idx + ".app".len()];
        Some(PathBuf::from(bundle))
    }

    /// Parse `lsregister -dump` into `(path, identifier)` pairs — one per
    /// registered bundle record. The dump is a sequence of records with
    /// `path:` and `identifier:` lines; a record ends at the next `path:`.
    pub(super) fn records_from_dump(dump: &str) -> Vec<(String, String)> {
        let mut records = Vec::new();
        let mut path: Option<String> = None;
        for line in dump.lines() {
            if let Some(rest) = line.strip_prefix("path:") {
                // `path:                       /x/y (0xADDR)` — drop the address.
                let value = rest.trim();
                let clean = value.rsplit_once(" (0x").map(|(p, _)| p).unwrap_or(value);
                if !clean.is_empty() {
                    path = Some(clean.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("identifier:") {
                let ident = rest.trim();
                if let Some(p) = path.take() {
                    records.push((p, ident.to_string()));
                }
            }
        }
        records
    }

    /// Refresh the running bundle's LaunchServices record and drop every
    /// other record that still claims our bundle identifier.
    pub fn repair_after_icon_change() {
        let Some(bundle) = running_bundle() else {
            return;
        };
        let Some(bundle_str) = bundle.to_str() else {
            return;
        };
        // Which identifier is ours? The running bundle's own Info.plist.
        let own_id = bundle_identifier(&bundle);
        if own_id.is_empty() {
            return;
        }

        // Make the installed copy's record authoritative first. If that fails
        // there is nothing sensible to sweep against, so stop.
        if lsregister(&["-f", bundle_str]).is_none() {
            return;
        }

        let Some(dump) = lsregister(&["-dump"]) else {
            return;
        };
        // LaunchServices canonicalizes paths when it registers them, so the
        // dump holds the canonical path; compare the running bundle in that
        // form too, and accept the raw spelling as a belt-and-braces match.
        let running = std::fs::canonicalize(&bundle).unwrap_or_else(|_| bundle.clone());
        let mut removed = 0usize;
        for (path, ident) in records_from_dump(&dump) {
            if ident != own_id {
                continue;
            }
            let p = PathBuf::from(&path);
            let canonical = std::fs::canonicalize(&p).unwrap_or(p);
            if canonical == running || path == bundle_str {
                continue;
            }
            // A sibling record for another path (dead DMG mount, old build,
            // test copy) — remove it so notification lookups can only find
            // the installed bundle.
            if lsregister(&["-u", &path]).is_some() {
                removed += 1;
            }
        }
        if removed > 0 {
            tracing::info!(
                "notification_registration: removed {removed} stale LaunchServices record(s) for {own_id}"
            );
        }
    }

    /// `CFBundleIdentifier` of the bundle at `bundle` (read from its
    /// `Info.plist`), or an empty string when it can't be read.
    fn bundle_identifier(bundle: &std::path::Path) -> String {
        let plist = bundle.join("Contents/Info.plist");
        let out = Command::new("/usr/libexec/PlistBuddy")
            .args(["-c", "Print :CFBundleIdentifier"])
            .arg(&plist)
            .output()
            .ok();
        match out {
            Some(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
            _ => String::new(),
        }
    }
}

/// No-op off macOS.
#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn repair_after_icon_change() {}
}

pub use imp::repair_after_icon_change;

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::imp::{records_from_dump, running_bundle};

    #[test]
    fn parses_path_identifier_pairs_and_drops_the_record_address() {
        let dump = "\
--------------------------------------------------------------------------------
path:                       /Volumes/dmg.abc/Corral.app (0x251c)
directory:                  Other (255)
name:                       Corral
identifier:                 dev.corral.desktop
version:                    0.10 ({length = 32, bytes = 0x00000000 ... })
--------------------------------------------------------------------------------
path:                       /Applications/Corral.app (0x2ce4)
directory:                  /Applications
name:                       Corral
identifier:                 dev.corral.desktop
--------------------------------------------------------------------------------
path:                       /Applications/Zed.app (0x1)
name:                       Zed
identifier:                 dev.zed.Zed
";
        let recs = records_from_dump(dump);
        assert_eq!(
            recs,
            vec![
                (
                    "/Volumes/dmg.abc/Corral.app".to_string(),
                    "dev.corral.desktop".to_string()
                ),
                (
                    "/Applications/Corral.app".to_string(),
                    "dev.corral.desktop".to_string()
                ),
                (
                    "/Applications/Zed.app".to_string(),
                    "dev.zed.Zed".to_string()
                ),
            ]
        );
    }

    #[test]
    fn a_loose_test_binary_has_no_bundle_to_repair() {
        // `cargo test` runs out of target/debug/deps, not inside an `.app`.
        assert!(running_bundle().is_none());
    }
}
