//! Per-worktree cache of the git index snapshot that colors the Files tree.
//!
//! Every `list_worktree_dir` call needs to know how git sees each entry, and
//! answering that means running `git ls-files` plus `git status --ignored`
//! over the *whole* worktree — far too expensive to repeat for every
//! directory expand. One [`FilesIndex`] is built per worktree and reused
//! until it's dropped:
//!
//! - the worktree's file watcher (`worktree_watch.rs`) drops it whenever git
//!   metadata changes, since that's when tracked/untracked/ignored can move;
//! - `refresh_worktree_status` (the same watcher's status refresh) drops it
//!   too, so a `git add`/commit is reflected the next time the tree renders;
//! - removing a worktree drops it, so a reused `<project>/<feature>` key
//!   doesn't inherit the old worktree's answers.
//!
//! Entries are dropped rather than patched: rebuilding is one git call on the
//! next listing, and a stale color is worse than a slightly slow expand.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use corral_core::files::FilesIndex;

/// Cheap, cloneable handle to the shared cache — the shape Tauri's
/// `State<T>` wants (see `provision::Registry::handle`).
#[derive(Clone, Default)]
pub struct FilesIndexCache(Arc<Mutex<HashMap<String, Arc<FilesIndex>>>>);

impl FilesIndexCache {
    /// The index for `key`'s worktree at `dir`, building it if the cache has
    /// none (or one for a different directory). `FilesIndex::load` is
    /// best-effort (a git failure becomes `NotARepo`), so this always
    /// answers.
    pub fn get_or_build(&self, key: &str, dir: &Path) -> Arc<FilesIndex> {
        let mut map = self.0.lock().expect("files index cache poisoned");
        if let Some(index) = map.get(key)
            && index.covers(dir)
        {
            return index.clone();
        }
        let index = Arc::new(FilesIndex::load(dir));
        map.insert(key.to_string(), index.clone());
        index
    }

    /// Forget one worktree's index — called when git metadata or the working
    /// tree itself may have changed.
    pub fn invalidate(&self, key: &str) {
        self.0
            .lock()
            .expect("files index cache poisoned")
            .remove(key);
    }
}
