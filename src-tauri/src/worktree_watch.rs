//! Watches exactly one worktree at a time — whichever is currently selected
//! in the frontend — recursively, so the Changes pane learns about edits,
//! new/deleted files, and commits within ~200ms regardless of what caused
//! them (an agent's PTY, another terminal, an editor, `git checkout`, etc).
//! Distinct from `watch.rs`, which stays non-recursive and scoped to
//! `~/source` for detecting new/removed *worktrees themselves*.
//!
//! One background thread owns the currently-active `notify::Watcher` and
//! swaps it out synchronously on `switch()`, so switching worktrees always
//! drops (and thus unwatches) the previous watcher rather than leaking an
//! inotify watch on an old selection.

use std::path::PathBuf;
use std::sync::mpsc;

use ignore::gitignore::Gitignore;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

enum Msg {
    Switch {
        project: String,
        feature: String,
        root: PathBuf,
    },
    Fs(notify::Result<notify::Event>),
}

#[derive(Clone, Serialize)]
struct WorktreeChanged {
    project: String,
    feature: String,
    /// True when the burst included a git-metadata change (commit/checkout/
    /// stage) — the frontend responds to those with a full `git::status`
    /// refresh (expensive merge-base/merge-tree/numstat derived fields), but
    /// skips it for ordinary file edits, which only move the Changes pane.
    git_changed: bool,
    /// Working-tree paths (relative to the worktree root, `/`-separated) that
    /// the burst touched. The frontend reloads the open file only when its
    /// path is among these — otherwise every save anywhere in the worktree
    /// would re-fetch and re-render the diff/preview the user is reading.
    /// Empty when only git metadata changed (a commit/checkout can still
    /// change the open file's diff; `git_changed` covers that).
    paths: Vec<String>,
}

/// Handle held in Tauri's managed state; the `watch_worktree` command uses
/// it to tell the background thread which worktree to watch next.
pub struct WorktreeWatch {
    tx: mpsc::Sender<Msg>,
}

impl WorktreeWatch {
    pub fn switch(&self, project: String, feature: String, root: PathBuf) {
        let _ = self.tx.send(Msg::Switch {
            project,
            feature,
            root,
        });
    }
}

pub fn spawn(app: AppHandle) -> WorktreeWatch {
    let (tx, rx) = mpsc::channel::<Msg>();
    let worker_tx = tx.clone();
    std::thread::spawn(move || worker_loop(app, rx, worker_tx));
    WorktreeWatch { tx }
}

struct WatchedWorktree {
    project: String,
    feature: String,
    root: PathBuf,
    ignore: Gitignore,
    git_paths: Vec<PathBuf>,
    // Kept alive only so its Drop (on reassignment) stops watching; never read.
    _watcher: Option<RecommendedWatcher>,
}

fn worker_loop(app: AppHandle, rx: mpsc::Receiver<Msg>, tx: mpsc::Sender<Msg>) {
    let mut current: Option<WatchedWorktree> = None;

    while let Ok(msg) = rx.recv() {
        match msg {
            Msg::Switch {
                project,
                feature,
                root,
            } => {
                current = Some(start_watch(&tx, project, feature, root));
            }
            Msg::Fs(event) => {
                let Some(cur) = &current else { continue };
                if !corral_core::watch::is_relevant(&event, &cur.root, &cur.git_paths, &cur.ignore)
                {
                    continue;
                }
                let mut git_changed =
                    corral_core::watch::is_git_metadata_event(&event, &cur.git_paths);
                let mut paths = relative_paths(&event, &cur.root);
                match drain_burst(&rx, &cur.root, &cur.git_paths) {
                    Burst::Switch {
                        project,
                        feature,
                        root,
                    } => {
                        current = Some(start_watch(&tx, project, feature, root));
                    }
                    Burst::Done {
                        git_changed: drained,
                        paths: drained_paths,
                    } => {
                        git_changed |= drained;
                        paths.extend(drained_paths);
                        paths.sort();
                        paths.dedup();
                        let _ = app.emit(
                            "worktree-changed",
                            WorktreeChanged {
                                project: cur.project.clone(),
                                feature: cur.feature.clone(),
                                git_changed,
                                paths,
                            },
                        );
                    }
                }
            }
        }
    }
}

/// How a debounce-window burst resolved.
enum Burst {
    /// A worktree switch arrived mid-burst — the caller should switch
    /// immediately instead of emitting for the worktree being left behind.
    Switch {
        project: String,
        feature: String,
        root: PathBuf,
    },
    /// The debounce window elapsed with no switch; the caller should emit for
    /// the current worktree. `git_changed` reports whether any fs event in the
    /// burst touched git metadata (commit/checkout/stage); `paths` are the
    /// working-tree paths (relative to the root) the burst touched.
    Done {
        git_changed: bool,
        paths: Vec<String>,
    },
}

/// Coalesces a burst of fs events into a single refresh, tracking whether any
/// of them touched git metadata so the caller can decide between a cheap
/// Changes-pane refresh (ordinary edits) and a full status refresh (commits),
/// and which working-tree paths changed so the frontend can leave an unrelated
/// open file alone.
fn drain_burst(rx: &mpsc::Receiver<Msg>, root: &std::path::Path, git_paths: &[PathBuf]) -> Burst {
    let mut git_changed = false;
    let mut paths: Vec<String> = Vec::new();
    loop {
        match rx.recv_timeout(corral_core::watch::WATCH_DEBOUNCE) {
            Ok(Msg::Switch {
                project,
                feature,
                root,
            }) => {
                return Burst::Switch {
                    project,
                    feature,
                    root,
                };
            }
            // Deliberately not re-checked against `is_relevant` here: sustained irrelevant
            // churn (e.g. a build writing to a gitignored `target/`) can keep resetting this
            // timer and delay (never drop or duplicate) the eventual emit until it pauses.
            Ok(Msg::Fs(event)) => {
                git_changed |= corral_core::watch::is_git_metadata_event(&event, git_paths);
                paths.extend(relative_paths(&event, root));
                continue;
            }
            Err(_) => {
                paths.sort();
                paths.dedup();
                return Burst::Done { git_changed, paths };
            }
        }
    }
}

/// The working-tree paths an fs event touched, as `/`-separated paths relative
/// to `root`. Git-metadata and out-of-root paths (which the watcher can see for
/// a worktree's shared `.git` dir) are left out: they have no working-tree path
/// for the frontend to match against.
fn relative_paths(event: &notify::Result<notify::Event>, root: &std::path::Path) -> Vec<String> {
    let Ok(event) = event else { return Vec::new() };
    if matches!(event.kind, notify::EventKind::Access(_)) {
        return Vec::new();
    }
    event
        .paths
        .iter()
        .filter_map(|path| {
            let rel = path.strip_prefix(root).ok()?;
            let rel = rel.to_str()?;
            // Skip the root itself (a directory-level create/remove event) and
            // anything under `.git` (the worktree's `.git` is a file, but a
            // plain repo's is a directory).
            if rel.is_empty() || rel.starts_with(".git/") || rel == ".git" {
                return None;
            }
            Some(rel.to_string())
        })
        .collect()
}

fn start_watch(
    tx: &mpsc::Sender<Msg>,
    project: String,
    feature: String,
    root: PathBuf,
) -> WatchedWorktree {
    let ignore = corral_core::watch::build_gitignore(&root);
    // Resolved via `git rev-parse --git-path` (not `root.join(".git")`,
    // which is a *file* for a real worktree, not a directory) — see
    // `corral_core::watch`'s module doc.
    let git_paths = corral_core::watch::git_metadata_paths(&root);
    let tx_fs = tx.clone();
    let watcher = RecommendedWatcher::new(
        move |event| {
            let _ = tx_fs.send(Msg::Fs(event));
        },
        notify::Config::default(),
    )
    .ok()
    .map(|mut w| {
        if w.watch(&root, RecursiveMode::Recursive).is_err() {
            tracing::warn!(?root, "failed to start recursive worktree watch");
        }
        for path in &git_paths {
            if w.watch(path, RecursiveMode::Recursive).is_err() {
                tracing::warn!(?path, "failed to watch git metadata path");
            }
        }
        w
    });
    if watcher.is_none() {
        tracing::warn!(?root, "could not construct filesystem watcher for worktree");
    }
    WatchedWorktree {
        project,
        feature,
        root,
        ignore,
        git_paths,
        _watcher: watcher,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::{Event, EventKind};

    fn switch(project: &str) -> Msg {
        Msg::Switch {
            project: project.to_string(),
            feature: "f".to_string(),
            root: PathBuf::from("/tmp/root"),
        }
    }

    fn fs() -> Msg {
        Msg::Fs(Ok(Event::new(EventKind::Any)))
    }

    fn root() -> PathBuf {
        PathBuf::from("/tmp/root")
    }

    #[test]
    fn no_messages_times_out_to_done_without_git_changes() {
        let (_tx, rx) = mpsc::channel();
        match drain_burst(&rx, &root(), &[]) {
            Burst::Done { git_changed, paths } => {
                assert!(!git_changed);
                assert!(paths.is_empty());
            }
            _ => panic!("expected Done"),
        }
    }

    #[test]
    fn fs_events_alone_time_out_to_done_without_git_changes() {
        let (tx, rx) = mpsc::channel();
        tx.send(fs()).unwrap();
        tx.send(fs()).unwrap();
        match drain_burst(&rx, &root(), &[]) {
            Burst::Done { git_changed, .. } => assert!(!git_changed),
            _ => panic!("expected Done"),
        }
    }

    #[test]
    fn git_metadata_event_marks_the_burst_as_git_changed() {
        let (tx, rx) = mpsc::channel();
        let head = PathBuf::from("/tmp/root/.git/HEAD");
        tx.send(Msg::Fs(Ok(
            Event::new(EventKind::Any).add_path(head.clone())
        )))
        .unwrap();
        match drain_burst(&rx, &root(), &[head]) {
            Burst::Done { git_changed, .. } => assert!(git_changed),
            _ => panic!("expected Done"),
        }
    }

    #[test]
    fn burst_reports_working_tree_paths_relative_to_the_root() {
        let (tx, rx) = mpsc::channel();
        let file = root().join("src/main.rs");
        tx.send(Msg::Fs(Ok(
            Event::new(EventKind::Any).add_path(file.clone())
        )))
        .unwrap();
        tx.send(Msg::Fs(Ok(
            Event::new(EventKind::Any).add_path(file.clone())
        )))
        .unwrap();
        match drain_burst(&rx, &root(), &[]) {
            Burst::Done { paths, .. } => assert_eq!(paths, vec!["src/main.rs".to_string()]),
            _ => panic!("expected Done"),
        }
    }

    #[test]
    fn burst_paths_skip_git_metadata_and_out_of_root_paths() {
        let (tx, rx) = mpsc::channel();
        let root = root();
        let head = root.join(".git/HEAD");
        tx.send(Msg::Fs(Ok(
            Event::new(EventKind::Any).add_path(head.clone())
        )))
        .unwrap();
        tx.send(Msg::Fs(Ok(
            Event::new(EventKind::Any).add_path(PathBuf::from("/tmp/root/.git"))
        )))
        .unwrap();
        tx.send(Msg::Fs(Ok(
            Event::new(EventKind::Any).add_path(root.clone())
        )))
        .unwrap();
        tx.send(Msg::Fs(Ok(
            Event::new(EventKind::Any).add_path(PathBuf::from("/tmp/elsewhere.txt"))
        )))
        .unwrap();
        match drain_burst(&rx, &root, &[head]) {
            Burst::Done { paths, .. } => assert!(paths.is_empty(), "got {paths:?}"),
            _ => panic!("expected Done"),
        }
    }

    #[test]
    fn switch_returns_immediately() {
        let (tx, rx) = mpsc::channel();
        tx.send(switch("p")).unwrap();
        match drain_burst(&rx, &root(), &[]) {
            Burst::Switch {
                project,
                feature,
                root,
            } => {
                assert_eq!(project, "p");
                assert_eq!(feature, "f");
                assert_eq!(root, PathBuf::from("/tmp/root"));
            }
            _ => panic!("switch should short-circuit"),
        }
    }

    #[test]
    fn switch_mid_burst_is_returned_over_fs_noise() {
        let (tx, rx) = mpsc::channel();
        tx.send(fs()).unwrap();
        tx.send(fs()).unwrap();
        tx.send(switch("p2")).unwrap();
        match drain_burst(&rx, &root(), &[]) {
            Burst::Switch { project, .. } => assert_eq!(project, "p2"),
            _ => panic!("switch should be returned"),
        }
    }
}
