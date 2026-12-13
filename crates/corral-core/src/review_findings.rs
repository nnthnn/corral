//! Per-worktree code-review findings, published by the reviewing agent and
//! rendered inline in the Diff view — the local equivalent of PR review
//! comments, for work that isn't on a PR yet (or never will be).
//!
//! The agent writes findings through `set`; the UI reads them with `get`. They
//! live under `<data_root>/review_findings.json` keyed by the same
//! `<project>/<feature>` key every other per-worktree store uses, so they're
//! app state (never a tracked file in the repo, never a git-notes side
//! channel), and they're cleared with the rest of a worktree's state.
//!
//! Stored shape is a list, not a map, so a finding can repeat a `file:line`
//! (two problems on one line) and so order is the agent's — most severe
//! first, which is how the report orders them.

use serde::{Deserialize, Serialize};

use std::path::Path;

use crate::error::Result;
use crate::git;
use crate::keyed_store::KeyedStore;
use crate::paths::data_root;

/// One finding: where it is, how bad it is, and what it says.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    /// Repo-relative path, as the agent saw it in the diff.
    pub path: String,
    /// 1-based line on the *new* side of the diff (the line as it exists
    /// now). 0 or missing means "the file, not a line" — still rendered, at
    /// the top of the file.
    pub line: u32,
    /// `blocking` / `should-fix` / `question` — the same three severities the
    /// review report uses. Free-form to stay forward-compatible with a newer
    /// agent; unknown values render as a plain note.
    #[serde(default)]
    pub severity: String,
    /// Short title (the report's finding headline).
    pub title: String,
    /// The full body — consequence and suggested fix.
    #[serde(default)]
    pub body: String,
}

/// Why `corral review` rejected a finding — surfaced verbatim so the agent can
/// re-publish a corrected payload rather than leave a comment on the wrong
/// line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejected {
    /// The finding as published.
    pub finding: Finding,
    pub reason: String,
}

impl std::fmt::Display for Rejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let where_ = if self.finding.line > 0 {
            format!("{}:{}", self.finding.path, self.finding.line)
        } else {
            self.finding.path.clone()
        };
        write!(f, "{where_}: {}", self.reason)
    }
}

/// Store a payload after checking each finding (see [`validate`]).
///
/// The returned report's `stored` is false when *nothing* was stored: either
/// every finding was rejected — in which case the previous findings are left
/// alone, because a bad publish must not read as "this branch is clean" in
/// the Diff view — or the payload was empty, which is the documented way to
/// clear them. A partially valid publish stores the good findings, because
/// dropping a reviewer's real ones over a single bad `line` loses more than it
/// protects; the caller reports the rejected list.
pub fn publish(dir: &Path, key: &str, findings: Vec<Finding>) -> Result<PublishReport> {
    let Validated { accepted, rejected } = validate(dir, findings)?;
    let report = PublishReport {
        stored: false,
        accepted,
        rejected,
    };
    // Every finding rejected: the previous review stays put.
    if report.accepted.is_empty() && !report.rejected.is_empty() {
        return Ok(report);
    }
    set(key, report.accepted.clone())?;
    // A fresh review starts with everything visible: dismissing is a
    // per-finding UI action, not a permanent filter.
    undismiss_all(key)?;
    Ok(PublishReport {
        stored: true,
        ..report
    })
}

/// What [`validate`] found in a payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Validated {
    /// Findings that passed and will be stored.
    pub accepted: Vec<Finding>,
    /// Findings that didn't, each with the reason. Nothing is stored for
    /// these: a comment on a line that doesn't exist would render as a
    /// silently file-level note, which reads as "this is about the whole
    /// file" — a different claim from the one the agent made.
    pub rejected: Vec<Rejected>,
}

/// What [`publish`] did: the same split as [`Validated`], plus whether
/// anything reached the store at all.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishReport {
    /// Whether the store was written. False for a payload whose findings were
    /// *all* rejected (the previous findings survive), and for an empty one.
    pub stored: bool,
    pub accepted: Vec<Finding>,
    pub rejected: Vec<Rejected>,
}

/// The new-side lines a unified diff actually shows, so a finding's `line` can
/// be checked against them. Context and added lines count (`+`, ` `); removed
/// lines (`-`) and hunk headers do not — a finding's line describes the file
/// as it is now, and a removed line no longer exists there.
///
/// Parsed loosely on purpose: this runs on the agent's payload, not on git's
/// output, so an unexpected header is skipped rather than an error.
pub fn new_side_lines(diff: &str) -> std::collections::HashSet<u32> {
    use std::collections::HashSet;
    let mut lines = HashSet::new();
    let mut next = 0u32;
    for raw in diff.lines() {
        if let Some(header) = raw.strip_prefix("@@ ") {
            // `@@ -a,b +c,d @@` — start at c, then count the body's lines.
            next = header
                .split_once(" +")
                .and_then(|(_, rest)| rest.split(|c: char| !c.is_ascii_digit()).next())
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(0);
            continue;
        }
        // File headers and `\ No newline at end of file` aren't diff rows.
        if next == 0 || raw.starts_with("+++") || raw.starts_with("---") {
            continue;
        }
        match raw.chars().next() {
            Some('+') | Some(' ') => {
                lines.insert(next);
                next += 1;
            }
            Some('-') => {}
            // An empty line is a context line whose leading space got trimmed.
            None => {
                lines.insert(next);
                next += 1;
            }
            _ => {}
        }
    }
    lines
}

/// Check every finding against `git::branch_changes`'s file list and
/// `git::file_diff`'s unified diff, accepting the ones whose `line` is on the
/// new side. Runs before anything is stored (see [`Validated`]).
pub fn validate(dir: &Path, findings: Vec<Finding>) -> Result<Validated> {
    let known: std::collections::HashSet<String> = git::branch_changes(dir)?
        .files
        .into_iter()
        .map(|f| f.path)
        .collect();
    // Parse each file's diff once, not once per finding on it.
    let mut lines_by_file: std::collections::HashMap<String, std::collections::HashSet<u32>> =
        std::collections::HashMap::new();
    let mut accepted = Vec::with_capacity(findings.len());
    let mut rejected = Vec::new();
    for finding in findings {
        let reject = |reason: String| Rejected {
            finding: finding.clone(),
            reason,
        };
        // The path check comes first, for file-level findings too: `line: 0`
        // says "about the whole file", not "about the whole file, wherever
        // that is" — a typo'd path would otherwise land as a comment on a
        // file the diff never mentions, with nothing to show for it.
        if !known.contains(&finding.path) {
            rejected.push(reject(format!(
                "`{}` is not a changed file on this branch (paths are repo-relative, exactly as `git diff --name-only` shows them)",
                finding.path
            )));
            continue;
        }
        // The documented file-level form: about the whole file, so there is
        // no line to check. The path above is still checked.
        if finding.line == 0 {
            accepted.push(finding);
            continue;
        }
        let diff = match lines_by_file.entry(finding.path.clone()) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => {
                let diff = git::file_diff(dir, &finding.path)?;
                e.insert(new_side_lines(&diff))
            }
        };
        if diff.contains(&finding.line) {
            accepted.push(finding);
        } else {
            rejected.push(reject(format!(
                "line {} isn't a line the diff shows on the new side of `{}` — `line` is the 1-based line as the file now reads (a removed line is old-side, and no longer exists)",
                finding.line, finding.path
            )));
        }
    }
    Ok(Validated { accepted, rejected })
}

fn store() -> Result<KeyedStore<Vec<Finding>>> {
    Ok(KeyedStore::new(
        data_root()?,
        "review_findings.json",
        "review_findings",
        "findings",
    ))
}

/// Replace the findings for a worktree. An empty list clears them, matching
/// every other per-worktree store's "empty means forget" rule.
pub fn set(key: &str, findings: Vec<Finding>) -> Result<()> {
    let store = store()?;
    if findings.is_empty() {
        store.remove(key)
    } else {
        store.set(key, findings)
    }
}

/// The findings for a worktree, or an empty list if none are stored.
pub fn get(key: &str) -> Result<Vec<Finding>> {
    Ok(store()?.get(key)?.unwrap_or_default())
}

/// Forget the findings for several worktrees at once, in one locked write —
/// see [`crate::worktree::clear_worktree_state`].
pub fn remove_keys(keys: &[String]) -> Result<()> {
    store()?.remove_keys(keys)
}

/// Drop every stored finding list whose key starts with `prefix` — the
/// project teardown counterpart of [`remove_keys`] (see
/// `worktree::clear_project_state`). Returns how many were dropped.
pub fn remove_prefix(prefix: &str) -> Result<usize> {
    store()?.remove_prefix(prefix)
}

/// Drop every stored finding list whose key isn't in `live` (an orphaned
/// worktree), returning the number of entries dropped.
pub fn retain_keys(live: &std::collections::HashSet<String>) -> Result<usize> {
    store()?.retain_keys(live)
}

/// Per-worktree set of findings the user dismissed ("closed") in the UI. A
/// dismissed finding stays in `Finding`s — so nothing is lost and a re-publish
/// can be compared against it — but is filtered out of the Diff view. Kept in
/// its own store so dismissing never rewrites or races the review's findings.
pub fn dismissed(key: &str) -> Result<Vec<String>> {
    dismissed_store()?.get(key).map(|v| v.unwrap_or_default())
}

/// Mark one finding dismissed. Ids are stable per finding (see
/// [`finding_id`]), so the same finding re-published identically stays hidden.
pub fn dismiss(key: &str, id: &str) -> Result<()> {
    let store = dismissed_store()?;
    let mut ids = store.get(key)?.unwrap_or_default();
    if !ids.iter().any(|existing| existing == id) {
        ids.push(id.to_string());
        store.set(key, ids)?;
    }
    Ok(())
}

/// Un-dismiss every finding for a worktree — what a re-run of the review does,
/// so a fresh review shows everything again rather than inheriting old hides.
pub fn undismiss_all(key: &str) -> Result<()> {
    dismissed_store()?.remove(key)
}

/// Forget dismissed ids for several worktrees at once (worktree removal).
pub fn remove_dismissed_keys(keys: &[String]) -> Result<()> {
    dismissed_store()?.remove_keys(keys)
}

/// Drop every dismissed-id list whose key starts with `prefix` — the project
/// teardown counterpart of [`remove_dismissed_keys`] (see
/// `worktree::clear_project_state`).
pub fn remove_dismissed_prefix(prefix: &str) -> Result<usize> {
    dismissed_store()?.remove_prefix(prefix)
}

/// Drop dismissed-id lists for orphaned worktrees, returning how many.
pub fn retain_dismissed_keys(live: &std::collections::HashSet<String>) -> Result<usize> {
    dismissed_store()?.retain_keys(live)
}

fn dismissed_store() -> Result<KeyedStore<Vec<String>>> {
    Ok(KeyedStore::new(
        data_root()?,
        "review_dismissed.json",
        "review_dismissed",
        "dismissed",
    ))
}

/// The stable id the UI computes for a finding (`findingId` in
/// `src/lib/review.ts`): location + title + the occurrence index among
/// findings sharing both, so two same-named findings on one line dismiss
/// independently rather than collapsing. Excludes `body`, so rewording a
/// comment's explanation doesn't resurrect it as "new". Kept here so the
/// format has one definition the tests can pin against the TypeScript side.
pub fn finding_id(f: &Finding, occurrence: usize) -> String {
    format!("{}:{}:{}:{}", f.path, f.line, f.title, occurrence)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> (tempfile::TempDir, KeyedStore<Vec<Finding>>) {
        let dir = tempfile::tempdir().unwrap();
        let store = KeyedStore::new(
            dir.path().to_path_buf(),
            "findings.json",
            "test",
            "findings",
        );
        (dir, store)
    }

    fn finding(path: &str, line: u32) -> Finding {
        Finding {
            path: path.into(),
            line,
            severity: "should-fix".into(),
            title: "Looks wrong".into(),
            body: "body".into(),
        }
    }

    #[test]
    fn round_trips_findings_with_repeated_lines() {
        let (_dir, store) = temp_store();
        // Two findings on one line must both survive — a map keyed by
        // `path:line` would silently drop one.
        let fs = vec![finding("src/a.ts", 3), finding("src/a.ts", 3)];
        store.set("corral/x", fs.clone()).unwrap();
        assert_eq!(store.get("corral/x").unwrap(), Some(fs));
    }

    #[test]
    fn finding_id_matches_the_shared_ui_fixture() {
        // The one real cross-language check: this reads the same JSON file the
        // TypeScript `findingId` test asserts against, so the Rust and TS id
        // formats can't drift apart without a red test on one side. (A
        // hardcoded literal here would be self-fulfilling — it can't see the
        // TS side at all.)
        let raw = include_str!("../../../testdata/review-finding-ids.json");
        let doc: serde_json::Value = serde_json::from_str(raw).unwrap();
        for case in doc["cases"].as_array().unwrap() {
            let f = Finding {
                path: case["path"].as_str().unwrap().to_string(),
                line: case["line"].as_u64().unwrap() as u32,
                severity: String::new(),
                title: case["title"].as_str().unwrap().to_string(),
                body: case["body"].as_str().unwrap().to_string(),
            };
            let occurrence = case["occurrence"].as_u64().unwrap() as usize;
            assert_eq!(
                finding_id(&f, occurrence),
                case["id"].as_str().unwrap(),
                "id mismatch for {case:?}"
            );
        }
    }

    #[test]
    fn missing_fields_default_rather_than_fail() {
        // An agent that omits `body`/`severity` shouldn't lose the whole
        // payload to a deserialize error.
        let raw = serde_json::json!([{ "path": "src/a.ts", "line": 4, "title": "t" }]);
        let parsed: Vec<Finding> = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed[0].body, "");
        assert_eq!(parsed[0].severity, "");
    }

    #[test]
    fn a_missing_line_is_an_error_naming_the_field() {
        // `line: 0` means "the whole file" — a finding that merely forgot the
        // field must not be stored as one (DEV-110).
        let raw = serde_json::json!([{ "path": "src/a.ts", "title": "t" }]);
        let err = serde_json::from_value::<Vec<Finding>>(raw).unwrap_err();
        assert!(err.to_string().contains("line"), "{err}");
    }

    fn hunk(diff: &str) -> std::collections::HashSet<u32> {
        new_side_lines(diff)
    }

    #[test]
    fn new_side_lines_counts_only_context_and_added_rows() {
        // `@@ -10,3 +10,4 @@` starting at new line 10: a context line (10),
        // an added line (11), a removed line (old side only) and another
        // context (12).
        let diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -10,3 +10,4 @@\n--- header-like\n ten\n+eleven\n-gone\n twelve\n";
        let lines = hunk(diff);
        assert_eq!(lines, [10, 11, 12].into_iter().collect());
    }

    #[test]
    fn new_side_lines_handles_a_zero_count_hunk_and_the_no_newline_marker() {
        let diff = "@@ -0,0 +1,2 @@\n+first\n+second\n\\ No newline at end of file\n";
        assert_eq!(hunk(diff), [1, 2].into_iter().collect());
        // A header-only chunk contributes nothing.
        assert!(hunk("@@ -5,2 +5,0 @@\n-a\n-b\n").is_empty());
    }

    /// A repo whose branch adds `added.txt` and edits `committed.txt` — the
    /// two files findings can point at.
    fn repo() -> tempfile::TempDir {
        let repo = crate::git::tests::init_repo_with_branch("feat/x");
        std::fs::write(repo.path().join("committed.txt"), "one\nTWO\nthree\n").unwrap();
        std::fs::write(repo.path().join("added.txt"), "alpha\nbeta\n").unwrap();
        repo
    }

    #[test]
    fn validate_accepts_new_side_lines_and_file_level_findings() {
        let repo = repo();
        let result = validate(
            repo.path(),
            vec![
                // `added.txt` from an empty tree: lines 1 and 2 both exist.
                finding("added.txt", 2),
                finding("committed.txt", 0),
            ],
        )
        .unwrap();
        assert!(result.rejected.is_empty(), "{:?}", result.rejected);
        assert_eq!(result.accepted.len(), 2);
    }

    #[test]
    fn validate_rejects_a_line_past_the_diff_and_says_why() {
        let repo = repo();
        let result = validate(repo.path(), vec![finding("added.txt", 99)]).unwrap();
        assert!(result.accepted.is_empty());
        assert_eq!(result.rejected.len(), 1);
        assert!(result.rejected[0].reason.contains("line 99"));
        assert!(result.rejected[0].to_string().starts_with("added.txt:99"));
    }

    #[test]
    fn validate_rejects_a_file_that_is_not_part_of_the_branch() {
        let repo = repo();
        let result = validate(repo.path(), vec![finding("nope.txt", 1)]).unwrap();
        assert!(result.accepted.is_empty());
        assert!(result.rejected[0].reason.contains("not a changed file"));
    }

    #[test]
    fn a_file_level_finding_still_needs_a_changed_path() {
        // `line: 0` means "about the whole file" — the file still has to be
        // one this branch changed, or the comment would be anchored to
        // nothing the reviewer can look at.
        let repo = repo();
        let result = validate(repo.path(), vec![finding("nope.txt", 0)]).unwrap();
        assert!(result.accepted.is_empty());
        assert!(result.rejected[0].reason.contains("not a changed file"));
        // A changed path at line 0 is still accepted.
        let ok = validate(repo.path(), vec![finding("added.txt", 0)]).unwrap();
        assert_eq!(ok.accepted.len(), 1);
    }

    #[test]
    fn validate_is_all_or_nothing_per_finding() {
        // The accepted ones are reported separately; the caller stores them
        // and reports the rest rather than failing the whole publish.
        let repo = repo();
        let result = validate(
            repo.path(),
            vec![finding("added.txt", 1), finding("nope.txt", 1)],
        )
        .unwrap();
        assert_eq!(result.accepted.len(), 1);
        assert_eq!(result.rejected.len(), 1);
    }
}
