//! Shared one-shot PTY-backed process core, used by both `provision.rs`
//! (Setup) and `run.rs` (the Run tab) — spawn a command in a PTY, stream its
//! merged stdout+stderr to the frontend, and buffer it so a UI panel can
//! reattach after navigating away and back. Neither caller exposes stdin;
//! this is a fire-and-forget mechanism, not `session.rs`'s interactive
//! agent-session PTY.
//!
//! Run in a real PTY (like `session.rs`'s agent sessions), not a plain pipe.
//! Two reasons: most CLIs (cargo, npm, pnpm...) detect a non-tty stdout and
//! both disable color output *and* switch from line-buffered to fully
//! block-buffered writes — the latter means chunks of output only surface
//! once a libc buffer fills or the process exits, which reads as "output
//! goes missing" for anything long-running (e.g. a `cargo build` interleaved
//! with a `vite build`). A PTY makes the child believe it's talking to a
//! real terminal, restoring both proper flushing and color.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use parking_lot::Mutex;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use super::{CappedBuffer, StrErr};

/// Generous fixed size for a command's PTY — resized to the actual viewer
/// once the frontend mounts its terminal (see [`resize`]).
const INITIAL_PTY_SIZE: PtySize = PtySize {
    rows: 40,
    cols: 120,
    pixel_width: 0,
    pixel_height: 0,
};

struct Inner {
    output: CappedBuffer,
    running: bool,
    exit_code: Option<i32>,
    /// Whether *any* chunk has been appended since this run was registered.
    /// Distinct from `!output.as_slice().is_empty()`, which also goes empty
    /// when a chatty run has had everything trimmed away — see
    /// `PtyProcessState::has_output`.
    wrote_anything: bool,
}

struct Run {
    /// `None` once killed via [`stop_and_remove`] or after a failed spawn —
    /// there's nothing left to wait on or kill.
    child: Mutex<Option<Box<dyn Child + Send + Sync>>>,
    /// Kept alive so [`resize`] can resize it, and so the PTY doesn't close
    /// out from under the reader thread. `None` after a failed spawn, same
    /// as `child`.
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    inner: Mutex<Inner>,
}

/// Record a spawn failure as a synthetic finished run, so it shows up in the
/// UI like any other completed (failed) command instead of silently doing
/// nothing.
fn failed_run(
    app: &AppHandle,
    registry: &Registry,
    key: String,
    event_prefix: &str,
    max_buffer: usize,
    message: String,
) {
    tracing::warn!("{event_prefix}: {message}");
    let mut output = CappedBuffer::new(max_buffer);
    output.push(message.as_bytes());
    let run = Arc::new(Run {
        child: Mutex::new(None),
        master: Mutex::new(None),
        inner: Mutex::new(Inner {
            output,
            running: false,
            exit_code: None,
            // A synthetic failed run's message is output like any other: the
            // frontend must not read it as "the process never wrote anything".
            wrote_anything: true,
        }),
    });
    registry.runs.lock().insert(key.clone(), run);
    let _ = app.emit(
        &format!("{event_prefix}-exit"),
        ExitEvent { key, code: None },
    );
}

/// Registry of one-shot PTY runs, keyed like `agent_session::key`
/// (`<project>/<feature>`). `provision::Registry` and `run::Registry` each
/// wrap their own instance of this type, so Setup and Run never collide
/// even though both key by the same worktree id — Tauri's `State<T>`
/// extraction is by type, so the two newtypes are distinct managed state.
#[derive(Default, Clone)]
pub struct Registry {
    runs: Arc<Mutex<HashMap<String, Arc<Run>>>>,
}

/// Reattach snapshot for a Run/Setup process. Serialized on every panel mount
/// (see `RunPanel`/`ProvisionPanel`), so `output` uses the same base64 adapter
/// as the `-output` events: the retained buffer is capped by the caller, and as a
/// JSON array of numbers that would arrive as a ~300 MB string to parse in the
/// webview. The frontend's `decodeSnapshot` turns it back into bytes.
#[derive(Clone, Serialize)]
pub struct PtyProcessState {
    #[serde(with = "super::base64_bytes")]
    pub output: Vec<u8>,
    pub running: bool,
    pub exit_code: Option<i32>,
    /// Whether the process has written anything *ever*, not just whether
    /// `output` is non-empty: a run chatty enough to have had its whole
    /// retained buffer trimmed away is still a run that produced output.
    /// `reconcileReattach` uses it to tell a never-started entry from one with
    /// a run behind it.
    pub has_output: bool,
}

#[derive(Clone, Serialize)]
struct OutputEvent {
    key: String,
    #[serde(with = "super::base64_bytes")]
    data: Vec<u8>,
}

#[derive(Clone, Serialize)]
struct ExitEvent {
    key: String,
    code: Option<i32>,
}

/// Read `reader` to EOF, calling `on_chunk` for each chunk read. Split out
/// from [`start`]'s background thread so the streaming behavior is testable
/// against a plain `impl Read` (e.g. a spawned process's stdout) without a
/// Tauri `AppHandle`.
fn stream_output(mut reader: impl Read, mut on_chunk: impl FnMut(&[u8])) {
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Err(e) => {
                tracing::warn!("pty_process: read error: {e}");
                break;
            }
            Ok(n) => on_chunk(&buf[..n]),
        }
    }
}

/// Spawn `command` via `sh -c` in `cwd`, tracked in `registry` under `key`.
/// Streams merged stdout+stderr to the frontend via `<event_prefix>-output`
/// events (and buffers it for [`get_output`] reattach), then emits
/// `<event_prefix>-exit` once the process ends. Best-effort: a spawn
/// failure is logged and surfaced as a synthetic failed run rather than
/// propagated, since a bad command should never fail the caller's own
/// workflow (worktree creation for Setup, clicking Run for the Run tab).
///
/// `max_buffer` caps the retained bytes. It belongs to the caller because the
/// two consumers keep very different amounts frontend-side (the Run tab's log
/// is 1 MB, Setup's 256 KB), and every reattach snapshot copies, encodes, and
/// ships the whole retained buffer to the webview.
pub fn start(
    app: AppHandle,
    registry: &Registry,
    key: String,
    cwd: &Path,
    command: String,
    event_prefix: &'static str,
    max_buffer: usize,
) {
    let pair = match native_pty_system().openpty(INITIAL_PTY_SIZE) {
        Ok(pair) => pair,
        Err(e) => {
            failed_run(
                &app,
                registry,
                key,
                event_prefix,
                max_buffer,
                format!("failed to open pty: {e}"),
            );
            return;
        }
    };

    let mut cmd = CommandBuilder::new("sh");
    cmd.args(["-c", &command]);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");

    let child = match pair.slave.spawn_command(cmd) {
        Ok(child) => child,
        Err(e) => {
            drop(pair.slave);
            failed_run(
                &app,
                registry,
                key,
                event_prefix,
                max_buffer,
                format!("failed to start command: {e}"),
            );
            return;
        }
    };
    // Drop the slave handle so the reader sees EOF once the command exits.
    drop(pair.slave);

    let reader = match pair.master.try_clone_reader() {
        Ok(reader) => reader,
        Err(e) => {
            let mut child = child;
            let _ = child.kill();
            failed_run(
                &app,
                registry,
                key,
                event_prefix,
                max_buffer,
                format!("failed to read command output: {e}"),
            );
            return;
        }
    };

    let run = Arc::new(Run {
        child: Mutex::new(Some(child)),
        master: Mutex::new(Some(pair.master)),
        inner: Mutex::new(Inner {
            output: CappedBuffer::new(max_buffer),
            running: true,
            exit_code: None,
            wrote_anything: false,
        }),
    });
    registry.runs.lock().insert(key.clone(), run.clone());

    std::thread::spawn(move || {
        let output_event = format!("{event_prefix}-output");
        stream_output(reader, |chunk| {
            let mut inner = run.inner.lock();
            inner.output.push(chunk);
            if !chunk.is_empty() {
                inner.wrote_anything = true;
            }
            let _ = app.emit(
                &output_event,
                OutputEvent {
                    key: key.clone(),
                    data: chunk.to_vec(),
                },
            );
        });
        let code = {
            let mut child_slot = run.child.lock();
            match child_slot.as_mut() {
                // `None` here means `stop_and_remove` already killed and
                // dropped it while we were streaming.
                Some(child) => child
                    .wait()
                    .ok()
                    .and_then(|status| status.exit_code().try_into().ok()),
                None => None,
            }
        };
        {
            let mut inner = run.inner.lock();
            inner.running = false;
            inner.exit_code = code;
        }
        tracing::info!("{event_prefix}: command for {key} exited (code={code:?})");
        let _ = app.emit(&format!("{event_prefix}-exit"), ExitEvent { key, code });
    });
}

/// Kill a still-running command (if any) and drop its registry entry —
/// called from `remove_worktree` so a deleted worktree doesn't leave an
/// orphaned process writing into a directory that no longer exists. A no-op
/// if `key` has no run (already finished and dismissed, or never started).
pub fn stop_and_remove(registry: &Registry, key: &str) {
    if let Some(run) = registry.runs.lock().remove(key)
        && let Some(child) = run.child.lock().as_mut()
    {
        let _ = child.kill();
    }
}

/// Kill a still-running command without removing it from the registry —
/// unlike [`stop_and_remove`] (used when the worktree itself is being
/// deleted), this leaves the buffered output and the soon-to-arrive exit
/// event in place so the panel keeps showing what ran and why it stopped. A
/// no-op if `key` has no run or it already finished.
pub fn stop(registry: &Registry, key: &str) -> Result<(), String> {
    if let Some(run) = registry.runs.lock().get(key)
        && let Some(child) = run.child.lock().as_mut()
    {
        child.kill().str_err()?;
    }
    Ok(())
}

/// Retained output/running/exit-code state for `key`, or `None` if it has
/// no run — used both for a UI panel's initial reattach fetch and (in
/// principle) any other caller wanting a point-in-time snapshot.
pub fn get_output(registry: &Registry, key: &str) -> Option<PtyProcessState> {
    registry.runs.lock().get(key).map(|run| {
        let inner = run.inner.lock();
        let output = inner.output.to_vec();
        PtyProcessState {
            has_output: inner.wrote_anything,
            output,
            running: inner.running,
            exit_code: inner.exit_code,
        }
    })
}

/// Resize a running command's PTY to match the frontend's terminal viewer,
/// so wrapping/progress-bar rendering matches what's actually visible. A
/// no-op if `key` has no run, or its run already exited (no PTY left to
/// resize) — callers resize best-effort on mount/resize without checking
/// whether the command already finished.
pub fn resize(registry: &Registry, key: &str, rows: u16, cols: u16) -> Result<(), String> {
    let runs = registry.runs.lock();
    let Some(run) = runs.get(key) else {
        return Ok(());
    };
    if let Some(master) = run.master.lock().as_ref() {
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .str_err()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::process::{Command, Stdio};

    use super::*;

    #[test]
    fn stream_output_collects_every_chunk_until_eof() {
        let mut child = Command::new("sh")
            .arg("-c")
            .arg("echo hi")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut collected = Vec::new();

        stream_output(stdout, |chunk| collected.extend_from_slice(chunk));
        let status = child.wait().unwrap();

        assert_eq!(collected, b"hi\n");
        assert!(status.success());
    }

    fn spawn_pty(command: &str) -> (Box<dyn Child + Send + Sync>, Box<dyn MasterPty + Send>) {
        let pair = native_pty_system().openpty(INITIAL_PTY_SIZE).unwrap();
        let mut cmd = CommandBuilder::new("sh");
        cmd.args(["-c", command]);
        let child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        (child, pair.master)
    }

    #[test]
    fn stop_and_remove_kills_a_running_child_and_drops_the_entry() {
        let registry = Registry::default();
        let (child, master) = spawn_pty("sleep 5");
        let run = Arc::new(Run {
            child: Mutex::new(Some(child)),
            master: Mutex::new(Some(master)),
            inner: Mutex::new(Inner {
                output: CappedBuffer::new(1024),
                running: true,
                exit_code: None,
                wrote_anything: false,
            }),
        });
        registry.runs.lock().insert("proj/feat".to_string(), run);

        stop_and_remove(&registry, "proj/feat");

        assert!(registry.runs.lock().get("proj/feat").is_none());
    }

    #[test]
    fn stop_and_remove_on_an_unknown_key_is_a_noop() {
        let registry = Registry::default();
        stop_and_remove(&registry, "no/such-key");
    }

    #[test]
    fn stop_kills_the_child_but_keeps_the_registry_entry() {
        let registry = Registry::default();
        let (child, master) = spawn_pty("sleep 5");
        let run = Arc::new(Run {
            child: Mutex::new(Some(child)),
            master: Mutex::new(Some(master)),
            inner: Mutex::new(Inner {
                output: CappedBuffer::new(1024),
                running: true,
                exit_code: None,
                wrote_anything: false,
            }),
        });
        registry.runs.lock().insert("proj/feat".to_string(), run);

        stop(&registry, "proj/feat").unwrap();

        assert!(registry.runs.lock().get("proj/feat").is_some());
    }

    #[test]
    fn stop_on_an_unknown_key_is_a_noop() {
        let registry = Registry::default();
        stop(&registry, "no/such-key").unwrap();
    }

    #[test]
    fn get_output_returns_none_for_an_unknown_key() {
        let registry = Registry::default();
        assert!(get_output(&registry, "no/such-key").is_none());
    }

    #[test]
    fn get_output_returns_a_snapshot_of_retained_state() {
        let registry = Registry::default();
        let mut output = CappedBuffer::new(1024);
        output.push(b"hi");
        let run = Arc::new(Run {
            child: Mutex::new(None),
            master: Mutex::new(None),
            inner: Mutex::new(Inner {
                output,
                running: false,
                exit_code: Some(0),
                wrote_anything: true,
            }),
        });
        registry.runs.lock().insert("proj/feat".to_string(), run);

        let state = get_output(&registry, "proj/feat").unwrap();
        assert_eq!(state.output, b"hi");
        assert!(state.has_output);
        assert!(!state.running);
        assert_eq!(state.exit_code, Some(0));
    }

    #[test]
    fn get_output_serializes_the_buffer_as_base64() {
        // The snapshot is fetched on every Run/Setup panel mount, so its
        // output travels like the `-output` events (see `PtyProcessState`).
        let mut output = CappedBuffer::new(1024);
        output.push(b"hi");
        let state = PtyProcessState {
            output: output.to_vec(),
            has_output: true,
            running: false,
            exit_code: Some(0),
        };
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["output"], "aGk=");
        assert_eq!(json["running"], false);
        assert_eq!(json["exit_code"], 0);
    }

    #[test]
    fn get_output_distinguishes_an_empty_buffer_from_having_output() {
        let registry = Registry::default();
        let run = Arc::new(Run {
            child: Mutex::new(None),
            master: Mutex::new(None),
            inner: Mutex::new(Inner {
                output: CappedBuffer::new(1024),
                running: true,
                exit_code: None,
                wrote_anything: false,
            }),
        });
        registry.runs.lock().insert("proj/feat".to_string(), run);

        let state = get_output(&registry, "proj/feat").unwrap();
        assert!(state.output.is_empty());
        assert!(!state.has_output);
        assert!(state.running);
    }

    #[test]
    fn has_output_survives_every_retained_byte_being_trimmed() {
        // A run chatty enough that every retained byte has been trimmed away
        // is still a run that produced output — reporting `has_output: false`
        // from an empty buffer would let the frontend treat it as
        // never-started. Simulates the reader thread: fill past the cap, then
        // a chunk that evicts what is left.
        let buffer = {
            let mut buffer = CappedBuffer::new(8);
            let mut wrote_anything = false;
            for chunk in [&b"0123456789"[..], b"abcdefghij".as_slice()] {
                buffer.push(chunk);
                wrote_anything = true;
            }
            assert!(buffer.as_slice().len() <= 8);
            (buffer, wrote_anything)
        };

        let registry = Registry::default();
        let run = Arc::new(Run {
            child: Mutex::new(None),
            master: Mutex::new(None),
            inner: Mutex::new(Inner {
                output: buffer.0,
                running: false,
                exit_code: Some(0),
                wrote_anything: buffer.1,
            }),
        });
        registry.runs.lock().insert("proj/feat".to_string(), run);

        let state = get_output(&registry, "proj/feat").unwrap();
        assert!(state.has_output);
    }
}
