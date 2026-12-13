//! Reading the manifest files corral infers a project's commands from.
//!
//! The Run tab's prefill (`detect_run_command`) and its one-click target chips
//! (`list_targets`) both ask the same question — "what does this project's
//! manifest say it can run?" — so parsing lives here rather than in the app
//! crate, where the two callers used to each carry their own `package.json`
//! read and the `pyproject.toml` scan was a line-by-line approximation of TOML.
//!
//! These are best-effort reads over a working-tree manifest, never a
//! validation of it: a manifest that doesn't parse yields `None` (the caller
//! falls through to the next candidate), it doesn't error.

use std::path::Path;

/// This directory's `package.json` `scripts` object, or `None` when there's no
/// `package.json`, it doesn't parse, or it has no `scripts` object.
pub fn package_scripts(cwd: &Path) -> Option<serde_json::Map<String, serde_json::Value>> {
    let contents = std::fs::read_to_string(cwd.join("package.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&contents).ok()?;
    let scripts = value.get("scripts")?.as_object()?;
    (!scripts.is_empty()).then(|| scripts.clone())
}

/// Whether `cwd`'s `Cargo.toml` is a *virtual* workspace root — a `[workspace]`
/// table with no `[package]` beside it, which only aggregates member crates.
/// `cargo run` can't work there, so offering it as a prefill is a guaranteed
/// failure; a member crate is detected from its own `Cargo.toml` instead.
pub fn is_virtual_cargo_workspace(cwd: &Path) -> bool {
    let Some(manifest) = read_toml(&cwd.join("Cargo.toml")) else {
        return false;
    };
    manifest.get("workspace").is_some() && manifest.get("package").is_none()
}

/// The `cargo run` prefill for `cwd`, or `None` when nothing here can be run:
/// a virtual workspace root (see [`is_virtual_cargo_workspace`]), a lib-only
/// crate, a multi-binary package with no `default-run`, or no `Cargo.toml` at
/// all. The old answer was "any non-virtual `Cargo.toml`", which offered
/// `cargo run` where it can only fail.
///
/// **`cargo metadata --no-deps` decides whenever it can** — it is the only
/// thing that knows a package's actual targets, and the cases the old check
/// got wrong are exactly the ones a directory listing can't see: custom
/// `[[bin]] path`s, auto-discovered binaries under `src/bin/`, a
/// `default-run`, and whether several binaries would make `cargo run` refuse.
/// `--locked` keeps it from rewriting the project's `Cargo.lock`; targets
/// come from the manifest, so no dependency resolution is involved.
///
/// It answers three ways: the command, "there is nothing to run" (an empty
/// answer, which is final — the layout must not override a crate that really
/// has two binaries and no default), or "couldn't say".
///
/// The **manifest** answers only the last of those — no `cargo` on `PATH` (a
/// GUI launch on a fresh machine), a lockfile `--locked` won't touch, a
/// manifest that doesn't parse. It refuses a lib-only package by layout
/// (`src/lib.rs` and nothing else) and accepts `src/main.rs`, `src/bin/`, a
/// `[[bin]]` or a `default-run` on the manifest's word: the same evidence the
/// user would look at, with the mistake one edit away in the field they're
/// about to use.
///
/// The verdict is always the bare `cargo run`: the prefill's job is to point
/// at the command, and spelling a `--bin` from the manifest would be a guess
/// when the name is auto-derived.
pub fn cargo_run_command(cwd: &Path) -> Option<String> {
    if !cwd.join("Cargo.toml").is_file() {
        return None;
    }
    if let Some(answer) = cargo_metadata_run_command(cwd) {
        return (!answer.is_empty()).then_some(answer);
    }
    if manifest_is_lib_only(cwd) {
        return None;
    }
    manifest_can_run(cwd).then(|| "cargo run".to_string())
}

/// Whether the manifest at `cwd` shows a binary on its own: an explicit
/// `[[bin]]` target, a `default-run` naming one, or the conventional
/// `src/main.rs` / `src/bin/` layout.
fn manifest_can_run(cwd: &Path) -> bool {
    let Some(manifest) = read_toml(&cwd.join("Cargo.toml")) else {
        return false;
    };
    if manifest.get("package").is_none() {
        // A virtual workspace root (`[workspace]` with no `[package]`) — or a
        // manifest that doesn't parse. Neither is something to run.
        return false;
    }
    if manifest.get("default-run").is_some() {
        return true;
    }
    let bins = manifest.get("bin").and_then(|b| b.as_array());
    if bins.is_some_and(|b| !b.is_empty()) {
        return true;
    }
    cwd.join("src/main.rs").is_file() || cwd.join("src/bin").is_dir()
}

/// Whether the manifest says this is a library *and only* a library: a
/// `[package]` with no binary target of any kind. Custom `[[bin]]` paths and
/// `src/bin/` are already handled by [`manifest_can_run`]; this is the
/// "`src/lib.rs` alone, no overrides" case where nothing cargo could say would
/// change the answer.
fn manifest_is_lib_only(cwd: &Path) -> bool {
    let Some(manifest) = read_toml(&cwd.join("Cargo.toml")) else {
        return false;
    };
    if manifest.get("package").is_none() || manifest.get("default-run").is_some() {
        return false;
    }
    if manifest
        .get("bin")
        .and_then(|b| b.as_array())
        .is_some_and(|bins| !bins.is_empty())
    {
        return false;
    }
    if !cwd.join("src/lib.rs").is_file() {
        return false;
    }
    !(cwd.join("src/main.rs").is_file() || cwd.join("src/bin").is_dir())
}

/// `cargo metadata --no-deps`'s answer, if a `cargo run` there would do
/// something. Parsed only for the fields it needs: the package whose
/// `manifest_path` is this directory's `Cargo.toml` (i.e. this directory is
/// the package, not just inside a workspace), and whether it has a binary
/// target.
fn cargo_metadata_run_command(cwd: &Path) -> Option<String> {
    let output = std::process::Command::new("cargo")
        .args(["metadata", "--no-deps", "--locked", "--format-version", "1"])
        .current_dir(cwd)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let metadata: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    // The manifest this answer is about. Compared against the package's own
    // `manifest_path` so a worktree *inside* a workspace (a parent `Cargo.toml`
    // and unrelated members) still only answers for itself.
    let manifest = std::fs::canonicalize(cwd.join("Cargo.toml")).ok()?;
    let package = metadata.get("packages")?.as_array()?.iter().find(|p| {
        p.get("manifest_path")
            .and_then(|m| m.as_str())
            .and_then(|m| std::fs::canonicalize(m).ok())
            .is_some_and(|path| path == manifest)
    })?;
    let bins: Vec<&str> = package
        .get("targets")?
        .as_array()?
        .iter()
        .filter(|t| {
            t.get("kind")
                .and_then(|k| k.as_array())
                .is_some_and(|kinds| kinds.iter().any(|k| k.as_str() == Some("bin")))
        })
        .filter_map(|t| t.get("name").and_then(|n| n.as_str()))
        .collect();
    // Several binaries with no `default-run` makes bare `cargo run` refuse
    // ("could not determine which binary to run"), so that gets no prefill
    // rather than a guess; one binary, or a decided default, runs as-is.
    //
    // This answer is *final* even when it is "no": the question here is which
    // binary cargo would pick, and only metadata knows. The caller must not
    // fall back to the manifest layout after a `Some(package)` was found —
    // a second `src/bin/` binary is exactly the case the layout can't see.
    if bins.len() > 1 {
        let default = package.get("default_run").and_then(|d| d.as_str());
        if !default.is_some_and(|name| bins.contains(&name)) {
            // A decided "nothing to run": an empty answer, distinct from
            // `None` ("cargo couldn't answer").
            return Some(String::new());
        }
    }
    Some(if bins.is_empty() {
        String::new()
    } else {
        "cargo run".to_string()
    })
}

/// The `dev`/`start` console script a Python project defines in
/// `pyproject.toml`, preferring `dev`. Only the script's *name* is returned:
/// it's assumed to already be installed on `PATH` (e.g. via `pip install -e .`
/// or `poetry install`), which corral has no way to verify.
///
/// `[project.scripts]` (PEP 621) wins over `[tool.poetry.scripts]` when both
/// exist, matching how builds resolve them.
pub fn pyproject_script(cwd: &Path) -> Option<String> {
    let manifest = read_toml(&cwd.join("pyproject.toml"))?;
    let scripts = manifest
        .get("project")
        .and_then(|project| project.get("scripts"))
        .or_else(|| {
            manifest
                .get("tool")
                .and_then(|tool| tool.get("poetry"))
                .and_then(|poetry| poetry.get("scripts"))
        })?;
    ["dev", "start"]
        .into_iter()
        .find(|name| scripts.get(*name).is_some_and(is_console_script))
        .map(str::to_string)
}

/// Whether a scripts-table entry is a script this can suggest. PEP 621 writes
/// a bare string target; poetry also accepts the table form
/// (`{ reference = "...", type = "console" }`, or the older `callable`), so
/// keying only on strings would drop every poetry project that uses it.
fn is_console_script(value: &toml::Value) -> bool {
    value.is_str()
        || value
            .as_table()
            .is_some_and(|table| table.contains_key("reference") || table.contains_key("callable"))
}

fn read_toml(path: &Path) -> Option<toml::Value> {
    let contents = std::fs::read_to_string(path).ok()?;
    toml::from_str(&contents).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir_with(name: &str, contents: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(name), contents).unwrap();
        dir
    }

    #[test]
    fn package_scripts_keeps_string_bodies() {
        let dir = dir_with("package.json", r#"{"scripts": {"dev": "vite", "x": 1}}"#);
        let scripts = package_scripts(dir.path()).unwrap();
        let mut names: Vec<_> = scripts.keys().cloned().collect();
        names.sort();
        assert_eq!(names, ["dev", "x"]);
        assert_eq!(scripts["dev"].as_str(), Some("vite"));
        assert_eq!(scripts["x"].as_str(), None);
    }

    #[test]
    fn package_scripts_is_none_without_a_scripts_object() {
        let dir = dir_with("package.json", r#"{"name": "x"}"#);
        assert!(package_scripts(dir.path()).is_none());
    }

    #[test]
    fn a_virtual_workspace_root_is_recognized() {
        let dir = dir_with("Cargo.toml", "[workspace]\nmembers = [\"a\"]\n");
        assert!(is_virtual_cargo_workspace(dir.path()));
    }

    #[test]
    fn a_root_with_a_package_beside_its_workspace_is_not_virtual() {
        let dir = dir_with(
            "Cargo.toml",
            "[package]\nname = \"x\"\n\n[workspace]\nmembers = [\"crates/*\"]\n",
        );
        assert!(!is_virtual_cargo_workspace(dir.path()));
    }

    #[test]
    fn a_missing_or_malformed_cargo_manifest_is_not_a_virtual_workspace() {
        assert!(!is_virtual_cargo_workspace(Path::new("/nonexistent")));
        let dir = dir_with("Cargo.toml", "[workspace\n");
        assert!(!is_virtual_cargo_workspace(dir.path()));
    }

    /// A real package with `src/main.rs`, shaped like something cargo
    /// actually creates (`edition = "2021"` included), so `cargo metadata` has
    /// something true to say. `#[test]`s run with the repo's Cargo on `PATH`.
    ///
    /// The `Cargo.lock` is written up front for the same reason: detection
    /// runs `cargo metadata --locked`, and a dependency-free package resolves
    /// identically whether its lockfile is present, missing, or stale — the
    /// lock never changes the answer here, only whether the call is allowed to
    /// rewrite it. Committing one keeps each test self-contained (the plain
    /// `cargo metadata` invocation cargo runs *before* `--locked` checks is
    /// the one that would otherwise leave a file behind).
    fn cargo_package(name: &str, extra: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("Cargo.toml"),
            format!(
                "[package]\nname = \"{name}\"\nversion = \"0.1.0\"\nedition = \"2021\"\n{extra}"
            ),
        )
        .unwrap();
        std::fs::write(
            dir.path().join("Cargo.lock"),
            format!("version = 4\n\n[[package]]\nname = \"{name}\"\nversion = \"0.1.0\"\n"),
        )
        .unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src/main.rs"),
            "fn main() { println!(\"hi\"); }\n",
        )
        .unwrap();
        dir
    }

    #[test]
    fn cargo_run_is_offered_for_a_crate_with_a_binary() {
        let dir = cargo_package("bin-crate", "");
        assert_eq!(cargo_run_command(dir.path()), Some("cargo run".into()));
    }

    #[test]
    fn cargo_run_is_not_offered_for_a_lib_only_crate() {
        // The DEV-100 case `is_virtual_cargo_workspace` couldn't see: a real
        // `[package]`, so it used to prefill a `cargo run` that can only fail.
        let dir = cargo_package("lib-only", "");
        std::fs::remove_file(dir.path().join("src/main.rs")).unwrap();
        std::fs::write(dir.path().join("src/lib.rs"), "pub fn x() {}\n").unwrap();
        assert_eq!(
            cargo_metadata_run_command(dir.path()),
            Some(String::new()),
            "cargo metadata should report a lib target and no binary"
        );
        assert_eq!(cargo_run_command(dir.path()), None);
    }

    /// `src/main.rs` plus `src/bin/other.rs`: two binaries, so `cargo run`
    /// needs a default to pick one.
    fn two_binaries(extra: &str) -> tempfile::TempDir {
        let dir = cargo_package("two-bins", extra);
        std::fs::create_dir_all(dir.path().join("src/bin")).unwrap();
        std::fs::write(
            dir.path().join("src/bin/other.rs"),
            "fn main() { println!(\"other\"); }\n",
        )
        .unwrap();
        dir
    }

    #[test]
    fn cargo_run_is_withheld_for_several_binaries_without_a_default_run() {
        let dir = two_binaries("");
        // Assert the *metadata* answer, not just `cargo_run_command`'s: the
        // latter falls back to the manifest when metadata says nothing, and
        // that fallback happily accepts `src/main.rs`. If `cargo metadata`
        // had failed here, this second assertion would catch it instead of
        // the test passing for the wrong reason.
        assert_eq!(
            cargo_metadata_run_command(dir.path()),
            Some(String::new()),
            "cargo metadata should report two binaries and no default — \
             `None` here means it couldn't run at all, and the rest of this \
             test would then be exercising the manifest fallback instead"
        );
        assert_eq!(cargo_run_command(dir.path()), None);
    }

    #[test]
    fn cargo_run_is_offered_for_several_binaries_when_default_run_names_one() {
        let dir = two_binaries("default-run = \"other\"\n");
        assert_eq!(
            cargo_metadata_run_command(dir.path()),
            Some("cargo run".to_string()),
            "cargo metadata should accept the declared default-run"
        );
        assert_eq!(cargo_run_command(dir.path()), Some("cargo run".into()));
    }

    #[test]
    fn cargo_run_is_never_offered_for_a_virtual_workspace_root() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("Cargo.toml"),
            "[workspace]\nmembers = [\"a\"]\n",
        )
        .unwrap();
        assert_eq!(cargo_run_command(dir.path()), None);
    }

    #[test]
    fn a_directory_without_a_cargo_manifest_gets_nothing() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(cargo_run_command(dir.path()), None);
    }

    #[test]
    fn the_manifest_pass_answers_from_the_conventional_layout() {
        // No `cargo metadata` involved: `src/main.rs` is enough on its own.
        let dir = tempfile::tempdir().unwrap();
        dir_with_package(dir.path());
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/main.rs"), "fn main() {}").unwrap();
        assert!(manifest_can_run(dir.path()));
        assert!(!manifest_is_lib_only(dir.path()));
    }

    #[test]
    fn a_lib_only_package_is_decided_from_the_manifest_alone() {
        // `src/lib.rs` and nothing else: nothing cargo could say changes the
        // answer, so `cargo_run_command` doesn't need to shell out at all.
        let dir = tempfile::tempdir().unwrap();
        dir_with_package(dir.path());
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/lib.rs"), "pub fn x() {}").unwrap();
        assert!(!manifest_can_run(dir.path()));
        assert!(manifest_is_lib_only(dir.path()));
        assert_eq!(cargo_run_command(dir.path()), None);
    }

    #[test]
    fn an_explicit_bin_target_in_the_manifest_is_a_binary() {
        let dir = dir_with(
            "Cargo.toml",
            "[package]\nname = \"x\"\n\n[[bin]]\nname = \"x\"\npath = \"tools/x.rs\"\n",
        );
        assert!(manifest_can_run(dir.path()));
    }

    #[test]
    fn a_virtual_workspace_root_is_never_runnable() {
        let dir = dir_with("Cargo.toml", "[workspace]\nmembers = [\"a\"]\n");
        assert!(!manifest_can_run(dir.path()));
        assert_eq!(cargo_run_command(dir.path()), None);
    }

    fn dir_with_package(dir: &Path) {
        std::fs::write(
            dir.join("Cargo.toml"),
            "[package]\nname = \"x\"\nversion = \"0.1.0\"\n",
        )
        .unwrap();
    }

    #[test]
    fn pyproject_reads_an_inline_scripts_table() {
        // The line scan this replaced only saw the section on a line that was
        // exactly `[project.scripts]`, so this dotted inline-table form (valid
        // TOML, and common in generated manifests) was invisible to it.
        let dir = dir_with(
            "pyproject.toml",
            "project.scripts = { start = \"x:main\" }\n",
        );
        assert_eq!(pyproject_script(dir.path()), Some("start".to_string()));
    }

    #[test]
    fn pyproject_prefers_dev_over_start_and_poetry() {
        let dir = dir_with(
            "pyproject.toml",
            "[tool.poetry.scripts]\nstart = \"x:start\"\n\n[project.scripts]\nstart = \"x:s\"\ndev = \"x:d\"\n",
        );
        assert_eq!(pyproject_script(dir.path()), Some("dev".to_string()));
    }

    #[test]
    fn pyproject_falls_back_to_poetry_scripts() {
        let dir = dir_with(
            "pyproject.toml",
            "[tool.poetry]\nname = \"x\"\n\n[tool.poetry.scripts]\ndev = \"x:dev\"\n",
        );
        assert_eq!(pyproject_script(dir.path()), Some("dev".to_string()));
    }

    #[test]
    fn pyproject_ignores_non_dev_start_scripts() {
        let dir = dir_with("pyproject.toml", "[project.scripts]\nmigrate = \"x:m\"\n");
        assert_eq!(pyproject_script(dir.path()), None);
    }

    #[test]
    fn pyproject_reads_poetrys_table_form_script() {
        // Poetry documents (and writes) the console-script table form; the
        // old line scan matched it by key name, so a strings-only check would
        // be a regression that silently drops such a project's prefill.
        let dir = dir_with(
            "pyproject.toml",
            "[tool.poetry.scripts]\ndev = { reference = \"pkg.cli:main\", type = \"console\" }\n",
        );
        assert_eq!(pyproject_script(dir.path()), Some("dev".to_string()));
    }

    #[test]
    fn pyproject_reads_the_legacy_poetry_callable_key() {
        let dir = dir_with(
            "pyproject.toml",
            "[tool.poetry.scripts]\ndev = { callable = \"pkg.cli:main\" }\n",
        );
        assert_eq!(pyproject_script(dir.path()), Some("dev".to_string()));
    }

    #[test]
    fn pyproject_ignores_a_table_that_is_not_a_script_target() {
        let dir = dir_with("pyproject.toml", "[tool.poetry.scripts]\ndev = { x = 1 }\n");
        assert_eq!(pyproject_script(dir.path()), None);
    }
}
