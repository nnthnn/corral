//! Total resident memory (RSS) of this process tree.
//!
//! "Is this eating my RAM?" is a real question when several parallel agent
//! sessions are running, so the sidebar header shows corral's own + all child
//! processes' RSS.
//!
//! This used to walk `/proc` by hand on Linux (a `VmRSS:` read plus a
//! `task/<pid>/children` read per process) and shell out to `ps -A` on macOS.
//! `sysinfo` does the same walk through each platform's own API — no
//! subprocess, no `/proc` parsing, and one code path instead of one per OS.
//!
//! Linux needs one correction sysinfo doesn't make for us: every thread is
//! also a `Process` entry in its own right (`get_proc_and_tasks` inserts one
//! per `/proc/<tid>`), with `parent` set to the thread group leader and
//! `memory()` reporting the **whole process's** RSS. So a naive walk that
//! sums every reachable pid counts each process once per thread it has. The
//! walk here reaches threads too (they're the leader's children as far as
//! `parent` is concerned) but only *sums* entries that aren't threads — see
//! [`is_thread`].

use std::collections::HashSet;

use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessesToUpdate, System};

/// Sum of this process's and every descendant's RSS, in bytes, or `None` if
/// the snapshot fails (or sysinfo can't enumerate processes on this platform).
pub fn total_rss_bytes() -> Option<u64> {
    let mut sys = System::new().ok()?;
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory(),
    );

    let this_pid = sysinfo::get_current_pid().ok()?;
    // The snapshot succeeded but we're somehow missing from it — report
    // "unknown" rather than a misleadingly small number.
    sys.process(this_pid)?;

    // A process's `memory()` already includes its threads' pages, so only
    // non-thread entries are summed; threads are still *walked through*,
    // because on Linux a thread's own children hang off the thread.
    Some(
        tree_pids(&sys, this_pid)
            .into_iter()
            .filter_map(|pid| sys.process(pid))
            .filter(|process| !is_thread(process))
            .fold(0u64, |total, process| {
                total.saturating_add(process.memory())
            }),
    )
}

/// Whether `process` is really a thread of another process rather than a
/// process of its own. `thread_kind()` is set for exactly sysinfo's per-thread
/// entries (Linux); macOS and Windows have no such entries, so this is
/// always `false` there and needs no `cfg`.
fn is_thread(process: &Process) -> bool {
    process.thread_kind().is_some()
}

/// Every pid reachable from `root` by following `parent` links.
///
/// This deliberately does *not* consult [`Process::tasks`]: on Linux a
/// leader's `tasks` hold only its own threads (never its child processes), and
/// those threads are already reachable through `parent == leader`, so using
/// both would just add duplicate edges. Following `parent` is what works
/// uniformly on all three platforms.
///
/// Iterative (explicit stack) so a deep tree can't overflow the call stack,
/// and `seen` keeps a malformed parent link from looping forever and stops a
/// pid being stacked twice.
fn tree_pids(sys: &System, root: Pid) -> HashSet<Pid> {
    // pid -> parent, built once so the walk doesn't rescan the whole process
    // table per node.
    let mut edges: Vec<(Pid, Pid)> = Vec::with_capacity(sys.processes().len());
    for process in sys.processes().values() {
        if let Some(parent) = process.parent() {
            edges.push((process.pid(), parent));
        }
    }

    let mut seen = HashSet::with_capacity(edges.len());
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        stack.extend(
            edges
                .iter()
                .filter(|(_, parent)| *parent == pid)
                .map(|(child, _)| *child),
        );
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn total_rss_bytes_covers_at_least_this_process() {
        // RSS is inherently racy and machine-dependent, so the exact total
        // can't be asserted. Read the baseline *before* the call — a later
        // reading races the walk's own allocation.
        let own = own_rss_bytes();
        let bytes = super::total_rss_bytes().expect("the walk must produce a total");
        assert!(
            bytes >= own,
            "tree total ({bytes}) must cover this process's own RSS ({own})"
        );
    }

    #[test]
    fn a_threads_rss_is_not_counted_twice() {
        // The over-count this guards against is process RSS added once per
        // thread. Sequential threads don't raise RSS, so the total must stay
        // within one extra process's worth of the baseline. On Linux the bug
        // inflates by (thread count × RSS); on macOS `thread_kind()` is always
        // `None`, so this is a no-op guard there rather than a false failure.
        let before = super::total_rss_bytes().expect("baseline total");
        let threads: Vec<_> = (0..8)
            .map(|_| {
                std::thread::spawn(|| std::thread::sleep(std::time::Duration::from_millis(300)))
            })
            .collect();
        let during = super::total_rss_bytes().expect("total with threads alive");
        for thread in threads {
            thread.join().unwrap();
        }
        // Each spawned thread costs at most a stack's worth of pages; the
        // generous bound still catches a per-thread full-process over-count.
        let slack = 8 * 1024 * 1024;
        assert!(
            during <= before.saturating_add(slack),
            "8 threads inflated the total by {during} - {before} bytes, more than {slack}"
        );
    }

    #[test]
    fn the_walk_includes_a_spawned_child() {
        // A child corral spawns (an agent, here a stand-in) must be counted;
        // this is what the old `/proc`-children walk existed to guarantee.
        // There is no portable way to assert the *leader vs thread* distinction,
        // since `tasks()` is empty off Linux; that is what the total-based test
        // above covers instead.
        let mut child = std::process::Command::new("sleep")
            .arg("5")
            .spawn()
            .expect("spawn a stand-in child");
        let child_pid = Pid::from_u32(child.id());

        let found = (|| {
            for _ in 0..50 {
                let mut sys = System::new().unwrap();
                sys.refresh_processes_specifics(
                    ProcessesToUpdate::All,
                    true,
                    ProcessRefreshKind::nothing().with_memory(),
                );
                if tree_pids(&sys, sysinfo::get_current_pid().unwrap()).contains(&child_pid) {
                    return true;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            false
        })();

        let _ = child.kill();
        let _ = child.wait();
        assert!(
            found,
            "the descendant walk must reach a directly spawned child"
        );
    }

    fn own_rss_bytes() -> u64 {
        let mut sys = System::new().unwrap();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_memory(),
        );
        sys.process(Pid::from_u32(std::process::id()))
            .map(Process::memory)
            .unwrap_or(0)
    }
}
