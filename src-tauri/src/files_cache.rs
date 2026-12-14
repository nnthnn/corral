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
//!
//! # Why there's a generation counter
//!
//! Invalidating is only useful if a build that was already underway can't
//! re-insert the index it read from the *pre-change* tree. The build is a
//! full `git` scan, so it can easily outlive an invalidate — dropping the
//! entry alone would let that scan land afterwards and quietly undo the
//! invalidate, leaving git metadata that just changed unreflected until
//! something else invalidates again.
//!
//! So each key carries a generation that [`FilesIndexCache::invalidate`]
//! bumps. A build takes the generation *before* it reads git and only inserts
//! if it hasn't moved by the time it's done. The read happens outside the
//! lock, which also stops an invalidate from parking a blocking-pool thread
//! behind a big scan (see `refresh_worktree_status`).

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use corral_core::files::FilesIndex;

/// Cheap, cloneable handle to the shared cache — the shape Tauri's
/// `State<T>` wants (see `provision::Registry::handle`).
#[derive(Clone, Default)]
pub struct FilesIndexCache(Arc<CacheInner>);

#[derive(Default)]
struct CacheInner {
    entries: Mutex<HashMap<String, Arc<FilesIndex>>>,
    /// The generation each key is currently at. Kept apart from `entries` so
    /// `invalidate` and the build's generation check stay cheap and don't
    /// share a lock with anything that might hold it across a `git` scan.
    generations: Mutex<HashMap<String, u64>>,
}

impl FilesIndexCache {
    /// The index for `key`'s worktree at `dir`, building it if the cache has
    /// none (or one for a different directory). `FilesIndex::load` is
    /// best-effort (a git failure becomes `NotARepo`), so this always
    /// answers.
    pub fn get_or_build(&self, key: &str, dir: &Path) -> Arc<FilesIndex> {
        if let Some(index) = self.cached(key, dir) {
            return index;
        }
        // Generate, load, then publish: a slow scan must not block the
        // invalidate that wants to supersede it.
        let generation = self.generation(key);
        let index = Arc::new(FilesIndex::load(dir));
        self.publish(key, generation, index)
    }

    /// Forget one worktree's index — called when git metadata or the working
    /// tree itself may have changed. Any build already in progress for `key`
    /// will notice the generation moved and decline to cache its result.
    ///
    /// Recorded generations start at 1 (`or_insert(0) + 1`), never 0, so the
    /// absent-key default that `generation`/`publish` read as 0 can't collide
    /// with a real generation.
    pub fn invalidate(&self, key: &str) {
        let mut generations = self
            .0
            .generations
            .lock()
            .expect("files index generations poisoned");
        *generations.entry(key.to_string()).or_insert(0) += 1;
        // Drop the entry while the generation lock is held, so no reader can
        // observe "old generation, old entry" between the two writes.
        self.0
            .entries
            .lock()
            .expect("files index cache poisoned")
            .remove(key);
    }

    /// The generation `key` is currently at. A key with no recorded
    /// generation is at `0` — a value [`invalidate`] can never produce
    /// (`or_insert(0) + 1` is always ≥ 1), so "never invalidated" can't be
    /// confused with "invalidated once".
    fn generation(&self, key: &str) -> u64 {
        self.0
            .generations
            .lock()
            .expect("files index generations poisoned")
            .get(key)
            .copied()
            .unwrap_or(0)
    }

    fn cached(&self, key: &str, dir: &Path) -> Option<Arc<FilesIndex>> {
        let map = self.0.entries.lock().expect("files index cache poisoned");
        let index = map.get(key)?;
        if index.covers(dir) {
            Some(index.clone())
        } else {
            None
        }
    }

    /// Insert `index` unless `invalidate` ran while it was being built. A
    /// superseded index is still returned — it describes the tree as of when
    /// the scan started, which is what this caller asked for — it just isn't
    /// cached, so the next expand rebuilds from the current tree.
    fn publish(&self, key: &str, generation: u64, index: Arc<FilesIndex>) -> Arc<FilesIndex> {
        let generations = self
            .0
            .generations
            .lock()
            .expect("files index generations poisoned");
        // Missing key reads as 0, same as `generation()`: a build that began
        // before any invalidate holds 0 and still matches here, while every
        // recorded generation is ≥ 1 so a real invalidate always differs.
        if generations.get(key).copied().unwrap_or(0) != generation {
            return index;
        }
        self.0
            .entries
            .lock()
            .expect("files index cache poisoned")
            .insert(key.to_string(), index.clone());
        index
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("tempdir")
    }

    /// Invalidating between a build's generation read and its insert must
    /// stop that build from caching a pre-invalidate scan (`DEV-114`).
    #[test]
    fn an_invalidate_during_a_build_keeps_the_stale_index_out_of_the_cache() {
        let cache = FilesIndexCache::default();
        let root = dir();

        let generation = cache.generation("p/w");
        // The invalidate the watcher fires *while* that scan is running.
        cache.invalidate("p/w");
        let superseded = Arc::new(FilesIndex::load(root.path()));
        cache.publish("p/w", generation, superseded.clone());

        assert!(
            cache.cached("p/w", root.path()).is_none(),
            "a build that started before the invalidate must not be cached"
        );
        assert!(Arc::ptr_eq(
            &superseded,
            &cache.publish("p/w", generation, superseded.clone())
        ));
    }

    #[test]
    fn a_build_that_outlives_no_invalidate_is_cached() {
        let cache = FilesIndexCache::default();
        let root = dir();

        let generation = cache.generation("p/w");
        let built = cache.publish("p/w", generation, Arc::new(FilesIndex::load(root.path())));

        let cached = cache.get_or_build("p/w", root.path());
        assert!(Arc::ptr_eq(&built, &cached));
    }

    #[test]
    fn invalidate_clears_the_entry_and_bumps_the_generation() {
        let cache = FilesIndexCache::default();
        let root = dir();

        cache.get_or_build("p/w", root.path());
        assert!(cache.cached("p/w", root.path()).is_some());

        cache.invalidate("p/w");
        assert!(cache.cached("p/w", root.path()).is_none());
        assert_eq!(cache.generation("p/w"), 1);
    }

    /// The absent-key default (0) must never collide with a generation an
    /// `invalidate` can produce — otherwise a build that began before the
    /// first invalidate would look current after it, and get cached stale.
    #[test]
    fn an_absent_generation_never_matches_an_invalidated_one() {
        let cache = FilesIndexCache::default();
        let root = dir();

        let before_any_invalidate = cache.generation("p/w");
        assert_eq!(before_any_invalidate, 0);
        cache.invalidate("p/w");
        assert_ne!(cache.generation("p/w"), before_any_invalidate);

        let stale = Arc::new(FilesIndex::load(root.path()));
        cache.publish("p/w", before_any_invalidate, stale);
        assert!(cache.cached("p/w", root.path()).is_none());
    }

    /// A reused `<project>/<feature>` key (remove, then create again) must
    /// not inherit the removed worktree's answers.
    #[test]
    fn a_different_directory_is_never_served_from_the_cache() {
        let cache = FilesIndexCache::default();
        let (first, second) = (dir(), dir());

        cache.get_or_build("p/w", first.path());
        let built = cache.get_or_build("p/w", second.path());

        assert!(built.covers(second.path()));
        assert!(!built.covers(first.path()));
    }
}
