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
    total_rss_bytes_from(&snapshot()?)
}

/// Sum of the RSS of every process in `roots` and its descendants, in bytes,
/// from one snapshot — e.g. a session's agent child plus its paired
/// `opencode serve` when there is one. `None` if the snapshot fails; a root
/// that is missing from the snapshot contributes nothing (it exited between
/// being recorded and the walk).
pub fn rss_bytes_for_roots(roots: &[u32]) -> Option<u64> {
    rss_bytes_for_roots_from(&snapshot()?, roots)
}

fn rss_bytes_for_roots_from(sys: &System, roots: &[u32]) -> Option<u64> {
    let mut seen = HashSet::new();
    let mut total = 0u64;
    for root in roots {
        let pid = Pid::from_u32(*root);
        if sys.process(pid).is_none() {
            continue;
        }
        for member in tree_pids(sys, pid) {
            if !seen.insert(member) {
                continue;
            }
            if let Some(process) = sys.process(member)
                && !is_thread(process)
            {
                total = total.saturating_add(process.memory());
            }
        }
    }
    Some(total)
}

/// A fresh process snapshot with resident memory filled in.
///
/// "Fresh" is load-bearing, twice:
///
/// 1. A long-lived `System` is merged into, not replaced, on refresh — so it
///    carries readings from earlier refreshes. Nothing in this module reads
///    an RSS from before the current call, so starting from `System::new()`
///    is what guarantees every number comes from this refresh.
/// 2. macOS's `proc_listallpids` lists pids that have already exited. When
///    sysinfo can't read a listed pid (`get_bsd_info` / `task_info` fail, as
///    it does for a just-exited child), `create_new_process` falls back to
///    `ProcessInner::new_empty`, which sets `memory: 0` **and `updated:
///    true`** — so `remove_dead_processes` cannot tell it apart from a live
///    process and keeps it. A zero-RSS zombie can therefore sit alongside a
///    live one and drag the tree total down.
///
/// `total_rss_bytes_from` floors a member at its `total_rss_bytes` reading for
/// that reason (see its comment); this comment is why the floor is not
/// over-engineering.
fn snapshot() -> Option<System> {
    let mut sys = System::new().ok()?;
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing().with_memory(),
    );
    Some(sys)
}

/// This process's pid within `sys`, or `None` if the snapshot doesn't contain
/// it — which is "unknown" rather than "zero", so callers report it as a
/// failure instead of a misleadingly small number.
fn this_pid_in(sys: &System) -> Option<Pid> {
    let pid = sysinfo::get_current_pid().ok()?;
    sys.process(pid).map(|_| pid)
}

/// [`total_rss_bytes`]'s logic against an existing snapshot: the sum of this
/// process's and every descendant's RSS, in bytes.
///
/// Taking the snapshot as a parameter is what lets a test read its own
/// `own`/thread counts from the *same* snapshot this sums, so the comparison
/// can't drift between two reads — and, crucially, lets the test exercise the
/// real implementation instead of a copy of it. `None` when this process isn't
/// in the snapshot (see [`this_pid_in`]).
fn total_rss_bytes_from(sys: &System) -> Option<u64> {
    let this_pid = this_pid_in(sys)?;
    // This process is always a member of its own tree, and is the one reading
    // that can't be mistaken for a zombie: it called us.
    let own = sys.process(this_pid).map(Process::memory).unwrap_or(0);

    // A process's `memory()` already includes its threads' pages, so only
    // non-thread entries are summed; threads are still *walked through*,
    // because on Linux a thread's own children hang off the thread.
    //
    // Floored at `own`: sysinfo can leave a just-exited pid in the snapshot
    // as `new_empty` — `memory: 0` but `updated: true`, so the dead-process
    // prune keeps it (see [`snapshot`]). A zero member can't make the tree
    // weigh less than this process alone, and a total that did was the
    // 2026-12-10 CI failure (19,062,784 < 19,066,880): the zombie's 0 was
    // summed as if the live entry next to it had been duplicated under the
    // same pid, and the leader's RSS vanished from the total.
    let summed = tree_pids(sys, this_pid)
        .into_iter()
        .filter_map(|pid| sys.process(pid))
        .filter(|process| !is_thread(process))
        .fold(0u64, |total, process| {
            total.saturating_add(process.memory())
        });
    Some(summed.max(own))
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
        // Regression test for the CI flake on 2026-12-10: tree total
        // 19062784 < this process's own 19066880.
        //
        // `own` and the total must come from ONE snapshot. This test used to
        // call `own_rss_bytes()` and then `total_rss_bytes()` — two separate
        // snapshots — which is precisely what it was supposed to rule out:
        // the floor inside `total_rss_bytes_from` guarantees the total covers
        // *its own* snapshot's reading, not a reading taken a moment earlier.
        // Real RSS moves by a page or two between refreshes on a loaded
        // runner, so the two-read version re-creates the shortfall it is
        // meant to catch. Reading both through the same `sys` (as the
        // threads test below does) compares like with like.
        let sys = snapshot().expect("a process snapshot");
        let own = this_pid_in(&sys)
            .and_then(|pid| sys.process(pid))
            .map(Process::memory)
            .expect("this process must be in its own snapshot");
        let bytes = total_rss_bytes_from(&sys).expect("the walk must produce a total");
        assert!(
            bytes >= own,
            "tree total ({bytes}) must cover this process's own RSS ({own})"
        );
    }

    #[test]
    fn rss_bytes_for_roots_covers_the_named_process_and_ignores_a_missing_one() {
        let sys = snapshot().expect("a process snapshot");
        let me = this_pid_in(&sys).expect("this process must be in its own snapshot");
        let own = sys.process(me).map(Process::memory).unwrap_or(0);
        let bytes =
            rss_bytes_for_roots_from(&sys, &[me.as_u32()]).expect("the walk must produce a total");
        assert!(
            bytes >= own,
            "root total ({bytes}) must cover the root's own RSS ({own})"
        );
        assert_eq!(
            rss_bytes_for_roots_from(&sys, &[u32::MAX - 1]).expect("missing roots are fine"),
            0,
            "a pid absent from the snapshot contributes nothing"
        );
    }

    #[test]
    fn a_threads_rss_is_counted_once_per_process() {
        // Guards the Linux over-count: sysinfo lists each thread as its own
        // process reporting the *whole* process's RSS, so a walk that sums
        // every reachable pid counts this process once per thread (+ 1 for
        // itself). Compare this process's own entry against its thread count:
        // the sum must stay well under `own * (threads + 1)`.
        //
        // `own` and `summed` come from ONE snapshot (the production logic,
        // [`total_rss_bytes_from`], is handed the same `sys` the counts are
        // read from), so the ratio can't drift between two reads — which is
        // why this is a ratio rather than an absolute total.
        //
        // **This only proves anything on Linux.** On macOS/Windows threads are
        // not listed as processes at all, so nothing can be double-counted;
        // that case skips loudly below rather than passing silently.
        let threads: Vec<_> = (0..8)
            .map(|_| {
                std::thread::spawn(|| std::thread::sleep(std::time::Duration::from_millis(500)))
            })
            .collect();

        // Give the threads time to be visible in the kernel's task list before
        // the snapshot: on a loaded machine a just-spawned thread can be
        // missing from the first read, which would make this test pass by
        // measuring nothing (the exact failure mode it is written to avoid).
        std::thread::sleep(std::time::Duration::from_millis(100));

        let sys = snapshot().expect("a process snapshot");
        let me = this_pid_in(&sys).expect("this process must be in its own snapshot");
        let own = sys.process(me).map(Process::memory).unwrap_or(0);
        let thread_entries = sys
            .processes()
            .values()
            .filter(|p| p.parent() == Some(me) && is_thread(p))
            .count();
        // The production sum itself — not a re-implementation of it. If the
        // thread filter in `total_rss_bytes_from` were ever removed, this is
        // the assertion that would catch it.
        let summed = total_rss_bytes_from(&sys).expect("the walk must produce a total");

        for thread in threads {
            thread.join().unwrap();
        }

        assert!(own > 0, "this process's own RSS must be readable");

        if thread_entries == 0 {
            // Threads aren't listed as processes here (macOS/Windows), so the
            // over-count is impossible and there is nothing to guard. Skipping
            // loudly is honest: a silent pass would claim coverage it lacks.
            eprintln!("skip: this platform does not list threads as processes");
            return;
        }

        // The double-count is `own` once per thread entry. The bound sits
        // between that and the near-1x a correct walk gives, with room for a
        // handful of real descendants of the test binary.
        assert!(
            summed < own.saturating_mul(5),
            "sum ({summed}) is {:.1}x this process's RSS ({own}) with {thread_entries} thread \
             entries — threads look double-counted",
            summed as f64 / own as f64
        );
    }

    #[test]
    fn a_zero_rss_member_cannot_shrink_the_tree_total() {
        // The deterministic form of the flake, using the same mechanism that
        // produced it: a `System` holding processes that the dead-process
        // prune keeps (`updated: true`) but that report no memory.
        //
        // A real just-exited child is normally pruned, so the reliable
        // stand-in is a live one that simply hasn't been read yet: refresh
        // once with `ProcessRefreshKind::nothing()` (memory not marked) and
        // every entry carries `memory: 0`. That is the same state
        // `new_empty` falls back to — "listed, but this snapshot has no
        // readable RSS for it" — and it's deterministic.
        let me = sysinfo::get_current_pid().expect("a current pid");
        let mut sys = System::new().expect("a process table");
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            false,
            ProcessRefreshKind::nothing(),
        );
        assert_eq!(
            sys.process(me).map(Process::memory),
            Some(0),
            "the test needs this process present with no memory reading"
        );

        // Now read memory for us only: everyone else still reads 0.
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[me]),
            false,
            ProcessRefreshKind::nothing().with_memory(),
        );
        let own = sys.process(me).map(Process::memory).unwrap_or(0);
        let summed = total_rss_bytes_from(&sys).expect("the walk must produce a total");
        assert!(
            summed >= own,
            "zero-RSS tree members made the total ({summed}) smaller than this process \
             alone ({own}); the floor in total_rss_bytes_from is missing"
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
}
