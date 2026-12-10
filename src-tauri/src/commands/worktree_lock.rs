//! The single worktree-lifecycle lock, shared by every corral process.
//!
//! Creating, renaming, and removing worktrees all mutate the same *repo*: the
//! worktree registration under `$GIT_COMMON_DIR/worktrees/`, each worktree's
//! `.git` file, and (for remove/rename) its branch refs. Git serializes its own
//! ref/index writes with lock files, but there is no git-level lock covering
//! "this repo's worktree set", and a bulk delete fires one removal per click.
//! So corral takes one explicit, advisory, inter-process lock around every such
//! operation, on `<data_root>/worktree-lifecycle.lock` — the same `flock`
//! primitive the JSON stores use (`corral_core::json_store::with_locked_path`).
//! Being process-wide rather than an in-memory mutex, it also covers the
//! `corral` CLI and a second corral window working on the same repo.
//!
//! What it deliberately does *not* do is make two removals wait on each other
//! needlessly. A removal is split in two phases (`worktree::Removal`): the
//! git/fs part — `git worktree remove`, branch delete, the harness's session
//! sweep — holds the lock, while the parts that can take a long time without
//! touching the worktree set run *outside* it: the remote-branch cleanup
//! push, which can block on an unreachable remote for seconds. So the lock
//! orders exactly the mutations that need ordering, and a queue of doomed
//! worktrees drains at disk/ref speed rather than at network speed.
//!
//! [`Removing`] is the companion piece on the read side: the set of worktrees
//! whose removal has been accepted but whose `finish` hasn't completed.
//! `list_worktrees` hides them, so a deletion that is still pushing its remote
//! branch doesn't reappear in the sidebar when something triggers a reload
//! (the UI already dropped the row optimistically — see `removeWorktree`).
//!
//! Callers: `remove_worktree` and `remove_project`'s per-worktree sweep (via
//! `remove_in_phases`), and `create_worktree`/`rename_worktree`. Merge, rebase,
//! and PR work are not locked: they never touch the worktree set, and holding
//! this across a network fetch would make every removal wait on a slow remote.

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use crate::commands::StrErr;

/// Lock file name under the data root.
const LOCK_FILE: &str = "worktree-lifecycle.lock";

/// In-process queue. `File::lock` serializes across processes, but within one
/// process two threads opening the same file twice can both acquire it — it
/// doesn't dedupe by path (on macOS, BSD `flock` is per open file
/// description) — so this mutex is what keeps corral's own threads in line.
/// A thread waiting here holds no flock at all.
static QUEUE: Mutex<()> = Mutex::new(());

/// Held for as long as the lifecycle lock is: drop it to release.
pub struct Held {
    /// The locked file, or the reason it couldn't be opened. Either way it is
    /// released when the guard drops.
    _lock: std::result::Result<File, String>,
    _queue: MutexGuard<'static, ()>,
}

/// Acquire the lifecycle lock, blocking until every other holder (in this
/// process *or* any other) has released it.
///
/// A failure to open the lock file is carried in the guard rather than
/// returned as an error: an operation that goes on to fail its own git call
/// should report that ("not a git repo"), not a lock-file complaint. The
/// fallback is then in-process-only serialization plus a warning — degraded,
/// but never a dead app.
///
/// Callers must be blocking contexts (a `spawn_blocking` body, or a
/// synchronous command's short prelude) — never the GTK main thread or a
/// Tokio async body, where waiting could freeze the UI.
pub fn hold() -> Held {
    let queue = QUEUE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let lock = lock_path().and_then(|path| open_and_lock(&path));
    if let Err(e) = &lock {
        tracing::warn!("worktree lifecycle lock unavailable ({e}); continuing unlocked");
    }
    Held {
        _lock: lock,
        _queue: queue,
    }
}

fn lock_path() -> std::result::Result<PathBuf, String> {
    let root = corral_core::paths::data_root().str_err()?;
    std::fs::create_dir_all(&root).str_err()?;
    Ok(root.join(LOCK_FILE))
}

fn open_and_lock(path: &Path) -> std::result::Result<File, String> {
    let file = File::create(path).str_err()?;
    file.lock().str_err()?;
    Ok(file)
}

impl Drop for Held {
    fn drop(&mut self) {
        if let Ok(file) = &self._lock
            && let Err(e) = file.unlock()
        {
            tracing::warn!("worktree_lock: failed to unlock the lifecycle lock: {e}");
        }
    }
}

/// Worktrees whose removal has been accepted but not finished, keyed like
/// `agent_session::key`. A [`Claim`] hides its worktree from
/// `list_worktrees` until it drops.
///
/// This is what makes "the row disappears when you confirm it" hold against a
/// concurrent list reload. `removeWorktree` (frontend) drops the row
/// optimistically and `Removal::mutate` deletes the directory quickly, but a
/// reload that lands between the click and `mutate` would re-add the row from
/// a list that still has it — the grey flash, then a second disappearance
/// once the deletion really finishes. Claiming the key up front closes that
/// window; dropping the claim (success *or* failure) reveals the worktree
/// again, so a failed removal reappears on the next list.
type ClaimSet = std::sync::Arc<std::sync::Mutex<std::collections::HashSet<String>>>;

/// The process-wide claim set. Downed from a `spawn_blocking` body, which has
/// no `AppHandle` to reach Tauri state through.
static CLAIMS: std::sync::OnceLock<ClaimSet> = std::sync::OnceLock::new();

fn claims() -> &'static ClaimSet {
    CLAIMS.get_or_init(Default::default)
}

/// A claimed removal. Dropping it releases the claim.
pub struct Claim {
    set: ClaimSet,
    key: Option<String>,
}

impl Claim {
    /// Claim `key` from the process-wide set.
    pub fn held(key: impl Into<String>) -> Self {
        Self::in_set(claims().clone(), Some(key.into()))
    }

    fn in_set(set: ClaimSet, key: Option<String>) -> Self {
        if let Some(key) = &key {
            set.lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(key.clone());
        }
        Self { set, key }
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        if let Some(key) = self.key.take()
            && let Ok(mut set) = self.set.lock()
        {
            set.remove(&key);
        }
    }
}

/// Whether `key`'s removal is in flight, for `list_worktrees` to filter on.
pub fn is_removing(key: &str) -> bool {
    CLAIMS
        .get()
        .is_some_and(|set| set.lock().is_ok_and(|set| set.contains(key)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claim_hides_its_live_key_until_dropped() {
        let set: ClaimSet = Default::default();
        let claim = Claim::in_set(set.clone(), Some("corral/pruning".into()));
        assert!(set.lock().unwrap().contains("corral/pruning"));
        drop(claim);
        assert!(set.lock().unwrap().is_empty());
    }

    #[test]
    fn claims_are_independent_per_key() {
        let set: ClaimSet = Default::default();
        let a = Claim::in_set(set.clone(), Some("corral/a".into()));
        // A second claim on the same key must not release the first's.
        let b = Claim::in_set(set.clone(), Some("corral/a".into()));
        assert!(set.lock().unwrap().contains("corral/a"));
        drop(b);
        assert!(!set.lock().unwrap().contains("corral/a"));
        drop(a);
        assert!(set.lock().unwrap().is_empty());
    }
}
