// Embeds the short git sha for `copy_diagnostics` (mirroring `corral --version`).
// Shared verbatim with the CLI's build script via `#[path]`, so the app and the
// CLI always report the same commit — see the module header for the worktree and
// commit-vs-checkout watch rules.
#[path = "../crates/corral-core/build-support/commit_sha.rs"]
mod commit_sha;

/// `bundle.externalBin` makes `tauri-build` resolve the CLI sidecar **while
/// compiling** and fail when the file is missing — even for a plain `cargo
/// check`, if a config lists one. That is why the base `tauri.conf.json` lists
/// none: only `src-tauri/bundle.conf.json` does, and only the bundling commands
/// merge it in (`just bundle`, `just universal`, `just bundle-check`, the
/// release workflow), each of which runs `scripts/stage-cli-sidecar.sh` from
/// `build.beforeBuildCommand` — before this script runs, which is what lets a
/// clean checkout build at all.
///
/// So a normal compile (`cargo check`, `cargo test`, `just run`, `pnpm tauri
/// dev`) never reaches this error. It fires when a compile is pointed at a
/// config that *does* list a sidecar and the hook didn't stage one, and its job
/// is then to name the file that is missing.
///
/// Never work around it by writing a stub into `src-tauri/binaries/`: the
/// bundler packages whatever is staged there, so the placeholder ships in the
/// `.app` / `.deb` / `.rpm` / `.AppImage` and only fails for users — at every
/// Claude Code status hook, or at every `corral` call from an AppImage.
fn with_sidecar_hint(err: tauri_build::Result<()>) -> tauri_build::Result<()> {
    // `TARGET` is rustc's name for the target *this build script compiled
    // against*, and `stage-cli-sidecar.sh` names the staged file after the
    // triple it was asked to build for (`TAURI_ENV_TARGET_TRIPLE`, falling
    // back to the host). For a plain host compile the two agree; a custom
    // runner or a stripped-target build is where they can differ, so don't
    // pretend to know the exact filename — name the script that writes it.
    let target = std::env::var("TARGET").unwrap_or_else(|_| "the target".into());
    err.map_err(|err| {
        err.context(format!(
            "the `corral` CLI sidecar for {target} is missing from src-tauri/binaries/. \
             scripts/stage-cli-sidecar.sh (run by `build.beforeBuildCommand`) stages it for \
             the target being built; bundle with `just bundle` / `just universal` / \
             `just bundle-check`, or compile without `--config src-tauri/bundle.conf.json`."
        ))
    })
}

fn main() {
    commit_sha::emit();

    with_sidecar_hint(tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "notify_icon",
            "send_notification",
            "set_dock_badge",
            "home_dir",
            "window_chrome",
            "platform_defaults",
            "memory_usage",
            "session_memory_usage",
            "list_monospace_fonts",
            "copy_diagnostics",
            "list_projects",
            "project_icon",
            "add_project",
            "create_project",
            "remove_project",
            "list_worktrees",
            "set_worktree_note",
            "worktree_review_findings",
            "worktree_review_dismissed",
            "dismiss_review_finding",
            "branch_changes",
            "review_scope",
            "file_diff",
            "is_image_file",
            "revert_file",
            "stage_file",
            "unstage_file",
            "list_worktree_dir",
            "read_worktree_file",
            "create_worktree",
            "remove_worktree",
            "rename_worktree",
            "merge_worktree",
            "rebase_worktree",
            "pr_read",
            "github_capability",
            "pr_checks",
            "check_log",
            "merge_methods",
            "merge_pr",
            "mark_pr_ready",
            "watch_worktree",
            "refresh_worktree_status",
            "save_pasted_image",
            "save_text_attachment",
            "linear_search",
            "linear_recent",
            "linear_issue",
            "github_issue_list",
            "github_issue_get",
            "fetch_markdown_image",
            "linear_set_api_key",
            "linear_clear_api_key",
            "linear_key_storage",
            "linear_key_in_system_keychain",
            "cli_link_status",
            "install_cli_link",
            "open_in_zed",
            "open_terminal",
            "get_settings",
            "save_settings",
            "get_project_settings",
            "save_project_settings",
            "list_sessions",
            "start_session",
            "attach_session",
            "write_session",
            "set_output_transport",
            "read_session_output",
            "resize_session",
            "dump_session_terminal",
            "kill_session",
            "close_session",
            "get_provision_output",
            "rerun_provision",
            "stop_provision",
            "resize_provision",
            "start_run",
            "stop_run",
            "get_run_output",
            "resize_run",
            "resolve_run_command",
            "list_run_targets",
            "browser_ui_ready",
            "browser_ui_bounds",
            "browser_tab_new",
            "browser_tab_focus",
            "browser_tab_close",
            "browser_navigate",
            "browser_go_back",
            "browser_go_forward",
            "browser_reload",
            "browser_refresh_titles",
        ])),
    ))
    .expect("failed to run tauri-build");
}
