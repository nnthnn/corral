//! Can corral talk to GitHub right now?
//!
//! Every GitHub feature behind the PR tab is the `gh` CLI: `pr_read`,
//! `pr_checks`, `merge_pr`, `mark_pr_ready`, and the check log all shell out to
//! `gh <subcommand>` ([`crate::pr`], [`crate::checks`]). The failure mode that
//! matters is a `gh` that can't answer for a *reason the user can fix* —
//! missing from `PATH`, or installed but signed out — because it looks exactly
//! like "this branch has no pull request": `read_pr` maps a "no pull requests
//! found" stderr to `Ok(None)`, and the frontend's PR tab only appears once a
//! live read names a PR (DEV-69).
//!
//! [`probe`] answers that question once, and every consumer derives its answer
//! the same way: the app's `github_capability` command (Settings' GitHub
//! section, and the PR pane's empty state) and `corral doctor`'s `gh` probe.
//! It is deliberately not a second ad-hoc check — auth used to be probed
//! inline in [`crate::diagnostics`]; those rules now live here.
//!
//! `gh` stays optional: nothing here runs at startup, and nothing blocks
//! without it. A worktree with no GitHub remote is reported as unusable *with
//! no error* ([`GhState::NoRemote`]), so a call site can tell "this project
//! can't use GitHub at all" from "GitHub is broken here" and stay quiet for the
//! former.

use std::io::ErrorKind;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::Error;

/// How long `gh --version` / `gh auth status` may take before the probe gives
/// up. Both are local: `--version` prints immediately, and `auth status` reads
/// a local store. Generous enough for a cold start on a slow disk, short enough
/// that an interactive Settings open isn't left waiting on a wedged binary.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// How long a *request* `gh` call (listing or reading issues) may take. A
/// network call rather than the probe's two local commands, so it gets room
/// for a slow API, but still a ceiling: without one, a wedged `gh` holds the
/// picker on "Searching…" until the app is quit.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

/// How long a probed answer is reused. Auth state changes only when the user
/// runs `gh auth login`/`logout`, so this exists to keep a settings dialog
/// re-rendered and the PR pane's empty state from spawning two subprocesses
/// apiece — not to notice that change within a second. Short enough that a
/// user who signs in and comes straight back sees the fix.
const CACHE_TTL: Duration = Duration::from_secs(60);

/// Whether `gh` can be used for GitHub features.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum GhState {
    /// Resolved on `PATH` and signed in. `gh pr view` can answer.
    #[default]
    Ready,
    /// No `gh` executable on `PATH`.
    Missing,
    /// `gh` is installed but `gh auth status` doesn't report a login.
    Unauthenticated,
    /// The repo asked about has no GitHub remote, so there is no PR to read.
    /// Not an error: nothing to fix, and every GitHub call for that repo is
    /// expected to come back empty. Only [`capability`] reports this.
    NoRemote,
    /// `gh` exists but can't run at all (permission denied, a broken
    /// interpreter line, a shim that isn't really `gh`). Kept apart from
    /// `Unauthenticated` because `gh auth login` can't fix it.
    Broken,
}

impl GhState {
    pub fn as_str(self) -> &'static str {
        match self {
            GhState::Ready => "ready",
            GhState::Missing => "missing",
            GhState::Unauthenticated => "unauthenticated",
            GhState::NoRemote => "no_remote",
            GhState::Broken => "broken",
        }
    }
}

/// What [`probe`] found, in a shape both the app and `doctor` can render.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubCapability {
    pub state: GhState,
    /// Where `gh` resolved to, when it did. Not redacted: this crosses the
    /// local IPC boundary to corral's own window, where seeing *which* binary
    /// is in play is the point (a `gh` from an unexpected `PATH` entry is a
    /// common surprise). `doctor` redacts it itself — that report is meant to
    /// be pasted into public issues.
    pub path: Option<String>,
    /// `gh --version`'s number (`2.105.0`), when it answered.
    pub version: Option<String>,
    /// The fix, or why there's nothing to fix — one sentence, ready to show.
    pub detail: String,
    /// The signed-in account, when `gh auth status` names exactly one. `None`
    /// for every non-ready state, and for a multi-account login, where
    /// naming one would be a guess (and `gh pr view` applies its own
    /// active-account rules).
    pub account: Option<String>,
}

impl GithubCapability {
    /// Whether GitHub features can work right now: `gh` is usable *and* the
    /// repo has a GitHub remote.
    pub fn is_usable(&self) -> bool {
        self.state == GhState::Ready
    }

    /// Whether installing or signing in to `gh` could fix this — i.e. whether
    /// a surface should offer `gh auth login` as the remedy. False for `Ready`
    /// and `NoRemote`, where that command is irrelevant.
    pub fn needs_gh(&self) -> bool {
        matches!(
            self.state,
            GhState::Missing | GhState::Unauthenticated | GhState::Broken
        )
    }
}

/// The full probe: locate `gh`, ask its version, then its auth state.
fn run_probe() -> GithubCapability {
    let Some(path) = crate::bin::resolve_executable("gh") else {
        return GithubCapability {
            state: GhState::Missing,
            path: None,
            version: None,
            detail: format!(
                "Not found on PATH. Install it from https://cli.github.com, then run `{}`.",
                AUTH_LOGIN_HINT
            ),
            account: None,
        };
    };
    let shown_path = path.display().to_string();
    let version = match capture(&path, &["--version"]) {
        Ok(stdout) => Some(clean_version(&stdout)),
        Err(err) => {
            // Found on PATH but cannot run at all. The usual causes are a
            // non-executable stub, a script with a broken interpreter line, or
            // a shim that rejects arguments — none of which signing in fixes.
            return GithubCapability {
                state: GhState::Broken,
                path: Some(shown_path.clone()),
                version: None,
                detail: format!("Found at {shown_path} but it won't run ({err})."),
                account: None,
            };
        }
    };
    match capture(&path, &["auth", "status"]) {
        // A successful status means at least one account is signed in. `gh`
        // prints the account list to stderr even on success; `capture` folds
        // both streams together, which is what `signed_in_account` reads.
        Ok(text) => GithubCapability {
            state: GhState::Ready,
            path: Some(shown_path.clone()),
            version,
            detail: "Signed in.".to_string(),
            account: signed_in_account(&text),
        },
        Err(err) => {
            // `gh auth status` exits nonzero for "no accounts" (fixable with
            // `gh auth login`) and for "no usable hosts configured" (a config
            // whose host list is empty — signing in is the documented fix for
            // that too). Both are classified as unauthenticated; anything else
            // is reported verbatim rather than mislabelled "not signed in".
            if looks_unauthenticated(&err) {
                GithubCapability {
                    state: GhState::Unauthenticated,
                    path: Some(shown_path.clone()),
                    version,
                    detail: format!(
                        "Installed at {shown_path} but not signed in. Run `{AUTH_LOGIN_HINT}`."
                    ),
                    account: None,
                }
            } else {
                GithubCapability {
                    state: GhState::Broken,
                    path: Some(shown_path),
                    version,
                    detail: format!("`gh auth status` failed: {err}"),
                    account: None,
                }
            }
        }
    }
}

/// The command a user should run to sign `gh` in. Plain `gh auth login`, since
/// corral never stores a token and can't know a host other than the default.
const AUTH_LOGIN_HINT: &str = "gh auth login";

/// The last probe, reused for [`CACHE_TTL`]. One cache for the whole process:
/// `gh`'s state is a property of the machine, not of a repo (a repo's *remote*
/// is checked separately, per call, in [`capability`]).
static CACHE: std::sync::Mutex<Option<(Instant, GithubCapability)>> = std::sync::Mutex::new(None);

/// `gh`'s usability on this machine, without the per-repo remote half.
/// Blocking — it may run two short-lived subprocesses — so the app's command
/// wraps it in `spawn_blocking`; `doctor` already runs off the main thread.
pub fn probe() -> GithubCapability {
    // Under test, serialize with tests that swap `$PATH` to run a fake binary:
    // otherwise a probe can resolve `gh` into a temp shim whose path then
    // sticks in the cache (diagnostics' report walks it) after the shim is
    // gone. Lock order is always CACHE then PATH_LOCK (a test holding
    // PATH_LOCK calls `forget_cache()`, which takes CACHE first).
    #[cfg(test)]
    let _path_guard = crate::bin::path_lock();
    let mut cached = CACHE.lock().unwrap_or_else(|poison| poison.into_inner());
    if let Some((at, ref found)) = *cached
        && at.elapsed() < CACHE_TTL
    {
        return found.clone();
    }
    let found = run_probe();
    *cached = Some((Instant::now(), found.clone()));
    found
}

/// Drop the cached probe so the next [`probe`]/[`capability`] asks `gh` again.
/// Used when a `gh` call fails in a way that says the cache is out of date
/// (see [`classify`]); tests use it to isolate themselves.
pub fn forget_cache() {
    *CACHE.lock().unwrap_or_else(|poison| poison.into_inner()) = None;
}

/// The full answer for one repo: `gh`'s usability *and* whether `repo` has any
/// GitHub remote at all.
///
/// A missing/broken/signed-out `gh` is reported first, for every repo: that is
/// the state worth surfacing wherever the user is, and it is the answer
/// Settings shows. For a usable `gh`, a repo that definitely has no GitHub
/// remote is downgraded to [`GhState::NoRemote`] — the reason a PR tab
/// legitimately won't appear, and not something to warn about. A repo that
/// can't be inspected (a path that doesn't exist yet, no `git`) keeps the `gh`
/// answer alone: "couldn't look" must not be reported as "no GitHub remote".
pub fn capability(repo: impl AsRef<Path>) -> GithubCapability {
    let repo = repo.as_ref();
    let mut found = probe();
    if found.state == GhState::Ready
        && !repo.as_os_str().is_empty()
        && github_remotes(repo) == Some(0)
    {
        found.state = GhState::NoRemote;
        found.detail =
            "This repository has no GitHub remote, so pull requests aren't available for it."
                .to_string();
        found.account = None;
    }
    found
}

/// Whether `repo` has a GitHub remote: `Some(true)`/`Some(false)` when its
/// remotes could be read, `None` when they couldn't (not a repo, no `git`).
/// Exposed next to [`capability`] for callers that already know `gh` is
/// unusable — `capability` only downgrades a *ready* probe, so the remote half
/// has to be askable on its own (see `diagnostics`' project warning).
pub fn has_github_remote(repo: &Path) -> Option<bool> {
    github_remotes(repo).map(|count| count > 0)
}

/// How many of `repo`'s remotes point at GitHub: `Some(0)` when the repo has
/// remotes (or none at all) and none of them are GitHub's, and `None` when
/// that can't be determined — not a repo, no `git`, an unreadable directory.
fn github_remotes(repo: &Path) -> Option<usize> {
    // Every remote, not just `origin`: a project whose GitHub remote is named
    // `upstream` has PRs too. Counting names (not URLs) keeps a remote with a
    // distinct push URL from counting twice.
    let all = std::process::Command::new("git")
        .args(["remote"])
        .current_dir(repo)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !all.status.success() {
        return None;
    }
    let names: Vec<String> = String::from_utf8_lossy(&all.stdout)
        .lines()
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(str::to_string)
        .collect();
    if names.is_empty() {
        // A local repo that was never given a remote: definitively not a
        // GitHub project.
        return Some(0);
    }
    let mut github = 0;
    for name in names {
        let Ok(url) = std::process::Command::new("git")
            .args(["remote", "get-url", &name])
            .current_dir(repo)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            continue;
        };
        if url.status.success() && is_github_url(&String::from_utf8_lossy(&url.stdout)) {
            github += 1;
        }
    }
    Some(github)
}

/// Whether a git remote URL points at GitHub — `https://github.com/…`,
/// `git@github.com:owner/repo.git`, `ssh://git@github.com/owner/repo`.
///
/// A host that isn't a known non-GitHub forge is also accepted: GitHub
/// Enterprise remotes (`ghe.example.com`) are ordinary `gh` hosts, and hiding
/// a worktree's PR tab because its hostname isn't `github.com` would be the
/// wrong default. `gh pr view` is the real authority once asked.
fn is_github_url(raw: &str) -> bool {
    let lowered = raw.trim().to_lowercase();
    if lowered.contains("github.com") {
        return true;
    }
    let looks_remote = lowered.starts_with("http://")
        || lowered.starts_with("https://")
        || lowered.starts_with("ssh://")
        || lowered.starts_with("git://")
        || (lowered.contains('@') && lowered.contains(':'));
    if !looks_remote {
        // A plain filesystem path (a test fixture, a bare repo on disk) is not
        // GitHub under any spelling.
        return false;
    }
    const NOT_GITHUB: &[&str] = &[
        "gitlab.com",
        "bitbucket.org",
        "codeberg.org",
        "sr.ht",
        "gitea.com",
        "dev.azure.com",
        "visualstudio.com",
    ];
    !NOT_GITHUB.iter().any(|host| lowered.contains(host))
}

/// The account `gh auth status` lists, or `None` when it lists none or several.
/// The output shape is `  ✓ Logged in to github.com account octocat (…)`, and
/// older releases used `  - user: octocat`, so both markers are accepted. Two
/// accounts ⇒ `None`: `gh pr view` applies its own active-account rules, which
/// corral shouldn't pretend to reproduce.
fn signed_in_account(text: &str) -> Option<String> {
    let mut found: Option<String> = None;
    for line in text.lines() {
        let login = match line.split_once(" account ") {
            Some((_, rest)) => Some(first_token(rest)),
            None => line.split_once("user:").map(|(_, rest)| first_token(rest)),
        };
        let Some(login) = login.filter(|l| !l.is_empty()) else {
            continue;
        };
        if found.as_ref().is_some_and(|seen| *seen != login) {
            // Two distinct accounts: naming one would be a guess.
            return None;
        }
        found = Some(login);
    }
    found
}

/// The first identifier-ish token of `text`, ignoring quotes and punctuation —
/// `octocat (keyring)` → `octocat`, `"hubot"` → `hubot`.
fn first_token(text: &str) -> String {
    text.trim()
        .trim_start_matches(['"', '\''])
        .split(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == '(')
        .next()
        .unwrap_or_default()
        .trim_end_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_'))
        .to_string()
}

/// Whether `gh`'s failure text means "not signed in" rather than something
/// to report verbatim.
fn looks_unauthenticated(text: &str) -> bool {
    let lowered = text.to_lowercase();
    lowered.contains("not logged in")
        || lowered.contains("no accounts")
        || lowered.contains("authentication required")
        || lowered.contains("no oauth token")
        || lowered.contains("bad credentials")
        || lowered.contains("authentication failed")
        // Releases disagree on the wording, and a hosts.yml with no hosts is
        // reported this way too — signing in is the documented fix for both.
        || lowered.contains("gh auth login")
        || lowered.contains("hosts.yml")
}

/// Run `gh` once with both streams merged. `gh` splits its output across
/// streams (`--version` on stdout, `auth status`'s accounts on stderr), and
/// every caller here wants "whatever it said".
///
/// Bounded by [`PROBE_TIMEOUT`]. On a nonzero exit the error carries the text
/// (stderr preferred), because both the classification above and `doctor`'s
/// rendering need it.
fn capture(bin: &Path, args: &[&str]) -> Result<String, String> {
    capture_bounded(bin, args, PROBE_TIMEOUT)
}

/// [`capture`] with an explicit deadline, for callers whose command is a
/// network request ([`crate::issue`], via [`REQUEST_TIMEOUT`]).
pub fn capture_bounded(bin: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    use std::io::Read;
    use std::sync::mpsc;

    let mut child = std::process::Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| match err.kind() {
            ErrorKind::PermissionDenied => "permission denied".to_string(),
            _ => err.to_string(),
        })?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    // Drain both pipes while the child runs: a wedged `gh` that writes past
    // the pipe buffer would otherwise block on its own write until the
    // deadline, and a fast one is never delayed by our read.
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        let _ = tx.send(out);
    });
    let (etx, erx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut err = Vec::new();
        let _ = stderr.read_to_end(&mut err);
        let _ = etx.send(err);
    });

    let status = wait_bounded(&mut child, timeout)?;
    let out = rx.recv_timeout(timeout).unwrap_or_default();
    let err = erx.recv_timeout(timeout).unwrap_or_default();
    let out = String::from_utf8_lossy(&out).trim().to_string();
    let err = String::from_utf8_lossy(&err).trim().to_string();
    if status.success() {
        Ok(match (out.is_empty(), err.is_empty()) {
            (true, _) => err,
            (false, true) => out,
            (false, false) => format!("{out}\n{err}"),
        })
    } else {
        Err(if err.is_empty() { out } else { err })
    }
}

/// Why a [`run_bounded`] invocation failed.
///
/// `Spawn` keeps the underlying `io::Error` rather than flattening it to a
/// string: the caller turns it back into `Error::Io`, which is what
/// [`classify`] (and the pane's "GitHub CLI not found" notice, the cached
/// probe invalidation) recognises, and keeps the error *kind* (not a
/// misleading "gh failed: permission denied" for an unreadable `current_dir`).
/// `Failed` is a process that *did* run and reported a failure on stderr (or
/// non-JSON stdout). `Exited` is the fallback when it exited non-zero (or was
/// signalled) without saying anything — an outcome that is *unknown* rather
/// than a reported rejection. `TimedOut` is the deadline passing (or a
/// grandchild keeping the output pipes open past it): likewise unknown.
#[derive(Debug)]
pub enum GhRunError {
    Spawn(std::io::Error),
    Failed(String),
    Exited(String),
    TimedOut(String),
}

impl std::fmt::Display for GhRunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GhRunError::Spawn(err) => write!(f, "{err}"),
            GhRunError::Failed(text) | GhRunError::Exited(text) | GhRunError::TimedOut(text) => {
                f.write_str(text)
            }
        }
    }
}

impl GhRunError {
    /// The `corral_core::Error` a caller should surface: spawn failures stay
    /// `Error::Io` (so `classify` still sees `NotFound` as a missing `gh` and
    /// drops the probe cache), process failures become `Error::Gh` with the
    /// command and its message.
    pub fn into_error(self, command: &str) -> Error {
        match self {
            GhRunError::Spawn(err) => Error::Io(err),
            GhRunError::Failed(stderr)
            | GhRunError::Exited(stderr)
            | GhRunError::TimedOut(stderr) => Error::Gh {
                command: command.to_string(),
                stderr,
            },
        }
    }
}

/// One `gh` invocation for a network request that wants stdout and stderr
/// kept apart (`gh`'s JSON goes to stdout, its warnings/diagnostics to
/// stderr), bounded by [`REQUEST_TIMEOUT`].
///
/// `stdin` is `/dev/null` on purpose: `gh` starts interactive prompts when
/// it has a terminal, and a spawned child that inherits nothing still
/// shouldn't be given a stream that can never answer one. `current_dir(dir)`
/// is how `gh` finds the repository, so the caller passes the worktree.
///
/// Returns `(stdout, stderr)` on a zero exit, or a [`GhRunError`]: `Spawn`
/// when the process couldn't start (missing `gh`, unreadable `dir`), `Failed`
/// with the trimmed error text (stderr preferred, since that's where `gh`
/// puts what went wrong) otherwise. A wedged connection fails at the deadline
/// with a message naming the timeout instead of pinning a worker thread.
pub fn run_bounded(dir: &Path, args: &[&str]) -> Result<(String, String), GhRunError> {
    run_bounded_with(dir, "gh", args, REQUEST_TIMEOUT)
}

/// Like [`run_bounded`], but for a command whose stdout is binary (a `gh api`
/// endpoint returning an image, say): returns the raw stdout bytes untouched
/// instead of decoding them as UTF-8. Decoding a PNG/JPEG with
/// `from_utf8_lossy` would replace every invalid byte with U+FFFD and corrupt
/// the image before anything could base64-encode it.
///
/// Failure reporting is the same as [`run_bounded`]'s, except a non-zero exit
/// with empty stderr reports `Exited(code)` rather than trying to present
/// stdout as a text message (it isn't text).
pub fn run_bounded_bytes(dir: &Path, args: &[&str]) -> Result<(Vec<u8>, String), GhRunError> {
    run_bounded_bytes_with(dir, "gh", args, REQUEST_TIMEOUT)
}

/// [`run_bounded_bytes`] parameterised on binary/timeout for tests.
fn run_bounded_bytes_with(
    dir: &Path,
    bin: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<(Vec<u8>, String), GhRunError> {
    let (out, err) = run_bounded_raw(dir, bin, args, timeout)?;
    Ok((out, String::from_utf8_lossy(&err).trim().to_string()))
}

/// [`run_bounded`]'s body, parameterised on the binary and deadline so tests
/// can exercise the timeout without waiting out the real one. Returns raw
/// stdout bytes and raw stderr bytes; [`run_bounded`] decodes them and applies
/// the exit-status rules, [`run_bounded_bytes`] keeps stdout raw.
fn run_bounded_raw(
    dir: &Path,
    bin: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<(Vec<u8>, Vec<u8>), GhRunError> {
    use std::io::Read;
    use std::sync::mpsc;

    let mut child = std::process::Command::new(bin)
        .args(args)
        .current_dir(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(GhRunError::Spawn)?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    // Drain both pipes while the child runs: a wedged `gh` that writes past
    // the pipe buffer would otherwise block on its own write until the
    // deadline, and a fast one is never delayed by our read.
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = stdout.read_to_end(&mut out);
        let _ = tx.send(out);
    });
    let (etx, erx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut err = Vec::new();
        let _ = stderr.read_to_end(&mut err);
        let _ = etx.send(err);
    });

    let deadline = Instant::now() + timeout;
    let command = args.first().copied().unwrap_or_default();
    let status = wait_bounded(&mut child, timeout)
        .map_err(|e| GhRunError::TimedOut(format!("`{bin} {command}`: {e}")))?;
    // The pipes share the *same* deadline as the wait: a grandchild that
    // inherited stdout/stderr (a credential helper, a pager) can keep the
    // pipe open after the child exited. Waiting another full timeout would
    // double the bound, and treating the timeout as empty output would
    // turn it into a confusing parse error — so it is an error of its own.
    let remain = || deadline.saturating_duration_since(Instant::now());
    let out = rx.recv_timeout(remain()).ok();
    let err = erx.recv_timeout(remain()).ok();
    let (Some(out), Some(err)) = (out, err) else {
        return Err(GhRunError::TimedOut(format!(
            "`{bin} {command}`: output still open {}s after it exited",
            timeout.as_secs().max(1)
        )));
    };
    if status.success() {
        return Ok((out, err));
    }
    let err_text = String::from_utf8_lossy(&err).trim().to_string();
    let out_text = String::from_utf8_lossy(&out).trim().to_string();
    if !err_text.is_empty() {
        Err(GhRunError::Failed(err_text))
    } else if !out_text.is_empty()
        && !(outputs_json_on_success(args) && looks_like_json_payload(&out_text))
    {
        // Some tools write their failure to stdout; keep it as the reason
        // when there is no stderr. The one exception is a command whose
        // *successful* stdout is JSON (`gh pr view --json`, `gh api`, …): a
        // JSON-looking payload there is its answer shape, not a reason, so
        // fall through to the exit status (its error, when it has one, is on
        // stderr — which the branch above already preferred).
        Err(GhRunError::Failed(out_text))
    } else {
        Err(GhRunError::Exited(match status.code() {
            Some(code) => format!("exited with status {code}"),
            None => "terminated by a signal".to_string(),
        }))
    }
}

/// [`run_bounded`] over [`run_bounded_raw`]: decodes stdout/stderr as UTF-8
/// (lossy) and returns them trimmed on success.
fn run_bounded_with(
    dir: &Path,
    bin: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<(String, String), GhRunError> {
    let (out, err) = run_bounded_raw(dir, bin, args, timeout)?;
    Ok((
        String::from_utf8_lossy(&out).trim().to_string(),
        String::from_utf8_lossy(&err).trim().to_string(),
    ))
}

/// Whether the command prints JSON on success, so that a JSON-looking stdout
/// on a non-zero exit is its payload shape rather than a failure reason.
fn outputs_json_on_success(args: &[&str]) -> bool {
    args.contains(&"--json") || args.first() == Some(&"api")
}

/// Whether `text` begins like a JSON object or array — a payload shape
/// rather than a free-text error message.
fn looks_like_json_payload(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with('{') || t.starts_with('[')
}

/// `child.wait()` bounded by `timeout`, killing and reaping on expiry so no
/// zombie is left behind.
pub fn wait_bounded(
    child: &mut std::process::Child,
    timeout: Duration,
) -> Result<std::process::ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {}
            Err(err) => return Err(err.to_string()),
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("no answer within {}s", timeout.as_secs().max(1)));
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// `gh version 2.105.0 (2026-11-18)` → `2.105.0`. Same rule as
/// `diagnostics::clean_version` (first token starting with a digit, minus a
/// leading `v`), kept local so this module doesn't depend on the doctor
/// report's rendering helpers.
fn clean_version(raw: &str) -> String {
    let line = raw.lines().next().unwrap_or_default().trim();
    line.split_whitespace()
        .find(|tok| {
            tok.trim_start_matches('v')
                .starts_with(|c: char| c.is_ascii_digit())
        })
        .unwrap_or(line)
        .trim_start_matches('v')
        .to_string()
}

/// [`classify`] for `gh`'s error text alone, for call sites that shell out
/// themselves ([`crate::issue`]) rather than producing an [`Error`] first.
pub fn classify_text(text: &str) -> Option<GhState> {
    if looks_unauthenticated(text) {
        forget_cache();
        return Some(GhState::Unauthenticated);
    }
    None
}

/// The human-readable explanation for a classified failure: what to do about
/// a `gh` that's missing or signed out, in the same words the picker's empty
/// state uses. `None` when the error isn't about `gh` at all, or about a
/// problem the user can't sign in to fix (`Ready`/`NoRemote`).
///
/// Only `Unauthenticated` is reachable today — [`crate::issue`] is the only
/// caller, and it classifies through [`classify_text`], which only ever
/// answers that. The other arms are here so a future caller that classifies
/// more states gets a sentence rather than a `None`.
pub fn remedy(state: GhState) -> Option<&'static str> {
    match state {
        GhState::Missing => {
            Some("GitHub issues need the `gh` CLI. Install it, then reopen this picker.")
        }
        GhState::Unauthenticated => Some(
            "`gh` is installed but not signed in. Run `gh auth login`, then reopen this picker.",
        ),
        GhState::Broken => Some("The `gh` CLI can't run on this machine."),
        GhState::Ready | GhState::NoRemote => None,
    }
}

/// What a failed `gh` call says about `gh` itself, so a surface that already
/// failed can explain *why* without a second probe. `None` means the error is
/// not about `gh`'s installation or auth (a bad PR number, a timeout) and the
/// caller should treat it as an ordinary failure.
///
/// A `Gh` error carrying `gh`'s own "not signed in" text is the same question
/// [`classify_text`] answers; routing it through there keeps one rule, and
/// that path drops the cached probe too.
pub fn classify(err: &Error) -> Option<GhState> {
    // A request failure from `crate::issue` is a `Gh` error whose stderr is
    // `gh`'s own text (or our capability sentence), so the same rules apply.
    if let Error::Gh { stderr, .. } = err
        && let Some(state) = classify_text(stderr)
    {
        return Some(state);
    }
    match err {
        Error::Io(io) if io.kind() == ErrorKind::NotFound => {
            forget_cache();
            Some(GhState::Missing)
        }
        // `Error::Gh` is handled above via `classify_text`.
        Error::Gh { .. } => None,
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_bounded_bytes_returns_raw_binary_stdout_untouched() {
        // Bytes that aren't valid UTF-8 (like a PNG's signature plus body):
        // run_bounded's from_utf8_lossy would turn the high bytes into U+FFFD,
        // so a GitHub-hosted image would be corrupted before base64 encoding.
        // run_bounded_bytes must hand back the exact bytes.
        let dir = std::env::temp_dir();
        // `sh`'s printf understands octal escapes for arbitrary bytes.
        let (out, err) = run_bounded_bytes_with(
            &dir,
            "sh",
            &["-c", "printf '\\211PNG\\r\\n\\032\\n\\377\\376'"],
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(out, b"\x89PNG\r\n\x1a\n\xff\xfe");
        assert_eq!(err, "");
    }

    #[test]
    fn run_bounded_bytes_reports_stderr_on_a_nonzero_exit() {
        let dir = std::env::temp_dir();
        let err = run_bounded_bytes_with(
            &dir,
            "sh",
            &["-c", "echo 'not found' >&2; exit 1"],
            Duration::from_secs(5),
        )
        .unwrap_err()
        .to_string();
        assert_eq!(err, "not found");
    }

    #[test]
    fn run_bounded_keeps_stdout_and_stderr_apart() {
        let dir = std::env::temp_dir();
        // `sh -c` (not `gh`) through the shared runner: stdout is the answer,
        // stderr is a warning that must not be merged into it.
        let (out, err) = run_bounded_with(
            &dir,
            "sh",
            &["-c", "echo '{\"ok\":true}'; echo 'warning' >&2"],
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(out, "{\"ok\":true}");
        assert_eq!(err, "warning");
    }

    #[test]
    fn run_bounded_reports_the_error_text_on_a_nonzero_exit() {
        let dir = std::env::temp_dir();
        let err = run_bounded_with(
            &dir,
            "sh",
            &["-c", "echo 'nope' >&2; exit 1"],
            Duration::from_secs(5),
        )
        .unwrap_err()
        .to_string();
        assert_eq!(err, "nope");
    }

    #[test]
    fn run_bounded_fails_at_the_deadline_instead_of_hanging() {
        let dir = std::env::temp_dir();
        let started = std::time::Instant::now();
        let err = run_bounded_with(&dir, "sh", &["-c", "sleep 10"], Duration::from_millis(100))
            .unwrap_err()
            .to_string();
        assert!(err.contains("no answer within"), "unexpected error: {err}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn run_bounded_shares_one_deadline_when_a_grandchild_holds_the_pipe() {
        // The child exits 0 immediately, but a background grandchild
        // inherits stdout and sleeps on: the drain must not wait another
        // full deadline (doubling the bound) and must report it as an error,
        // not hand back the child's empty success output.
        let dir = std::env::temp_dir();
        let started = std::time::Instant::now();
        let err = run_bounded_with(
            &dir,
            "sh",
            &["-c", "sleep 5 & echo ok; exit 0"],
            Duration::from_millis(200),
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("still open"), "unexpected error: {err}");
        assert!(started.elapsed() < Duration::from_millis(1500));
    }

    #[test]
    fn run_bounded_does_not_present_stdout_json_as_an_error_message() {
        // A non-zero exit with no stderr must not surface the JSON payload of
        // a JSON-output command (`--json` / `api`) as the error text; fall
        // back to the exit status instead. `--json` sits after the script as
        // `$0` so the command still runs under `sh`.
        let dir = std::env::temp_dir();
        let err = run_bounded_with(
            &dir,
            "sh",
            &["-c", "echo '{\"number\":42}'; exit 3", "--json"],
            Duration::from_secs(5),
        )
        .unwrap_err();
        // A bare exit status is `Exited` (unknown outcome), not a `Failed`
        // rejection with a message — callers like `merge_pr` treat the two
        // differently.
        assert!(matches!(err, GhRunError::Exited(_)), "{err:?}");
        assert_eq!(err.to_string(), "exited with status 3");
    }

    #[test]
    fn run_bounded_keeps_json_stdout_as_the_reason_for_a_non_json_command() {
        // A command whose *successful* stdout is not JSON can report its
        // failure as a JSON body on stdout (e.g. an API error payload); that
        // text is the reason, not something to suppress.
        let dir = std::env::temp_dir();
        let err = run_bounded_with(
            &dir,
            "sh",
            &["-c", "echo '{\"message\":\"Not Found\"}'; exit 1"],
            Duration::from_secs(5),
        )
        .unwrap_err();
        assert!(matches!(err, GhRunError::Failed(_)), "{err:?}");
        assert_eq!(err.to_string(), "{\"message\":\"Not Found\"}");
    }

    #[test]
    fn run_bounded_keeps_non_json_stdout_as_the_reason_on_failure() {
        let dir = std::env::temp_dir();
        let err = run_bounded_with(
            &dir,
            "sh",
            &["-c", "echo 'something went wrong'; exit 1"],
            Duration::from_secs(5),
        )
        .unwrap_err()
        .to_string();
        assert_eq!(err, "something went wrong");
    }

    #[test]
    fn outputs_json_on_success_recognizes_the_json_commands() {
        assert!(outputs_json_on_success(&["pr", "view", "--json", "number"]));
        assert!(outputs_json_on_success(&["pr", "checks", "--json", "name"]));
        assert!(outputs_json_on_success(&[
            "api",
            "--hostname",
            "github.com"
        ]));
        assert!(!outputs_json_on_success(&["pr", "merge", "--merge"]));
        assert!(!outputs_json_on_success(&["pr", "ready"]));
        assert!(!outputs_json_on_success(&[
            "run",
            "view",
            "1",
            "--log-failed"
        ]));
    }

    #[test]
    fn run_bounded_keeps_spawn_failures_as_io_errors() {
        // A binary that isn't there is a spawn failure (`NotFound`), not a
        // `gh`-shaped failure: the caller turns it back into `Error::Io` so
        // `classify` still reads it as `Missing` (and drops the cached probe).
        let dir = std::env::temp_dir();
        let err = run_bounded_with(&dir, "corral-no-such-binary", &[], Duration::from_secs(5))
            .unwrap_err();
        match err {
            GhRunError::Spawn(io) => assert_eq!(io.kind(), ErrorKind::NotFound),
            other => panic!("expected a spawn failure, got: {other}"),
        }

        // An unreadable `current_dir` is also a spawn failure (kept as its
        // io kind), not a "gh failed: permission denied".
        let missing = std::env::temp_dir().join("corral-run-bounded-no-such-dir");
        let _ = std::fs::remove_dir_all(&missing);
        let err =
            run_bounded_with(&missing, "sh", &["-c", "true"], Duration::from_secs(5)).unwrap_err();
        match err {
            GhRunError::Spawn(io) => assert_eq!(io.kind(), ErrorKind::NotFound),
            other => panic!("expected a spawn failure, got: {other}"),
        }
    }

    #[test]
    fn gh_run_error_into_error_preserves_the_failure_kind() {
        let spawn = GhRunError::Spawn(std::io::Error::from(ErrorKind::NotFound));
        assert!(matches!(spawn.into_error("gh pr view"), Error::Io(_)));
        assert_eq!(
            classify(&GhRunError::Spawn(std::io::Error::from(ErrorKind::NotFound)).into_error("x")),
            Some(GhState::Missing)
        );
        let timed_out = GhRunError::TimedOut("no answer within 20s".to_string());
        match timed_out.into_error("gh pr merge") {
            Error::Gh { command, stderr } => {
                assert_eq!(command, "gh pr merge");
                assert_eq!(stderr, "no answer within 20s");
            }
            other => panic!("expected Error::Gh, got {other:?}"),
        }
    }

    fn git_run(dir: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(status.status.success(), "{args:?}: {status:?}");
    }

    #[test]
    fn github_urls_are_recognized_in_every_spelling() {
        for url in [
            "https://github.com/nnthnn/corral.git",
            "https://github.com/nnthnn/corral",
            "git@github.com:nnthnn/corral.git",
            "ssh://git@github.com/nnthnn/corral",
            "git://github.com/nnthnn/corral.git",
            "https://GitHub.com/Nnthnn/Corral\n",
        ] {
            assert!(is_github_url(url), "{url} should count as GitHub");
        }
    }

    #[test]
    fn other_forges_and_plain_paths_are_not_github() {
        for url in [
            "/tmp/origin.git",
            "../origin.git",
            "https://gitlab.com/owner/repo.git",
            "git@gitlab.com:owner/repo.git",
            "https://bitbucket.org/owner/repo",
            "ssh://git@codeberg.org/owner/repo",
            "https://dev.azure.com/org/project/_git/repo",
        ] {
            assert!(!is_github_url(url), "{url} should not count as GitHub");
        }
    }

    #[test]
    fn an_enterprise_host_is_assumed_to_be_github() {
        // `gh pr view` is the authority once asked; hiding the PR tab because
        // the hostname isn't github.com would be the wrong default.
        assert!(is_github_url("git@github.example.com:owner/repo.git"));
        assert!(is_github_url("https://ghe.corp.internal/owner/repo"));
    }

    #[test]
    fn classify_text_reads_real_gh_auth_failures_and_ignores_others() {
        // `gh issue list` with a revoked token prints exactly this (checked
        // against gh 2.106.1).
        assert_eq!(
            classify_text(
                "HTTP 401: Bad credentials (https://api.github.com/graphql)\nRun `gh auth login` to authenticate."
            ),
            Some(GhState::Unauthenticated)
        );
        for other in [
            "HTTP 404: Not Found",
            "no git remotes found",
            "no answers within 20s",
            "",
        ] {
            assert_eq!(classify_text(other), None, "{other:?}");
        }
    }

    #[test]
    fn classify_still_reads_a_gh_error_through_the_shared_rule() {
        // `checks.rs` hands `classify` a failed `gh` command; the message goes
        // through the same `classify_text` rule, cache drop included.
        let err = Error::Gh {
            command: "gh pr checks".into(),
            stderr: "HTTP 401: Bad credentials".into(),
        };
        assert_eq!(classify(&err), Some(GhState::Unauthenticated));
        // A timeout is not a `gh` problem.
        let err = Error::Gh {
            command: "gh issue list".into(),
            stderr: "no answer within 20s".into(),
        };
        assert_eq!(classify(&err), None);
    }

    #[test]
    fn remedy_names_the_fix_and_nothing_for_a_healthy_gh() {
        let sign_in = remedy(GhState::Unauthenticated).unwrap();
        assert!(sign_in.contains("gh auth login"), "{sign_in}");
        assert!(remedy(GhState::Missing).unwrap().contains("`gh` CLI"));
        assert_eq!(remedy(GhState::Ready), None);
        // No remote is not a `gh` problem to fix.
        assert_eq!(remedy(GhState::NoRemote), None);
    }

    #[test]
    fn signed_in_account_reads_ghs_current_output_shape() {
        let text = "github.com\n  ✓ Logged in to github.com account octocat (/home/a/.config/gh/hosts.yml)\n  - Active account: true\n  - Git operations protocol: ssh\n  - Token: gho_****\n  - Token scopes: 'gist', 'read:org', 'repo'\n";
        assert_eq!(signed_in_account(text).as_deref(), Some("octocat"));
    }

    #[test]
    fn signed_in_account_reads_ghs_older_user_shape() {
        assert_eq!(
            signed_in_account("  - user: octocat\n  - token: gho_x\n").as_deref(),
            Some("octocat")
        );
    }

    #[test]
    fn signed_in_account_prefers_nothing_over_a_guess_for_several_accounts() {
        let text = "  ✓ Logged in to github.com account octocat (keyring)\n  ✓ Logged in to github.com account hubot (keyring)\n";
        assert_eq!(signed_in_account(text), None);
        // The same account listed for two hosts (one person, one account) is
        // still one name to show.
        let text = "  ✓ Logged in to github.com account octocat (keyring)\n  ✓ Logged in to ghe.corp account octocat (keyring)\n";
        assert_eq!(signed_in_account(text).as_deref(), Some("octocat"));
    }

    #[test]
    fn signed_in_account_ignores_text_without_an_account() {
        assert_eq!(signed_in_account("github.com\n  X not logged in"), None);
    }

    #[test]
    fn auth_failures_are_recognized_across_gh_wordings() {
        for text in [
            "You are not logged into any GitHub hosts. Run gh auth login to authenticate.",
            "no accounts found in the keyring",
            "HTTP 401: Bad credentials (https://api.github.com/graphql)",
            "To get started with GitHub CLI, please run:  gh auth login",
        ] {
            assert!(looks_unauthenticated(text), "{text:?}");
        }
        assert!(!looks_unauthenticated("dial tcp: i/o timeout"));
        assert!(!looks_unauthenticated("no pull requests found"));
    }

    #[test]
    fn a_missing_gh_binary_is_classified_as_missing() {
        let err = Error::Io(std::io::Error::from(ErrorKind::NotFound));
        assert_eq!(classify(&err), Some(GhState::Missing));
        // A failure that says nothing about gh's installation stays unknown.
        let err = Error::Io(std::io::Error::from(ErrorKind::ConnectionReset));
        assert_eq!(classify(&err), None);
    }

    #[test]
    fn an_unauthenticated_gh_error_is_classified() {
        let err = Error::Gh {
            command: "gh pr view".into(),
            stderr: "To get started with GitHub CLI, please run:  gh auth login".into(),
        };
        assert_eq!(classify(&err), Some(GhState::Unauthenticated));
        let err = Error::Gh {
            command: "gh pr view".into(),
            stderr: "no pull requests found".into(),
        };
        assert_eq!(classify(&err), None);
    }

    #[test]
    fn versions_are_cleaned_like_the_doctor_report() {
        assert_eq!(clean_version("gh version 2.105.0 (2026-11-18)"), "2.105.0");
        assert_eq!(clean_version("gh version 2.40.0\n"), "2.40.0");
    }

    #[test]
    fn a_repo_with_only_local_remotes_has_no_github_remote() {
        let dir = tempfile::tempdir().unwrap();
        git_run(dir.path(), &["init", "--quiet"]);
        git_run(dir.path(), &["remote", "add", "origin", "/tmp/origin.git"]);
        assert_eq!(github_remotes(dir.path()), Some(0));
    }

    #[test]
    fn a_github_remote_counts_even_when_it_is_not_named_origin() {
        // A project whose GitHub remote is `upstream` has PRs too; an
        // `origin`-only check would hide the PR tab for it.
        let dir = tempfile::tempdir().unwrap();
        git_run(dir.path(), &["init", "--quiet"]);
        git_run(
            dir.path(),
            &["remote", "add", "upstream", "https://github.com/o/r.git"],
        );
        git_run(dir.path(), &["remote", "add", "origin", "/tmp/origin.git"]);
        assert_eq!(github_remotes(dir.path()), Some(1));
    }

    #[test]
    fn a_repo_with_no_remote_at_all_is_definitely_not_github() {
        let dir = tempfile::tempdir().unwrap();
        git_run(dir.path(), &["init", "--quiet"]);
        assert_eq!(github_remotes(dir.path()), Some(0));
    }

    #[test]
    fn a_non_repo_is_unknown_rather_than_no_remote() {
        // "Couldn't look" must not be reported as "no GitHub remote": that
        // would caption a real gh failure as a benign one.
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(github_remotes(dir.path()), None);
    }

    #[test]
    fn needs_gh_excludes_the_benign_states() {
        let mut found = GithubCapability {
            state: GhState::Ready,
            path: None,
            version: None,
            detail: String::new(),
            account: None,
        };
        assert!(!found.needs_gh());
        found.state = GhState::NoRemote;
        assert!(!found.needs_gh());
        for state in [GhState::Missing, GhState::Unauthenticated, GhState::Broken] {
            found.state = state;
            assert!(found.needs_gh(), "{state:?}");
        }
    }
}
