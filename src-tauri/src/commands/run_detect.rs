//! Best-effort auto-detection of a project's dev/run command, used to
//! prefill the Run tab's command field before the user has set an explicit
//! override (`ProjectSettings::run_command`). Checked in order: a
//! `package.json` `dev`/`start` script, a `Cargo.toml` (`cargo run`), then a
//! `pyproject.toml` script entry. First match wins; nothing here actually
//! runs any of these commands, so a wrong guess is just a wrong prefill the
//! user can edit before clicking Run.
//!
//! The manifest reads themselves live in `corral_core::detect`, shared with
//! `run_targets`; this module only turns them into a command line.

use std::path::Path;

use corral_core::detect;

/// Best-effort guess at this project's dev/run command, or `None` if
/// nothing recognizable was found. See module docs for the detection order.
pub(crate) fn detect_run_command(cwd: &Path) -> Option<String> {
    detect_from_package_json(cwd)
        .or_else(|| detect_from_cargo_toml(cwd))
        .or_else(|| detect::pyproject_script(cwd))
}

/// Which package manager a project uses, inferred from its lockfile. Shared
/// with `run_targets`, which builds the `pnpm run <script>`-style commands for
/// the Run tab's script chips.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PackageManager {
    Pnpm,
    Yarn,
    Npm,
    Bun,
}

impl PackageManager {
    pub(crate) fn detect(cwd: &Path) -> Self {
        if cwd.join("pnpm-lock.yaml").is_file() {
            Self::Pnpm
        } else if cwd.join("yarn.lock").is_file() {
            Self::Yarn
        } else if cwd.join("bun.lockb").is_file() || cwd.join("bun.lock").is_file() {
            Self::Bun
        } else {
            Self::Npm
        }
    }

    /// The program name, shown as the Run tab target row's prefix label.
    pub(crate) fn program(self) -> &'static str {
        match self {
            Self::Pnpm => "pnpm",
            Self::Yarn => "yarn",
            Self::Npm => "npm",
            Self::Bun => "bun",
        }
    }

    pub(crate) fn run_command(self, script: &str) -> String {
        match self {
            Self::Pnpm => format!("pnpm run {script}"),
            Self::Yarn => format!("yarn {script}"),
            Self::Npm => format!("npm run {script}"),
            Self::Bun => format!("bun run {script}"),
        }
    }
}

fn detect_from_package_json(cwd: &Path) -> Option<String> {
    let scripts = detect::package_scripts(cwd)?;
    let script = ["dev", "start"]
        .into_iter()
        .find(|name| scripts.contains_key(*name))?;
    Some(PackageManager::detect(cwd).run_command(script))
}

/// A virtual workspace root has nothing to run (see
/// [`detect::is_virtual_cargo_workspace`]), so it's skipped rather than
/// offering a `cargo run` that can only fail.
fn detect_from_cargo_toml(cwd: &Path) -> Option<String> {
    if detect::is_virtual_cargo_workspace(cwd) || !cwd.join("Cargo.toml").is_file() {
        return None;
    }
    Some("cargo run".to_string())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn detects_pnpm_dev_script_with_pnpm_lockfile() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"scripts": {"dev": "vite"}}"#,
        )
        .unwrap();
        fs::write(dir.path().join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(
            detect_run_command(dir.path()),
            Some("pnpm run dev".to_string())
        );
    }

    #[test]
    fn falls_back_to_start_script_when_no_dev_script() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"scripts": {"start": "node server.js"}}"#,
        )
        .unwrap();
        assert_eq!(
            detect_run_command(dir.path()),
            Some("npm run start".to_string())
        );
    }

    #[test]
    fn prefers_dev_over_start() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"scripts": {"start": "a", "dev": "b"}}"#,
        )
        .unwrap();
        assert_eq!(
            detect_run_command(dir.path()),
            Some("npm run dev".to_string())
        );
    }

    #[test]
    fn uses_yarn_when_yarn_lock_present() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"scripts": {"dev": "next dev"}}"#,
        )
        .unwrap();
        fs::write(dir.path().join("yarn.lock"), "").unwrap();
        assert_eq!(detect_run_command(dir.path()), Some("yarn dev".to_string()));
    }

    #[test]
    fn falls_back_to_cargo_run_when_no_package_json() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Cargo.toml"), "[package]\nname = \"x\"").unwrap();
        assert_eq!(
            detect_run_command(dir.path()),
            Some("cargo run".to_string())
        );
    }

    #[test]
    fn skips_a_virtual_cargo_workspace_root() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("Cargo.toml"),
            "[workspace]\nmembers = [\"a\", \"b\"]\n",
        )
        .unwrap();
        assert_eq!(detect_run_command(dir.path()), None);
    }

    #[test]
    fn falls_back_to_pyproject_scripts_entry() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("pyproject.toml"),
            "[project]\nname = \"x\"\n\n[project.scripts]\ndev = \"x.cli:main\"\n",
        )
        .unwrap();
        assert_eq!(detect_run_command(dir.path()), Some("dev".to_string()));
    }

    #[test]
    fn package_json_without_a_dev_or_start_script_falls_through_to_cargo() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"scripts": {"build": "tsc"}}"#,
        )
        .unwrap();
        fs::write(dir.path().join("Cargo.toml"), "[package]\nname = \"x\"").unwrap();
        assert_eq!(
            detect_run_command(dir.path()),
            Some("cargo run".to_string())
        );
    }

    #[test]
    fn a_package_json_without_scripts_falls_through_to_cargo() {
        // The same fall-through, from the other reason `package_scripts`
        // returns `None`: no `scripts` object at all.
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("package.json"), r#"{"name": "x"}"#).unwrap();
        fs::write(dir.path().join("Cargo.toml"), "[package]\nname = \"x\"").unwrap();
        assert_eq!(
            detect_run_command(dir.path()),
            Some("cargo run".to_string())
        );
    }

    #[test]
    fn a_package_json_above_a_virtual_workspace_root_gets_no_prefill() {
        // `cargo run` would fail at the virtual root, and the package.json
        // has nothing runnable either, so there is no prefill to offer.
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("package.json"),
            r#"{"scripts": {"build": "tsc"}}"#,
        )
        .unwrap();
        fs::write(
            dir.path().join("Cargo.toml"),
            "[workspace]\nmembers = [\"a\"]\n",
        )
        .unwrap();
        assert_eq!(detect_run_command(dir.path()), None);
    }

    #[test]
    fn returns_none_when_nothing_recognizable_exists() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(detect_run_command(dir.path()), None);
    }
}
