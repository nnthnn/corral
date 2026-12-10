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

use std::collections::HashSet;

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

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

    // (child, parent) for every process with a nonzero resident size. A zero
    // RSS is also what drops the kernel's lazy threads (`kthreadd`, `rcu_gp`,
    // …) from Linux's flat process list instead of reading them as children.
    let mut edges: Vec<(Pid, Pid)> = Vec::new();
    for process in sys.processes().values() {
        if let Some(parent) = process.parent()
            && process.memory() > 0
        {
            edges.push((process.pid(), parent));
        }
    }

    // Iterative (explicit stack) so a deep tree can't overflow the call stack,
    // and `seen` keeps a malformed parent link from looping forever.
    let mut total: u64 = 0;
    let mut seen = HashSet::new();
    let mut stack = vec![this_pid];
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(process) = sys.process(pid) {
            total = total.saturating_add(process.memory());
        }
        stack.extend(
            edges
                .iter()
                .filter(|(_, parent)| *parent == pid)
                .map(|(child, _)| *child),
        );
    }
    Some(total)
}

#[cfg(test)]
mod tests {
    #[test]
    fn total_rss_bytes_is_nonzero_and_at_least_this_process() {
        // The current test process has a nonzero RSS, so the walk must at
        // least cover it (can't assert an exact value — RSS is inherently
        // racy and machine-dependent).
        let bytes = super::total_rss_bytes();
        assert!(bytes.unwrap() > 0);
    }
}
