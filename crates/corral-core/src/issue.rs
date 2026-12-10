//! GitHub issues for the ticket picker, via the `gh` CLI.
//!
//! The same shape as [`crate::linear`] — a small typed client the app calls
//! behind `spawn_blocking` — but there is no credential to handle: `gh` owns
//! auth (`gh auth login`), exactly as it does for every PR feature. corral just
//! drives it from inside the worktree, so `gh` resolves the repo itself (the
//! project's GitHub remote) instead of corral parsing a remote URL.
//!
//! What gates the calls is [`GithubCapability`], the probe DEV-69 introduced.
//! Every entry point takes one, asks it first, and reports a not-ready answer
//! as `Error::Gh` carrying the capability's own sentence — so the UI shows the
//! same "install `gh`" / "sign in" reason Settings and the PR pane show, rather
//! than an empty list with no explanation. That also keeps `gh` optional: a
//! caller that already knows GitHub is unusable never spawns a process.

use std::path::Path;
use std::process::Stdio;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::github::{self, GithubCapability};

/// A row in the picker: enough to choose an issue without fetching its body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GhIssueSummary {
    /// GitHub's repo-local number (`#123`), which is also what `gh issue view`
    /// takes.
    pub number: u64,
    pub title: String,
    /// `OPEN` / `CLOSED` as `gh` reports it.
    pub state: String,
    pub url: String,
    #[serde(default)]
    pub labels: Vec<String>,
}

/// A full issue, including the body attached to the agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GhIssue {
    pub number: u64,
    pub title: String,
    /// Markdown body. `None` when the issue has none.
    pub body: Option<String>,
    pub url: String,
    pub state: String,
    #[serde(default)]
    pub labels: Vec<String>,
    /// The author's login, when GitHub reported one.
    pub author: Option<String>,
}

/// `gh issue list --json …`'s shape. Field names are `gh`'s own (camelCase);
/// labels arrive as `{name,…}` objects even with `--json labels`.
#[derive(Deserialize)]
struct GhIssueListRow {
    number: u64,
    title: String,
    state: String,
    url: String,
    #[serde(default)]
    labels: Vec<GhLabel>,
    /// Issues a pull request closed. `gh issue list` hides these by default,
    /// but `--search` can surface one (an `is:closed` query, or a number), and
    /// it is never work to pick. Absent on older `gh` releases.
    #[serde(rename = "closedByPullRequestsReferences", default)]
    closed_by_prs: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct GhLabel {
    name: String,
}

/// `gh issue view --json …`'s shape. `author` is an object, or null for an
/// issue whose author account was deleted.
#[derive(Deserialize)]
struct GhIssueView {
    number: u64,
    title: String,
    /// `null` from GitHub when the body is empty.
    #[serde(default)]
    body: Option<String>,
    url: String,
    state: String,
    #[serde(default)]
    labels: Vec<GhLabel>,
    #[serde(default)]
    author: Option<GhAuthor>,
}

#[derive(Deserialize)]
struct GhAuthor {
    login: String,
}

impl GhIssueListRow {
    fn into_summary(self) -> Option<GhIssueSummary> {
        // `closedByPullRequestsReferences` is set on any issue a PR has ever
        // closed — including one reopened since. Only a CLOSED issue is
        // finished work; an open one that a PR once closed still needs doing.
        let closed_by_pr = !self.closed_by_prs.is_empty() && self.state != "OPEN";
        if closed_by_pr {
            return None;
        }
        Some(GhIssueSummary {
            number: self.number,
            title: self.title,
            state: self.state,
            url: self.url,
            labels: self.labels.into_iter().map(|l| l.name).collect(),
        })
    }
}

impl GhIssueView {
    fn into_issue(self) -> GhIssue {
        let body = self
            .body
            .map(|b| b.trim().to_string())
            .filter(|b| !b.is_empty());
        GhIssue {
            number: self.number,
            title: self.title,
            body,
            url: self.url,
            state: self.state,
            labels: self.labels.into_iter().map(|l| l.name).collect(),
            author: self.author.map(|a| a.login).filter(|l| !l.is_empty()),
        }
    }
}

/// Parse `gh issue list --json …`'s stdout, dropping PR-closed rows.
/// Separated from the process call so the wire shape is testable on its own.
fn issues_from_json(json: &str) -> Result<Vec<GhIssueSummary>> {
    let rows: Vec<GhIssueListRow> = serde_json::from_str(json)?;
    Ok(rows
        .into_iter()
        .filter_map(GhIssueListRow::into_summary)
        .collect())
}

/// Parse `gh issue view --json …`'s stdout.
fn issue_from_json(json: &str) -> Result<GhIssue> {
    let raw: GhIssueView = serde_json::from_str(json)?;
    Ok(raw.into_issue())
}

/// The picker's search text → a GitHub search query that stays inside open
/// issues. A bare number (or `#123`) becomes `#123`, which GitHub search reads
/// as a number — matching an issue *and* a PR with that number, so the
/// PR-closed row drop above still matters. Everything else is passed through
/// as free text, with `is:open` pinned in front so a query like `is:closed` or
/// `type:pr` can't turn the picker into a list of things to pick from.
fn search_query(term: &str) -> String {
    let term = term.trim();
    if term.is_empty() {
        return "is:open sort:updated".to_string();
    }
    let bare = term.strip_prefix('#').unwrap_or(term);
    if !bare.is_empty() && bare.chars().all(|c| c.is_ascii_digit()) {
        return format!("is:open #{bare}");
    }
    // `sort:updated` applied to a free-text search too, so the newest matches
    // come first rather than the most relevant-but-stale ones.
    format!("is:open sort:updated {term}")
}

/// Why a list/read can't be attempted for this repo, or `None` when it can.
/// `NoRemote` is the quiet case: nothing is broken, the repo just has no GitHub
/// issues to offer.
fn unusable(cap: &GithubCapability) -> Option<String> {
    if cap.is_usable() {
        return None;
    }
    Some(if cap.state == github::GhState::NoRemote {
        "This project has no GitHub remote, so it has no GitHub issues.".to_string()
    } else {
        cap.detail.clone()
    })
}

/// Run one `gh` command in `dir`, returning stdout. `gh` finds the repo from
/// the working directory.
///
/// Unlike [`github::capture`], stdout and stderr are kept apart: `gh`'s JSON
/// goes to stdout, and its warnings can go to stderr on a *successful* run, so
/// merging the two would corrupt the payload.
///
/// Bounded by [`github::REQUEST_TIMEOUT`]: a wedged `gh` must surface as an
/// error the picker can show, not as a spinner that never ends.
fn run_gh(dir: &Path, args: &[&str]) -> Result<String> {
    run_gh_bounded(dir, args)
}

/// `run_gh`'s body: spawn with both pipes drained, wait under the request
/// deadline, and keep stderr for the error.
fn run_gh_bounded(dir: &Path, args: &[&str]) -> Result<String> {
    use std::io::Read;
    use std::sync::mpsc;

    let mut child = std::process::Command::new("gh")
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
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
    let status =
        github::wait_bounded(&mut child, github::REQUEST_TIMEOUT).map_err(|e| Error::Gh {
            command: format!("gh {}", args.join(" ")),
            stderr: e,
        })?;
    let out = rx.recv_timeout(github::REQUEST_TIMEOUT).unwrap_or_default();
    let err = erx
        .recv_timeout(github::REQUEST_TIMEOUT)
        .unwrap_or_default();
    if !status.success() {
        let stderr = String::from_utf8_lossy(&err).trim().to_string();
        // A `gh` that lost its auth between the probe and this call gets the
        // same "sign in" sentence the picker's empty state uses, not raw
        // `HTTP 401` — the picker's next open is what would explain it.
        if let Some(state) = github::classify_text(&stderr)
            && let Some(remedy) = github::remedy(state)
        {
            return Err(Error::Gh {
                command: format!("gh {}", args.join(" ")),
                stderr: remedy.to_string(),
            });
        }
        return Err(Error::Gh {
            command: format!("gh {}", args.join(" ")),
            stderr: if stderr.is_empty() {
                "no output".to_string()
            } else {
                stderr
            },
        });
    }
    Ok(String::from_utf8(out)?)
}

/// Open issues of `dir`'s repo, most recently updated first. `query` is free
/// text (or an issue number) from the picker; empty lists recent open issues.
///
/// `gh issue list` sorts by newest *created* by default, which on any
/// established repo is a page of brand-new issues rather than the work people
/// are actually touching, so the empty query pins GitHub's `sort:updated` in
/// its search instead.
pub fn list_open_issues(
    cap: &GithubCapability,
    dir: &Path,
    query: &str,
    limit: u32,
) -> Result<Vec<GhIssueSummary>> {
    if let Some(reason) = unusable(cap) {
        return Err(Error::Gh {
            // Not run: the sentence is about the project's GitHub setup, not
            // a failure of `gh` itself, so it must not read as one.
            command: "gh issue list (not run)".to_string(),
            stderr: reason,
        });
    }
    let limit = limit.clamp(1, 100).to_string();
    let fields = "number,title,state,url,labels,closedByPullRequestsReferences";
    let search = search_query(query);
    let stdout = run_gh(
        dir,
        &[
            "issue", "list", "--json", fields, "-L", &limit, "--search", &search,
        ],
    )?;
    issues_from_json(&stdout)
}

/// One issue, including its body, for attaching to the agent.
pub fn read_issue(cap: &GithubCapability, dir: &Path, number: u64) -> Result<GhIssue> {
    if let Some(reason) = unusable(cap) {
        return Err(Error::Gh {
            command: "gh issue view (not run)".to_string(),
            stderr: reason,
        });
    }
    let number = number.to_string();
    let stdout = run_gh(
        dir,
        &[
            "issue",
            "view",
            &number,
            "--json",
            "number,title,body,state,url,labels,author",
        ],
    )?;
    issue_from_json(&stdout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ready() -> GithubCapability {
        GithubCapability {
            state: github::GhState::Ready,
            path: None,
            version: None,
            detail: String::new(),
            account: None,
        }
    }

    fn capacity(state: github::GhState, detail: &str) -> GithubCapability {
        GithubCapability {
            state,
            path: None,
            version: None,
            detail: detail.to_string(),
            account: None,
        }
    }

    #[test]
    fn parses_the_list_shape_and_drops_pr_closed_rows() {
        // Field names and nesting as `gh issue list --json` prints them. The
        // second issue was closed by a pull request, which `--search` can
        // return and which is never work to pick.
        let rows = json!([
            {
                "number": 42,
                "title": "Retry flaky push",
                "state": "OPEN",
                "url": "https://github.com/x/y/issues/42",
                "labels": [{"name": "bug"}, {"name": "ci"}],
                "closedByPullRequestsReferences": []
            },
            {
                "number": 41,
                "title": "Already fixed",
                "state": "CLOSED",
                "url": "https://github.com/x/y/issues/41",
                "labels": [],
                "closedByPullRequestsReferences": [
                    {"number": 9, "url": "https://github.com/x/y/pull/9"}
                ]
            },
            {
                "number": 43,
                "title": "Regressed after a PR closed it",
                "state": "OPEN",
                "url": "https://github.com/x/y/issues/43",
                "labels": [],
                "closedByPullRequestsReferences": [
                    {"number": 11, "url": "https://github.com/x/y/pull/11"}
                ]
            },
            {
                "number": 40,
                "title": "No labels key",
                "state": "OPEN",
                "url": "https://github.com/x/y/issues/40"
            }
        ]);
        let parsed = issues_from_json(&rows.to_string()).unwrap();
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].number, 42);
        assert_eq!(parsed[0].labels, vec!["bug", "ci"]);
        // An OPEN issue that a PR closed once and that has since been reopened
        // is still work to do: the reference alone must not hide it.
        assert_eq!(parsed[1].number, 43);
        // A missing `closedByPullRequestsReferences` (older `gh`) is "not
        // closed by a PR", not a parse failure.
        assert_eq!(parsed[2].number, 40);
        assert!(parsed[2].labels.is_empty());
    }

    #[test]
    fn parses_an_issue_body_and_empty_bodies() {
        let full = json!({
            "number": 7,
            "title": "T",
            "body": "## Context\n\nSteps",
            "state": "OPEN",
            "url": "https://github.com/x/y/issues/7",
            "labels": [{"name": "docs"}],
            "author": {"login": "octocat"}
        });
        let issue = issue_from_json(&full.to_string()).unwrap();
        assert_eq!(issue.body.as_deref(), Some("## Context\n\nSteps"));
        assert_eq!(issue.author.as_deref(), Some("octocat"));
        assert_eq!(issue.labels, vec!["docs"]);

        // GitHub sends `null` for an empty body, and `gh` can send a
        // whitespace-only one; both mean "no description".
        for body in [json!(null), json!("   ")] {
            let raw = json!({
                "number": 1, "title": "T", "body": body, "state": "OPEN",
                "url": "u", "labels": [], "author": null
            });
            assert_eq!(issue_from_json(&raw.to_string()).unwrap().body, None);
        }
    }

    #[test]
    fn search_keeps_the_query_inside_open_issues() {
        // The empty query is the recent list: newest *updated*, not newest
        // created (`gh issue list`'s own default), so people see the work
        // they're actually touching rather than a page of day-old filings.
        assert_eq!(search_query(""), "is:open sort:updated");
        assert_eq!(
            search_query("  retry push "),
            "is:open sort:updated retry push"
        );
        assert_eq!(search_query("123"), "is:open #123");
        assert_eq!(search_query("#123"), "is:open #123");
        // The number shortcut doesn't wait for two characters: a one-digit
        // issue number is a number, not free text.
        assert_eq!(search_query("7"), "is:open #7");
        assert_eq!(search_query("#7"), "is:open #7");
        // A user can't escape into a different state or into pull requests:
        // the pin goes in front, and GitHub search ANDs terms.
        assert_eq!(search_query("is:closed"), "is:open sort:updated is:closed");
    }

    #[test]
    fn a_not_ready_capability_fails_before_spawning_gh() {
        // A directory that doesn't exist: if a process were spawned, the error
        // would be an `Io` one from the spawn, not this `Gh`. So these assert
        // the short-circuit really is first.
        let dir = Path::new("/nonexistent/corral-issue-test");
        let missing = capacity(github::GhState::Missing, "Install `gh`.");
        let err = list_open_issues(&missing, dir, "", 10).unwrap_err();
        assert!(
            matches!(&err, Error::Gh { stderr, command } if stderr == "Install `gh`." && command.ends_with("(not run)")),
            "{err:?}"
        );
        let err = read_issue(&missing, dir, 1).unwrap_err();
        assert!(matches!(err, Error::Gh { .. }), "{err:?}");

        // No remote is the benign one: its own sentence, not the probe's.
        let no_remote = capacity(github::GhState::NoRemote, "");
        let err = list_open_issues(&no_remote, dir, "", 10).unwrap_err();
        assert!(
            matches!(&err, Error::Gh { stderr, .. } if stderr.contains("no GitHub remote")),
            "{err:?}"
        );
    }

    #[test]
    fn a_ready_capability_is_not_unusable() {
        assert_eq!(unusable(&ready()), None);
    }

    #[test]
    fn real_gh_output_parses() {
        // What `gh issue list --json …` printed during development (trimmed
        // of field noise), to catch a `gh` shape change early.
        let rows = json!([{
            "number": 3117,
            "title": "Feature: custom label",
            "state": "OPEN",
            "url": "https://github.com/cli/cli/issues/3117",
            "labels": [{"name": "enhancement"}],
            "closedByPullRequestsReferences": []
        }]);
        let parsed = issues_from_json(&rows.to_string()).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].number, 3117);
    }
}
