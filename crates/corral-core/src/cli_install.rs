//! Putting the bundled `corral` CLI on the user's `$PATH` on macOS by
//! symlinking it into `/usr/local/bin` — the same shape Zed uses for its own
//! `cli` binary (`/usr/local/bin/zed -> /Applications/Zed.app/Contents/MacOS/cli`).
//!
//! The `.dmg` cannot do this while it is being built: a DMG is read-only and
//! `/usr/local/bin` belongs to the user's machine, not the bundle. And the app
//! cannot do it silently at launch, either — writing to `/usr/local/bin`
//! needs the user's say-so, and on a fresh Mac that directory is often
//! root-owned (Homebrew's installer is the usual reason it is writable at
//! all). So this is an explicit Settings action:
//!
//! - when `/usr/local/bin` already exists, is writable, and holds no foreign
//!   `corral`, the link is created directly (replacing a stale or dangling
//!   symlink);
//! - otherwise the UI copies the equivalent `sudo mkdir -p /usr/local/bin &&
//!   sudo ln -sf …` command for the user to run once in a terminal — the
//!   `mkdir -p` matters on a fresh Mac where `/usr/local/bin` doesn't exist
//!   yet (no Homebrew), which is also the case where `can_install` is false.
//!
//! Linux and Windows don't need this: the `.deb`/`.rpm` packages already ship
//! `/usr/bin/corral`, and the AppImage has no stable path to link to (its
//! mount point changes every launch). On those platforms the command reports
//! the link as "not applicable" rather than pretending to manage it.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::Result;

/// Directory the macOS CLI link lives in. `/usr/local/bin` is where Homebrew,
/// OrbStack, Zed, and the rest of the usual Mac CLIs put themselves, and it
/// is on macOS's default `PATH` (it is in `/etc/paths`).
pub const LINK_DIR: &str = "/usr/local/bin";

/// Whether this platform has the `/usr/local/bin/corral` link action at all:
/// macOS only. Linux packages already ship `/usr/bin/corral` and the AppImage
/// has no stable path; Windows has no `/usr/local/bin` convention.
///
/// The single definition of the platform fact. Both the app's
/// `platform_defaults.cli_link_supported` (which decides whether Settings
/// mounts the row) and its `cli_link_status`/`install_cli_link` commands call
/// this, so the row's visibility and the commands' behavior can't drift apart.
pub const fn supported() -> bool {
    cfg!(target_os = "macos")
}

/// What `cli_link_status` found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CliLinkStatus {
    /// Whether this platform has an `Install CLI` action at all: macOS only.
    pub supported: bool,
    /// The `corral` binary inside this app's `.app` bundle
    /// (`Contents/MacOS/corral`). `None` for a dev/unbundled build (a plain
    /// `target/debug/corral-app`, even when `corral` sits beside it) — there
    /// is nothing to link into `/usr/local/bin`.
    pub target: Option<String>,
    /// Where the link lives: `/usr/local/bin/corral`.
    pub link: String,
    /// `missing`, `linked`, `stale`, or `foreign`. See the variants of
    /// [`LinkState`].
    pub state: LinkState,
    /// `Some(path)` when `link` is a symlink: what it points at.
    pub current_target: Option<String>,
    /// The copyable `sudo rm …` command for a `Foreign` entry (`-r` for a
    /// directory), built with [`shell_word`] so a path with spaces survives.
    /// `None` unless `state` is `Foreign`. Computed backend-side from the
    /// same [`ForeignKind`] rule `install_in` uses, so the UI never rebuilds
    /// it (and can't drift from it) and a stat failure falls back to the
    /// safe `rm -r` form.
    pub foreign_rm_command: Option<String>,
    /// Whether `install_in` can create or replace the link without
    /// escalation right now: the platform is supported, there is a bundled
    /// CLI, the link is absent or a symlink (never `Foreign`), and
    /// `/usr/local/bin` exists and is writable.
    pub can_install: bool,
    /// The command to run in a terminal when `can_install` is false (or the
    /// user prefers to do it by hand). `None` when unsupported or there is no
    /// bundled CLI to link. Includes `mkdir -p` because a missing
    /// `/usr/local/bin` (fresh Mac, no Homebrew) is one of the cases this
    /// fallback exists for.
    pub sudo_command: Option<String>,
}

/// What is sitting at the link path when [`LinkState::Foreign`] — so the
/// backend can build a removal command that actually works. `rm` without
/// `-r` refuses a directory (`rm: …: is a directory`), and the row used to
/// offer `sudo rm` regardless of what was there.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForeignKind {
    /// A regular file: a hand-placed binary, a `cargo install` copy.
    File,
    /// A directory.
    Directory,
    /// Anything else that isn't a symlink (FIFO, socket, device node).
    Other,
}

impl ForeignKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            ForeignKind::File => "file",
            ForeignKind::Directory => "directory",
            ForeignKind::Other => "other",
        }
    }

    /// The `rm` command that removes the entry: `-r` for a directory, plain
    /// `rm` otherwise. `known` is false when the entry couldn't be stat'd
    /// (`foreign_kind_at` returned `None`): then `-r`, since plain `rm` is
    /// the one that fails on a directory.
    pub fn rm_command(self, link: &Path) -> String {
        let path = shell_word(&link.to_string_lossy());
        match self {
            ForeignKind::Directory => format!("sudo rm -r {path}"),
            ForeignKind::File | ForeignKind::Other => format!("sudo rm {path}"),
        }
    }

    /// The removal command for a `Foreign` entry whose kind may be unknown
    /// (a stat error): fall back to `-r`, the form that also works for a
    /// directory.
    pub fn rm_command_or_unknown(kind: Option<Self>, link: &Path) -> String {
        kind.map(|k| k.rm_command(link))
            .unwrap_or_else(|| format!("sudo rm -r {}", shell_word(&link.to_string_lossy())))
    }
}

/// The state of the `/usr/local/bin/corral` link relative to this install.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkState {
    /// Nothing at `/usr/local/bin/corral`.
    Missing,
    /// A symlink to this install's CLI.
    Linked,
    /// A symlink somewhere else: another Corral copy (an old bundle), a
    /// checkout's `target/debug/corral`, a broken path.
    Stale,
    /// Something other than a symlink — a regular file (a hand-installed
    /// binary, a `cargo install` copy) or a directory — not owned by this
    /// action. Never overwritten without asking.
    Foreign,
}

impl LinkState {
    pub const fn as_str(self) -> &'static str {
        match self {
            LinkState::Missing => "missing",
            LinkState::Linked => "linked",
            LinkState::Stale => "stale",
            LinkState::Foreign => "foreign",
        }
    }
}

/// The outcome of an install click ([`install_in`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallOutcome {
    /// Whether the link now points at this install's CLI.
    pub linked: bool,
    /// A short sentence for the UI (success is silent; this explains failure
    /// or a refusal).
    pub message: Option<String>,
    /// The status after the attempt (re-read from disk), so the row updates
    /// without a follow-up round trip.
    pub status: CliLinkStatus,
}

/// The link path for the bundled CLI. Pure so tests can name a fake target
/// without touching the real `/usr/local/bin`.
pub fn link_path_in(dir: &Path) -> PathBuf {
    dir.join("corral")
}

/// Quote one shell word for the copy-paste `sudo` command. Paths can contain
/// spaces or apostrophes (`/Applications/My Corral.app`), and a copy-pasted
/// command has to survive both. Plain paths are left bare for readability.
pub fn shell_word(value: &str) -> String {
    if !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/._-+:@%".contains(c))
    {
        return value.to_string();
    }
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// The `sudo` command equivalent to what [`install_in`] would do. Pure so
/// the UI and tests can pin the exact text.
///
/// The `mkdir -p` is there on purpose: a fresh Mac that has never had
/// Homebrew installed has no `/usr/local/bin` at all, and that is one of the
/// cases this fallback is shown for — a bare `ln -sf` would fail with "No
/// such file or directory". `mkdir -p` is a no-op when the directory exists.
pub fn sudo_command_for(target: &Path, dir: &Path) -> String {
    format!(
        "sudo mkdir -p {} && sudo ln -sf {} {}",
        shell_word(&dir.to_string_lossy()),
        shell_word(&target.to_string_lossy()),
        shell_word(&link_path_in(dir).to_string_lossy())
    )
}

/// Classify `link` against `target`, reading the filesystem. Split out so
/// every state (including a dangling symlink) can be tested against a temp
/// dir without touching `/usr/local/bin`.
///
/// A symlink counts as `Linked` only when it **resolves** to `target`'s
/// resolved path. Two consequences:
///
/// - canonicalizing both sides means two spellings of the same binary
///   (`/tmp` vs `/private/tmp` on macOS, a symlinked `~/Applications`) are
///   not called stale — and because the resolved link is compared, a link
///   that matches `target` textually but was created through an old app
///   location is still compared by what it actually reaches;
/// - a link whose text matches `target` but that does **not** resolve (the
///   app was moved/trashed while the link stayed behind, then another copy
///   landed at the same path) is `Stale`, not `Linked` — otherwise the row
///   would show a green chip over a dangling link and `install_in` would
///   short-circuit and never repair it.
pub fn classify_link(link: &Path, target: Option<&Path>) -> (LinkState, Option<PathBuf>) {
    let meta = std::fs::symlink_metadata(link);
    let Ok(meta) = meta else {
        return (LinkState::Missing, None);
    };
    if !meta.file_type().is_symlink() {
        return (LinkState::Foreign, None);
    }
    let points_to = std::fs::read_link(link).ok();
    let Some(target) = target else {
        return (LinkState::Stale, points_to);
    };
    // Both sides must resolve: a dangling link has no canonical form, and a
    // target that doesn't exist can't be linked to either.
    let linked = match (
        std::fs::canonicalize(link).ok(),
        std::fs::canonicalize(target).ok(),
    ) {
        (Some(resolved_link), Some(resolved_target)) => resolved_link == resolved_target,
        _ => false,
    };
    if linked {
        (LinkState::Linked, points_to)
    } else {
        (LinkState::Stale, points_to)
    }
}

/// What non-symlink entry sits at `link`, for the [`Foreign`] state. `None`
/// when the path can't be read (missing, or a stat error) — callers treat it
/// as an unknown foreign entry.
///
/// [`Foreign`]: LinkState::Foreign
pub fn foreign_kind_at(link: &Path) -> Option<ForeignKind> {
    let ft = std::fs::symlink_metadata(link).ok()?.file_type();
    if ft.is_dir() {
        Some(ForeignKind::Directory)
    } else if ft.is_file() {
        Some(ForeignKind::File)
    } else if ft.is_symlink() {
        None
    } else {
        Some(ForeignKind::Other)
    }
}

/// Whether this process can create or replace a symlink in `dir`. Writable
/// on the directory is what matters: replacing an existing symlink means
/// creating a temp link beside it and renaming over the old name, which needs
/// write access to the directory (not to the old link). A foreign entry is
/// never replaced at all — `classify_link` gates `can_install` on the state,
/// and [`install_in`] refuses it before this matters.
///
/// `access()` is the only honest test: trying to create a probe file and
/// deleting it is a side effect in a user's `/usr/local/bin`, which this
/// module is not allowed to have without the user's consent. When `dir`
/// doesn't exist (a fresh Mac with no `/usr/local/bin`), `access` fails with
/// ENOENT and this returns false — the UI shows the `sudo mkdir -p && ln -sf`
/// command instead.
#[cfg(unix)]
fn dir_is_writable(dir: &Path) -> bool {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `CString` is NUL-terminated and outlives the call; `access`
    // doesn't retain the pointer.
    unsafe { libc::access(c_path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(not(unix))]
fn dir_is_writable(_dir: &Path) -> bool {
    false
}

/// Read the current state of the link for `target` under `dir`. `supported`
/// is decided by the caller (macOS + a sibling CLI); this function is pure
/// filesystem inspection and works on any platform so tests can exercise it.
pub fn status_in(dir: &Path, target: Option<&Path>, supported: bool) -> CliLinkStatus {
    let link = link_path_in(dir);
    let (state, current_target) = classify_link(&link, target);
    let foreign_rm_command = (state == LinkState::Foreign)
        .then(|| ForeignKind::rm_command_or_unknown(foreign_kind_at(&link), &link));
    let sudo_command = supported
        .then(|| target.map(|t| sudo_command_for(t, dir)))
        .flatten();
    // Only a missing link or a symlink to somewhere else can be installed
    // over: `Foreign` is a regular file/directory the user owns, and a
    // `Linked` one is already done. Reporting `can_install: true` over a
    // foreign file would promise an Install button that always errors.
    let installable_state = matches!(state, LinkState::Missing | LinkState::Stale);
    CliLinkStatus {
        supported,
        target: target.map(|t| t.display().to_string()),
        link: link.display().to_string(),
        state,
        current_target: current_target.as_deref().map(|p| p.display().to_string()),
        foreign_rm_command,
        can_install: supported && target.is_some() && installable_state && dir_is_writable(dir),
        sudo_command,
    }
}

/// Create (or refresh) the link for `target` under `dir`.
///
/// Only a missing link or a symlink (to somewhere else, dangling, or to
/// `target` itself) is touched; an already-`Linked` link is a no-op. A
/// **non-symlink** at the link path is `Foreign` (a `cargo install` copy, a
/// hand-placed binary, a directory) and is left alone — replacing it would
/// destroy user data. The UI's copyable removal command comes from
/// `foreign_rm_command` (`rm -r` for a directory), so it can actually remove
/// what is there; the error here also names the kind.
///
/// On macOS nothing already at the destination is ever replaced by a
/// non-replacing rename: the new symlink is made under a temporary name
/// beside the old one, then a `Stale` destination is swapped with it via
/// `renamex_np(RENAME_EXCHANGE)` (atomic — a reader never observes
/// `/usr/local/bin/corral` missing — and whatever raced into the path is
/// put back and reported rather than clobbered, since plain `rename(2)`
/// would silently replace a regular file), while a `Missing` destination is
/// filled with `renamex_np(RENAME_EXCL)`, which fails with `EEXIST` if
/// anything appeared in the gap (a concurrent install's symlink to this
/// target counts as success; anything else is left alone and reported). A
/// non-symlink present at classification is `Foreign` and refused above.
/// `Missing`/`Stale` are the only states this proceeds for. The temp name
/// carries the pid plus a per-call nonce and is created with `symlink`
/// without a prior delete, so two concurrent installs can't clobber each
/// other's temp and a crash can't leave a name the next run would reuse.
pub fn install_in(dir: &Path, target: &Path) -> Result<()> {
    let link = link_path_in(dir);
    let (state, _) = classify_link(&link, Some(target));
    match state {
        LinkState::Linked => return Ok(()),
        LinkState::Foreign => {
            let what = match foreign_kind_at(&link) {
                Some(ForeignKind::Directory) => "is a directory, not a symlink corral created",
                Some(ForeignKind::File) => "is a regular file, not a symlink corral created",
                Some(ForeignKind::Other) | None => "is not a symlink corral created",
            };
            return Err(crate::Error::Other(format!(
                "{} {what}; remove it first if you want corral to manage the link",
                link.display()
            )));
        }
        LinkState::Missing | LinkState::Stale => {}
    }

    // Same directory as the final link, so `rename` stays on one filesystem
    // and is atomic. The pid + nonce keeps two app windows from colliding.
    let nonce = random_nonce();
    let tmp = dir.join(format!(".corral-link-{}-{nonce}", std::process::id()));
    #[cfg(unix)]
    {
        // The nonce makes `AlreadyExists` essentially impossible, so no
        // "reclaim a crashed leftover" dance here: a colliding temp name is
        // reported as-is rather than deleting whatever is there (which might
        // belong to a live concurrent install that guessed the same nonce).
        std::os::unix::fs::symlink(target, &tmp)?;
        #[cfg(target_os = "macos")]
        {
            if state == LinkState::Stale {
                // `rename(2)` would silently clobber a regular file that
                // raced in at `link`; `exchange` swaps both atomically, and
                // then whatever was at `link` sits at `tmp`.
                if let Err(err) = exchange(&tmp, &link) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(err.into());
                }
                match std::fs::symlink_metadata(&tmp) {
                    Ok(meta) if meta.file_type().is_symlink() => {
                        let _ = std::fs::remove_file(&tmp);
                    }
                    Ok(_) => {
                        // A non-symlink raced in: put it back and undo ours.
                        let _ = std::fs::remove_file(&link);
                        let _ = std::fs::rename(&tmp, &link);
                        return Err(crate::Error::Other(format!(
                            "{} changed while installing; left untouched",
                            link.display()
                        )));
                    }
                    Err(_) => {}
                }
            } else {
                // `Missing`: `rename(2)` would replace a file that raced in
                // just the same, so move the temp link into place *only* if
                // the destination is still empty (`RENAME_EXCL`). On EEXIST
                // something appeared in the gap: if it's another symlink to
                // this target a concurrent install already won (fine);
                // otherwise leave it alone and report.
                match rename_excl(&tmp, &link) {
                    Ok(()) => {}
                    Err(err) if err.raw_os_error() == Some(libc::EEXIST) => {
                        let _ = std::fs::remove_file(&tmp);
                        let (after, _) = classify_link(&link, Some(target));
                        if after == LinkState::Linked {
                            return Ok(());
                        }
                        return Err(crate::Error::Other(format!(
                            "{} changed while installing; left untouched",
                            link.display()
                        )));
                    }
                    Err(err) => {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(err.into());
                    }
                }
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            // No `renamex_np` off macOS (and `supported()` is false there,
            // so the app never reaches this): plain rename, preceded by a
            // best-effort check so a foreign entry isn't replaced.
            if classify_link(&link, Some(target)).0 == LinkState::Foreign {
                let _ = std::fs::remove_file(&tmp);
                return Err(crate::Error::Other(format!(
                    "{} changed while installing; left untouched",
                    link.display()
                )));
            }
            if let Err(err) = std::fs::rename(&tmp, &link) {
                let _ = std::fs::remove_file(&tmp);
                return Err(err.into());
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (tmp, target, link);
        return Err(crate::Error::Other(
            "installing the CLI link is only supported on macOS".into(),
        ));
    }
    Ok(())
}

/// Atomically swap the entries at `a` and `b` with macOS's
/// `renamex_np(RENAME_EXCHANGE)`. Fails (without touching either) if either
/// doesn't exist. Only compiled on macOS; the module is macOS-only in
/// practice (`supported()`), and the test suite runs on a Mac.
#[cfg(target_os = "macos")]
fn exchange(a: &Path, b: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let to_c = |p: &Path| {
        CString::new(p.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path contains NUL"))
    };
    let ca = to_c(a)?;
    let cb = to_c(b)?;
    // SAFETY: both CStrings are NUL-terminated and outlive the call.
    let rc = unsafe { libc::renamex_np(ca.as_ptr(), cb.as_ptr(), RENAME_EXCHANGE) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// macOS `RENAME_EXCHANGE` (from `<sys/stdio.h>`); `libc` doesn't expose it.
#[cfg(target_os = "macos")]
const RENAME_EXCHANGE: libc::c_uint = 0x0000_0002;

/// macOS `RENAME_EXCL`: fail with `EEXIST` instead of replacing an existing
/// destination. `libc::RENAME_EXCL` exists too; named here for symmetry with
/// [`RENAME_EXCHANGE`].
#[cfg(target_os = "macos")]
const RENAME_EXCL: libc::c_uint = 0x0000_0004;

/// Move `from` to `to`, failing with `EEXIST` if `to` already exists, using
/// macOS's `renamex_np(RENAME_EXCL)`. `from` is untouched on failure.
#[cfg(target_os = "macos")]
fn rename_excl(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let to_c = |p: &Path| {
        CString::new(p.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "path contains NUL"))
    };
    let c_from = to_c(from)?;
    let c_to = to_c(to)?;
    // SAFETY: both CStrings are NUL-terminated and outlive the call.
    let rc = unsafe { libc::renamex_np(c_from.as_ptr(), c_to.as_ptr(), RENAME_EXCL) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// A short per-call random token for the temp-link name, so concurrent
/// installs (and a leftover from a crashed one) don't share a name.
fn random_nonce() -> u64 {
    rand::random::<u64>()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("usr-local-bin");
        std::fs::create_dir_all(&bin).unwrap();
        let target = root.path().join("Corral.app/Contents/MacOS/corral");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "#!/bin/sh\n").unwrap();
        (root, bin, target)
    }

    #[test]
    fn a_missing_link_is_missing_not_linked() {
        let (_root, bin, target) = setup();
        let (state, current) = classify_link(&link_path_in(&bin), Some(&target));
        assert_eq!(state, LinkState::Missing);
        assert_eq!(current, None);
    }

    #[test]
    fn install_creates_a_symlink_to_the_target() {
        let (_root, bin, target) = setup();
        install_in(&bin, &target).unwrap();
        let link = link_path_in(&bin);
        assert_eq!(
            classify_link(&link, Some(&target)),
            (LinkState::Linked, Some(target.clone()))
        );
        assert_eq!(std::fs::read_link(&link).unwrap(), target);
    }

    #[test]
    fn install_replaces_a_stale_symlink() {
        let (root, bin, target) = setup();
        let old = root.path().join("Old/Corral.app/Contents/MacOS/corral");
        std::fs::create_dir_all(old.parent().unwrap()).unwrap();
        std::fs::write(&old, "#!/bin/sh\n").unwrap();
        let link = link_path_in(&bin);
        std::os::unix::fs::symlink(&old, &link).unwrap();

        assert_eq!(
            classify_link(&link, Some(&target)).0,
            LinkState::Stale,
            "a link to another Corral copy is stale"
        );
        install_in(&bin, &target).unwrap();
        assert_eq!(std::fs::read_link(&link).unwrap(), target);
    }

    #[test]
    fn install_never_overwrites_a_regular_file() {
        let (_root, bin, target) = setup();
        let link = link_path_in(&bin);
        std::fs::write(&link, "an unrelated binary\n").unwrap();

        assert_eq!(classify_link(&link, Some(&target)).0, LinkState::Foreign);
        let err = install_in(&bin, &target).unwrap_err().to_string();
        assert!(err.contains("regular file"), "unexpected error: {err}");
        // The user's file is byte-for-byte untouched.
        assert_eq!(
            std::fs::read_to_string(&link).unwrap(),
            "an unrelated binary\n"
        );
    }

    #[test]
    fn install_is_idempotent_when_already_linked() {
        let (_root, bin, target) = setup();
        install_in(&bin, &target).unwrap();
        install_in(&bin, &target).unwrap();
        assert_eq!(
            classify_link(&link_path_in(&bin), Some(&target)).0,
            LinkState::Linked
        );
    }

    #[test]
    fn an_already_linked_install_needs_no_write_access() {
        let (_root, bin, target) = setup();
        install_in(&bin, &target).unwrap();
        // Even if the directory were read-only (the Homebrew-owned case),
        // `Linked` short-circuits before any write is attempted.
        let mut perms = std::fs::metadata(&bin).unwrap().permissions();
        use std::os::unix::fs::PermissionsExt;
        perms.set_mode(0o555);
        std::fs::set_permissions(&bin, perms).unwrap();
        assert!(install_in(&bin, &target).is_ok());
    }

    #[test]
    fn a_dangling_symlink_is_stale_not_missing() {
        let (_root, bin, target) = setup();
        let link = link_path_in(&bin);
        std::os::unix::fs::symlink("/no/such/Corral.app/Contents/MacOS/corral", &link).unwrap();
        let (state, current) = classify_link(&link, Some(&target));
        assert_eq!(state, LinkState::Stale);
        assert_eq!(
            current.as_deref(),
            Some(Path::new("/no/such/Corral.app/Contents/MacOS/corral"))
        );
        // And installing over it repairs it.
        install_in(&bin, &target).unwrap();
        assert_eq!(classify_link(&link, Some(&target)).0, LinkState::Linked);
    }

    #[test]
    fn a_symlinked_spelling_of_the_same_path_counts_as_linked() {
        // `/tmp` -> `/private/tmp` on macOS: the link stores the canonical
        // target while this install reports the `/tmp` spelling, and the two
        // must not read as stale. Simulate that with a symlink to the
        // target's directory: the link points through the alias, the status
        // is asked about the real path.
        let (root, bin, target) = setup();
        let alias_dir = root.path().join("alias-dir");
        std::os::unix::fs::symlink(target.parent().unwrap(), &alias_dir).unwrap();
        std::os::unix::fs::symlink(alias_dir.join("corral"), link_path_in(&bin)).unwrap();
        assert_eq!(
            classify_link(&link_path_in(&bin), Some(&target)).0,
            LinkState::Linked,
            "two spellings of the same target must canonicalize equal"
        );
    }

    #[test]
    fn sudo_command_quotes_paths_with_spaces_and_apostrophes() {
        let target = Path::new("/Applications/My Corral.app/Contents/MacOS/corral");
        let dir = Path::new("/usr/local/bin");
        assert_eq!(
            sudo_command_for(target, dir),
            "sudo mkdir -p /usr/local/bin && sudo ln -sf '/Applications/My Corral.app/Contents/MacOS/corral' /usr/local/bin/corral"
        );
        assert_eq!(
            shell_word("/Applications/O'Brien/Corral.app/Contents/MacOS/corral"),
            r"'/Applications/O'\''Brien/Corral.app/Contents/MacOS/corral'"
        );
        // Ordinary paths stay readable, with no unnecessary quotes.
        assert_eq!(
            shell_word("/Applications/Corral.app"),
            "/Applications/Corral.app"
        );
    }

    #[test]
    fn status_reports_no_command_when_unsupported_or_targetless() {
        let (_root, bin, target) = setup();
        let unsupported = status_in(&bin, Some(&target), false);
        assert!(!unsupported.supported);
        assert_eq!(unsupported.sudo_command, None);
        assert!(!unsupported.can_install);

        let targetless = status_in(&bin, None, true);
        assert!(targetless.supported);
        assert_eq!(targetless.target, None);
        assert_eq!(targetless.sudo_command, None);
        assert!(!targetless.can_install);
        assert_eq!(targetless.state, LinkState::Missing);
    }

    #[test]
    fn status_follows_the_actual_link_state() {
        let (_root, bin, target) = setup();
        assert_eq!(
            status_in(&bin, Some(&target), true).state,
            LinkState::Missing
        );
        install_in(&bin, &target).unwrap();
        let linked = status_in(&bin, Some(&target), true);
        assert_eq!(linked.state, LinkState::Linked);
        assert_eq!(linked.target.as_deref(), target.to_str());
        assert_eq!(linked.link, link_path_in(&bin).display().to_string());
        assert_eq!(
            linked.current_target.as_deref(),
            target.to_str(),
            "linked: the symlink's target is what it points at"
        );
        assert!(
            linked
                .sudo_command
                .as_deref()
                .unwrap()
                .starts_with("sudo mkdir -p ")
        );
    }

    #[test]
    fn a_dangling_link_whose_text_matches_the_target_is_stale_not_linked() {
        // The app was installed, the link made, then the app moved or was
        // trashed while the link stayed behind (its text still names a path
        // under the current app's directory, with a file merely absent). The
        // link doesn't resolve, so it must not count as Linked — that would
        // show a green chip and make `install_in` short-circuit without
        // repairing it. (When a *new* copy then lands at the very same path
        // the text match is the right answer again: the existing link now
        // resolves to this install.)
        let (root, bin, target) = setup();
        let link = link_path_in(&bin);
        std::os::unix::fs::symlink(&target, &link).unwrap();
        std::fs::remove_file(&target).unwrap();

        let (state, current) = classify_link(&link, Some(&target));
        assert_eq!(
            state,
            LinkState::Stale,
            "a dangling link whose text names `target` is not Linked"
        );
        assert_eq!(current, Some(target.clone()));
        // Clicking Install actually replaces it (Linked would short-circuit
        // and leave the dangling link in place).
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, "#!/bin/sh\n").unwrap();
        install_in(&bin, &target).unwrap();
        assert_eq!(classify_link(&link, Some(&target)).0, LinkState::Linked);
        let _ = root;
    }

    #[test]
    fn a_foreign_file_is_not_installable_even_in_a_writable_directory() {
        let (_root, bin, target) = setup();
        let link = link_path_in(&bin);
        std::fs::write(&link, "an unrelated binary\n").unwrap();
        let status = status_in(&bin, Some(&target), true);
        assert_eq!(status.state, LinkState::Foreign);
        assert!(
            !status.can_install,
            "the Install button would always error over a foreign file"
        );
    }

    #[test]
    fn a_linked_install_reports_can_install_false() {
        let (_root, bin, target) = setup();
        install_in(&bin, &target).unwrap();
        assert!(!status_in(&bin, Some(&target), true).can_install);
    }

    #[test]
    fn a_directory_at_the_link_path_is_foreign_and_install_says_so() {
        let (_root, bin, target) = setup();
        let link = link_path_in(&bin);
        std::fs::create_dir(&link).unwrap();
        assert_eq!(classify_link(&link, Some(&target)).0, LinkState::Foreign);
        let err = install_in(&bin, &target).unwrap_err().to_string();
        assert!(err.contains("directory"), "unexpected error: {err}");
        // The directory is untouched.
        assert!(link.is_dir());
    }

    #[test]
    fn a_missing_link_directory_reports_not_installable() {
        // A fresh Mac with no Homebrew: `/usr/local/bin` doesn't exist yet.
        // `access(W_OK)` fails ENOENT, so the row must fall back to the
        // `sudo mkdir -p && ln -sf` command rather than offering a button.
        let (root, _bin, target) = setup();
        let missing_dir = root.path().join("no-such-bin");
        let status = status_in(&missing_dir, Some(&target), true);
        assert_eq!(status.state, LinkState::Missing);
        assert!(!status.can_install);
        let cmd = status.sudo_command.unwrap();
        assert!(cmd.starts_with("sudo mkdir -p "), "command was: {cmd}");
    }

    #[test]
    fn a_foreign_directory_gets_rm_r_not_rm() {
        // `sudo rm` refuses a directory; the row's copyable command has to
        // match what is actually there.
        let (_root, bin, target) = setup();
        let link = link_path_in(&bin);
        std::fs::create_dir(&link).unwrap();
        let status = status_in(&bin, Some(&target), true);
        assert_eq!(status.state, LinkState::Foreign);
        assert_eq!(
            status.foreign_rm_command.as_deref(),
            Some(format!("sudo rm -r {}", link.display()).as_str())
        );
    }

    #[test]
    fn a_foreign_file_gets_plain_rm() {
        let (_root, bin, target) = setup();
        let link = link_path_in(&bin);
        std::fs::write(&link, "binary\n").unwrap();
        let status = status_in(&bin, Some(&target), true);
        assert_eq!(
            status.foreign_rm_command.as_deref(),
            Some(format!("sudo rm {}", link.display()).as_str())
        );
        // A non-foreign status carries no removal command.
        std::fs::remove_file(&link).unwrap();
        assert_eq!(
            status_in(&bin, Some(&target), true).foreign_rm_command,
            None
        );
    }

    #[test]
    fn a_foreign_directory_is_never_installable() {
        let (_root, bin, target) = setup();
        std::fs::create_dir(link_path_in(&bin)).unwrap();
        let status = status_in(&bin, Some(&target), true);
        assert!(!status.can_install);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn exchange_swaps_entries_atomically_and_refuses_missing_paths() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a");
        let b = root.path().join("b");
        std::fs::write(&a, "a\n").unwrap();
        std::fs::write(&b, "b\n").unwrap();
        exchange(&a, &b).unwrap();
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "b\n");
        assert_eq!(std::fs::read_to_string(&b).unwrap(), "a\n");
        // Missing destination: nothing swapped, error returned.
        let missing = root.path().join("missing");
        assert!(exchange(&a, &missing).is_err());
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "b\n");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rename_excl_refuses_to_replace_an_existing_destination() {
        let root = tempfile::tempdir().unwrap();
        let from = root.path().join("from");
        let to = root.path().join("to");
        std::fs::write(&from, "new\n").unwrap();
        std::fs::write(&to, "existing\n").unwrap();

        let err = rename_excl(&from, &to).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::EEXIST));
        // Neither side was touched.
        assert_eq!(std::fs::read_to_string(&from).unwrap(), "new\n");
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "existing\n");

        // With the destination gone, it moves.
        std::fs::remove_file(&to).unwrap();
        rename_excl(&from, &to).unwrap();
        assert_eq!(std::fs::read_to_string(&to).unwrap(), "new\n");
        assert!(!from.exists());
    }

    #[test]
    fn a_foreign_entry_with_unknown_kind_still_gets_rm_r() {
        // A stat error leaves the kind unknown; plain `rm` would fail on a
        // directory, so the fallback is `-r`.
        let link = Path::new("/usr/local/bin/corral");
        assert_eq!(
            ForeignKind::rm_command_or_unknown(None, link),
            "sudo rm -r /usr/local/bin/corral"
        );
        assert_eq!(
            ForeignKind::rm_command_or_unknown(Some(ForeignKind::File), link),
            "sudo rm /usr/local/bin/corral"
        );
    }

    #[test]
    fn link_state_strings_are_stable_for_the_frontend() {
        // These cross the IPC boundary and are matched by the Settings row.
        assert_eq!(LinkState::Missing.as_str(), "missing");
        assert_eq!(LinkState::Linked.as_str(), "linked");
        assert_eq!(LinkState::Stale.as_str(), "stale");
        assert_eq!(LinkState::Foreign.as_str(), "foreign");
    }
}
