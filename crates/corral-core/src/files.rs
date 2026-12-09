//! File-tree browsing for the worktree "Files" panel: lists directory
//! entries (gitignore-aware) and reads individual file contents for
//! preview.

use std::path::{Path, PathBuf};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/// How a [`FileEntry`] relates to git's index — what the Files tree colors
/// entries by. Mirrors `git status --porcelain=v1`: a tracked path is what the
/// `ls-files` index has, an untracked path is anything else that isn't
/// ignored, and an ignored path is one gitignore rules hide from `git status`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GitState {
    /// In the index (committed or staged), and not hidden by gitignore.
    Tracked,
    /// On disk at a path git would pick up, but not yet added.
    Untracked,
    /// On disk but hidden by gitignore rules.
    Ignored,
    /// Not inside a git repository at all (or git couldn't be asked).
    NotARepo,
}

/// A single entry (file or directory) returned by [`list_dir`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileEntry {
    pub name: String,
    /// Path relative to the worktree root, forward-slash separated.
    pub path: String,
    pub is_dir: bool,
    /// A symlink (or a Windows `.lnk`-style reparse point). Symlinked
    /// directories report `is_dir: false` — `ignore`'s `file_type()` doesn't
    /// follow the link — so this is the only thing that says to draw them as
    /// links rather than as plain files, and to skip the directory listing
    /// `openFileView` expects.
    pub is_symlink: bool,
    /// This path's state relative to git's index — see [`GitState`]. A
    /// directory's state is the directory's own (a wholly-ignored dir is
    /// `Ignored`), not a roll-up of its contents.
    pub git_state: GitState,
}

/// Result of [`read_file`], serialized to the frontend as a discriminated
/// union on `kind`, matching `MergeResult`'s `outcome`-tag convention in
/// `merge.rs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FileContent {
    Text {
        text: String,
    },
    /// A raster image the preview can render directly. `data` is the raw
    /// file bytes, base64-encoded — the frontend wraps it in a
    /// `data:<mime>;base64,` URL. SVG is deliberately *not* here: it's a
    /// text format, so it comes back as [`FileContent::Text`] and the
    /// preview offers a rendered/source toggle instead of a PNG-style dump.
    Image {
        mime: String,
        data: String,
    },
    Binary,
    TooLarge {
        size: u64,
    },
}

/// Resolve `relative_path` under `root`, rejecting any path that escapes it
/// (`..`, an absolute path, or a Windows drive prefix) — `relative_path`
/// arrives from the frontend over the Tauri IPC boundary, so this is
/// defense in depth rather than a trusted internal call.
fn resolve_within(root: &Path, relative_path: &str) -> Result<PathBuf> {
    use std::path::Component;
    let candidate = Path::new(relative_path);
    let escapes = candidate.components().any(|c| {
        matches!(
            c,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    });
    if escapes {
        return Err(Error::InvalidName(relative_path.to_string()));
    }
    Ok(root.join(candidate))
}

/// Lists the immediate children of `root.join(relative_path)` (or `root`
/// itself when `relative_path` is empty).
///
/// **Shows everything**, gitignored files and directories included — a file
/// explorer that hides `node_modules`/`target`/build output can't answer
/// "where did that file go?", which is exactly when the tree is opened. The
/// `.git` directory itself is still excluded: it's not swept up by gitignore
/// rules and its internals are noise. `ignore::WalkBuilder` handles the
/// traversal (`hidden(false)` so dotfiles show), while each entry's
/// [`GitState`] comes from [`FilesIndex`], so the highlighting agrees with git
/// rather than re-implementing its ignore rules. Without a repository the
/// entries are all [`GitState::NotARepo`].
///
/// Callers that list many directories should build one [`FilesIndex`] and use
/// [`list_dir_in`]: building it runs `git` over the whole worktree, which is
/// too expensive to repeat for every expand.
pub fn list_dir(root: &Path, relative_path: &str) -> Result<Vec<FileEntry>> {
    list_dir_in(&FilesIndex::load(root), root, relative_path)
}

/// [`list_dir`] against an already-built [`FilesIndex`] — the shape the
/// Files panel uses, where the index (and whatever it cost to build) is
/// reused across expands.
pub fn list_dir_in(index: &FilesIndex, root: &Path, relative_path: &str) -> Result<Vec<FileEntry>> {
    let dir = resolve_within(root, relative_path)?;

    let mut entries = Vec::new();
    let walker = ignore::WalkBuilder::new(&dir)
        .max_depth(Some(1))
        .hidden(false)
        // The tree shows ignored entries (flagged via `git_state`, not
        // hidden), so the walker must not apply gitignore rules itself.
        .ignore(false)
        .git_ignore(false)
        .git_global(false)
        .git_exclude(false)
        .require_git(false)
        .build();

    for entry in walker {
        let entry = entry.map_err(|e| Error::Io(std::io::Error::other(e.to_string())))?;
        if entry.depth() == 0 {
            continue; // the directory itself
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        // `file_type()` is from the directory listing, so for a symlink it
        // reports the link itself (no follow) — which is what's wanted here.
        let is_symlink = entry.file_type().is_some_and(|t| t.is_symlink());
        let is_dir = entry.file_type().is_some_and(|t| t.is_dir());
        let path = entry
            .path()
            .strip_prefix(root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        let state = index.state_of(&path);
        entries.push(FileEntry {
            name,
            path,
            is_dir,
            is_symlink,
            git_state: state,
        });
    }

    // Dirs first, then natural (numeric-aware) name order. Lowercased to keep
    // the pre-existing case-insensitive ordering; digits are unaffected.
    entries.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => crate::natural::compare(&a.name.to_lowercase(), &b.name.to_lowercase()),
    });

    Ok(entries)
}

/// Files larger than this are reported as [`FileContent::TooLarge`] rather
/// than read into memory.
const MAX_PREVIEW_BYTES: u64 = 1024 * 1024;

/// Images get a much larger cap than text: a screenshot or design asset
/// routinely runs a few MB, and previewing it is the whole point. Base64
/// inflates this ~1.33x over IPC, so the ceiling stays well inside what the
/// webview can hand back without a noticeable stall.
const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;

/// How many leading bytes [`is_binary`] inspects for a null byte.
const BINARY_SNIFF_BYTES: usize = 8192;

/// A snapshot of "how git sees this worktree", for answering
/// [`FileEntry`]'s `git_state` across many [`list_dir`] calls.
///
/// Built from `git ls-files` (tracked) plus `git status --ignored` (untracked
/// and ignored) — deliberately **not** from `git status` alone. That's
/// porcelain-v1's rule: it lists ordinary *unmodified* tracked files as
/// nothing at all, so a clean index yields an empty status and every tracked
/// file would read as untracked resp. ignored.
///
/// Both commands walk the whole worktree, so building one is the expensive
/// part — `FilesIndex` is meant to be built once and reused across the
/// directory expand/collapse calls that follow (see [`FilesIndex::load`]).
#[derive(Debug)]
pub struct FilesIndex {
    root: PathBuf,
    /// `None` outside a repository (or if git couldn't be asked).
    state: Option<PathState>,
}

#[derive(Debug)]
struct PathState {
    /// Every path git would put in the index, plus every directory that
    /// contains one — precomputed so a lookup is a `HashSet` hit rather than
    /// a scan of the whole tracked set per entry.
    tracked: std::collections::HashSet<String>,
    /// Directories that contain tracked files only (`src/` for `src/main.rs`),
    /// so [`PathState::state_of`] can answer for a directory in O(1).
    tracked_dirs: std::collections::HashSet<String>,
    /// Explicitly untracked paths (`??`). A wholly-untracked directory is one
    /// `dir/` record, so lookups also walk a path's ancestors.
    untracked: std::collections::HashSet<String>,
    /// Explicitly ignored paths (`!!`), same directory-record shape.
    ignored: std::collections::HashSet<String>,
}

impl FilesIndex {
    /// Scans `root` once: one `git ls-files -z --cached` and one
    /// `git status --porcelain=v1 -z --untracked-files=all --ignored` pass for
    /// the whole worktree. `--untracked-files=all` expands new directories to
    /// their files. Best-effort: outside a repo, or if git fails, every
    /// lookup answers [`GitState::NotARepo`].
    pub fn load(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            state: PathState::read(root),
        }
    }

    /// The state of `path`, a worktree-relative path (`""` for the root).
    pub fn state_of(&self, path: &str) -> GitState {
        match &self.state {
            None => GitState::NotARepo,
            Some(state) => state.state_of(path),
        }
    }

    /// Whether this index describes `dir` (so a cached one can be reused
    /// instead of rebuilt).
    pub fn covers(&self, dir: &Path) -> bool {
        self.root == dir
    }
}

impl PathState {
    fn read(root: &Path) -> Option<Self> {
        let tracked_out = crate::git::git_untrimmed(root, &["ls-files", "-z", "--cached"]).ok()?;
        let out = crate::git::git_untrimmed(
            root,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignored=traditional",
            ],
        )
        .ok()?;

        // Everything in the index is tracked, whether or not `git status`
        // mentions it (an unmodified file is mentioned by neither).
        let mut tracked: std::collections::HashSet<String> = tracked_out
            .split('\0')
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .collect();
        let mut untracked = std::collections::HashSet::new();
        let mut ignored = std::collections::HashSet::new();
        // NUL-separated records: `XY <path>`, or for renames/copies
        // `XY <old>\0<new>` — the bare second field is the destination.
        let mut fields = out.split('\0');
        while let Some(record) = fields.next() {
            if record.len() < 4 {
                continue;
            }
            let xy = &record[..2];
            let mut path = record[3..].to_string();
            if (xy.starts_with('R') || xy.starts_with('C'))
                && let Some(next) = fields.next()
            {
                path = next.to_string();
            }
            let key = path.trim_end_matches('/').to_string();
            match xy {
                "??" => untracked.insert(key),
                "!!" => ignored.insert(key),
                // A modified/added/deleted/renamed path is tracked as well;
                // it may be absent from `ls-files` only in the rare "deleted
                // from the worktree" case, where it still *was* tracked.
                _ => tracked.insert(key),
            };
        }

        // `git ls-files` names files, never the directories that hold them,
        // so derive every tracked ancestor once here instead of scanning the
        // tracked set per entry (an expanded directory is entries × tracked).
        let mut tracked_dirs = std::collections::HashSet::new();
        for path in &tracked {
            let mut rest = path.as_str();
            while let Some((dir, _)) = rest.rsplit_once('/') {
                if !tracked_dirs.insert(dir.to_string()) {
                    // Its own ancestors were recorded on an earlier insert.
                    break;
                }
                rest = dir;
            }
        }

        Some(Self {
            tracked,
            tracked_dirs,
            untracked,
            ignored,
        })
    }

    /// `path`'s state. A path git named directly wins; otherwise the nearest
    /// named ancestor explains it (a directory record covers everything under
    /// it).
    fn state_of(&self, path: &str) -> GitState {
        let key = path.trim_end_matches('/').to_string();
        // git reports directories with a trailing slash, so check both forms.
        let with_slash = format!("{key}/");
        let named = |set: &std::collections::HashSet<String>| {
            set.contains(&key) || set.contains(&with_slash)
        };
        if named(&self.tracked) {
            return GitState::Tracked;
        }
        if named(&self.untracked) {
            return GitState::Untracked;
        }
        if named(&self.ignored) {
            return GitState::Ignored;
        }
        // A directory recorded as *containing* tracked files is tracked
        // itself, even though `ls-files` names the files rather than the
        // folder. Without this every committed directory read as ignored.
        if self.tracked_dirs.contains(&key) {
            return GitState::Tracked;
        }
        // Ancestors: `node_modules/` as one record covers `node_modules/x/y`.
        let mut prefix = String::new();
        for component in path.split('/') {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(component);
            let dir = format!("{prefix}/");
            if self.ignored.contains(&dir) {
                return GitState::Ignored;
            }
            if self.untracked.contains(&dir) {
                return GitState::Untracked;
            }
        }
        // Present on disk, inside a repo, but neither tracked nor surfaced by
        // `git status`: treat as ignored — git wouldn't bring it in.
        GitState::Ignored
    }
}

/// Maps a path's extension to the MIME type of an image the preview can
/// render in an `<img>`. `None` for everything else.
///
/// SVG is intentionally excluded even though it is an image: it's a *text*
/// format, so it flows through the normal text path and the frontend offers
/// a rendered/source toggle on top. Raster formats have no useful source
/// view, so they're decoded here and shown directly.
///
/// Also the frontend-facing "is this a renderable image?" predicate — the
/// Changes pane uses it (via `is_image_path`) to show an image preview
/// instead of a binary diff, so the two must agree on exactly which
/// extensions are image data.
fn image_mime(path: &str) -> Option<&'static str> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => return None,
    })
}

/// Whether `path` is a raster image [`read_file`] returns as
/// [`FileContent::Image`] — same [`image_mime`] extension table, so anything
/// this accepts previews as an image (and vice versa).
pub fn is_image_path(path: &str) -> bool {
    image_mime(path).is_some()
}

/// Reads `root.join(relative_path)` for the file preview panel.
///
/// Images ([`image_mime`]-recognized extensions) are read whole and returned
/// base64-encoded for direct rendering, capped at [`MAX_IMAGE_BYTES`].
/// Everything else caps at [`MAX_PREVIEW_BYTES`] (checked via metadata before
/// reading, so an oversized file is never loaded into memory) and sniffs the
/// leading bytes for binary content, matching `git.rs`'s `from_utf8_lossy`
/// convention for anything that does get read as text.
pub fn read_file(root: &Path, relative_path: &str) -> Result<FileContent> {
    let path = resolve_within(root, relative_path)?;
    let metadata = std::fs::metadata(&path)?;

    if let Some(mime) = image_mime(relative_path) {
        if metadata.len() > MAX_IMAGE_BYTES {
            return Ok(FileContent::TooLarge {
                size: metadata.len(),
            });
        }
        let bytes = std::fs::read(&path)?;
        return Ok(FileContent::Image {
            mime: mime.to_string(),
            data: STANDARD.encode(&bytes),
        });
    }

    if metadata.len() > MAX_PREVIEW_BYTES {
        return Ok(FileContent::TooLarge {
            size: metadata.len(),
        });
    }
    let bytes = std::fs::read(&path)?;
    if is_binary(&bytes) {
        return Ok(FileContent::Binary);
    }
    Ok(FileContent::Text {
        text: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(BINARY_SNIFF_BYTES).any(|&b| b == 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_dir_lists_files_and_dirs_sorted_dirs_first() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("b.txt"), "b").unwrap();
        std::fs::write(dir.path().join("a.txt"), "a").unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();

        let entries = list_dir(dir.path(), "").unwrap();
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["sub", "a.txt", "b.txt"]
        );
        assert!(entries[0].is_dir);
        assert!(!entries[1].is_dir);
    }

    #[test]
    fn list_dir_orders_numbered_files_naturally() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["icon-10.png", "icon-2.png", "icon-1.png"] {
            std::fs::write(dir.path().join(name), "x").unwrap();
        }

        let entries = list_dir(dir.path(), "").unwrap();
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["icon-1.png", "icon-2.png", "icon-10.png"]
        );
    }

    /// A tempdir with an initialized git repo, so `list_dir` can ask git for
    /// the tracked/untracked/ignored split the tests assert on.
    fn git_repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .args(args)
                    .current_dir(dir.path())
                    .output()
                    .unwrap()
                    .status
                    .success(),
                "git {args:?} failed"
            );
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "Test"]);
        dir
    }

    fn state_by_name(entries: &[FileEntry]) -> std::collections::HashMap<String, GitState> {
        entries
            .iter()
            .map(|e| (e.name.clone(), e.git_state))
            .collect()
    }

    #[test]
    fn list_dir_shows_gitignored_entries_instead_of_hiding_them() {
        // A file explorer that silently drops ignored files can't answer
        // "where did that file go?", so they're listed and flagged instead.
        let dir = git_repo();
        std::fs::write(dir.path().join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(dir.path().join("ignored.txt"), "x").unwrap();
        std::fs::write(dir.path().join("kept.txt"), "x").unwrap();

        let entries = list_dir(dir.path(), "").unwrap();
        let names: Vec<_> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"ignored.txt"), "got: {names:?}");
        assert!(names.contains(&"kept.txt"));
    }

    #[test]
    fn list_dir_flags_tracked_untracked_and_ignored_entries() {
        let dir = git_repo();
        std::fs::write(dir.path().join(".gitignore"), "build/\nignored.txt\n").unwrap();
        std::fs::write(dir.path().join("tracked.txt"), "x").unwrap();
        std::fs::write(dir.path().join("untracked.txt"), "x").unwrap();
        std::fs::write(dir.path().join("ignored.txt"), "x").unwrap();
        std::fs::create_dir(dir.path().join("build")).unwrap();
        std::fs::write(dir.path().join("build").join("out.o"), "x").unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["add", "tracked.txt", ".gitignore"])
                .current_dir(dir.path())
                .output()
                .unwrap()
                .status
                .success()
        );

        let root = list_dir(dir.path(), "").unwrap();
        let states = state_by_name(&root);
        assert_eq!(states["tracked.txt"], GitState::Tracked);
        assert_eq!(states[".gitignore"], GitState::Tracked);
        assert_eq!(states["untracked.txt"], GitState::Untracked);
        assert_eq!(states["ignored.txt"], GitState::Ignored);
        assert_eq!(states["build"], GitState::Ignored);

        // A file inside a wholly-ignored directory inherits its state.
        let build_entries = list_dir(dir.path(), "build").unwrap();
        let build = state_by_name(&build_entries);
        assert_eq!(build["out.o"], GitState::Ignored);
    }

    #[test]
    fn list_dir_flags_directories_holding_tracked_files_as_tracked() {
        // `git ls-files` names files, never directories, so a directory's
        // state has to come from the prefix of its contents.
        let dir = git_repo();
        std::fs::create_dir(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src").join("main.rs"), "x").unwrap();
        let git = |args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .args(args)
                    .current_dir(dir.path())
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        };
        git(&["add", "src/main.rs"]);
        git(&["commit", "-q", "-m", "init"]);

        let states = state_by_name(&list_dir(dir.path(), "").unwrap());
        assert_eq!(states["src"], GitState::Tracked);
    }

    #[test]
    fn list_dir_flags_committed_unmodified_files_as_tracked() {
        // The regression this pins: porcelain-v1 says nothing about a clean,
        // unmodified tracked file, so deriving "tracked" from `git status`
        // alone made every committed file read as ignored.
        let dir = git_repo();
        std::fs::write(dir.path().join("committed.txt"), "x").unwrap();
        let git = |args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .args(args)
                    .current_dir(dir.path())
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        };
        git(&["add", "committed.txt"]);
        git(&["commit", "-q", "-m", "init"]);

        let entries = list_dir(dir.path(), "").unwrap();
        let states = state_by_name(&entries);
        assert_eq!(states["committed.txt"], GitState::Tracked);
    }

    #[test]
    fn list_dir_marks_symlinks_without_following_them() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("real")).unwrap();
        std::fs::write(dir.path().join("real").join("f.txt"), "x").unwrap();
        std::os::unix::fs::symlink("real", dir.path().join("dirlink")).unwrap();
        std::os::unix::fs::symlink("real/f.txt", dir.path().join("filelink")).unwrap();

        let entries = list_dir(dir.path(), "").unwrap();
        let by_name: std::collections::HashMap<_, _> =
            entries.iter().map(|e| (e.name.as_str(), e)).collect();
        // A symlink to a directory is a link here, not a directory: following
        // it would let the tree expand into a loop.
        assert!(by_name["dirlink"].is_symlink);
        assert!(!by_name["dirlink"].is_dir);
        assert!(by_name["filelink"].is_symlink);
        assert!(!by_name["real"].is_symlink);
    }

    #[test]
    fn list_dir_flags_a_submodule_as_tracked() {
        // A submodule is one index entry with no trailing slash, and `git
        // status` reports it as ` M sub` (modified) — both shapes the state
        // lookup has to read as tracked.
        let parent = git_repo();
        let child = tempfile::tempdir().unwrap();
        let run = |dir: &Path, args: &[&str]| {
            assert!(
                std::process::Command::new("git")
                    .args(args)
                    .current_dir(dir)
                    .output()
                    .unwrap()
                    .status
                    .success(),
                "git {args:?} failed in {dir:?}"
            );
        };
        run(child.path(), &["init", "-q"]);
        run(child.path(), &["config", "user.email", "t@example.com"]);
        run(child.path(), &["config", "user.name", "Test"]);
        std::fs::write(child.path().join("a.txt"), "x").unwrap();
        run(child.path(), &["add", "a.txt"]);
        run(child.path(), &["commit", "-q", "-m", "init"]);

        // `file://` keeps the test hermetic (no network, no user git config).
        let url = format!("file://{}", child.path().display());
        run(
            parent.path(),
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                &url,
                "sub",
            ],
        );
        run(parent.path(), &["commit", "-q", "-m", "add submodule"]);

        let states = state_by_name(&list_dir(parent.path(), "").unwrap());
        assert_eq!(states["sub"], GitState::Tracked);
    }

    #[test]
    fn list_dir_flags_everything_not_a_repo_when_git_is_absent() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "x").unwrap();

        let entries = list_dir(dir.path(), "").unwrap();
        assert_eq!(entries[0].git_state, GitState::NotARepo);
    }

    #[test]
    fn list_dir_skips_the_dot_git_directory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        std::fs::write(dir.path().join(".git").join("HEAD"), "ref: refs/heads/main").unwrap();
        std::fs::write(dir.path().join("readme.md"), "hi").unwrap();

        let entries = list_dir(dir.path(), "").unwrap();
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["readme.md"]
        );
    }

    #[test]
    fn list_dir_lists_a_nested_subdirectory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub").join("nested.txt"), "x").unwrap();

        let entries = list_dir(dir.path(), "sub").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "sub/nested.txt");
        assert_eq!(entries[0].name, "nested.txt");
    }

    #[test]
    fn list_dir_rejects_path_escaping_the_root() {
        let dir = tempfile::tempdir().unwrap();
        let err = list_dir(dir.path(), "../etc").unwrap_err();
        assert!(matches!(err, Error::InvalidName(_)));
    }

    #[test]
    fn read_file_returns_text_content() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "hello\nworld\n").unwrap();
        let content = read_file(dir.path(), "a.txt").unwrap();
        assert_eq!(
            content,
            FileContent::Text {
                text: "hello\nworld\n".to_string()
            }
        );
    }

    #[test]
    fn read_file_reads_a_nested_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("sub").join("nested.txt"), "hi").unwrap();
        let content = read_file(dir.path(), "sub/nested.txt").unwrap();
        assert_eq!(
            content,
            FileContent::Text {
                text: "hi".to_string()
            }
        );
    }

    #[test]
    fn read_file_detects_binary_content() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        let content = read_file(dir.path(), "bin.dat").unwrap();
        assert_eq!(content, FileContent::Binary);
    }

    #[test]
    fn read_file_reports_too_large_without_reading_it() {
        let dir = tempfile::tempdir().unwrap();
        let big = vec![b'x'; (MAX_PREVIEW_BYTES + 1) as usize];
        std::fs::write(dir.path().join("big.txt"), &big).unwrap();
        let content = read_file(dir.path(), "big.txt").unwrap();
        assert_eq!(
            content,
            FileContent::TooLarge {
                size: MAX_PREVIEW_BYTES + 1
            }
        );
    }

    #[test]
    fn read_file_rejects_path_escaping_the_root() {
        let dir = tempfile::tempdir().unwrap();
        let err = read_file(dir.path(), "../etc/passwd").unwrap_err();
        assert!(matches!(err, Error::InvalidName(_)));
    }

    #[test]
    fn read_file_returns_a_base64_image_for_a_png() {
        let dir = tempfile::tempdir().unwrap();
        // PNG magic bytes — enough to prove the bytes round-trip, since the
        // image branch never sniffs content, only the extension.
        let bytes = [0x89, b'P', b'N', b'G', 0, 1, 2, 3];
        std::fs::write(dir.path().join("logo.png"), bytes).unwrap();

        let content = read_file(dir.path(), "logo.png").unwrap();
        assert_eq!(
            content,
            FileContent::Image {
                mime: "image/png".to_string(),
                data: "iVBORwABAgM=".to_string(),
            }
        );
    }

    #[test]
    fn read_file_maps_common_image_extensions_case_insensitively() {
        let dir = tempfile::tempdir().unwrap();
        for (name, mime) in [
            ("a.jpg", "image/jpeg"),
            ("a.jpeg", "image/jpeg"),
            ("a.gif", "image/gif"),
            ("a.webp", "image/webp"),
            ("a.bmp", "image/bmp"),
            ("a.ico", "image/x-icon"),
            ("a.avif", "image/avif"),
            ("A.PNG", "image/png"),
        ] {
            std::fs::write(dir.path().join(name), b"x").unwrap();
            match read_file(dir.path(), name).unwrap() {
                FileContent::Image { mime: got, .. } => assert_eq!(got, mime, "for {name}"),
                other => panic!("expected image for {name}, got {other:?}"),
            }
        }
    }

    #[test]
    fn is_image_path_matches_the_image_mime_table() {
        // The Changes pane trusts this to decide image-preview vs binary
        // diff, so it must agree with what `read_file` actually renders.
        for path in [
            "a.png",
            "dir/a.JPG",
            "a.jpeg",
            "a.gif",
            "a.webp",
            "a.bmp",
            "a.ico",
            "a.avif",
        ] {
            assert!(is_image_path(path), "{path} should preview as an image");
        }
        for path in ["icon.svg", "a.txt", "a.rs", "a.png.txt", "png", "a.tiff"] {
            assert!(
                !is_image_path(path),
                "{path} should not preview as an image"
            );
        }
    }

    #[test]
    fn read_file_keeps_svg_as_text_so_the_preview_can_toggle_it() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("icon.svg"), "<svg/>").unwrap();
        assert_eq!(
            read_file(dir.path(), "icon.svg").unwrap(),
            FileContent::Text {
                text: "<svg/>".to_string()
            }
        );
    }

    #[test]
    fn read_file_reports_an_oversized_image_as_too_large() {
        let dir = tempfile::tempdir().unwrap();
        let big = vec![b'x'; (MAX_IMAGE_BYTES + 1) as usize];
        std::fs::write(dir.path().join("big.png"), &big).unwrap();
        assert_eq!(
            read_file(dir.path(), "big.png").unwrap(),
            FileContent::TooLarge {
                size: MAX_IMAGE_BYTES + 1
            }
        );
    }

    #[test]
    fn read_file_reports_an_oversized_svg_as_too_large_at_the_text_cap() {
        // SVG goes through the text path, so the smaller text cap applies —
        // an SVG just over it shouldn't be read as if it were a raster image.
        let dir = tempfile::tempdir().unwrap();
        let big = vec![b'x'; (MAX_PREVIEW_BYTES + 1) as usize];
        std::fs::write(dir.path().join("big.svg"), &big).unwrap();
        assert_eq!(
            read_file(dir.path(), "big.svg").unwrap(),
            FileContent::TooLarge {
                size: MAX_PREVIEW_BYTES + 1
            }
        );
    }
}
