//! Agent sessions: a `claude` process running in a PTY inside a worktree.
//!
//! Each worktree hosts at most one session, keyed by `<project>/<feature>`.
//! Output is streamed to the frontend via `session-output` events and also
//! retained in a capped scrollback buffer so a terminal can re-attach with
//! history. Keystrokes flow back in via [`write_session`].

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use corral_core::config;

use super::{CappedBuffer, StrErr};

/// How long an exited (not explicitly closed) session stays in the registry
/// before `list_sessions` sweeps it up. Generous — this only guards against
/// unbounded growth from sessions nobody ever dismisses, not a UX affordance,
/// so it shouldn't fire while someone's still looking at the exited output.
///
/// Do not hang anything user-visible off this window. It used to be the only
/// thing that closed an exited session's browser window, which meant a window
/// stayed open for a day after the agent finished; `spawn_reader` now tears
/// the host down on the exit edge itself (DEV-105).
const STALE_EXITED_RETENTION: Duration = Duration::from_secs(24 * 60 * 60);

struct Inner {
    /// Recent raw PTY output, capped at the session's scrollback size.
    buffer: CappedBuffer,
    /// Total bytes ever pushed into `buffer` (monotonic, never trimmed).
    /// Also the byte position of the next chunk in the pull-offset stream:
    /// the frontend's `read_session_output` loop asks for everything from its
    /// last offset up to this value, so `total_output - returned` is exactly
    /// what is still unread.
    total_output: u64,
    /// Every chunk pushed into `buffer` since the last frontend pull, with
    /// its stream offset (`chunk.start` is absolute bytes since session
    /// start). The frontend drains this with `read_session_output` and drops
    /// the entries up to its new offset. On macOS this is the *primary*
    /// transport: `session-output` events' `evaluateJavaScript` calls get
    /// lost while the main thread is busy (WKWebView coalesces them), which
    /// showed up as random missing letters in streamed agent output — see
    /// `spawn_reader`. A pull returns the whole batch in one IPC reply, which
    /// WebKit queues and delivers in order.
    ///
    /// Bounded: if no frontend is pulling (the window is closed, or a
    /// non-macOS build only relying on events), old chunks are dropped at
    /// [`PULL_BACKLOG_MAX`] so a long-running session leaks no memory. The
    /// lowest byte still retained is `pending_pulls[0].start` (or
    /// `total_output` when empty) — a puller whose offset is below that is
    /// told `contiguous: false` and re-attaches (which replays `buffer`,
    /// the scrollback) instead of silently receiving only the tail.
    pending_pulls: Vec<PendingChunk>,
    running: bool,
    exit_code: Option<i32>,
    /// True if we asked the process to stop (vs. it exiting on its own).
    killed: bool,
    /// When the process exited on its own or was killed; `None` while
    /// `running`. Drives `list_sessions`' pruning of stale exited entries.
    exited_at: Option<Instant>,
    /// Whether the agent is genuinely waiting on the user, per Claude Code's
    /// own hooks (`Stop` / idle `Notification` → true, `UserPromptSubmit` →
    /// false) — see `corral_core::hooks`. A fresh session starts `true`: a
    /// newly spawned `claude` process is sitting at its own input prompt,
    /// which is a real "waiting for input" state.
    waiting: bool,
    /// When `waiting` last flipped `false -> true`; `None` while not waiting.
    /// Drives idle-timeout auto-stop (`idle_timeout::spawn`'s periodic
    /// sweep) — a session sitting continuously "waiting" longer than
    /// `Settings.idle_timeout_minutes` gets auto-stopped.
    waiting_since: Option<Instant>,
    /// One-line-ish summary of the assistant's last completed turn, parsed
    /// from the `Stop` hook's transcript by `corral-cli` — in-memory only,
    /// not persisted, and reset on process restart just like `waiting`. Left
    /// unchanged by `Notification`/`UserPromptSubmit` hooks and by a `Stop`
    /// whose transcript couldn't be parsed, so it keeps showing the last
    /// known summary rather than flickering to empty.
    last_summary: Option<String>,
}

impl Inner {
    /// Keep [`Self::pending_pulls`] under [`PULL_BACKLOG_MAX`] by dropping
    /// the oldest bytes. A client that pulls sees the retained range's new
    /// start (`pending_pulls[0].start`) and resyncs when it's below it (see
    /// [`pull_from_session`]); chunks are never merged, so that start is a
    /// real boundary: anything below it is gone and reported non-contiguous.
    fn trim_pending_pulls(&mut self) {
        // Fast path: counting on every push is O(n) only while over the cap;
        // a draining client keeps this small.
        let mut total = 0usize;
        for c in &self.pending_pulls {
            total += c.data.len();
        }
        let mut excess = total.saturating_sub(PULL_BACKLOG_MAX);
        if excess == 0 {
            return;
        }
        while excess > 0 {
            let Some(front) = self.pending_pulls.first_mut() else {
                break;
            };
            if front.data.len() <= excess {
                excess -= front.data.len();
                self.pending_pulls.remove(0);
            } else {
                front.data.drain(..excess);
                front.start += excess as u64;
                excess = 0;
            }
        }
    }
}

/// A live (or exited) agent session.
pub struct Session {
    id: String,
    project: String,
    feature: String,
    /// PTY master, for `resize_session`.
    master: Mutex<Box<dyn MasterPty + Send>>,
    /// PTY master writer, for `write_session`.
    writer: Mutex<Box<dyn Write + Send>>,
    /// The primary child process (`claude`, `opencode attach`, or the
    /// `opencode` TUI).
    child: Mutex<Box<dyn Child + Send + Sync>>,
    /// The headless `opencode serve` process backing this session, when
    /// `harness` is Opencode. `None` for Claude sessions, which have no
    /// paired process. Typed the same as `child` (`Box<dyn Child + Send +
    /// Sync>`) rather than a raw `std::process::Child` or a `UnixChild`
    /// wrapper: `portable_pty` 0.9.0 implements its `Child`/`ChildKiller`
    /// traits directly for `std::process::Child` (see
    /// `portable_pty::lib::impl Child for std::process::Child`) — there's no
    /// `UnixChild` conversion type in this version at all, and none is needed
    /// since the trait impl already covers a plain `std::process::Child` that
    /// was never attached to a PTY. Reusing the same field type as `child`
    /// also means `kill()` below can treat both uniformly.
    opencode_server: Option<Mutex<Box<dyn Child + Send + Sync>>>,
    /// The embedded browser host this session spawned (`browser_enabled` on
    /// Opencode v2 only), held so teardown closes *this* session's window
    /// rather than looking up whatever host currently owns the registry key.
    /// Set once right after `browser_host::spawn` (which runs after the
    /// `Arc<Session>` is built), hence the interior mutability.
    browser_host: Mutex<Option<Arc<crate::browser_host::Host>>>,
    /// Unique marker (`CORRAL_OC2_TOKEN=<token>`) passed via the environment
    /// to a spawned `opencode` TUI, so the detached `serve
    /// --stdio` child that TUI re-parents can be found and killed via /proc
    /// once the session ends. `Some` only for `Harness::Opencode2` sessions.
    opencode2_token: Option<String>,
    inner: Mutex<Inner>,
    /// Whether this spawn used a resumed session id rather than starting a
    /// brand new conversation — drives the `resume_failed` check on exit.
    resumed: bool,
    /// Identifies this one PTY spawn (see [`SessionInfo::session_seq`]).
    /// Every `session-output` / `session-exit` event carries it, so the
    /// frontend can tell this session's bytes from late events of an earlier
    /// session under the same `<project>/<feature>` key. A replacement spawn
    /// takes the next number up from the session it replaces (see
    /// `start_session`).
    session_seq: u64,
    /// When this PTY spawn started, as Unix epoch milliseconds — the hover
    /// card derives a live "running for 42m" uptime from it without the
    /// backend having to push an update per tick.
    started_at_ms: u64,
}

/// The `session_seq` for a session started under a worktree key: one more
/// than whichever session it replaces, or 1 for the first. See
/// [`SessionInfo::session_seq`].
fn next_session_seq(replaced: Option<&Session>) -> u64 {
    replaced.map(|old| old.session_seq + 1).unwrap_or(1)
}

/// Whether `seq` is still the session the registry holds under `id` — the
/// one allowed to emit `session-output` / `session-exit`. A session that was
/// replaced by a newer spawn under the same key is not.
fn is_current_session(registry: &SessionRegistry, id: &str, seq: u64) -> bool {
    registry
        .0
        .sessions
        .lock()
        .get(id)
        .is_some_and(|s| s.session_seq == seq)
}

/// Whether a hook transitioning `waiting` from `was_waiting` to `new_waiting`
/// should (re)start the idle-timeout clock. Only a `false -> true` edge
/// starts a fresh clock; a repeated `true -> true` hook (e.g. two
/// `Notification` hooks in a row) leaves the existing clock untouched, and
/// any transition to `false` clears it.
fn next_waiting_since(
    current: Option<Instant>,
    was_waiting: bool,
    new_waiting: bool,
) -> Option<Instant> {
    if new_waiting && !was_waiting {
        Some(Instant::now())
    } else if new_waiting {
        current
    } else {
        None
    }
}

impl Session {
    fn info(&self) -> SessionInfo {
        let inner = self.inner.lock();
        SessionInfo {
            id: self.id.clone(),
            project: self.project.clone(),
            feature: self.feature.clone(),
            running: inner.running,
            exit_code: inner.exit_code,
            killed: inner.killed,
            waiting: inner.waiting,
            last_summary: inner.last_summary.clone(),
            session_seq: self.session_seq,
            started_at_ms: self.started_at_ms,
        }
    }

    /// Pids of this session's own process trees: the primary PTY child plus
    /// the paired `opencode serve` when there is one. Used by
    /// [`session_memory_usage`] to sum this session's RSS without counting
    /// another session's.
    fn process_roots(&self) -> Vec<u32> {
        let mut roots = Vec::with_capacity(2);
        if let Some(pid) = self.child.lock().process_id() {
            roots.push(pid);
        }
        if let Some(server) = &self.opencode_server
            && let Some(pid) = server.lock().process_id()
        {
            roots.push(pid);
        }
        roots
    }

    /// Applied by the hook-callback socket listener when a `Stop`/
    /// `Notification`/`UserPromptSubmit` hook fires for this session.
    /// `summary` is only ever `Some` from a `Stop` hook whose transcript
    /// parsed cleanly — a `None` here leaves the previous summary in place.
    fn apply_hook(&self, waiting: bool, summary: Option<String>) -> SessionInfo {
        let mut inner = self.inner.lock();
        inner.waiting_since = next_waiting_since(inner.waiting_since, inner.waiting, waiting);
        inner.waiting = waiting;
        if let Some(s) = summary {
            inner.last_summary = Some(s);
        }
        drop(inner);
        self.info()
    }

    /// Best-effort kill of the paired `opencode serve` process, if any.
    /// Idempotent and safe to call on an already-exited (or already-killed)
    /// server — `ChildKiller::kill` on a dead process is harmless, it just
    /// fails silently, which is fine since nothing here depends on the
    /// result. Called from every path that can end a session's life: the
    /// explicit `kill()` below, `spawn_reader`'s natural-exit handling (the
    /// primary `child` — `opencode attach` — can exit on its own, e.g. it
    /// crashed, the user quit the TUI, or it lost its connection to the
    /// paired server), and `Session`'s `Drop` impl (defense in depth for any
    /// other path that drops the last `Arc<Session>`, e.g. `close_session`,
    /// without either of the above having run first).
    fn kill_opencode_server(&self) {
        if let Some(server) = &self.opencode_server {
            let _ = server.lock().kill();
        }
    }

    /// Best-effort sweep-and-kill of every process still carrying this
    /// session's `CORRAL_OC2_TOKEN` marker — the `opencode`
    /// TUI's detached `serve --stdio` child (re-parented and abandoned by
    /// the TUI, so it outlives both the TUI and the node shim) and, if the
    /// TUI itself survived `child.kill()` above, the TUI process too.
    /// Idempotent: once the marker has no living carriers this is a no-op.
    /// `None` for non-Opencode2 sessions.
    fn sweep_opencode2_markers(&self) {
        if let Some(token) = &self.opencode2_token {
            kill_opencode2_children(token);
        }
    }

    /// Mark the process as deliberately stopped and kill it — shared by the
    /// manual `kill_session` command and the idle-timeout sweep, so an
    /// auto-stopped session's exit looks identical to a user-clicked Stop
    /// (both surface `killed: true` in the `session-exit` event the reader
    /// thread already emits).
    ///
    /// Checks `try_wait()` under the same `child` lock used for the actual
    /// kill, instead of setting `inner.killed` first: the reader thread's
    /// exit handling (`session.child.lock().wait()`, then locking `inner` to
    /// compute `resume_failed`) blocks on this same lock, so holding it here
    /// while probing exit status closes the window where a session that
    /// already crashed on its own (e.g. a `--resume` failure) between the
    /// sweep's `running` check and this call would otherwise get `killed`
    /// stamped `true` first — masking `resume_failed` and skipping the
    /// frontend's auto-fallback-to-a-fresh-session recovery.
    ///
    /// `kill_opencode_server()` runs unconditionally, *before* the
    /// already-exited early return below — not gated behind it. An opencode
    /// session's paired `serve` process is independent of whether the
    /// visible `attach` PTY process happened to still be alive when this was
    /// called; if `attach` already exited on its own (crash, the user
    /// quitting the TUI, losing its connection to `serve`, ...) the server
    /// would otherwise never get killed by this method at all, leaking it
    /// indefinitely from the most common real-world exit path.
    /// Tear down *this* session's embedded browser host, if it has one. Queues
    /// the window teardown on the main thread. Uses the handle captured at
    /// spawn, so a session that was already replaced under the same registry
    /// key can't close the replacement's window.
    fn teardown_browser_host(&self) {
        let host = self.browser_host.lock().take();
        if let Some(host) = host {
            host.teardown();
        }
    }

    fn kill(&self) -> std::io::Result<()> {
        self.kill_opencode_server();
        let result = {
            let mut child = self.child.lock();
            if matches!(child.try_wait(), Ok(Some(_))) {
                // Already exited on its own; leave `killed` clear so the
                // reader thread's `resume_failed` detection still sees a
                // natural exit. The marker sweep still runs below — the
                // reader thread would normally do it in its exit tail, but
                // this call can beat it there, and if the session is then
                // closed (`close_session`/`Drop`) before the tail runs, the
                // sweep would otherwise be skipped entirely.
                Ok(())
            } else {
                self.inner.lock().killed = true;
                child.kill()
            }
        };
        // For Opencode2 sessions, killing the TUI's node shim does *not*
        // kill the detached `serve --stdio` it spawned (that process is
        // designed to survive its parent), so sweep it up here regardless of
        // whether the primary child was alive or had already exited.
        self.sweep_opencode2_markers();
        result
    }
}

/// [`Session::kill`] without the SIGHUP grace period on the paired
/// `opencode serve` — for the app-exit path, where the process is about to
/// `exit()` and can't wait out portable_pty's graceful-kill polling (up to
/// ~200 ms per session, sequentially on the main thread), nor depend on
/// `SIGHUP` being honoured by a child that may have inherited `SIG_IGN`.
/// SIGKILL is immediate and cannot be ignored. The PTY child and the
/// Opencode2 marker sweep still go through the normal `kill()` path.
fn kill_for_exit(session: &Session) -> std::io::Result<()> {
    // The paired server: immediate SIGKILL on Unix, no SIGHUP grace wait.
    // On non-Unix (unsupported platform) `Session::kill`'s portable_pty
    // `kill()` still handles it below.
    #[cfg(unix)]
    if let Some(server) = &session.opencode_server {
        let child = server.lock();
        if let Some(pid) = child.process_id() {
            // SAFETY: `kill(2)` with a pid from a live handle and SIGKILL;
            // a process that already died between the lookup and the call is
            // simply ESRCH, which we ignore.
            unsafe {
                libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
    session.kill()
}

impl Drop for Session {
    /// Defense in depth for [`Session::kill_opencode_server`] (and, for
    /// Opencode2 sessions, the marker sweep), and for the embedded browser
    /// host: catches any path that drops the last `Arc<Session>` without
    /// having gone through `kill()`, `spawn_reader`'s natural-exit handling,
    /// `kill_session_best_effort` or `close_session` first — e.g. the stale
    /// prune. Those already-safe paths only run once the primary `child` is
    /// confirmed exited, so this is a backstop, not the primary mechanism.
    /// `teardown_browser_host` is idempotent (it takes the handle, and
    /// `Host::shutdown` is guarded by `closed`), so calling it here never
    /// double-closes a window.
    fn drop(&mut self) {
        self.kill_opencode_server();
        self.sweep_opencode2_markers();
        self.teardown_browser_host();
    }
}

/// SessionRegistry of sessions, held as Tauri managed state.
///
/// `Arc<Inner>` rather than plain fields so a clone is cheap and independent
/// of the guard: `remove_project` moves a clone into its `spawn_blocking`
/// teardown, where a `&mut`-borrowed guard (e.g. `StartGuard`) is the wrong
/// lifetime to carry. All clones share the same sessions and reservations.
#[derive(Default, Clone)]
pub struct SessionRegistry(Arc<RegistryInner>);

#[derive(Default)]
struct RegistryInner {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// Ids currently mid-spawn in [`start_session`], reserved for the
    /// duration of the (slow) PTY spawn so a second concurrent call for the
    /// same worktree — a double-click, or a race with an auto-resume call —
    /// can't slip past the "not already running" check and spawn a second
    /// real `claude` process before the first has been inserted into
    /// `sessions`.
    starting: Mutex<std::collections::HashSet<String>>,
    /// How the frontend receives agent output — events or pull (see
    /// [`FrontendTransport`]). One main webview per app, so one slot.
    transport: Mutex<FrontendTransport>,
}

/// Releases a [`SessionRegistry`] `starting` reservation when dropped, so it's
/// freed on every `start_session` exit path (success, `?`-propagated error,
/// or early return) without repeating the cleanup at each one. Holds a clone,
/// so it doesn't borrow the registry.
struct StartGuard {
    registry: SessionRegistry,
    id: String,
}

impl Drop for StartGuard {
    fn drop(&mut self) {
        self.registry.0.starting.lock().remove(&self.id);
    }
}

/// Kills the wrapped `opencode serve` child if this guard is dropped while
/// still holding one. `start_session`'s opencode arm spawns `serve` before
/// several more fallible steps (`wait_until_ready`, `create_session`, and —
/// shared with the Claude path — the final PTY `spawn_command` for `opencode
/// attach`); any of those returning early via `?` would otherwise drop a
/// bare `Box<dyn Child>` with nothing left holding its handle. Dropping a
/// `std::process::Child` does *not* kill the process (a well-known Rust
/// footgun), so without this guard a failed spawn would leak a running
/// `opencode serve` with no PTY/attach process left to pair it with. Once
/// the whole spawn succeeds, `take()` moves the child out into the
/// constructed `Session` and leaves the guard holding `None`, so its own
/// drop at function-end is a no-op.
#[derive(Default)]
struct KillServerOnDrop(Option<Box<dyn Child + Send + Sync>>);

impl KillServerOnDrop {
    fn take(&mut self) -> Option<Box<dyn Child + Send + Sync>> {
        self.0.take()
    }
}

impl Drop for KillServerOnDrop {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
        }
    }
}

impl SessionRegistry {
    /// A cheap, independent handle for moving into a `spawn_blocking` body
    /// (e.g. `remove_project`'s teardown). The clone shares the same sessions
    /// and spawn reservations.
    pub fn handle(&self) -> Self {
        self.clone()
    }

    /// Update a session's waiting status (and, optionally, its last-turn
    /// summary) by id, returning its fresh `SessionInfo` for the caller to
    /// broadcast — or `None` if no such session is registered (e.g. a stale
    /// hook message after the session closed).
    pub fn apply_hook(
        &self,
        id: &str,
        waiting: bool,
        summary: Option<String>,
    ) -> Option<SessionInfo> {
        let sessions = self.0.sessions.lock();
        sessions.get(id).map(|s| s.apply_hook(waiting, summary))
    }

    /// Kill every session that's been continuously "waiting" for at least
    /// `timeout` — called periodically by `idle_timeout::spawn` when
    /// `Settings.idle_timeout_enabled` is on. Best-effort: a session whose
    /// kill fails is skipped (not retried) and simply absent from the
    /// returned list; returns the ids of sessions actually stopped, for
    /// logging.
    pub fn sweep_idle(&self, timeout: Duration) -> Vec<String> {
        let sessions = self.0.sessions.lock();
        sessions
            .iter()
            .filter(|(_, session)| {
                let inner = session.inner.lock();
                should_idle_stop(inner.running, inner.waiting_since, timeout)
            })
            .filter_map(|(id, session)| session.kill().ok().map(|()| id.clone()))
            .collect()
    }

    /// Stop every registered session — PTY child, paired `opencode serve`,
    /// and the Opencode2 marker sweep — called on a clean app exit (normal
    /// quit / last window closed) so no agent process outlives Corral.
    /// Best-effort; a kill failure is logged and skipped. The registry's
    /// sessions are cloned out first so the kill runs without the map lock
    /// held. Returns how many still-running sessions were killed (a session
    /// whose child had already exited on its own isn't counted).
    pub fn kill_all(&self) -> usize {
        let sessions: Vec<(String, Arc<Session>)> = self
            .0
            .sessions
            .lock()
            .iter()
            .map(|(id, session)| (id.clone(), session.clone()))
            .collect();
        let mut killed = 0;
        for (id, session) in sessions {
            let was_running = session.inner.lock().running;
            match kill_for_exit(session.as_ref()) {
                // The marker sweep still needs to run even for a session
                // whose child had exited on its own, but that isn't a kill.
                Ok(()) if was_running => killed += 1,
                Ok(()) => {}
                Err(e) => tracing::warn!("kill_all: failed to kill session {id}: {e}"),
            }
        }
        killed
    }
}

/// Serializable session summary for the frontend.
#[derive(Clone, Serialize)]
pub struct SessionInfo {
    pub id: String,
    pub project: String,
    pub feature: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub killed: bool,
    pub waiting: bool,
    pub last_summary: Option<String>,
    /// Monotonic per worktree key, identifying this one PTY spawn. Present on
    /// `SessionInfo`, `Attach.info`, and every `session-output` /
    /// `session-exit` event for it (see [`Session::session_seq`]).
    pub session_seq: u64,
    /// When this PTY spawn started, Unix epoch milliseconds (see
    /// [`Session::started_at_ms`]).
    pub started_at_ms: u64,
}

/// Returned by [`attach_session`]: current state plus scrollback.
#[derive(Clone, Serialize)]
pub struct Attach {
    pub info: SessionInfo,
    pub buffer: Vec<u8>,
    /// Total bytes ever pushed into the session's scrollback (monotonic).
    /// `buffer` is its most recent `min(total_output, scrollback cap)` bytes,
    /// so `total_output - buffer.len()` bytes were trimmed from the front.
    pub total_output: u64,
}

/// One unread stretch of PTY output, tagged with its absolute stream offset
/// (`start`, bytes since the session's first byte). See
/// [`Inner::pending_pulls`].
struct PendingChunk {
    start: u64,
    data: Vec<u8>,
}

/// Upper bound on [`Inner::pending_pulls`]' retained bytes. A client that
/// pulls keeps it near empty; this only caps a session nobody is reading.
const PULL_BACKLOG_MAX: usize = 4 * 1024 * 1024;

/// Reply from [`read_session_output`]: everything from the caller's offset up
/// to the session's `total_output` at the moment of the call, in stream
/// order, plus the value the caller should pass as `after` next time.
#[derive(Clone, Serialize)]
pub struct SessionOutputChunk {
    pub session_seq: u64,
    /// The session's `total_output` when this reply was assembled: the
    /// caller's next `after`, and how far the pull has caught up.
    pub cursor: u64,
    /// True when this reply joins seamlessly onto the offset the caller
    /// passed; false when the caller was behind the retained backlog (or
    /// ahead of the session) and must resync (attach scrollback / repaint).
    pub contiguous: bool,
    #[serde(with = "super::base64_bytes")]
    pub data: Vec<u8>,
}

/// What the frontend cut-off for event-driven delivery reported. `macos`
/// picks the delivery mode: `false` (the default, tests, older frontends)
/// keeps `session-output` events; `true` means the frontend ignores those and
/// pulls with [`read_session_output`] instead.
#[derive(Default)]
struct FrontendTransport {
    macos: bool,
}

#[derive(Clone, Serialize)]
struct OutputEvent {
    id: String,
    session_seq: u64,
    #[serde(with = "super::base64_bytes")]
    data: Vec<u8>,
}

#[derive(Clone, Serialize)]
struct ExitEvent {
    id: String,
    session_seq: u64,
    code: Option<i32>,
    killed: bool,
    /// True when this session was started with `--resume` and claude exited
    /// on its own because the resumed conversation no longer exists (a stale
    /// session id) — the classic "No conversation found with session ID:
    /// ..." message. Retrying `--resume` again would just loop forever, so
    /// the frontend uses this to fall back to a fresh session automatically
    /// instead of showing the manual "Restart" button.
    resume_failed: bool,
}

/// The exact message claude's CLI prints (then exits 1) when `--resume
/// <id>` points at a session it can no longer find.
const RESUME_FAILURE_MARKER: &[u8] = b"No conversation found with session ID";

/// Whether `needle` occurs anywhere in `haystack`. `[u8]` has no built-in
/// substring search (unlike `str`), so this is a small manual scan — fine at
/// scrollback-buffer size (capped at a few MB) and called once per exit.
fn find_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Env-var name for the per-session marker passed to a spawned
/// `opencode` TUI. Inherited by every process the TUI spawns —
/// including the detached `serve --stdio` it re-parents and abandons when
/// the TUI (or corral) dies — so [`kill_opencode2_children`] can find and
/// kill exactly the processes belonging to one session, regardless of how
/// the process tree got torn down.
const OPENCODE2_MARKER: &str = "CORRAL_OC2_TOKEN";

/// SIGKILL every process whose environment carries the given session's
/// `CORRAL_OC2_TOKEN` marker. `opencode` spawns a detached
/// `serve --stdio` child to host its backend; that child is `setsid`'d and
/// deliberately survives the death of its parent (it re-parents to init), so
/// killing the visible TUI process is not enough — the server would leak
/// forever. The marker lets corral find the exact processes to kill even
/// though no parent-child relationship survives.
///
/// Best-effort: a process that dies (or becomes unreadable) between the scan
/// and the kill is simply skipped. Idempotent once no marker-bearing
/// processes remain, so it's safe to call from every session-ending path
/// (`Session::kill`, the reader thread's natural-exit handling, and
/// `Session::drop`) as a backstop.
fn kill_opencode2_children(token: &str) {
    let needle = format!("{OPENCODE2_MARKER}={token}");
    for pid in marked_process_pids(&needle) {
        // `kill -9` rather than a libc call: src-tauri doesn't depend on
        // libc directly, and `kill` is POSIX-required.
        let _ = std::process::Command::new("kill")
            .arg("-9")
            .arg(pid.to_string())
            .status();
    }
}

/// Pids of every process whose environment carries `needle`
/// (`CORRAL_OC2_TOKEN=<token>`).
#[cfg(target_os = "linux")]
fn marked_process_pids(needle: &str) -> Vec<u32> {
    let mut pids = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return pids;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        // Environ entries are NUL-separated; `/proc/<pid>/environ` of a
        // zombie reads back empty, which simply matches nothing.
        let Ok(environ) = std::fs::read(entry.path().join("environ")) else {
            continue;
        };
        if environ.split(|b| *b == 0).any(|kv| kv == needle.as_bytes()) {
            pids.push(pid);
        }
    }
    pids
}

/// macOS has no `/proc` to read another process's environment from. `ps -E`
/// appends it to the command column instead, so one snapshot finds marker
/// carriers the same way (`-ww` disables the width truncation that would cut
/// the environment tail off).
///
/// Note that this depends on macOS deciding to disclose *another* process's
/// environment at all, which it does not do for everything — see
/// [`marker_discovery_works_here`], which lets the tests skip when this binary
/// happens to be on the wrong side of that line. The snapshot is split into
/// [`pids_from_ps_snapshot`] so the parsing half can be tested without needing
/// a real process this one is allowed to see.
///
/// `sysinfo::Process::environ()` is *not* a way out of that skip: it reads
/// `KERN_PROCARGS2`, which is gated the same way (verified 2026-12-13 — it
/// returns nothing for a child spawned by a test binary, with or without
/// `setsid`). See AGENTS.md.
#[cfg(target_os = "macos")]
fn marked_process_pids(needle: &str) -> Vec<u32> {
    let Ok(output) = std::process::Command::new("ps")
        .args(["-Aww", "-E", "-o", "pid=,command="])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    pids_from_ps_snapshot(&String::from_utf8_lossy(&output.stdout), needle)
}

/// Pull the pids out of a `ps -Aww -E -o pid=,command=` snapshot whose line
/// contains `needle`. Pure, so the matching logic is testable on every
/// platform without depending on `ps -E`'s visibility rules.
///
/// The match has to stop at the end of the token: a plain `contains` made the
/// sweep for a session token `abc` also match `abcdef` and
/// `abc-other-user`, which is a different session's process (and in the
/// worst case another *user's*). Tokens are generated without whitespace, so
/// "followed by a space or end of line" is the whole boundary.
#[cfg(target_os = "macos")]
fn pids_from_ps_snapshot(snapshot: &str, needle: &str) -> Vec<u32> {
    snapshot
        .lines()
        .filter(|line| {
            line.match_indices(needle).any(|(i, _)| {
                line[i + needle.len()..]
                    .chars()
                    .next()
                    .is_none_or(char::is_whitespace)
            })
        })
        .filter_map(|line| line.split_whitespace().next()?.parse::<u32>().ok())
        .collect()
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn marked_process_pids(_needle: &str) -> Vec<u32> {
    Vec::new()
}

/// A fresh `CORRAL_OC2_TOKEN` value unique to this session: the registry id
/// plus the corral process id and a nanosecond timestamp. Uniqueness only
/// has to beat accidental collisions between concurrently running corral
/// instances (each worktree has its own), which this comfortably does.
fn new_opencode2_token(id: &str) -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("corral-{id}-{}-{nanos}", std::process::id())
}

#[tauri::command]
pub fn list_sessions(app: AppHandle, registry: State<SessionRegistry>) -> Vec<SessionInfo> {
    prune_stale_exited_sessions(&app, &registry, STALE_EXITED_RETENTION);
    registry
        .0
        .sessions
        .lock()
        .values()
        .map(|s| s.info())
        .collect()
}

/// RSS, in bytes, of one session's own process tree (its PTY child plus any
/// paired `opencode serve`), keyed by the session id (`<project>/<feature>`).
/// `None` when no session with that id is running or the process snapshot
/// fails. Built for the hover card's per-session readout — one snapshot, not
/// one per session.
///
/// `async` + `spawn_blocking` for the same reason as `memory_usage`: the
/// process walk is real work and must stay off the GTK main thread.
#[tauri::command]
pub async fn session_memory_usage(
    registry: State<'_, SessionRegistry>,
    id: String,
) -> Result<Option<u64>, String> {
    let roots = live_session_process_roots(&registry, &id);
    if roots.is_empty() {
        return Ok(None);
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        corral_core::process::rss_bytes_for_roots(&roots)
    })
    .await
    .unwrap_or_else(|e| {
        tracing::warn!("session_memory_usage: process walk panicked: {e}");
        None
    });
    Ok(bytes)
}

/// Pids of one running session's own process tree — the snapshot
/// `session_memory_usage` hands `rss_bytes_for_roots`, taken before the walk
/// so a lock isn't held across it. Empty if that session isn't running.
fn live_session_process_roots(registry: &SessionRegistry, id: &str) -> Vec<u32> {
    let sessions = registry.0.sessions.lock();
    let Some(session) = sessions.get(id) else {
        return Vec::new();
    };
    if !session.inner.lock().running {
        return Vec::new();
    }
    session.process_roots()
}

/// Drop registry entries for sessions that exited more than `retention` ago
/// and were never explicitly dismissed via `close_session` — otherwise a
/// session whose process exits on its own just sits in the map forever.
/// Called from `list_sessions`, which the frontend already polls, so this
/// needs no dedicated background timer.
///
/// Collects the pruned ids first and tears their browser hosts down *after*
/// releasing the registry lock: host teardown closes webviews (which dispatches
/// to the main thread), and holding a lock across that is how deadlocks start.
fn prune_stale_exited_sessions(app: &AppHandle, registry: &SessionRegistry, retention: Duration) {
    let pruned: Vec<String> = {
        let mut sessions = registry.0.sessions.lock();
        let mut pruned = Vec::new();
        sessions.retain(|id, session| {
            let stale = is_stale_exited(session.inner.lock().exited_at, retention);
            if stale {
                pruned.push(id.clone());
            }
            !stale
        });
        pruned
    };
    for id in pruned {
        crate::browser_host::shutdown(app, &id);
    }
}

/// Whether a session that exited at `exited_at` (`None` if still running)
/// is old enough to be pruned. Split out from [`prune_stale_exited_sessions`]
/// so the age comparison is testable without a full PTY-backed `Session`.
fn is_stale_exited(exited_at: Option<Instant>, retention: Duration) -> bool {
    exited_at.is_some_and(|exited_at| exited_at.elapsed() > retention)
}

/// Whether a session that's been waiting since `waiting_since` (`None` if
/// not currently waiting) has been waiting at least `timeout` — but only if
/// it's still `running`. A session that already exited (crash or explicit
/// stop) must never be re-killed by the idle sweep just because it has a
/// stale `waiting_since` left over from before it exited; the reader thread
/// clears `running` on exit but doesn't touch `waiting_since`. Split out
/// like `is_stale_exited` above so it's testable without a real session.
fn should_idle_stop(running: bool, waiting_since: Option<Instant>, timeout: Duration) -> bool {
    running && waiting_since.is_some_and(|since| since.elapsed() >= timeout)
}

/// Cap `kb` (a user-configured `Settings.scrollback_kb` value) to a sane
/// 64KB-2048KB range and convert to bytes. Defensive against a hand-edited
/// `settings.json` with an out-of-range value; the Settings UI already
/// clamps 64-2048 before it gets here.
fn scrollback_bytes(kb: u32) -> usize {
    (kb.clamp(64, 2048) as usize) * 1024
}

/// Recompute whether any session is actively working and reconcile the sleep
/// inhibitor against `settings.caffeinate_enabled && any_busy`. Called after
/// every session start/exit, after every hook/SSE status transition, and
/// after settings are saved, so the inhibitor never lags the real state for
/// long.
///
/// "Busy" is `running && !waiting`: a session that's merely alive but idle
/// (waiting on the user, per Claude Code hooks / opencode SSE) does *not*
/// keep the machine awake — the whole point of caffeine is to prevent sleep
/// mid-task, not while an agent is parked at its prompt.
pub(crate) fn sync_caffeinate(app: &AppHandle) {
    let registry = app.state::<SessionRegistry>();
    let any_busy = registry.0.sessions.lock().values().any(|s| {
        let inner = s.inner.lock();
        inner.running && !inner.waiting
    });
    let settings = corral_core::settings::load().unwrap_or_default();
    app.state::<corral_core::caffeinate::InhibitGuard>()
        .sync(settings.caffeinate_enabled && any_busy);
}

// `async` here isn't about awaiting anything inside — the body stays plain
// blocking code throughout. It changes how Tauri *dispatches* this command:
// a non-async `#[tauri::command]` runs inline on whatever thread handles the
// IPC message (in practice, the app's main UI thread — confirmed by reading
// the vendored tauri-patched macro's `body_blocking` codegen), so the
// Opencode arm's up-to-10s blocking wait for `opencode serve` to become
// ready froze the entire app (every window, every other command) for that
// whole duration, not just this one session's UI. `async fn` instead gets
// dispatched via `respond_async_serialized`, which spawns the whole call
// onto Tauri's own async runtime (a separate thread pool) and returns
// immediately — the main thread stays free the whole time. The Claude arm's
// already-fast path is unaffected either way.
#[tauri::command]
pub async fn start_session(
    app: AppHandle,
    registry: State<'_, SessionRegistry>,
    project: String,
    feature: String,
    fresh: Option<bool>,
) -> Result<SessionInfo, String> {
    let id = corral_core::agent_session::key(&project, &feature);

    // Reuse an existing live session for this worktree.
    if let Some(existing) = registry.0.sessions.lock().get(&id)
        && existing.inner.lock().running
    {
        return Ok(existing.info());
    }

    // Reserve `id` for the rest of this call, so a second concurrent
    // `start_session` for the same worktree can't race past the check above
    // and spawn a second real `claude` process while this one is still
    // spawning. Released automatically (success or error) when `_guard` drops.
    if !registry.0.starting.lock().insert(id.clone()) {
        return Err(format!("session for {id} is already starting"));
    }
    let _guard = StartGuard {
        registry: (*registry).clone(),
        id: id.clone(),
    };

    let path = config::worktree_path(&project, &feature).str_err()?;
    if !path.exists() {
        return Err(format!("worktree path does not exist: {}", path.display()));
    }

    let settings = corral_core::settings::load().str_err()?;
    let project_settings = corral_core::project_settings::get(&project).str_err()?;

    // Claude Code's status hooks live in the repo's
    // `.claude/settings.local.json` only while Claude is the harness in use.
    // OpenCode and Pi never run them, so switching to one *removes* them
    // rather than leaving an absolute `corral notify-hook …` path (stale as
    // soon as the app moves) in the user's repo for no benefit. A harness value
    // from a newer corral (`Unknown`) is left alone: it fails further down
    // without launching anything, so there's no run to configure for.
    //
    // `.claude/settings.local.json` is symlinked from every worktree back to
    // the main repo (`worktree::link_claude_dir`), so this is written once per
    // project and is safe to call on every session start — it's a no-op once
    // the hooks are already present, and replaces a stale CLI path when the app
    // moved or switched between dev and bundled builds (see
    // `hooks::merge_hooks`).
    //
    // The CLI path is absolute on normal installs because the hook runs in
    // Claude's shell, which on macOS never has the app bundle's
    // `Contents/MacOS` on `PATH`. An AppImage keeps the bare `corral` name
    // (its mount path changes every launch); see `bin::hook_cli_path`.
    let cli_path = corral_core::bin::hook_cli_path();
    let hook_cli = match settings.harness {
        corral_core::harness::Harness::Opencode
        | corral_core::harness::Harness::Opencode2
        | corral_core::harness::Harness::Pi => Some(corral_core::hooks::HookCli::Remove),
        corral_core::harness::Harness::Claude => Some(match cli_path.as_deref() {
            Some(cli) => corral_core::hooks::HookCli::Absolute(cli),
            None => corral_core::hooks::HookCli::Name,
        }),
        corral_core::harness::Harness::Unknown(_) => None,
    };
    if let Some(hook_cli) = hook_cli {
        let repo_claude_settings = config::repo_path(&project)
            .str_err()?
            .join(".claude")
            .join("settings.local.json");
        if let Err(e) = corral_core::hooks::ensure_hooks_installed(&repo_claude_settings, hook_cli)
        {
            tracing::warn!("start_session: failed to update status hooks: {e}");
        }
    }

    // A non-empty saved title means this worktree was already named (via
    // `corral rename`, by this or a previous session). Passed to the
    // onboarding briefing so a fresh session isn't told to rename an
    // already-named worktree — otherwise a worktree used for a stream of
    // small fixes gets renamed anew on every session/task. The title lives
    // under the stable physical `feature` key, which survives renames.
    let existing_title = corral_core::worktree_settings::get_title(&id).unwrap_or_else(|e| {
        tracing::warn!("start_session: failed to read worktree title: {e}");
        String::new()
    });

    // The `corral` CLI from this app install (the sidecar next to the app
    // binary: `Corral.app/Contents/MacOS/corral` on macOS). Resolved once and
    // used for three things: the onboarding briefing (so agents know where it
    // is), the `CORRAL_CLI` env var the briefing refers to, and the PTY's
    // `PATH`.
    let corral_cli_path = corral_core::bin::corral_cli_path();
    let corral_cli_arg = corral_cli_path
        .as_deref()
        .map(|p| p.to_string_lossy().into_owned());

    let pty = native_pty_system();
    let pair = pty
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .str_err()?;

    // Resume the worktree's last session unless starting fresh, so
    // closing/reopening a worktree (or restarting corral) continues the same
    // conversation instead of losing it. The stored session is tagged with
    // the harness that created it (`StoredSession::harness`); switching
    // `settings.harness` between visits to the same worktree is treated the
    // same as `fresh` for that harness — there's no cross-harness resume, so
    // a stale id from the other harness is just ignored (`.filter(...)`
    // below) rather than fed to the wrong CLI.
    if fresh.unwrap_or(false) {
        corral_core::agent_session::remove(&id).str_err()?;
    }
    let stored = if fresh.unwrap_or(false) {
        None
    } else {
        corral_core::agent_session::get(&id).str_err()?
    };

    // Populated for the harnesses that use a separate headless server
    // (`opencode serve`, or V2's TCP-backed server).
    // backing the session. Kills itself if a later step fails before it's
    // handed off to the `Session` — see `KillServerOnDrop`.
    // `resumed` (used for the Claude-only `resume_failed` exit check) stays
    // meaningful for opencode too — it just means "resumed vs. brand-new
    // session id" rather than "claude --resume".
    let mut opencode_server_guard = KillServerOnDrop::default();
    // Used after the `Session` is constructed and registered to kick off the
    // event listener, which needs the server's base URL.
    let mut opencode_base_url: Option<String> = None;
    // Populated for both opencode harnesses: opencode's own root session id
    // (`ses_...`), distinct from `id` (corral's `<project>/<feature>` registry
    // key). `opencode_events::spawn` uses it to tell the root turn apart from
    // the child sessions opencode creates for subagents.
    let mut opencode_session_id: Option<String> = None;
    let mut opencode_password: Option<String> = None;
    // Only populated for `Harness::Opencode2`: the unique `CORRAL_OC2_TOKEN`
    // marker value passed to the `opencode` TUI (set in that
    // arm below), used later to sweep up its detached `serve --stdio` child
    // on session end.
    let mut opencode2_token: Option<String> = None;
    let resumed;

    // The PTY child command, built in the Claude/Opencode/Opencode2 arms
    // below; every harness now embeds its TUI in a real PTY. Every non-early-
    // returning arm assigns it, so no initializer is needed.
    let mut pty_cmd;
    match &settings.harness {
        corral_core::harness::Harness::Unknown(name) => {
            // A harness value written to settings.json by a newer corral
            // build than this one. The settings still load (see
            // `Harness::Unknown`) — it's *launching* that's impossible here —
            // so say so clearly instead of silently running a different agent.
            return Err(format!(
                "harness \"{name}\" (from settings.json) isn't supported by this \
                 corral build — update corral, or pick a supported harness under \
                 Settings"
            ));
        }
        corral_core::harness::Harness::Claude => {
            let claude_bin = if settings.claude_executable_path.trim().is_empty() {
                "claude"
            } else {
                settings.claude_executable_path.trim()
            };
            if corral_core::bin::resolve_executable(claude_bin).is_none() {
                return Err(corral_core::bin::missing_executable_error(
                    corral_core::harness::Harness::Claude,
                    claude_bin,
                ));
            }
            let mut cmd = CommandBuilder::new(claude_bin);
            let claude_stored = stored
                .as_ref()
                .filter(|s| s.harness == corral_core::harness::Harness::Claude);
            match claude_stored {
                Some(s) => {
                    resumed = true;
                    cmd.args(["--resume", &s.session_id]);
                }
                None => {
                    resumed = false;
                    let claude_id = corral_core::agent_session::new_id();
                    corral_core::agent_session::set(
                        &id,
                        corral_core::harness::Harness::Claude,
                        &claude_id,
                    )
                    .str_err()?;
                    cmd.args(["--session-id", &claude_id]);
                    let prompt = corral_core::onboarding::system_prompt(
                        &project,
                        &feature,
                        &existing_title,
                        &settings.extra_instructions,
                        settings.co_author_trailer,
                        &project_settings.project_prompt,
                        corral_cli_arg.as_deref(),
                    );
                    cmd.args(["--append-system-prompt", &prompt]);
                }
            }
            if settings.skip_permissions {
                cmd.arg("--dangerously-skip-permissions");
            }
            pty_cmd = Some(cmd);
        }
        corral_core::harness::Harness::Opencode => {
            let opencode_bin = if settings.opencode_executable_path.trim().is_empty() {
                "opencode"
            } else {
                settings.opencode_executable_path.trim()
            };
            if corral_core::bin::resolve_executable(opencode_bin).is_none() {
                return Err(corral_core::bin::missing_executable_error(
                    corral_core::harness::Harness::Opencode,
                    opencode_bin,
                ));
            }

            // opencode's TUI attaches to a separate headless HTTP server
            // rather than acting as a self-contained PTY program the way
            // `claude` does, so a session here means two child processes:
            // this `serve` process (never attached to the PTY — its output
            // goes nowhere corral cares about) and the `attach` process
            // spawned into the PTY below. Both are tracked on `Session` and
            // killed together (see `Session::kill`).
            let port = corral_core::opencode::free_port().str_err()?;
            let base_url = corral_core::opencode::base_url(port);
            opencode_base_url = Some(base_url.clone());

            let mut server_cmd = std::process::Command::new(opencode_bin);
            server_cmd
                .args([
                    "serve",
                    "--port",
                    &port.to_string(),
                    "--hostname",
                    "127.0.0.1",
                ])
                .current_dir(&path)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            let server_child = server_cmd.spawn().str_err()?;
            // `portable_pty` 0.9.0 implements `Child`/`ChildKiller` directly
            // for `std::process::Child` (unix `kill()` sends SIGHUP first,
            // then a real kill after a grace period) — no wrapper type is
            // needed or exists for this. Handed to the drop-guard
            // immediately so a `wait_until_ready`/`create_session` failure
            // below can't leak it.
            opencode_server_guard.0 = Some(Box::new(server_child));
            corral_core::opencode::wait_until_ready(&base_url, std::time::Duration::from_secs(10))
                .str_err()?;

            let opencode_stored = stored
                .as_ref()
                .filter(|s| s.harness == corral_core::harness::Harness::Opencode);
            let session_id = match opencode_stored {
                Some(s) => {
                    resumed = true;
                    s.session_id.clone()
                }
                None => {
                    resumed = false;
                    let new_id = corral_core::opencode::create_session(&base_url).str_err()?;
                    corral_core::agent_session::set(
                        &id,
                        corral_core::harness::Harness::Opencode,
                        &new_id,
                    )
                    .str_err()?;
                    // Same onboarding briefing the Claude arm appends via
                    // `--append-system-prompt` — see `opencode::send_context`
                    // and `onboarding.rs`'s module doc comment for why this
                    // needs to be a real (silent) message instead of
                    // opencode's per-request-only `system` field, and why it
                    // must happen now, before `attach` is spawned below and
                    // starts making its own HTTP calls.
                    let prompt = corral_core::onboarding::system_prompt(
                        &project,
                        &feature,
                        &existing_title,
                        &settings.extra_instructions,
                        settings.co_author_trailer,
                        &project_settings.project_prompt,
                        corral_cli_arg.as_deref(),
                    );
                    corral_core::opencode::send_context(&base_url, &new_id, &prompt).str_err()?;
                    new_id
                }
            };
            opencode_session_id = Some(session_id.clone());

            let mut cmd = CommandBuilder::new(opencode_bin);
            cmd.args(["attach", &base_url, "--session", &session_id, "--dir"]);
            cmd.arg(&path);
            pty_cmd = Some(cmd);
        }
        corral_core::harness::Harness::Opencode2 => {
            let opencode2_bin = if settings.opencode2_executable_path.trim().is_empty() {
                "opencode"
            } else {
                settings.opencode2_executable_path.trim()
            };
            if corral_core::bin::resolve_executable(opencode2_bin).is_none() {
                return Err(corral_core::bin::missing_executable_error(
                    corral_core::harness::Harness::Opencode2,
                    opencode2_bin,
                ));
            }

            // Run a dedicated TCP server so Corral can observe V2's native
            // session.execution lifecycle events without scraping the TUI.
            // The server remains per-session and is killed with the PTY child.
            let port = corral_core::opencode::free_port().str_err()?;
            let base_url = corral_core::opencode::base_url(port);
            let password = new_opencode2_token(&id);
            let mut server_cmd = std::process::Command::new(opencode2_bin);
            server_cmd
                .args([
                    "serve",
                    "--hostname",
                    "127.0.0.1",
                    "--port",
                    &port.to_string(),
                ])
                .current_dir(&path)
                .env("OPENCODE_PASSWORD", &password)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            let server_child = server_cmd.spawn().str_err()?;
            opencode_server_guard.0 = Some(Box::new(server_child));
            corral_core::opencode::wait_until_ready_with_password(
                &base_url,
                &password,
                std::time::Duration::from_secs(10),
            )
            .str_err()?;
            opencode_base_url = Some(base_url.clone());
            opencode_password = Some(password.clone());

            // Resume the worktree's last opencode2 session unless it's gone
            // from the server (e.g. the opencode2 store was cleared
            // out-of-band), in which case start fresh — mirroring the Claude
            // and legacy-opencode arms. A fresh session is created up front
            // (before the TUI starts) so Corral knows its id and can inject
            // the onboarding briefing as a real session instruction entry —
            // V2's analog of claude's `--append-system-prompt`, privileged
            // always-in-scope context rather than a first chat turn. The TUI
            // is then pointed at that id via `--session` so it attaches to
            // the seeded session instead of creating a fresh, unbriefed one.
            let opencode2_stored = stored
                .as_ref()
                .filter(|s| s.harness == corral_core::harness::Harness::Opencode2);
            let session_id = match opencode2_stored {
                Some(s)
                    if corral_core::opencode::session_exists_v2(
                        &base_url,
                        &password,
                        &s.session_id,
                    )
                    .str_err()? =>
                {
                    resumed = true;
                    s.session_id.clone()
                }
                _ => {
                    resumed = false;
                    let new_id =
                        corral_core::opencode::create_session_v2(&base_url, &password, &path)
                            .str_err()?;
                    // Record the session id immediately, before the TUI is
                    // spawned, so this worktree is resumable even if corral
                    // dies mid-spawn (the Claude/Opencode arms do the same).
                    corral_core::agent_session::set(
                        &id,
                        corral_core::harness::Harness::Opencode2,
                        &new_id,
                    )
                    .str_err()?;
                    let prompt = corral_core::onboarding::system_prompt(
                        &project,
                        &feature,
                        &existing_title,
                        &settings.extra_instructions,
                        settings.co_author_trailer,
                        &project_settings.project_prompt,
                        corral_cli_arg.as_deref(),
                    );
                    corral_core::opencode::put_instruction_entry(
                        &base_url,
                        &password,
                        &new_id,
                        "corral-onboarding",
                        &prompt,
                    )
                    .str_err()?;
                    new_id
                }
            };

            // Same root id the legacy arm records above: the event stream
            // needs it to distinguish this session's turn from its subagent
            // child sessions.
            opencode_session_id = Some(session_id.clone());

            // The browser tools are corral-specific (embedded WebKit window,
            // unsupported Chromium-only operations), so keep a dedicated
            // instruction entry in scope for resumed sessions too — their
            // original onboarding entry may predate this feature. Best-effort:
            // a failure only means the model misses the extra guidance.
            //
            // Only when the host is actually attached: with `browser_enabled`
            // off there are no `browser.*` tools, so telling the model about a
            // browser window it doesn't have would just invite failed calls.
            if settings.browser_enabled
                && let Err(e) = corral_core::opencode::put_instruction_entry(
                    &base_url,
                    &password,
                    &session_id,
                    "corral-browser",
                    corral_core::onboarding::BROWSER_INSTRUCTIONS,
                )
            {
                tracing::warn!("start_session: failed to add browser instructions: {e}");
            }

            // opencode restores a persistent tab strip per working directory.
            // Drop this worktree's entry before the TUI starts so tabs left
            // over from earlier sessions (including ones corral already
            // deleted) don't reappear next to the session we're attaching.
            // The TUI adds the launched session back as the only tab.
            corral_core::opencode::forget_tabs_for_directory(&path);

            let mut cmd = CommandBuilder::new(opencode2_bin);
            cmd.args(["--server", &base_url, "--session", &session_id]);
            // opencode2's analog of claude's `--dangerously-skip-permissions`:
            // auto-approves permissions except ones the config explicitly
            // denies. Wired to the same `skip_permissions` setting.
            if settings.skip_permissions {
                cmd.arg("--auto");
            }
            cmd.arg(&path);
            opencode2_token = Some(new_opencode2_token(&id));
            pty_cmd = Some(cmd);
        }
        corral_core::harness::Harness::Pi => {
            let pi_bin = if settings.pi_executable_path.trim().is_empty() {
                "pi"
            } else {
                settings.pi_executable_path.trim()
            };
            if corral_core::bin::resolve_executable(pi_bin).is_none() {
                return Err(corral_core::bin::missing_executable_error(
                    corral_core::harness::Harness::Pi,
                    pi_bin,
                ));
            }

            // Install corral's status extension and point pi at it. A failure
            // here (e.g. an unwritable data dir) is non-fatal: the session
            // still runs, it just falls back to no real waiting/working signal.
            let status_extension = match corral_core::pi::ensure_status_extension() {
                Ok(path) => Some(path),
                Err(e) => {
                    tracing::warn!("start_session: failed to install pi status extension: {e}");
                    None
                }
            };

            let pi_stored = stored
                .as_ref()
                .filter(|s| s.harness == corral_core::harness::Harness::Pi);
            let mut cmd = CommandBuilder::new(pi_bin);
            match pi_stored {
                Some(s) => {
                    resumed = true;
                    // `--session-id` opens the exact project session, or
                    // creates it if absent — so unlike Claude there's no
                    // "conversation not found" failure to recover from.
                    cmd.args(["--session-id", &s.session_id]);
                }
                None => {
                    resumed = false;
                    let pi_id = corral_core::agent_session::new_id();
                    corral_core::agent_session::set(&id, corral_core::harness::Harness::Pi, &pi_id)
                        .str_err()?;
                    cmd.args(["--session-id", &pi_id]);
                    let prompt = corral_core::onboarding::system_prompt(
                        &project,
                        &feature,
                        &existing_title,
                        &settings.extra_instructions,
                        settings.co_author_trailer,
                        &project_settings.project_prompt,
                        corral_cli_arg.as_deref(),
                    );
                    cmd.args(["--append-system-prompt", &prompt]);
                }
            }
            // Pi trusts project-local config/resources only after a prompt the
            // TUI would otherwise block on; corral worktrees are the user's own
            // checkouts, so trust them up front. Pi has no tool-permission
            // system, so `settings.skip_permissions` has nothing to map to.
            cmd.arg("--approve");
            if let Some(path) = &status_extension {
                cmd.arg("--extension");
                cmd.arg(path);
            }
            pty_cmd = Some(cmd);
        }
    };

    if let Some(cmd) = &mut pty_cmd {
        cmd.cwd(&path);
        // Project-configured env vars (API keys, feature flags) — applied
        // before the internal vars below so the hook socket / session id /
        // TERM / marker / password and the denylist strip all take precedence
        // over them.
        let project_env: Vec<(&str, &str)> = project_settings.env_vars().collect();
        for (key, value) in &project_env {
            cmd.env(key, value);
        }
        // Export the CLI's absolute path as `CORRAL_CLI` — the variable the
        // onboarding briefing tells agents to run commands through — and put
        // its directory at the front of the agent's `PATH` as a convenience,
        // so a bare `corral` also resolves. The hook itself uses an absolute
        // path — see `bin::hook_cli_path` — and this also covers the AppImage
        // case, where no stable absolute path exists.
        //
        // Applied *after* the project's env vars so neither a project's `PATH`
        // (nvm, a toolchain shim, …) gets clobbered — it stays the base — nor
        // its `CORRAL_CLI` can point agents at a different binary. A bare
        // `corral` isn't reliable on its own because agent shells rebuild
        // `PATH` in their rc files, and a GUI-launched corral starts from
        // launchd's minimal environment.
        if let Some(cli) = &corral_cli_arg {
            cmd.env(corral_core::onboarding::CLI_PATH_ENV, cli.as_str());
        }
        // Export the resolved config/data roots too, so a `corral` subcommand
        // run from the agent's shell writes to the *same* profile as this app.
        // Without this, a `pnpm tauri dev` instance (no CORRAL_DATA_DIR in
        // its own environment) hands agents a `$CORRAL_CLI` that falls back
        // to the default data dir — the live app's — so `corral review`
        // published findings into a different instance's store, silently.
        for (key, root) in [
            (
                corral_core::paths::CONFIG_DIR_ENV,
                corral_core::paths::config_root(),
            ),
            (
                corral_core::paths::DATA_DIR_ENV,
                corral_core::paths::data_root(),
            ),
        ] {
            if let Ok(path) = root {
                cmd.env(key, path);
            }
        }
        if let Some(dir) = corral_cli_path.as_deref().and_then(|cli| cli.parent()) {
            let project_path = project_env
                .iter()
                .filter(|(key, _)| *key == "PATH")
                .map(|(_, value)| value.to_string())
                .next_back();
            let base = project_path
                .or_else(|| std::env::var("PATH").ok())
                .unwrap_or_default();
            cmd.env("PATH", corral_core::bin::prepend_to_path(dir, &base));
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env(
            corral_core::hooks::HOOK_SOCKET_ENV,
            corral_core::hooks::socket_path(),
        );
        // The registry key for this session, so harness-side status reporters
        // that talk to the hook socket directly (the pi extension — see
        // `corral_core::pi`) can identify themselves without resolving a
        // worktree from `cwd`.
        cmd.env("CORRAL_SESSION_ID", &id);
        // Only for `Harness::Opencode2`: tag every process the TUI spawns
        // (including the detached `serve --stdio` it abandons) so
        // `kill_opencode2_children` can find them on session end.
        if let Some(token) = &opencode2_token {
            cmd.env(OPENCODE2_MARKER, token);
        }
        if let Some(password) = &opencode_password {
            cmd.env("OPENCODE_PASSWORD", password);
        }
        // If corral itself was launched from inside a Claude Code session
        // (e.g. dev-testing via a Bash tool), these leak in and make the
        // nested `claude` child skip its normal transcript persistence —
        // breaking --resume. Strip them so the spawned agent always behaves
        // like a normal, top-level session.
        for var in [
            "CLAUDECODE",
            "CLAUDE_CODE_CHILD_SESSION",
            "CLAUDE_CODE_SESSION_ID",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_EXECPATH",
            "CLAUDE_CODE_SSE_PORT",
            "CLAUDE_EFFORT",
            "AI_AGENT",
        ] {
            cmd.env_remove(var);
        }
    }

    let (initial_waiting, initial_waiting_since) = (true, Some(Instant::now()));
    let started_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let child = pair
        .slave
        .spawn_command(pty_cmd.expect("all harnesses set pty_cmd"))
        .str_err()?;
    // Drop the slave handle so the reader sees EOF once claude exits.
    drop(pair.slave);

    let reader = pair.master.try_clone_reader().str_err()?;
    let writer = pair.master.take_writer().str_err()?;

    // Swap the new session into the registry, numbering it from the session
    // it replaces (so the frontend can tell the two apart; see
    // `SessionInfo::session_seq`). Kill the old one *after* the swap, outside
    // the registry lock, so a `read()` it had in flight when we took over
    // cannot interleave the old session's bytes with the new session's
    // scrollback and events (see `spawn_reader`).
    let (session, replaced) = {
        let mut sessions = registry.0.sessions.lock();
        let replaced = sessions.get(&id).cloned();
        let session_seq = next_session_seq(replaced.as_deref());
        let session = Arc::new(Session {
            id: id.clone(),
            project,
            feature,
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
            // `take()` here (rather than reading `opencode_server_guard.0`
            // directly) hands ownership to the `Session` and leaves the guard
            // holding `None`, so its `Drop` — which runs when `start_session`
            // returns, success or not — becomes a no-op instead of killing the
            // process we just successfully handed off.
            opencode_server: opencode_server_guard.take().map(Mutex::new),
            browser_host: Mutex::new(None),
            opencode2_token,
            inner: Mutex::new(Inner {
                buffer: CappedBuffer::new(scrollback_bytes(settings.scrollback_kb)),
                total_output: 0,
                pending_pulls: Vec::new(),
                running: true,
                exit_code: None,
                killed: false,
                exited_at: None,
                waiting: initial_waiting,
                waiting_since: initial_waiting_since,
                last_summary: None,
            }),
            resumed,
            session_seq,
            started_at_ms,
        });
        sessions.insert(id.clone(), session.clone());
        (session, replaced)
    };
    if let Some(old) = replaced {
        // `kill()` (not a bare signal) so the old reader's `wait()` returns
        // promptly and its `spawn_reader` tail runs its cleanup; its exit
        // event is suppressed there because the registry now holds the
        // replacement.
        let _ = old.kill();
    }
    sync_caffeinate(&app);

    tracing::info!(
        "start_session: spawned {:?} for {}/{} (resume={})",
        settings.harness,
        session.project,
        session.feature,
        resumed
    );
    if let Some(base_url) = opencode_base_url {
        match opencode_session_id {
            Some(root_session_id) => {
                crate::opencode_events::spawn(
                    app.clone(),
                    id.clone(),
                    root_session_id.clone(),
                    base_url.clone(),
                    opencode_password.clone(),
                );
                // OpenCode's built-in `browser.*` tools (including
                // `browser.preview`) only exist while a desktop client is
                // attached. Only V2 has that protocol — V1 sessions have no
                // password and are skipped. `browser_enabled` is a real opt-out
                // because the host is not free: it spawns three threads plus an
                // SSE subscription per session, so it must not start for users
                // who never use the tools (or want a kill switch).
                if settings.browser_enabled
                    && let Some(password) = opencode_password
                {
                    let host = crate::browser_host::spawn(
                        app.clone(),
                        id.clone(),
                        session.project.clone(),
                        session.feature.clone(),
                        path.clone(),
                        crate::browser_host::OpenCodeSession {
                            root_session_id,
                            base_url,
                            password,
                        },
                    );
                    *session.browser_host.lock() = Some(host);
                }
            }
            None => tracing::warn!(
                "start_session: opencode server at {base_url} has no root session id; status updates disabled"
            ),
        }
    }
    spawn_reader(app, registry.handle(), session.clone(), reader);
    Ok(session.info())
}

/// Size of one `read()` from the PTY. Also the "burst is drained" threshold:
/// a read shorter than this means the PTY had nothing more queued at that
/// instant, so the coalescer flushes instead of waiting for the deadline.
const PTY_READ_BUF: usize = 4096;

/// How long the coalescer waits for more bytes after a *full* read before
/// flushing. A busy PTY (a build log, an agent dumping a file) answers this
/// with more data almost every time, collapsing thousands of 4 KB reads into
/// a handful of events. Idle-ish output pays at most this much latency, far
/// below human perception. See [`spawn_reader`].
const PTY_COALESCE_READY_DEADLINE: Duration = Duration::from_millis(4);

/// Soft ceiling on one coalesced event. Reaching it flushes immediately rather
/// than growing the batch: this bounds the IPC payload without ever *dropping*
/// or splitting bytes. Flush timing is the only knob — the accumulator is a
/// plain append-only `Vec`, so the emitted stream is byte-for-byte the
/// concatenation of what was read, in order. That ordering guarantee is why
/// batching here can't corrupt a terminal escape sequence: a sequence split
/// across two reads is rejoined into the same event, and one split across two
/// flushes is no different from today's split across two reads (xterm buffers
/// partial sequences across `write()` calls).
const PTY_COALESCE_MAX_BATCH: usize = 256 * 1024;

/// Whether `fd` has data to read within `deadline`, i.e. another `read()`
/// would return immediately. Returns `true` whenever `poll` returns nonzero,
/// including `-1`: an error there (EINTR from a signal, `EINVAL`, …) is *not*
/// "the stream is drained", and treating it as `false` would be harmless for a
/// flush but would make the next `read()`'s outcome depend on `poll` rather than
/// on the PTY. `poll(2)` leaves `revents` untouched on error (both Linux and
/// macOS document this), so we can't read it to refine the answer — "ready, let
/// the read report" is the safe interpretation, and a genuinely closed/hung-up
/// fd still reads `Ok(0)`/`EIO` next, ending the session normally.
/// Push one chunk into a session's pull backlog the way `spawn_reader` does
/// and return whether the `session-output` event should carry the bytes:
/// `true` in event mode, `false` in pull mode, where the event is only a
/// wake-up and the bytes are fetched with `read_session_output`. Kept as the
/// single push path so tests can exercise the backlog arithmetic without a
/// PTY.
fn record_output(session: &Session, transport: &FrontendTransport, chunk: &[u8]) -> bool {
    let mut inner = session.inner.lock();
    let start = inner.total_output;
    inner.buffer.push(chunk);
    inner.total_output += chunk.len() as u64;
    // Only pull-mode frontends read `pending_pulls`: an event-mode build
    // (Linux, older frontend) never drains it, so don't retain a copy there.
    if transport.macos {
        inner.pending_pulls.push(PendingChunk {
            start,
            data: chunk.to_vec(),
        });
        inner.trim_pending_pulls();
    }
    !transport.macos
}

/// Read a session's pull backlog from `after` (see [`read_session_output`]).
/// Split out from the Tauri command so it's testable without a managed
/// `SessionRegistry` state.
fn pull_from_session(
    session: &Session,
    after: u64,
    session_seq: Option<u64>,
) -> SessionOutputChunk {
    let inner = session.inner.lock();
    let cursor = inner.total_output;
    let current = session.session_seq;
    if let Some(want) = session_seq
        && want != current
    {
        return SessionOutputChunk {
            session_seq: current,
            cursor,
            contiguous: false,
            data: Vec::new(),
        };
    }
    // The retained backlog's span is `[base, cursor)` — a client whose
    // `after` is below the oldest retained chunk (or above the session's
    // current end) cannot be served incrementally and must resync by
    // attaching. An empty backlog is contiguous only at `after == cursor`.
    let base = inner
        .pending_pulls
        .first()
        .map(|c| c.start)
        .unwrap_or(cursor);
    let tail = inner
        .pending_pulls
        .last()
        .map(|c| c.start + c.data.len() as u64)
        .unwrap_or(cursor);
    if after < base || after > cursor || tail < cursor {
        return SessionOutputChunk {
            session_seq: current,
            cursor,
            contiguous: false,
            data: Vec::new(),
        };
    }
    let mut data = Vec::new();
    for chunk in &inner.pending_pulls {
        let start = chunk.start;
        let end = start + chunk.data.len() as u64;
        if end <= after || start >= cursor {
            continue;
        }
        let from = after.saturating_sub(start).min(chunk.data.len() as u64) as usize;
        let to = (cursor - start).min(chunk.data.len() as u64) as usize;
        data.extend_from_slice(&chunk.data[from..to]);
    }
    SessionOutputChunk {
        session_seq: current,
        cursor,
        contiguous: true,
        data,
    }
}

/// Whether `fd` has data to read within `deadline`, i.e. another `read()`
/// would return immediately. Returns `true` whenever `poll` returns nonzero,
/// including `-1`: an error there (EINTR from a signal, `EINVAL`, …) is *not*
/// "the stream is drained", and treating it as `false` would be harmless for a
/// flush but would make the next `read()`'s outcome depend on `poll` rather than
/// on the PTY. `poll(2)` leaves `revents` untouched on error (both Linux and
/// macOS document this), so we can't read it to refine the answer — "ready, let
/// the read report" is the safe interpretation, and a genuinely closed/hung-up
/// fd still reads `Ok(0)`/`EIO` next, ending the session normally.
#[cfg(unix)]
fn fd_ready_within(fd: i32, deadline: Duration) -> bool {
    // `poll`'s timeout is in whole milliseconds.
    let timeout_ms = deadline.as_millis().min(i32::MAX as u128) as i32;
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: `pfd` is a single initialized `pollfd` and `1` is its length;
    // `poll` only reads/writes through those.
    let n = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
    // `n > 0` = data ready; `n == 0` = deadline elapsed. `n == -1` (EINTR et al.)
    // is treated as "ready" too — see the doc comment — so a signal can never
    // make a batch look drained and drop the bytes already accumulated.
    n != 0
}

/// Read `reader` to EOF, coalescing chunks and handing each batch to `emit`
/// exactly once, in order. `ready(deadline)` answers whether more bytes are
/// available within `deadline` (false = flush now); `on_read_error` fires once
/// if a read fails (a warning hook — the loop then ends the same way as EOF).
///
/// The invariant this function exists to guarantee: **every byte read is passed
/// to `emit` exactly once, in read order, in one contiguous slice per call.**
/// Batching only decides *where* the boundaries between `emit` calls fall;
/// it never drops, truncates, or reorders. That's what keeps terminal escape
/// sequences intact (see [`PTY_COALESCE_MAX_BATCH`]). Extracted and generic so
/// it can be tested without a live PTY or Tauri handle.
fn pump_coalesced<R, Ready, Emit, OnErr>(
    reader: &mut R,
    ready: Ready,
    mut emit: Emit,
    on_read_error: OnErr,
) where
    R: Read,
    Ready: Fn(Duration) -> bool,
    Emit: FnMut(&[u8]),
    OnErr: FnOnce(),
{
    let mut buf = [0u8; PTY_READ_BUF];
    let mut acc: Vec<u8> = Vec::with_capacity(PTY_READ_BUF * 4);
    let mut read_failed = false;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Err(_) => {
                read_failed = true;
                break;
            }
            Ok(n) => {
                acc.extend_from_slice(&buf[..n]);
                // Keep batching only when the read filled the buffer (there may
                // be more queued) and we're still under the ceiling, and only
                // if more is actually ready before the deadline. Otherwise
                // flush — a short read means the PTY is drained right now.
                let keep_draining = n == buf.len() && acc.len() < PTY_COALESCE_MAX_BATCH;
                let more_now = keep_draining && ready(PTY_COALESCE_READY_DEADLINE);
                if !more_now {
                    emit(&acc);
                    acc.clear();
                }
            }
        }
    }
    // EOF/error: whatever is still buffered must not be lost.
    if !acc.is_empty() {
        emit(&acc);
    }
    if read_failed {
        on_read_error();
    }
}

/// Pump PTY output into the scrollback buffer and out as events, until EOF.
///
/// Reads are coalesced: bytes are appended to `acc` in read order and emitted
/// as one `session-output` event once the PTY momentarily runs dry (a short
/// read), the ready-deadline passes without more data, or the batch ceiling is
/// hit. Every byte read is emitted exactly once, in order — see
/// [`PTY_COALESCE_MAX_BATCH`] for why that's the property that protects escape
/// sequences. Without an fd to poll (no Unix), `ready` is always false, so a
/// full read still flushes once per read (batches stay one read) rather than
/// merging across reads — not byte-for-byte the old code path, but the same
/// event granularity in practice and equally byte-exact.
fn spawn_reader(
    app: AppHandle,
    registry: SessionRegistry,
    session: Arc<Session>,
    mut reader: Box<dyn Read + Send>,
) {
    std::thread::spawn(move || {
        // The fd to poll for "more is immediately available". `as_raw_fd()` is
        // the master's fd, not the reader's `try_clone_reader()` dup; for a PTY
        // they share the same device queue, so "is the tty readable" is the same
        // question either way. It also stays valid for this thread's lifetime:
        // teardown drops the whole `Session` (this `Arc`), and even a closed fd
        // only ever reads as "ready" above, so the next `read()` ends cleanly.
        // `None` on a platform without it disables cross-read coalescing.
        #[cfg(unix)]
        let poll_fd: Option<i32> = session.master.lock().as_raw_fd();
        #[cfg(not(unix))]
        let poll_fd: Option<i32> = None;

        pump_coalesced(
            &mut reader,
            |deadline| {
                #[cfg(unix)]
                if let Some(fd) = poll_fd {
                    return fd_ready_within(fd, deadline);
                }
                let _ = deadline;
                false
            },
            |chunk| {
                let push_events = {
                    let transport = registry.0.transport.lock();
                    record_output(&session, &transport, chunk)
                };
                // A replaced session no longer emits: its PTY was killed at
                // the swap, and a final chunk it had already read (or reads
                // before the kill takes effect) must not reach the frontend
                // once the replacement owns the id.
                //
                // On macOS the frontend pulls this from `pending_pulls` with
                // `read_session_output` instead of consuming these events:
                // each `app.emit` is a separate `evaluateJavaScript` on the
                // main thread, and WKWebView drops/coalesces them when the
                // thread is busy (a remounted page, layout), leaving random
                // holes in the stream. The pull is a command reply — one
                // in-order batch — so nothing is lost.
                //
                // The event is still emitted in pull mode, with an empty
                // payload: the frontend uses it purely as a wake-up for the
                // session's pull loop (`wakePull`), which otherwise only runs
                // when its idle poll timer fires (PULL_IDLE_MS = 250 ms —
                // that tick, not the render, was the typing latency). A
                // dropped wake-up is harmless: the poll tick is the safety
                // net, and the bytes stay in `pending_pulls` until pulled.
                if is_current_session(&registry, &session.id, session.session_seq) {
                    let _ = app.emit(
                        "session-output",
                        OutputEvent {
                            id: session.id.clone(),
                            session_seq: session.session_seq,
                            data: if push_events {
                                chunk.to_vec()
                            } else {
                                Vec::new()
                            },
                        },
                    );
                }
            },
            || {
                tracing::warn!(
                    "session {}/{}: PTY read error, ending session",
                    session.project,
                    session.feature
                );
            },
        );

        let code = match session.child.lock().wait() {
            Ok(status) => Some(status.exit_code().try_into().unwrap_or(i32::MAX)),
            Err(e) => {
                tracing::warn!(
                    "session {}/{}: failed to wait on child process: {e}",
                    session.project,
                    session.feature
                );
                None
            }
        };
        // The primary `child` (`opencode attach`, or the opencode TUI) just
        // exited on its own — most commonly the user
        // quit the TUI, or it crashed/lost its connection to the paired
        // server. `Session::kill()` never runs on this path (nobody called
        // Stop), so without this the paired `opencode serve` (and, for
        // Opencode2, the detached `serve --stdio`) would keep running until
        // the session is later explicitly killed or the `Session` itself is
        // dropped — this is the most common real-world way a session's life
        // ends, so it's worth killing the server promptly here rather than
        // relying only on `Session::kill()`/`Drop` to eventually catch it.
        session.kill_opencode_server();
        session.sweep_opencode2_markers();
        let (killed, resume_failed) = {
            let mut inner = session.inner.lock();
            inner.running = false;
            inner.exit_code = code;
            inner.exited_at = Some(Instant::now());
            let resume_failed = session.resumed
                && !inner.killed
                && find_subslice(inner.buffer.as_slice(), RESUME_FAILURE_MARKER);
            (inner.killed, resume_failed)
        };
        sync_caffeinate(&app);
        // The browser window belongs to this session, so it must not outlive
        // it. This is the edge that actually fires when an agent finishes or
        // the user quits their TUI — the most common way a session ends — and
        // nothing else closes the window on it: the host's own threads only
        // shut down once the paired `opencode serve` is confirmed gone (its
        // SSE stream can stay open indefinitely), and the stale-session prune
        // that would otherwise catch it waits `STALE_EXITED_RETENTION` (24h).
        // Without this the window sits open until the app quits.
        //
        // Tears down this session's own host (not by key), so it can't close
        // a replacement session's window; `teardown_browser_host` queues it
        // on the main thread because closing webviews is a window operation.
        session.teardown_browser_host();
        tracing::info!(
            "session {}/{} exited (code={:?}, killed={}, resume_failed={})",
            session.project,
            session.feature,
            code,
            killed,
            resume_failed
        );
        // Only the registry's current session for this key emits its exit.
        // A replaced session's exit is an expected consequence of the
        // replacement: the frontend's `sessions` entry for the key was
        // already overwritten by `start_session`'s reply (running: true, the
        // new spawn), so the old exit must not flip it back to not-running
        // or stamp `[agent exited]` over the replacement's terminal.
        if is_current_session(&registry, &session.id, session.session_seq) {
            let _ = app.emit(
                "session-exit",
                ExitEvent {
                    id: session.id.clone(),
                    session_seq: session.session_seq,
                    code,
                    killed,
                    resume_failed,
                },
            );
        }
    });
}

/// Tell the backend how the frontend receives agent output. `macos` (true on
/// a macOS webview, which needs the pull transport — see
/// [`Inner::pending_pulls`]) switches `session-output` events off in favour of
/// `read_session_output`.
#[tauri::command]
pub fn set_output_transport(registry: State<SessionRegistry>, macos: bool) -> Result<(), String> {
    let mut transport = registry.0.transport.lock();
    if transport.macos != macos {
        transport.macos = macos;
        // Nothing was read from the backlog while events drove the UI (or
        // the switch just went on): start the pull backlog clean rather than
        // keeping bytes nobody will drain.
        for session in registry.0.sessions.lock().values() {
            session.inner.lock().pending_pulls.clear();
        }
    }
    Ok(())
}

/// Pull everything the session has produced since absolute byte offset
/// `after` (bytes from the first byte of the session's stream). Reply is the
/// unread bytes from `after` to the session's current `total_output`; the
/// caller passes the returned `cursor` back as `after` next time. See
/// [`Inner::pending_pulls`] for why this exists.
///
/// `session_seq` filters: if the caller's `after` belonged to a replaced
/// spawn, the reply is empty with `contiguous: false` and the caller's new
/// baseline is `total_output` (the session's current position), so the caller
/// resyncs by attaching.
#[tauri::command]
pub fn read_session_output(
    registry: State<SessionRegistry>,
    id: String,
    after: u64,
    session_seq: Option<u64>,
) -> Result<SessionOutputChunk, String> {
    let sessions = registry.0.sessions.lock();
    let session = sessions.get(&id).ok_or("session not found")?;
    Ok(pull_from_session(session, after, session_seq))
}

#[tauri::command]
pub fn attach_session(registry: State<SessionRegistry>, id: String) -> Result<Attach, String> {
    let sessions = registry.0.sessions.lock();
    let s = sessions.get(&id).ok_or("session not found")?;
    let info = s.info();
    let (buffer, total_output) = {
        let inner = s.inner.lock();
        (inner.buffer.to_vec(), inner.total_output)
    };
    Ok(Attach {
        info,
        buffer,
        total_output,
    })
}

#[tauri::command]
pub fn write_session(
    _app: AppHandle,
    registry: State<SessionRegistry>,
    id: String,
    data: String,
) -> Result<(), String> {
    let sessions = registry.0.sessions.lock();
    let s = sessions.get(&id).ok_or("session not found")?;
    let mut writer = s.writer.lock();
    writer.write_all(data.as_bytes()).str_err()?;
    writer.flush().str_err()?;
    Ok(())
}

#[tauri::command]
pub fn resize_session(
    registry: State<SessionRegistry>,
    id: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    let sessions = registry.0.sessions.lock();
    let s = sessions.get(&id).ok_or("session not found")?;
    s.master
        .lock()
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .str_err()?;
    Ok(())
}

/// Prefix for the files `dump_session_terminal` writes. A data-dir location
/// (not a temp file) so the report survives a restart and `just run-dev`
/// keeps its own; each dump gets a new name (`terminal-dump-<unix ms>.json`)
/// so an earlier capture isn't overwritten before it's read.
const SESSION_DUMP_PREFIX: &str = "terminal-dump-";

/// Persist a terminal report the frontend produced (`SessionManager::dumpActive`)
/// and return its path, so a visually wrong agent terminal can be diagnosed
/// from the actual bytes instead of a screenshot.
///
/// The report is a JSON blob the webview assembled from the live terminal:
/// the last few hundred harness events (each output event carries its raw
/// base64 payload, so the stream can be replayed), a trace of every write to
/// the terminal, every input send, and the visible screen (cells via xterm's
/// public `IBuffer` API — xterm 6 dropped the 5.x `log_text` capture). It is
/// **unredacted**: the PTY payloads can contain
/// anything the agent printed (tokens, file contents), so treat it like a
/// log capture and delete it after use. Neither Tauri nor the CLI can read
/// the terminal state, so this command is only a sink — `async` +
/// `spawn_blocking` because it writes a file that can be several MB.
#[tauri::command]
pub async fn dump_session_terminal(report: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = corral_core::paths::data_root().str_err()?;
        std::fs::create_dir_all(&dir).str_err()?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        write_session_dump(&dir, stamp, &report)
            .map(|path| path.display().to_string())
            .str_err()
    })
    .await
    .map_err(|e| format!("terminal dump failed: {e}"))?
}

/// Write `report` into `dir` as `terminal-dump-{stamp}.json`, or
/// `terminal-dump-{stamp}-{n}.json` when that name is taken — `create_new`
/// never overwrites, so two dumps within the same millisecond (double-click
/// on the bug button) don't silently replace each other.
fn write_session_dump(
    dir: &std::path::Path,
    stamp: u128,
    report: &str,
) -> std::io::Result<std::path::PathBuf> {
    for attempt in 0u32.. {
        let name = if attempt == 0 {
            format!("{SESSION_DUMP_PREFIX}{stamp}.json")
        } else {
            format!("{SESSION_DUMP_PREFIX}{stamp}-{attempt}.json")
        };
        let path = dir.join(name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                file.write_all(report.as_bytes())?;
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

#[tauri::command]
pub fn kill_session(registry: State<SessionRegistry>, id: String) -> Result<(), String> {
    let sessions = registry.0.sessions.lock();
    let s = sessions.get(&id).ok_or("session not found")?;
    s.kill().str_err()
}

/// Best-effort kill of a session by id *and* its removal from the registry,
/// silently doing nothing if none is registered — used by `remove_worktree`
/// and `remove_project` (`commands/projects.rs`), both of which are deleting
/// the worktree(s), so the entry must not linger. A later worktree reusing the
/// same `project/feature` would otherwise find a stale `Arc<Session>` (though
/// `start_session` would replace it). Unlike the `kill_session` command, a
/// missing session isn't an error here: most of a project's worktrees won't
/// have a live session at all.
///
/// The registry lock is released before `kill()` runs, so this can't hold it
/// across the child-process wait/probe. The session's browser host is torn down
/// too: its threads only notice a dead `opencode serve` once their in-flight
/// RPC returns, and a browser window (remote page content) must never outlive
/// the session it belongs to.
pub(crate) fn kill_session_best_effort(app: &AppHandle, registry: &SessionRegistry, id: &str) {
    let removed = kill_session_best_effort_session(registry, id);
    // Tear down the browser host of the session we just removed, not whatever
    // is registered under `id` now: a teardown queued from a blocking thread
    // could otherwise land after a new session took over the same key.
    if let Some(session) = removed {
        session.teardown_browser_host();
        return;
    }
    // No registered session carried a host (e.g. it was pruned already, or
    // never had one) — fall back to a by-key teardown so a host that was
    // registered without a session can't linger. Runs from an async command's
    // `spawn_blocking` body too, so it hops to the main thread (closing the
    // browser window is a window operation).
    if let Err(e) = app.run_on_main_thread({
        let app = app.clone();
        let id = id.to_string();
        move || crate::browser_host::shutdown(&app, &id)
    }) {
        tracing::warn!("kill_session_best_effort: failed to queue browser teardown for {id}: {e}");
    }
}

/// The registry/process half of [`kill_session_best_effort`], split out so the
/// unit tests can drive it without an `AppHandle`. Returns the removed session
/// so the caller can tear down its browser host.
fn kill_session_best_effort_session(registry: &SessionRegistry, id: &str) -> Option<Arc<Session>> {
    let session = registry.0.sessions.lock().remove(id);
    if let Some(s) = &session
        && let Err(e) = s.kill()
    {
        tracing::warn!("kill_session_best_effort: failed to kill session {id}: {e}");
    }
    session
}

/// Drop an exited session from the registry (e.g. after the user dismisses it).
///
/// `async` + `spawn_blocking` for the registry write, and the browser teardown
/// hops to the main thread: closing webviews is a window operation, while a
/// non-`async` command body runs inline on the GTK main thread.
/// `kill_session_best_effort` hits the same constraint the same way.
#[tauri::command]
pub async fn close_session(
    app: AppHandle,
    registry: State<'_, SessionRegistry>,
    id: String,
) -> Result<(), String> {
    {
        let registry = registry.inner().clone();
        let key = id.clone();
        let removed =
            tauri::async_runtime::spawn_blocking(move || registry.0.sessions.lock().remove(&key))
                .await
                .map_err(|e| e.to_string())?;
        if let Some(session) = removed {
            session.teardown_browser_host();
            return Ok(());
        }
    }
    // No registered session to pull a host handle from; fall back to a
    // by-key teardown so a host whose session already left the registry
    // still gets its window closed.
    if let Err(e) = app.run_on_main_thread({
        let app = app.clone();
        let id = id.to_string();
        move || crate::browser_host::shutdown(&app, &id)
    }) {
        tracing::warn!("close_session: failed to queue browser teardown for {id}: {e}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Spawns a real PTY-backed `Session` running `sh -c command`, so
    /// `kill()`'s `try_wait()` probe exercises a genuine child process
    /// instead of a mock. `opencode_server` is always `None` — use
    /// [`spawn_test_session_with_server`] for tests that need a paired
    /// server process too.
    ///
    /// Built via a plain function (not `Session { ..other }` update syntax)
    /// deliberately: `Session` implements `Drop`, and Rust disallows partial
    /// moves out of a `Drop` type, so `..other` can't be used to build one
    /// `Session` from another's fields at all — both this and
    /// `spawn_test_session_with_server` construct their `Session` fully
    /// inline instead.
    fn spawn_test_session(command: &str) -> Session {
        spawn_test_session_with_opencode_server(command, None)
    }

    /// Returns a `Session` whose `child` is a real `sh -c command` PTY
    /// process and whose `opencode_server` is a real, running `sh -c
    /// server_command` process — used by the `opencode_server` kill tests
    /// below.
    fn spawn_test_session_with_server(server_command: &str) -> Session {
        spawn_test_session_with_opencode_server("exit 0", Some(server_command))
    }

    fn spawn_test_session_with_opencode_server(
        command: &str,
        server_command: Option<&str>,
    ) -> Session {
        spawn_test_session_at(command, server_command, "proj/feat", 1, 1_700_000_000_000)
    }

    /// Like [`spawn_test_session_with_opencode_server`], under an explicit
    /// id and `session_seq` (for the replacement tests).
    fn spawn_test_session_numbered(command: &str, id: &str, session_seq: u64) -> Session {
        spawn_test_session_at(command, None, id, session_seq, 1_700_000_000_000)
    }

    fn spawn_test_session_at(
        command: &str,
        server_command: Option<&str>,
        id: &str,
        session_seq: u64,
        started_at_ms: u64,
    ) -> Session {
        let pty = native_pty_system();
        let pair = pty
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let mut cmd = CommandBuilder::new("sh");
        cmd.arg("-c");
        cmd.arg(command);
        let child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let writer = pair.master.take_writer().unwrap();
        let opencode_server = server_command.map(|server_command| {
            Mutex::new(Box::new(
                std::process::Command::new("sh")
                    .arg("-c")
                    .arg(server_command)
                    .spawn()
                    .unwrap(),
            ) as Box<dyn Child + Send + Sync>)
        });
        let (project, feature) = id.split_once('/').unwrap_or(("proj", id));
        Session {
            id: id.into(),
            project: project.into(),
            feature: feature.into(),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
            opencode_server,
            browser_host: Mutex::new(None),
            opencode2_token: None,
            inner: Mutex::new(Inner {
                buffer: CappedBuffer::new(1024),
                total_output: 0,
                pending_pulls: Vec::new(),
                running: true,
                exit_code: None,
                killed: false,
                exited_at: None,
                waiting: false,
                waiting_since: None,
                last_summary: None,
            }),
            resumed: true,
            session_seq,
            started_at_ms,
        }
    }

    /// The core regression this guards against: an opencode session pairs a
    /// headless `opencode serve` process with the visible PTY `child`
    /// (`opencode attach`) — `kill()` must terminate both, not just the PTY
    /// child, or a stopped session would leave `opencode serve` running
    /// forever with nothing left in the UI to show or stop it.
    #[test]
    fn kill_terminates_the_paired_opencode_server_too() {
        let session = spawn_test_session_with_server("sleep 30");

        session.kill().unwrap();

        let server = session.opencode_server.as_ref().unwrap();
        for _ in 0..200 {
            if matches!(server.lock().try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("opencode_server was not killed alongside the session");
    }

    #[test]
    fn process_roots_include_the_child_and_the_paired_server() {
        let session = spawn_test_session_with_server("sleep 30");
        let child_pid = session.child.lock().process_id();
        let roots = session.process_roots();
        assert!(child_pid.is_some());
        assert!(roots.contains(&child_pid.unwrap()));
        assert_eq!(roots.len(), 2, "primary child plus the paired server");
        session.kill().unwrap();
    }

    #[test]
    fn session_info_carries_a_started_timestamp() {
        let session = spawn_test_session("sleep 30");
        let info = session.info();
        assert!(info.started_at_ms > 0, "started_at_ms must be set");
        session.kill().unwrap();
    }

    /// A Claude session has no paired server process — `kill()` must not
    /// panic or error just because `opencode_server` is `None`.
    #[test]
    fn kill_is_fine_with_no_opencode_server() {
        let session = spawn_test_session("sleep 30");
        assert!(session.opencode_server.is_none());
        session.kill().unwrap();
    }

    /// The core regression a code-review round found in the first version of
    /// this fix: `kill()`'s already-exited early return (for the primary
    /// `child`, i.e. `opencode attach`) used to happen *before*
    /// `opencode_server` was ever touched — so if `attach` had already
    /// exited on its own (crash, the user quitting the TUI, losing its
    /// connection to `serve`, ...) by the time anything called `kill()`, the
    /// paired `opencode serve` was never killed by this method at all. This
    /// is a materially more common trigger than the primary-child-still-
    /// running case `kill_terminates_the_paired_opencode_server_too` covers.
    #[test]
    fn kill_terminates_opencode_server_even_when_primary_child_already_exited() {
        let session = spawn_test_session_with_server("sleep 30");

        // Let the primary (placeholder) `child` finish on its own first, so
        // `kill()`'s `try_wait()` probe finds it already exited.
        for _ in 0..200 {
            if matches!(session.child.lock().try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(matches!(session.child.lock().try_wait(), Ok(Some(_))));

        session.kill().unwrap();

        let server = session.opencode_server.as_ref().unwrap();
        for _ in 0..200 {
            if matches!(server.lock().try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("opencode_server was not killed when the primary child had already exited");
    }

    /// Backstop coverage for `Session`'s `Drop` impl: if a `Session` is
    /// dropped without `kill()` or `spawn_reader`'s natural-exit handling
    /// having run first (e.g. `close_session` racing ahead of the reader
    /// thread's own cleanup), the paired `opencode_server` must still get
    /// killed rather than silently leaking — dropping a bare
    /// `std::process::Child` does not kill it.
    #[test]
    fn dropping_a_session_kills_its_opencode_server() {
        let session = spawn_test_session_with_server("sleep 30");
        let server_pid = session
            .opencode_server
            .as_ref()
            .unwrap()
            .lock()
            .process_id()
            .unwrap();

        drop(session);

        for _ in 0..200 {
            if !process_alive(server_pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("opencode_server was not killed when the Session was dropped");
    }

    /// The regression `KillServerOnDrop` exists to prevent: `start_session`'s
    /// opencode arm spawns `opencode serve` before several more fallible
    /// steps (`wait_until_ready`, `create_session`, the final PTY spawn).
    /// Dropping a bare `std::process::Child` does *not* kill the process —
    /// so if the guard is dropped while still holding a child (simulating an
    /// early `?` return on one of those later steps), the process must
    /// actually die; if `take()` was called first (simulating the success
    /// path, where ownership moves into the constructed `Session`), the
    /// guard's drop must be a no-op and leave the process running.
    /// Whether `pid` still refers to a live process — shells out to `kill
    /// -0` rather than pulling in a `libc` dependency just for this test,
    /// since by this point in the test we've deliberately given up our
    /// `Child` handle (simulating the guard's `Drop` having run) and so have
    /// no `try_wait()` of our own left to probe with.
    fn process_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .arg("-0")
            .arg(pid.to_string())
            .status()
            .is_ok_and(|status| status.success())
    }

    #[test]
    fn kill_server_on_drop_kills_an_untaken_child() {
        let child = std::process::Command::new("sh")
            .arg("-c")
            .arg("sleep 30")
            .spawn()
            .unwrap();
        let pid = child.id();
        {
            let _guard = KillServerOnDrop(Some(Box::new(child)));
            // Guard drops here, simulating an early `?` return.
        }
        for _ in 0..200 {
            if !process_alive(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("KillServerOnDrop did not kill the child it was still holding");
    }

    #[test]
    fn kill_server_on_drop_leaves_a_taken_child_running() {
        let child = std::process::Command::new("sh")
            .arg("-c")
            .arg("sleep 30")
            .spawn()
            .unwrap();
        let pid = child.id();
        let mut taken = {
            let mut guard = KillServerOnDrop(Some(Box::new(child)));
            let taken = guard.take();
            assert!(taken.is_some(), "take() should hand back the wrapped child");
            taken.unwrap()
            // Guard drops here holding `None` — simulating the success path,
            // where the taken child was handed off to the `Session`.
        };
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            process_alive(pid),
            "child should still be alive — take() should have defused the guard"
        );
        let _ = taken.kill();
        let _ = taken.wait();
    }

    /// The core regression this guards against: if a session's process
    /// already exited on its own (e.g. crashed on `--resume` failure)
    /// between the idle sweep's `running` check and its `kill()` call,
    /// `kill()` must not stamp `killed = true` — doing so would make the
    /// reader thread's `resume_failed` check (`!inner.killed`) evaluate
    /// `false`, masking a real resume failure as a deliberate stop.
    #[test]
    fn kill_does_not_mark_killed_when_process_already_exited() {
        let session = spawn_test_session("exit 0");
        // Give the process a moment to actually terminate before probing —
        // `try_wait()` only reports what's already reaped.
        for _ in 0..200 {
            if matches!(session.child.lock().try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        session.kill().unwrap();
        assert!(!session.inner.lock().killed);
    }

    #[test]
    fn kill_marks_killed_and_terminates_a_still_running_process() {
        let session = spawn_test_session("sleep 30");
        session.kill().unwrap();
        assert!(session.inner.lock().killed);
        // The kill should actually take effect soon after.
        for _ in 0..200 {
            if matches!(session.child.lock().try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("process did not exit after kill()");
    }

    #[test]
    fn kill_session_best_effort_kills_a_registered_session() {
        // The browser-host teardown half of this function needs a real Tauri
        // app (it closes webviews), so it's covered by `browser_host::shutdown`'s
        // own contract instead; here just pin the session-registry half.
        let registry = SessionRegistry::default();
        let session = Arc::new(spawn_test_session("sleep 30"));
        registry
            .0
            .sessions
            .lock()
            .insert("proj/feat".to_string(), session.clone());

        kill_session_best_effort_session(&registry, "proj/feat");

        assert!(session.inner.lock().killed);
        assert!(
            !registry.0.sessions.lock().contains_key("proj/feat"),
            "the removed session's registry entry must not linger"
        );
    }

    #[test]
    fn live_session_process_roots_are_scoped_to_the_asked_id() {
        let registry = SessionRegistry::default();
        let a = Arc::new(spawn_test_session_numbered("sleep 30", "proj/a", 1));
        let b = Arc::new(spawn_test_session_numbered("sleep 30", "proj/b", 1));
        let a_roots = a.process_roots();
        let b_roots = b.process_roots();
        assert_ne!(a_roots, b_roots);
        registry
            .0
            .sessions
            .lock()
            .insert("proj/a".into(), a.clone());
        registry
            .0
            .sessions
            .lock()
            .insert("proj/b".into(), b.clone());

        assert_eq!(live_session_process_roots(&registry, "proj/a"), a_roots);
        assert_eq!(live_session_process_roots(&registry, "proj/b"), b_roots);
        assert!(live_session_process_roots(&registry, "proj/none").is_empty());

        a.kill().unwrap();
        b.kill().unwrap();
    }

    #[test]
    fn kill_session_best_effort_is_a_noop_for_an_unregistered_id() {
        let registry = SessionRegistry::default();
        // Must not panic just because there's nothing to kill.
        kill_session_best_effort_session(&registry, "no/such-session");
    }

    /// Clean exit must stop every registered session — the PTY child and
    /// its paired `opencode serve` — not just leave them orphaned to
    /// launchd. Before `kill_all` existed, `RunEvent::Exit` never touched
    /// `SessionRegistry`, so quitting Corral left a `serve` + TUI behind
    /// for every session that had been started.
    #[test]
    fn kill_all_stops_every_registered_session_and_its_server() {
        let registry = SessionRegistry::default();
        // `sleep 30`, not the helper's default `exit 0` child: a child that
        // already exited would make `kill()` take the natural-exit branch
        // and leave `killed` clear, which is the right behavior but not
        // what this test is pinning.
        let a = Arc::new(spawn_test_session_with_opencode_server(
            "sleep 30",
            Some("sleep 30"),
        ));
        let b = Arc::new(spawn_test_session_with_opencode_server(
            "sleep 30",
            Some("sleep 30"),
        ));
        let a_server = a
            .opencode_server
            .as_ref()
            .unwrap()
            .lock()
            .process_id()
            .unwrap();
        let b_server = b
            .opencode_server
            .as_ref()
            .unwrap()
            .lock()
            .process_id()
            .unwrap();
        registry
            .0
            .sessions
            .lock()
            .insert("proj/a".to_string(), a.clone());
        registry
            .0
            .sessions
            .lock()
            .insert("proj/b".to_string(), b.clone());

        assert_eq!(registry.kill_all(), 2);
        assert!(a.inner.lock().killed);
        assert!(b.inner.lock().killed);
        for pid in [a_server, b_server] {
            for _ in 0..200 {
                if !process_alive(pid) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(
                !process_alive(pid),
                "opencode_server {pid} outlived kill_all"
            );
        }
    }

    #[test]
    fn kill_all_on_an_empty_registry_is_a_noop() {
        assert_eq!(SessionRegistry::default().kill_all(), 0);
    }

    #[test]
    fn still_running_session_is_never_stale() {
        assert!(!is_stale_exited(None, Duration::ZERO));
    }

    #[test]
    fn recently_exited_session_is_not_yet_stale() {
        assert!(!is_stale_exited(
            Some(Instant::now()),
            Duration::from_secs(3600)
        ));
    }

    #[test]
    fn exited_session_past_retention_is_stale() {
        let exited_at = Instant::now() - Duration::from_secs(1000);
        assert!(is_stale_exited(Some(exited_at), Duration::from_secs(10)));
    }

    #[test]
    fn exited_session_within_retention_is_not_stale() {
        let exited_at = Instant::now() - Duration::from_secs(5);
        assert!(!is_stale_exited(Some(exited_at), Duration::from_secs(3600)));
    }

    #[test]
    fn find_subslice_matches_anywhere_in_haystack() {
        assert!(find_subslice(
            b"garbled\r\nNo conversation found with session ID: abc\r\n",
            RESUME_FAILURE_MARKER
        ));
    }

    #[test]
    fn find_subslice_no_match_returns_false() {
        assert!(!find_subslice(
            b"totally normal output",
            RESUME_FAILURE_MARKER
        ));
    }

    #[test]
    fn find_subslice_empty_haystack_returns_false() {
        assert!(!find_subslice(b"", RESUME_FAILURE_MARKER));
    }

    #[test]
    fn scrollback_bytes_clamps_below_minimum() {
        assert_eq!(scrollback_bytes(1), 64 * 1024);
    }

    #[test]
    fn scrollback_bytes_passes_through_in_range_value() {
        assert_eq!(scrollback_bytes(256), 256 * 1024);
    }

    #[test]
    fn scrollback_bytes_clamps_above_maximum() {
        assert_eq!(scrollback_bytes(999_999), 2048 * 1024);
    }

    /// Mirrors the reservation `start_session` takes across its "already
    /// running?" check and the slow PTY spawn: a second attempt to reserve
    /// the same id while the first is still in flight must fail, and the id
    /// must become reservable again once the first guard drops (spawn done,
    /// success or error).
    #[test]
    fn starting_reservation_rejects_concurrent_id_until_released() {
        let registry = SessionRegistry::default();
        let id = "proj/feat".to_string();

        assert!(registry.0.starting.lock().insert(id.clone()));
        let guard = StartGuard {
            registry: registry.clone(),
            id: id.clone(),
        };

        // A second concurrent start for the same id must be rejected while
        // the first is still mid-spawn.
        assert!(!registry.0.starting.lock().insert(id.clone()));

        drop(guard);

        // Released once the first attempt's guard drops, so a retry (or the
        // now-registered session's own next start) can reserve it again.
        assert!(registry.0.starting.lock().insert(id));
    }

    #[test]
    fn next_waiting_since_starts_a_clock_on_false_to_true_transition() {
        assert!(next_waiting_since(None, false, true).is_some());
    }

    #[test]
    fn next_waiting_since_keeps_existing_clock_on_true_to_true_transition() {
        let existing = Instant::now();
        assert_eq!(
            next_waiting_since(Some(existing), true, true),
            Some(existing)
        );
    }

    #[test]
    fn next_waiting_since_clears_on_transition_to_false() {
        assert_eq!(next_waiting_since(Some(Instant::now()), true, false), None);
    }

    #[test]
    fn next_waiting_since_stays_none_while_never_waiting() {
        assert_eq!(next_waiting_since(None, false, false), None);
    }

    #[test]
    fn should_idle_stop_is_false_when_not_waiting() {
        assert!(!should_idle_stop(true, None, Duration::ZERO));
    }

    #[test]
    fn should_idle_stop_is_false_before_the_timeout_elapses() {
        assert!(!should_idle_stop(
            true,
            Some(Instant::now()),
            Duration::from_secs(3600)
        ));
    }

    #[test]
    fn should_idle_stop_is_true_once_the_timeout_elapses() {
        let waiting_since = Instant::now() - Duration::from_secs(1000);
        assert!(should_idle_stop(
            true,
            Some(waiting_since),
            Duration::from_secs(10)
        ));
    }

    /// The core regression this guards against: a session whose process
    /// already exited (crash or explicit stop) keeps whatever `waiting_since`
    /// it had at the moment it exited — the reader thread clears `running`
    /// but never touches `waiting_since`. Without the `running` check, a
    /// later idle-sweep tick would match this stale `waiting_since` and call
    /// `kill()` again on an already-dead session, flipping `killed` to `true`
    /// post-exit and making a crash look like a deliberate stop.
    #[test]
    fn should_idle_stop_is_false_once_not_running_even_if_timeout_elapsed() {
        let waiting_since = Instant::now() - Duration::from_secs(1000);
        assert!(!should_idle_stop(
            false,
            Some(waiting_since),
            Duration::from_secs(10)
        ));
    }

    /// The core regression the opencode2 marker sweep guards against: a
    /// process carrying a session's `CORRAL_OC2_TOKEN` marker must die when
    /// `kill_opencode2_children` runs, no matter how it's parented (the real
    /// `serve --stdio` is detached/re-parented, so the sweep has to work by
    /// marker, not by process-tree ancestry).
    ///
    /// Split from [`pids_from_ps_snapshot_reads_only_marker_lines`] on purpose:
    /// that one covers the *matching* logic deterministically, this one covers
    /// the real system call. Skipped when the OS won't disclose this test
    /// binary's children — see [`marker_discovery_works_here`].
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn kill_opencode2_children_kills_marked_processes() {
        let token = new_opencode2_token("proj/feat");
        // Spawn `sleep` directly rather than `sh -c "sleep 30"`: a shell
        // re-execs (dash replaces itself with the single command), and reading
        // /proc/<pid>/environ during that second exec can transiently come
        // back empty — the sweep would skip the process and it'd survive,
        // flaking the test under load.
        let child = std::process::Command::new("sleep")
            .arg("30")
            .env(OPENCODE2_MARKER, &token)
            .spawn()
            .unwrap();
        // Reap it however this test leaves, including the early `return`
        // below: an unreaped `sleep` made nextest report the whole test
        // binary as "leaky" long after the failure itself.
        let child = KillOnDrop(child);
        let pid = child.0.id();

        if !marker_discovery_works_here(pid, &token) {
            eprintln!(
                "skipped: this platform does not expose a spawned process's \
                 environment to us (ps -E / KERN_PROCARGS2 gated), so the \
                 marker sweep cannot be exercised from here"
            );
            return;
        }

        kill_opencode2_children(&token);

        for _ in 0..200 {
            if !process_running(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("marked process survived kill_opencode2_children");
    }

    /// Kills and reaps the child on drop, including on panic/early return.
    struct KillOnDrop(std::process::Child);

    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// Whether the marker of `pid` is observable through
    /// [`marked_process_pids`] — i.e. whether *this* platform and *this*
    /// binary can see another process's environment at all.
    ///
    /// On Linux that is always true (`/proc/<pid>/environ`). On macOS
    /// `ps -E` only answers for some processes, and which ones depends on how
    /// the *querying* process was launched rather than on corral — a normal
    /// `.app` launch can see its children, while a loose test binary (what
    /// `cargo test`/nextest produce) cannot. Verified 2026-12-06 on macOS
    /// 27.2.1: a `sleep` spawned by a test binary gets no environment back
    /// from `ps -E` at any point, while the same command started by launchd
    /// or from a spawned `.app` does. Polls briefly, because even a directly
    /// spawned child can be mid-exec when the first scan runs.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn marker_discovery_works_here(pid: u32, token: &str) -> bool {
        let needle = format!("{OPENCODE2_MARKER}={token}");
        for _ in 0..200 {
            if marked_process_pids(&needle).contains(&pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        false
    }

    /// The matching half of the macOS sweep, with no real processes involved:
    /// only lines carrying the exact marker are picked, and the pid comes from
    /// the line's first field.
    #[cfg(target_os = "macos")]
    #[test]
    fn pids_from_ps_snapshot_reads_only_marker_lines() {
        let snapshot = "\
  501 CORRAL_OC2_TOKEN=abc sleep 30
  502 CORRAL_OC2_TOKEN=abcdef sleep 30
  503 CORRAL_OC2_TOKEN=abc-other-user sleep 30
  504 sleep 30
  not-a-pid CORRAL_OC2_TOKEN=abc sleep 30
";
        // `abc` must not match `abcdef` or a longer token containing it.
        assert_eq!(
            pids_from_ps_snapshot(snapshot, "CORRAL_OC2_TOKEN=abc"),
            vec![501]
        );
        assert_eq!(
            pids_from_ps_snapshot(snapshot, "CORRAL_OC2_TOKEN=abcdef"),
            vec![502]
        );
        assert!(pids_from_ps_snapshot(snapshot, "CORRAL_OC2_TOKEN=nope").is_empty());
        assert!(pids_from_ps_snapshot("", "CORRAL_OC2_TOKEN=abc").is_empty());
    }

    /// The sweep must only kill processes bearing the session's own marker —
    /// a different corral session's processes (and the user's own opencode
    /// processes, which never carry a marker) must be left untouched.
    ///
    /// Skipped for the same reason as the kill test when the marker isn't
    /// observable: without that, the "must survive" assertions would pass
    /// while proving nothing.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn kill_opencode2_children_spares_unmarked_processes() {
        let token = new_opencode2_token("proj/feat");
        let other_token = new_opencode2_token("proj/other");
        let unmarked = KillOnDrop(
            std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap(),
        );
        let other_marked = KillOnDrop(
            std::process::Command::new("sleep")
                .arg("30")
                .env(OPENCODE2_MARKER, &other_token)
                .spawn()
                .unwrap(),
        );
        let unmarked_pid = unmarked.0.id();
        let other_marked_pid = other_marked.0.id();

        if !marker_discovery_works_here(other_marked_pid, &other_token) {
            eprintln!("skipped: marker not observable for a spawned process here");
            return;
        }

        kill_opencode2_children(&token);

        std::thread::sleep(Duration::from_millis(50));
        assert!(
            process_running(unmarked_pid),
            "sweep must not kill a process with no marker"
        );
        assert!(
            process_running(other_marked_pid),
            "sweep must not kill a process bearing a different session's marker"
        );
    }

    /// Whether `pid` is a live, running process (not a zombie). The existing
    /// `process_alive` helper (kill -0) reports zombies as alive, which is
    /// fine for its callers — the guard-based tests reap their children via
    /// portable_pty's kill (which polls `try_wait`). The marker sweep uses
    /// raw `kill -9` with no reaping, so its tests must treat a zombie
    /// (killed but unreaped) as dead.
    #[cfg(target_os = "linux")]
    fn process_running(pid: u32) -> bool {
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            return false;
        };
        // State is the third whitespace-separated field (pid, comm, state).
        let Some(state) = stat.split_whitespace().nth(2) else {
            return false;
        };
        state != "Z"
    }

    /// macOS equivalent: `ps` still lists a zombie, but its state starts with
    /// `Z`; a vanished pid produces empty output.
    #[cfg(target_os = "macos")]
    fn process_running(pid: u32) -> bool {
        let Ok(output) = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p"])
            .arg(pid.to_string())
            .output()
        else {
            return false;
        };
        let stat = String::from_utf8_lossy(&output.stdout);
        let stat = stat.trim();
        !stat.is_empty() && !stat.starts_with('Z')
    }

    #[test]
    fn new_opencode2_token_is_unique_per_call() {
        let a = new_opencode2_token("proj/feat");
        let b = new_opencode2_token("proj/feat");
        assert_ne!(a, b);
        assert!(a.contains("proj/feat"));
    }

    // --- pump_coalesced: the "never drop or reorder a byte" invariant ---
    //
    // These feed a known byte stream through the coalescer with a `ready`
    // predicate under our control and assert that concatenating every emitted
    // batch reproduces the input *exactly*. That is the property that protects
    // terminal escape sequences: batching may move the boundaries between
    // events, but only a bug could lose or swap bytes, and that's what these
    // catch.

    /// A `Read` that yields the supplied bytes in increments of `step`
    /// (`None` = one `read()` per supplied chunk), then EOF. This lets a test
    /// control exactly where read boundaries fall.
    struct ChunkedReader {
        data: Vec<u8>,
        pos: usize,
        step: usize,
    }
    impl ChunkedReader {
        fn stepped(data: Vec<u8>, step: usize) -> Self {
            Self { data, pos: 0, step }
        }
    }
    impl Read for ChunkedReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let n = self.step.min(buf.len()).min(self.data.len() - self.pos);
            buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    /// Run `pump_coalesced` over `reader` with a `ready` that always returns
    /// `more_ready`, returning every batch it emitted.
    fn coalesce_reader<R: Read>(reader: &mut R, more_ready: bool) -> Vec<Vec<u8>> {
        let mut emitted: Vec<Vec<u8>> = Vec::new();
        pump_coalesced(
            reader,
            |_deadline| more_ready,
            |chunk| emitted.push(chunk.to_vec()),
            || panic!("no read error expected"),
        );
        emitted
    }

    fn joined(batches: &[Vec<u8>]) -> Vec<u8> {
        batches.iter().flatten().copied().collect()
    }

    #[test]
    fn coalesced_output_reproduces_the_input_byte_for_byte() {
        // A stream of small chunks across an escape sequence, a UTF-8 glyph
        // and a CRLF. Concatenating every emitted batch must equal the input.
        let data: Vec<u8> = b"\x1b[38;5;196mhello\x1b[0m\r\nh\xc3\xa9llo \xe2\x9c\x93".to_vec();
        let mut reader = ChunkedReader::stepped(data.clone(), 7);
        let emitted = coalesce_reader(&mut reader, false);
        assert_eq!(joined(&emitted), data);
    }

    #[test]
    fn a_short_read_flushes_without_waiting_for_the_deadline() {
        // `more_ready` is true, but each read is short — the coalescer must
        // still flush per read, never hold one chunk for more the PTY isn't
        // promising. The concatenation is unchanged.
        let data = b"abcdef".to_vec();
        let mut reader = ChunkedReader::stepped(data.clone(), 3);
        let emitted = coalesce_reader(&mut reader, true);
        assert_eq!(emitted.len(), 2);
        assert_eq!(joined(&emitted), data);
    }

    #[test]
    fn a_full_read_batches_with_more_when_ready() {
        // Full 4 KiB reads with `ready` true merge into fewer, larger events —
        // the whole point of the change — while staying byte-exact.
        let data = vec![b'a'; PTY_READ_BUF * 4];
        let mut reader = ChunkedReader::stepped(data.clone(), PTY_READ_BUF);
        let emitted = coalesce_reader(&mut reader, true);
        assert!(
            emitted.len() < 4,
            "full reads should coalesce, got {} events",
            emitted.len()
        );
        assert_eq!(joined(&emitted), data);
    }

    #[test]
    fn an_escape_sequence_split_across_the_4k_buffer_stays_intact() {
        // Put a CSI sequence straddling the exact 4 KiB read boundary with more
        // ready, so the two halves land in the same batch. The emitted stream
        // must contain the sequence contiguously — never a dropped ESC/`[`.
        let mut data = vec![b'x'; PTY_READ_BUF - 2];
        data.extend_from_slice(b"\x1b[1;31mred\x1b[0m");
        data.extend(vec![b'y'; PTY_READ_BUF]);
        let mut reader = ChunkedReader::stepped(data.clone(), PTY_READ_BUF);
        let emitted = coalesce_reader(&mut reader, true);
        assert_eq!(joined(&emitted), data);
        assert!(joined(&emitted).windows(6).any(|w| w == b"\x1b[1;31"));
    }

    #[test]
    fn batching_bounds_a_batch_at_the_ceiling_without_dropping_bytes() {
        // Far more than the ceiling, always "ready": every byte comes out
        // exactly once, and no single batch exceeds the ceiling. The bound is
        // `MAX_BATCH + PTY_READ_BUF - 1`, not `MAX_BATCH`: the ceiling is
        // checked *before* a read is appended, so one read can push the batch
        // past it (by up to `PTY_READ_BUF - 1`), which is exactly the "flush
        // early, never truncate" behavior. Asserting `<= MAX_BATCH` would only
        // pass because 256 KiB happens to be an exact multiple of 4096.
        let data = vec![b'z'; PTY_COALESCE_MAX_BATCH * 2 + PTY_READ_BUF];
        let mut reader = ChunkedReader::stepped(data.clone(), PTY_READ_BUF);
        let emitted = coalesce_reader(&mut reader, true);
        assert!(
            emitted
                .iter()
                .all(|b| b.len() < PTY_COALESCE_MAX_BATCH + PTY_READ_BUF),
            "a batch exceeded the ceiling bound"
        );
        assert_eq!(joined(&emitted), data);
    }

    /// Reader that yields `data` (in `None`-boundary chunks of `step`) then
    /// returns an `io::Error` once, so tests can exercise the error path and
    /// assert the already-accumulated bytes are still emitted.
    struct ErrorAfter {
        data: Vec<u8>,
        pos: usize,
        step: usize,
        errored: bool,
    }
    impl Read for ErrorAfter {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if !self.errored && self.pos >= self.data.len() {
                self.errored = true;
                return Err(std::io::Error::other("boom"));
            }
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let n = self.step.min(buf.len()).min(self.data.len() - self.pos);
            buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    #[test]
    fn a_read_error_still_emits_the_accumulated_batch_and_reports_once() {
        // This is the branch the old `a_trailing_partial_batch…` test *claimed*
        // to cover but didn't (both its reads were short, so it always flushed
        // in-loop). A mid-stream `Err` must (a) emit the bytes read before it —
        // they were already read and must not be lost — and (b) call
        // `on_read_error` exactly once.
        let data = vec![b'q'; PTY_READ_BUF]; // one full read, then the error
        let mut reader = ErrorAfter {
            pos: 0,
            step: PTY_READ_BUF,
            data: data.clone(),
            errored: false,
        };
        let mut emitted: Vec<Vec<u8>> = Vec::new();
        let mut errors = 0u32;
        pump_coalesced(
            &mut reader,
            // "ready" after the full read keeps the batch pending, so the
            // error path (not the in-loop flush) is what emits it.
            |_deadline| true,
            |chunk| emitted.push(chunk.to_vec()),
            || errors += 1,
        );
        assert_eq!(joined(&emitted), data);
        assert_eq!(errors, 1, "on_read_error should fire exactly once");
    }

    #[test]
    fn session_seq_counts_up_from_the_session_it_replaces() {
        assert_eq!(next_session_seq(None), 1);
        let first = spawn_test_session("exit 0");
        assert_eq!(next_session_seq(Some(&first)), 2);
    }

    #[test]
    fn a_replaced_session_is_no_longer_current() {
        let registry = SessionRegistry::default();
        let old = Arc::new(spawn_test_session("sleep 30"));
        registry
            .0
            .sessions
            .lock()
            .insert(old.id.clone(), old.clone());
        assert!(is_current_session(&registry, &old.id, old.session_seq));

        // A replacement takes the next seq under the same key.
        let new = Arc::new(spawn_test_session_numbered(
            "sleep 30",
            &old.id,
            next_session_seq(Some(&old)),
        ));
        registry
            .0
            .sessions
            .lock()
            .insert(old.id.clone(), new.clone());
        assert!(!is_current_session(&registry, &old.id, old.session_seq));
        assert!(is_current_session(&registry, &old.id, new.session_seq));
    }

    #[test]
    fn pull_returns_exactly_the_bytes_after_the_offset_in_order() {
        let session = spawn_test_session("sleep 30");
        let transport = FrontendTransport { macos: true };
        for chunk in [b"hel".as_slice(), b"lo ", b"world"] {
            // Pull mode emits no events (the return value is false).
            assert!(!record_output(&session, &transport, chunk));
        }
        // Offset 0 gets everything; offset 4 picks up mid-chunk.
        let all = pull_from_session(&session, 0, Some(1));
        assert!(all.contiguous);
        assert_eq!(all.cursor, 11);
        assert_eq!(all.data, b"hello world");
        let part = pull_from_session(&session, 4, Some(1));
        assert!(part.contiguous);
        assert_eq!(part.cursor, 11);
        assert_eq!(part.data, b"o world");
        // Caught up: empty, still contiguous.
        let caught = pull_from_session(&session, 11, Some(1));
        assert!(caught.contiguous);
        assert!(caught.data.is_empty());
        assert_eq!(caught.cursor, 11);
    }

    #[test]
    fn pull_reports_a_gap_for_an_offset_outside_the_retained_backlog() {
        let session = spawn_test_session("sleep 30");
        let transport = FrontendTransport { macos: true };
        record_output(&session, &transport, b"abc");
        // An offset ahead of the session is not contiguous.
        let ahead = pull_from_session(&session, 99, Some(1));
        assert!(!ahead.contiguous);
        // An offset behind the oldest retained chunk (after the prefix was
        // dropped) is not contiguous either.
        session.inner.lock().pending_pulls.clear();
        record_output(&session, &transport, b"def");
        let behind = pull_from_session(&session, 1, Some(1));
        assert!(!behind.contiguous);
        assert_eq!(behind.cursor, 6);
        // Exactly at the retained base works.
        let ok = pull_from_session(&session, 3, Some(1));
        assert!(ok.contiguous);
        assert_eq!(ok.data, b"def");
    }

    #[test]
    fn pull_reports_a_trimmed_prefix_as_non_contiguous() {
        let session = spawn_test_session("sleep 30");
        let transport = FrontendTransport { macos: true };
        // Overshoot the cap so the oldest chunks are dropped, then make sure
        // an offset inside the dropped range is told to resync — not handed
        // only the retained tail as if it were contiguous.
        let chunk = vec![b'a'; 1_000_000];
        for _ in 0..6 {
            record_output(&session, &transport, &chunk);
        }
        let base = session.inner.lock().pending_pulls.first().unwrap().start;
        assert!(base > 0, "backlog should have been trimmed");
        let in_dropped_range = pull_from_session(&session, base - 1, Some(1));
        assert!(!in_dropped_range.contiguous);
        assert!(in_dropped_range.data.is_empty());
        // The retained range itself still flows.
        let at_base = pull_from_session(&session, base, Some(1));
        assert!(at_base.contiguous);
        assert_eq!(at_base.data.len() as u64, at_base.cursor - base);
    }

    #[test]
    fn pull_rejects_a_replaced_spawns_sequence_number() {
        let session = spawn_test_session("sleep 30");
        let transport = FrontendTransport { macos: true };
        record_output(&session, &transport, b"hi");
        let stale = pull_from_session(&session, 0, Some(42));
        assert!(!stale.contiguous);
        assert!(stale.data.is_empty());
        assert_eq!(stale.session_seq, 1);
    }

    #[test]
    fn pull_backlog_is_bounded_when_nobody_pulls() {
        let session = spawn_test_session("sleep 30");
        let transport = FrontendTransport { macos: true };
        // Push far more than the cap in uniform chunks.
        let chunk = vec![b'x'; PULL_BACKLOG_MAX / 8];
        for _ in 0..24 {
            record_output(&session, &transport, &chunk);
        }
        let inner = session.inner.lock();
        let total: usize = inner.pending_pulls.iter().map(|c| c.data.len()).sum();
        assert!(total <= PULL_BACKLOG_MAX, "backlog {total} exceeded cap");
        assert_eq!(inner.total_output, 24 * chunk.len() as u64);
        // The newest bytes are intact at the end.
        let last = inner.pending_pulls.last().unwrap();
        assert_eq!(
            last.start + last.data.len() as u64,
            inner.total_output,
            "tail offset drifted from total_output"
        );
    }

    #[test]
    fn mac_transport_suppresses_event_emission_and_event_mode_retains_no_backlog() {
        let session = spawn_test_session("sleep 30");
        let event_mode = FrontendTransport { macos: false };
        let pull_mode = FrontendTransport { macos: true };
        assert!(record_output(&session, &event_mode, b"a"));
        // Event-mode builds never pull: no copy is kept for them.
        assert!(session.inner.lock().pending_pulls.is_empty());
        assert!(!record_output(&session, &pull_mode, b"b"));
        assert_eq!(session.inner.lock().pending_pulls.len(), 1);
        // `total_output` still counts everything in both modes.
        assert_eq!(session.inner.lock().total_output, 2);
    }

    #[test]
    fn dump_write_never_overwrites_a_same_stamped_file() {
        let dir = tempfile::tempdir().unwrap();
        let stamp = 1234u128;
        let first = write_session_dump(dir.path(), stamp, "first").unwrap();
        let second = write_session_dump(dir.path(), stamp, "second").unwrap();
        assert_ne!(first, second);
        assert_eq!(first.file_name().unwrap(), "terminal-dump-1234.json");
        assert_eq!(second.file_name().unwrap(), "terminal-dump-1234-1.json");
        assert_eq!(std::fs::read_to_string(&first).unwrap(), "first");
        assert_eq!(std::fs::read_to_string(&second).unwrap(), "second");
    }
}
