//! The scope of a self-review: what `corral review` asks the agent to look at.
//!
//! A review prompt needs two things corral already knows and an agent would
//! otherwise have to re-derive: the branch the worktree's diff is taken
//! against (the same base the Changes pane shows), and the files that make up
//! the branch's work with their sizes. The sizes matter because a review of a
//! huge branch has to spend its attention differently from a review of a
//! three-line one — see `prompts::review_instructions`.

use serde::Serialize;
use std::path::Path;

use crate::error::Result;
use crate::git;

/// One changed file in the review scope. Deliberately not `git::ChangedFile`:
/// the review prompt has no use for sync state or staging, and a narrower
/// shape here means the prompt's wording can't drift with the Changes pane's.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ReviewFile {
    pub path: String,
    /// `modified` / `added` / `deleted` / `renamed` / `untracked` / …
    /// (`git::ChangedFile::status`'s vocabulary, plus `conflict`).
    pub status: String,
    pub added: u32,
    pub removed: u32,
}

/// What a review of this worktree covers.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ReviewScope {
    /// The base branch the diff is taken against, when one was detected.
    /// `None` means the worktree has no branch-with-base diff (e.g. its
    /// history doesn't share an ancestor with the base) — the caller then
    /// reviews working tree plus `HEAD` only.
    pub base: Option<String>,
    /// The diff's fork point, if resolvable — what everything below is
    /// measured from.
    ///
    /// This exists because the base *branch* alone is ambiguous to a reviewer:
    /// `git diff origin/main` is a different, larger diff (every commit main
    /// gained since) and isn't even correct before a fetch. The merge-base IS
    /// the diff the Changes pane shows, so the prompt names it verbatim.
    pub merge_base: Option<String>,
    pub files: Vec<ReviewFile>,
}

impl ReviewScope {
    /// Total lines added across every file.
    pub fn added(&self) -> u32 {
        self.files.iter().map(|f| f.added).sum()
    }

    /// Total lines removed across every file.
    pub fn removed(&self) -> u32 {
        self.files.iter().map(|f| f.removed).sum()
    }
}

/// Build the review scope for the worktree at `dir` by reusing the Changes
/// pane's branch diff (`git::branch_changes`), so the review always covers
/// exactly what the pane showed — committed *and* uncommitted work.
pub fn scope(dir: &Path) -> Result<ReviewScope> {
    let changes = git::branch_changes(dir)?;
    Ok(ReviewScope {
        base: changes.base,
        merge_base: changes.merge_base,
        files: changes
            .files
            .into_iter()
            .map(|f| ReviewFile {
                path: f.path,
                status: f.status,
                added: f.added,
                removed: f.removed,
            })
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::tests::init_repo_with_branch;

    #[test]
    fn scope_reports_the_base_and_every_changed_file() {
        let repo = init_repo_with_branch("feat/x");
        std::fs::write(repo.path().join("new.txt"), "a\nb\nc\n").unwrap();
        std::fs::write(repo.path().join("committed.txt"), "one\nchanged\n").unwrap();

        let scope = scope(repo.path()).unwrap();
        assert_eq!(scope.base.as_deref(), Some("main"));
        // The fork point is named explicitly: `origin/main` drifts (and is
        // stale before a fetch), so the prompt can't use it to name the diff.
        let merge_base = scope.merge_base.clone().expect("a fork point");
        assert_eq!(merge_base.len(), 40, "full SHA: {merge_base}");
        let new = scope
            .files
            .iter()
            .find(|f| f.path == "new.txt")
            .expect("untracked file should be in scope");
        assert_eq!(new.status, "untracked");
        assert_eq!(new.added, 3);
        let committed = scope
            .files
            .iter()
            .find(|f| f.path == "committed.txt")
            .expect("modified file should be in scope");
        // Every line of `new.txt` is added on top of the base, and the base's
        // two lines also show as added in the working-tree fallback for a
        // modified file — what matters is that both files are counted.
        assert_eq!(committed.added + committed.removed, 3);
        assert_eq!(scope.added(), new.added + committed.added);
    }

    #[test]
    fn scope_is_empty_and_baseless_on_unrelated_history() {
        // A repo with no origin/main to compare against: `branch_changes`
        // falls back to the working tree only, so the scope has no base and
        // nothing to review — the prompt's degenerate case.
        let dir = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .status()
                .unwrap();
            assert!(status.success());
        };
        run(&["init", "--quiet", "--initial-branch=main"]);
        run(&[
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=T",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "x",
        ]);

        let scope = scope(dir.path()).unwrap();
        assert_eq!(scope.base, None);
        assert!(scope.files.is_empty());
    }
}
