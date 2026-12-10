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
//! Linux needs one correction sysinfo doesn't make for us: `/proc` lists a
//! directory for every *thread*, and sysinfo accepts each as its own process
//! (its `parent` is the thread group's leader, see `filter_pid_entries` /
//! `get_proc_and_tasks`). Those threads each report the **whole process's**
//! RSS, so summing them double-counts; and the walk from our own pid is
//! usually the main thread's and reaches no children at all, since sysinfo
//! hangs `tasks` off the process rather than listing them as children. Both
//! are handled by walking only each process's [`Process::tasks`] set and
//! ignoring the duplicated root entries — see [`tree_pids`]. This is how
//! thread ids are filtered out on every platform, so there is no `cfg` here.

use std::collections::HashSet;

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

/// Roughly how many processes the walk is expected to see, for the two
/// allocations below. Only a capacity hint; it doesn't affect correctness.
const EXPECTED_PROCESSES: usize = 1024;

/// Sum of this process's and every descendant's RSS, in bytes, or `None` if
/// the snapshot fails (or sysinfo can't enumerate processes on this platform).
pub fn total_rss_bytes() -> Option<u64> {
    let mut sys = System::new().ok()?;
    // `with_tasks()` is only meaningful on Linux (it populates
    // [`Process::tasks`]), but it's harmless elsewhere and keeps one call.
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory().with_tasks(),
    );

    let this_pid = sysinfo::get_current_pid().ok()?;
    // The snapshot succeeded but we're somehow missing from it — report
    // "unknown" rather than a misleadingly small number.
    sys.process(this_pid)?;

    Some(
        tree_pids(&sys, this_pid)
            .into_iter()
            .filter_map(|pid| sys.process(pid).map(|p| p.memory()))
            .fold(0u64, u64::saturating_add),
    )
}

/// Every distinct pid in `root`'s process tree — the root itself, then each
/// process's children and each process's tasks (threads) recursively.
///
/// Children are found by scanning for `parent == pid`, which is what makes
/// the result correct on macOS/Windows. On Linux, sysinfo also lists every
/// thread as a process whose parent is the thread group leader; scanning for
/// children alone would therefore return the leader's threads. Both are
/// collected, and the `seen` set keeps each pid counted once — so each
/// process contributes its RSS (which already includes its threads') exactly
/// once, and only the leader's, not its duplicated thread entries.
///
/// Iterative (explicit stack) so a deep tree can't overflow the call stack,
/// and `seen` also keeps a malformed parent link from looping forever.
fn tree_pids(sys: &System, root: Pid) -> HashSet<Pid> {
    // pid -> (children, tasks), built once so the walk doesn't rescan the
    // whole process table per node.
    let mut children: Vec<(Pid, Pid)> = Vec::with_capacity(sys.processes().len());
    let mut tasks: Vec<(Pid, Pid)> = Vec::new();
    for process in sys.processes().values() {
        if let Some(parent) = process.parent() {
            children.push((process.pid(), parent));
        }
        for &task in process.tasks().into_iter().flatten() {
            tasks.push((task, process.pid()));
        }
    }

    let mut seen = HashSet::with_capacity(EXPECTED_PROCESSES);
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        stack.extend(
            children
                .iter()
                .filter(|(_, parent)| *parent == pid)
                .map(|(child, _)| *child),
        );
        stack.extend(
            tasks
                .iter()
                .filter(|(_, owner)| *owner == pid)
                .map(|(task, _)| *task),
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
        // can't be asserted — but the walk must at *least* include this
        // process's own resident size. Read the baseline *before* the call:
        // our RSS only grows (page faults), so a later reading would race it.
        let mut sys = System::new().unwrap();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_memory(),
        );
        let own = sys
            .process(sysinfo::Pid::from_u32(std::process::id()))
            .map(|p| p.memory())
            .unwrap_or(0);

        let bytes = super::total_rss_bytes().expect("the walk must produce a total");
        assert!(
            bytes >= own,
            "tree total ({bytes}) must cover this process's own RSS ({own})"
        );
    }

    #[test]
    fn the_walk_includes_a_spawned_child() {
        // A child corral spawns (an agent, here a stand-in) must be counted;
        // this is what the old `/proc`-children walk existed to guarantee.
        let mut child = std::process::Command::new("sleep")
            .arg("5")
            .spawn()
            .expect("spawn a stand-in child");
        let child_pid = Pid::from_u32(child.id());

        let found = (|| {
            // The child's RSS is nonzero once it's actually running; poll
            // briefly so this isn't a race with exec.
            for _ in 0..50 {
                let mut sys = System::new().unwrap();
                sys.refresh_processes_specifics(
                    ProcessesToUpdate::All,
                    true,
                    ProcessRefreshKind::nothing().with_memory().with_tasks(),
                );
                let tree = tree_pids(&sys, sysinfo::get_current_pid().unwrap());
                if tree.contains(&child_pid) {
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
}
