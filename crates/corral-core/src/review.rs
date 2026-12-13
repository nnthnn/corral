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
    /// `None` means the worktree has no branch-with-base diff — the caller
    /// then reviews working tree plus `HEAD` only. `on_base` says *why*.
    pub base: Option<String>,
    /// The diff's fork point, if resolvable — what everything below is
    /// measured from.
    ///
    /// This exists because the base *branch* alone is ambiguous to a reviewer:
    /// `git diff origin/main` is a different, larger diff (every commit main
    /// gained since) and isn't even correct before a fetch. The merge-base IS
    /// the diff the Changes pane shows, so the prompt names it verbatim.
    pub merge_base: Option<String>,
    /// The branch `HEAD` is on, or `None` when detached — reported for the
    /// prompt regardless of whether `base` resolved.
    pub head: Option<String>,
    /// Whether this worktree is sitting *on* the base branch it would
    /// otherwise be diffed against.
    ///
    /// This is the distinction `base: None` alone can't make. `git::branch_changes`
    /// falls back to the whole working tree when it finds no base — but it also
    /// finds no base for a worktree checked out *on* the base branch (a branch
    /// is never its own base), and that fallback is then a working-tree diff
    /// against the base's own tip, i.e. real, uncommitted work. Wording that
    /// "no base was detected" every time made that read as a whole-branch
    /// review that found nothing. With this flag the prompt can say which.
    ///
    /// Computed the same way `detect_base_branch` picks a base (refs/remotes/
    /// origin/HEAD's target, else the first of `main`/`master`/`develop`
    /// that exists), with `head` *included* rather than excluded — the "is
    /// there a base branch here at all" question, not "which is my base".
    pub on_base: bool,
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
    // Unconditional on `head`: with origin/HEAD naming the base,
    // `detect_base_branch` happily returns it as the base even when HEAD is
    // already on it (only the name-list fallback skips the current branch).
    let on_base = is_on_base_branch(dir, changes.head.as_deref());
    Ok(ReviewScope {
        base: changes.base,
        merge_base: changes.merge_base,
        head: changes.head,
        on_base,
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

/// Whether `head` (the branch checked out, `None` when detached) *is* this
/// repo's base branch rather than one branched off it.
///
/// `git::detect_base_branch` can't answer this: it deliberately skips the
/// current branch, so on `main` it either finds nothing or returns `master`.
/// This asks the same question the other way round — "is `head` the ref a base
/// would be?" — using the same candidates, so a repo whose base is `develop`
/// works as well as one on `main`. No `head` (detached) is never "on base":
/// nothing is checked out to be.
fn is_on_base_branch(dir: &Path, head: Option<&str>) -> bool {
    let Some(head) = head else { return false };
    match git::origin_head_branch(dir) {
        // Any branch name the remote's default names is a base; being on it
        // is the answer. (`detect_base_branch` also skips HEAD here, which is
        // exactly why the same read can't answer this question.)
        Some(base) => base == head,
        // No origin/HEAD: fall back to the names `detect_base_branch` would
        // have taken as a base — main / master / develop.
        None => ["main", "master", "develop"].contains(&head) && git::rev_parses(dir, head),
    }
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

    /// A feature branch plus a real local `main` (and a commit on each), which
    /// is the shape `detect_base_branch` is built for. Not
    /// `init_repo_with_branch`, whose repo has no `main` at all — see
    /// `on_base_is_false_when_no_base_branch_exists`.
    fn repo_with_main_and(branch: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(dir.path())
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        };
        run(&["init", "--quiet", "--initial-branch=main"]);
        std::fs::write(dir.path().join("committed.txt"), "one\n").unwrap();
        run(&["add", "."]);
        run(&[
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=T",
            "commit",
            "--quiet",
            "-m",
            "initial",
        ]);
        if branch != "main" {
            run(&["checkout", "--quiet", "-b", branch]);
        }
        std::fs::write(dir.path().join("on-branch.txt"), "x\n").unwrap();
        run(&["add", "."]);
        run(&[
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=T",
            "commit",
            "--quiet",
            "-m",
            "work",
        ]);
        dir
    }

    #[test]
    fn scope_reports_the_base_and_head_for_a_feature_branch() {
        let repo = repo_with_main_and("feat/x");
        let branch = scope(repo.path()).unwrap();
        assert_eq!(branch.base.as_deref(), Some("main"));
        assert_eq!(branch.head.as_deref(), Some("feat/x"));
        assert!(
            !branch.on_base,
            "a feature branch has a base to diff against"
        );
    }

    #[test]
    fn scope_says_when_the_worktree_is_on_its_base() {
        // The ambiguous case: `detect_base_branch` never picks the branch
        // you're on, so `branch_changes` reports no base — yet the working
        // tree of a `main` checkout still has edits worth reviewing.
        let repo = repo_with_main_and("main");
        std::fs::write(repo.path().join("committed.txt"), "one\nedited\n").unwrap();
        std::fs::write(repo.path().join("new.txt"), "a\nb\n").unwrap();

        let on_main = scope(repo.path()).unwrap();
        assert_eq!(on_main.base, None);
        assert_eq!(on_main.head.as_deref(), Some("main"));
        assert!(on_main.on_base);
        // Both the edited tracked file and the untracked one are in scope.
        assert!(
            on_main.files.iter().any(|f| f.path == "committed.txt"),
            "{:?}",
            on_main.files
        );
        assert!(on_main.files.iter().any(|f| f.path == "new.txt"));
    }

    #[test]
    fn scope_says_on_base_for_a_base_named_by_origin_head() {
        // A base neither named main/master/develop nor backed by a local ref:
        // the only way to see it is origin/HEAD, so the check has to read
        // that instead of hardcoding branch names.
        let repo = repo_with_main_and("feat/x");
        let run = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(repo.path())
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        };
        run(&[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/trunk",
        ]);

        // A feature branch isn't on the base the remote declares — the local
        // `main` there is a decoy the name list would happily accept.
        let feature = scope(repo.path()).unwrap();
        assert_eq!(feature.head.as_deref(), Some("feat/x"));
        assert!(!feature.on_base, "on feat/x, not on its trunk base");
        // And the two agree on *which* base: origin/HEAD names `trunk`. It
        // doesn't resolve (`resolve_onto_ref` only takes `origin/<base>` while
        // that ref exists), so `base` comes back `None` — the same answer a
        // reviewer would get from the Changes pane, which is the invariant
        // that matters. Once the ref is created, both sides see `trunk`.
        assert_eq!(feature.base, None, "origin/trunk does not exist yet");
        run(&["update-ref", "refs/remotes/origin/trunk", "main"]);
        let fetch_present = scope(repo.path()).unwrap();
        assert_eq!(fetch_present.base.as_deref(), Some("trunk"));
        assert_eq!(fetch_present.head.as_deref(), Some("feat/x"));
        assert!(!fetch_present.on_base);
        run(&["update-ref", "-d", "refs/remotes/origin/trunk"]);

        // A branch that merely has a base-ref-shaped name isn't the base
        // either, once a remote has declared a different default.
        run(&["checkout", "--quiet", "-b", "master"]);
        assert!(
            !scope(repo.path()).unwrap().on_base,
            "master ≠ origin/HEAD (trunk)"
        );

        // Detached: nothing checked out to be on.
        run(&["checkout", "--quiet", "--detach"]);
        assert!(!scope(repo.path()).unwrap().on_base);
    }

    #[test]
    fn scope_is_not_on_base_for_a_detached_head() {
        let repo = repo_with_main_and("feat/x");
        let status = std::process::Command::new("git")
            .args(["checkout", "--quiet", "--detach"])
            .current_dir(repo.path())
            .status()
            .unwrap();
        assert!(status.success());
        let detached = scope(repo.path()).unwrap();
        assert_eq!(detached.head, None, "detached has no branch name");
        // Detached still reports a base (and so isn't "on base"): it's a
        // checkout of a commit, which `detect_base_branch` treats as any
        // other HEAD.
        assert_eq!(detached.base.as_deref(), Some("main"));
        assert!(!detached.on_base);
    }

    #[test]
    fn branch_changes_reports_the_current_branch() {
        let repo = repo_with_main_and("feat/x");
        let changes = crate::git::branch_changes(repo.path()).unwrap();
        assert_eq!(changes.head.as_deref(), Some("feat/x"));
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
        assert_eq!(scope.head.as_deref(), Some("main"));
        assert!(scope.files.is_empty());
    }

    #[test]
    fn on_base_is_false_when_no_base_branch_exists() {
        // `on_base` means "there IS a base and I'm standing on it" — not
        // "baseless with a HEAD", or a brand-new repo would be told its whole
        // (empty) working tree is a diff against main. Needs a repo whose only
        // branch is `main`, which `init_repo_with_branch` can't make (it
        // creates `main` itself).
        let dir = tempfile::tempdir().unwrap();
        let status = std::process::Command::new("git")
            .args(["init", "--quiet", "--initial-branch=main"])
            .current_dir(dir.path())
            .status()
            .unwrap();
        assert!(status.success());
        let empty = scope(dir.path()).unwrap();
        assert_eq!(empty.head.as_deref(), Some("main"));
        assert!(!empty.on_base);
        assert_eq!(empty.base, None);
    }
}
