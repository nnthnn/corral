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
