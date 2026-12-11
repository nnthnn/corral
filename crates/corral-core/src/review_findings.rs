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

use crate::error::Result;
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
    #[serde(default)]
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
        // An agent that omits `line`/`body`/`severity` shouldn't lose the
        // whole payload to a deserialize error.
        let raw = serde_json::json!([{ "path": "src/a.ts", "title": "t" }]);
        let parsed: Vec<Finding> = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed[0].line, 0);
        assert_eq!(parsed[0].body, "");
        assert_eq!(parsed[0].severity, "");
    }
}
