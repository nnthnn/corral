//! Embeds the short git commit sha into the build as `VERGEN_GIT_SHA`, for use
//! in `--version` output and the app's diagnostics header.
//!
//! This module is `#[path]`-included by both `build.rs` files (the CLI's and
//! `src-tauri`'s), so the CLI and the app can't disagree about which commit they
//! were built from. It is a separate file rather than a `build.rs` of its own
//! because that would drag in a whole crate — with its own build script and
//! resolved version — just to share 40 lines.
//!
//! # The one non-obvious rule: watch what git resolves, not `.git/HEAD`
//!
//! The old version watched `../.git/HEAD` and `../.git/index`. In a **linked
//! worktree** (which is how corral itself runs) `.git` is a *file*, not a
//! directory, so neither path exists — and cargo treats a non-existent
//! `rerun-if-changed` path as permanently dirty, so the script re-ran on every
//! build. The path that must be watched is whatever git itself reports, which
//! `git rev-parse --git-path` resolves for a normal checkout, a linked worktree,
//! a submodule and a packed ref alike.
//!
//! Two watches are needed, not one: a commit moves the *branch ref* and leaves
//! `HEAD` untouched (it still contains `ref: refs/heads/<branch>`), while a
//! checkout or a tag build moves `HEAD`. Watching only the former left
//! `--version` on a stale sha after four commits; watching only the latter
//! never noticed a plain commit.
//!
//! The ref path is made absolute with `--path-format=absolute`. Cargo watches a
//! relative path from the *crate* directory, and the shared file runs from
//! either `crates/corral-cli/` or `src-tauri/`, so a relative ref (it lives
//! outside both) would point at nothing — with exactly the permanently-dirty
//! consequence above. `--path-format` needs git 2.31+; without it the branch-ref
//! watch is skipped, which degrades to "noticed on checkout, not on commit"
//! rather than breaking the build.

use std::path::Path;
use std::process::Command;

/// Short commit sha, or `"unknown"` outside a git checkout, without git on
/// `PATH`, or on any git failure. Never fails the build.
fn short_sha() -> String {
    git(&["rev-parse", "--short", "HEAD"]).unwrap_or_else(|| "unknown".to_string())
}

/// Run `git <args>` and return trimmed stdout, or `None` on any failure.
///
/// `GIT_OPTIONAL_LOCKS=0` keeps the probe from taking the index lock: nothing
/// here writes, and a build should never block a concurrent `corral` command
/// that does.
fn git(args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// The path git uses for `name` in this checkout (`HEAD`, `refs/heads/x`, …).
fn git_path(name: &str) -> Option<String> {
    git(&["rev-parse", "--path-format=absolute", "--git-path", name])
}

/// Emit the sha and the watches that decide when to recompute it.
///
/// Call this from `build.rs`. It prints every cargo instruction; nothing else
/// in the build script should emit `rerun-if-changed` for git state.
pub fn emit() {
    println!("cargo:rustc-env=VERGEN_GIT_SHA={}", short_sha());
    emit_watches();
}

fn emit_watches() {
    // A normal checkout, a linked worktree and a detached HEAD all have a HEAD
    // that git can resolve; a source tarball has none, and then there is simply
    // nothing to watch (and nothing that would let the sha change).
    if let Some(head) = git_path("HEAD") {
        println!("cargo:rerun-if-changed={head}");
    }
    // The branch ref is what a plain commit moves. `symbolic-ref` fails on a
    // detached HEAD, which is fine: HEAD itself covers a checkout.
    if let Some(branch) = git(&["symbolic-ref", "--quiet", "HEAD"])
        && let Some(path) = git_path(&branch)
        && Path::new(&path).is_absolute()
    {
        println!("cargo:rerun-if-changed={path}");
    }
}
