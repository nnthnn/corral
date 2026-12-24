//! Tauri app bootstrap — the command surface itself lives in [`commands`],
//! split by domain (worktrees, projects, settings, system, session).

mod browser_host;
mod browser_window;
mod commands;
mod conflict_poll;
mod files_cache;
mod hook_listener;
mod idle_timeout;
mod logging;
mod notification_registration;
mod opencode_events;
mod pr_poll;
mod watch;
mod worktree_watch;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// Pure decision logic, independent of the real environment — see
/// `should_decorate()` below for the actual env-var-reading entry point.
/// Windows and macOS never call this (they always get real decorations;
/// see `should_decorate()`'s non-Linux branch) since Tauri uses native
/// win32/Cocoa windows there, not GTK.
///
/// On Linux, Tauri's windowing goes through GTK3, which draws its own full
/// client-side title bar the instant decorations are requested, regardless
/// of the actual compositor — GTK3 has no Wayland xdg-decoration
/// negotiation, so real WM/compositor behavior can't be detected at
/// runtime. Decide statically instead: known tiling WMs don't have
/// minimize/maximize semantics at all (no taskbar to restore a minimized
/// window to, no meaningful "maximize" when tiling already manages size),
/// so they get corral's own close-only fallback chrome (see
/// `src/lib/window-chrome.ts`/`src/components/WindowControls.tsx`);
/// anything else — including unknown/future desktop environments — defaults
/// to real decorations rather than guessing wrong toward "hide everything."
///
/// Only Linux calls this, so it isn't compiled anywhere else — that's what
/// keeps it from being an unused item on macOS, where `should_decorate` is a
/// constant `true`. `test` is included so the unit tests below compile and run
/// on every platform.
#[cfg(any(target_os = "linux", test))]
fn decorations_for_desktop(current_desktop: Option<&str>) -> bool {
    // The tiling-WM list lives in `corral_core::diagnostics` so `corral
    // doctor` reports the same classification this function acts on.
    // `is_tiling_desktop` already treats an unset desktop as "not tiling".
    !corral_core::diagnostics::is_tiling_desktop(current_desktop)
}

#[cfg(target_os = "linux")]
fn should_decorate() -> bool {
    decorations_for_desktop(std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref())
}

/// macOS keeps a *titled* window with its decorations: `NSWindow` only draws
/// traffic lights for a titled window, and a `decorations(false)` one is
/// borderless with no buttons at all (observed as styleMask 32780). The
/// transparent, title-less appearance comes separately, from `macos_title_bar`
/// (overlay) and the builder's `hidden_title`.
#[cfg(target_os = "macos")]
fn should_decorate() -> bool {
    true
}

/// Windows is untested (corral assumes a Unix process model) and keeps Tauri's
/// default decorated window, so the OS supplies the close button — same answer
/// as a decorated Linux desktop. `window_chrome_kind` reports that as `"none"`.
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn should_decorate() -> bool {
    true
}
/// How much native window chrome macOS draws: `Overlay` makes the title bar
/// transparent and extends the webview under it, while the *real* traffic
/// lights (and their standard hover/close/zoom behavior) float over the
/// webview's top-left corner. The window's own name is hidden separately by
/// `hidden_title`, which the builder sets alongside this.
///
/// This only works on a **titled** window (`should_decorate()` is `true` on
/// macOS): a `decorations(false)` window is borderless, and `NSWindow` draws
/// no traffic lights for it — that combination gave a fullsize content view
/// with no buttons at all (styleMask 32780: closable/miniaturizable and
/// titled all missing).
///
/// macOS-only, like the builder methods that consume it.
#[cfg(target_os = "macos")]
fn macos_title_bar() -> tauri::TitleBarStyle {
    tauri::TitleBarStyle::Overlay
}

/// How the window's close affordance is provided, as the frontend sees it —
/// the single source of truth for `lib/window-chrome.ts`'s `windowChromeKind`.
///
/// Asked here rather than sniffed in the webview: the frontend can only ask
/// `isDecorated()` (true only for real decorations) and then has to tell
/// macOS's traffic lights apart from a decoration-less Linux WM, and every
/// webview "am I on a Mac?" probe is a UA/media-feature guess that this
/// system's WebKit answers wrong — the macOS dev build read
/// `(-webkit-touch-callout: none)` as `false`, fell into the tiling-WM
/// branch, and drew `WindowControls`' own X over an empty overlay title bar
/// instead of the traffic lights. The platform is a compile-time fact here,
/// so it can't be guessed wrong.
///
/// - `"none"`: the OS drew real decorations, with its own close button.
/// - `"macos"`: the overlay title bar — the window is still titled with real
///   decorations, but its title bar is transparent under the webview, so the
///   `NSWindow` traffic lights float over the webview's top-left corner.
/// - `"close-only"`: undecorated and the WM drew no controls (the known
///   tiling WMs `should_decorate()` decided to undecorate for).
fn window_chrome_kind() -> &'static str {
    if cfg!(target_os = "macos") {
        return "macos";
    }
    chrome_kind_for_decorations(should_decorate())
}

/// The platform-agnostic half of [`window_chrome_kind`], matching a decoration
/// decision to the frontend's chrome kind. Pure, so the mapping is testable on
/// every platform (macOS has no CI): decorations granted ⇒ the OS owns the
/// close button; withheld ⇒ a tiling WM, so corral draws it.
fn chrome_kind_for_decorations(decorated: bool) -> &'static str {
    if decorated { "none" } else { "close-only" }
}

/// Port the bundled Linux build serves the frontend on — `None` in dev builds
/// and on every other platform, where Tauri's default custom-protocol content
/// serving works (see the comment in [`run`]).
///
/// `cfg!(dev)` (rather than a `#[cfg(dev)]` attribute) keeps `portpicker`
/// referenced on *every* Linux build, dev included, so Cargo's
/// unused-dependency lint sees it as used. The dead branch is optimized away.
#[cfg(target_os = "linux")]
fn localhost_port() -> Option<u16> {
    if cfg!(dev) {
        return None;
    }
    match portpicker::pick_unused_port() {
        Some(port) => Some(port),
        None => {
            // A bundled build has no attached terminal, so a panic message
            // here would never be seen — log it properly and exit instead.
            tracing::error!("no unused localhost port available; corral cannot start");
            std::process::exit(1);
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn localhost_port() -> Option<u16> {
    None
}

/// Attach the localhost content server when `port` is set.
///
/// `tauri_plugin_localhost` defaults to binding host "localhost", which on
/// this system resolves/binds to [::1] (IPv6) only — but the webview's own
/// "localhost" resolution can try 127.0.0.1 first, hitting nothing and failing
/// with "Connection refused". Bind and navigate to the same explicit IPv4
/// loopback address so they can't disagree.
#[cfg(target_os = "linux")]
fn with_localhost_plugin<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    port: Option<u16>,
) -> tauri::Builder<R> {
    match port {
        Some(port) => builder.plugin(
            tauri_plugin_localhost::Builder::new(port)
                .host("127.0.0.1")
                .build(),
        ),
        None => builder,
    }
}

#[cfg(not(target_os = "linux"))]
fn with_localhost_plugin<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    _port: Option<u16>,
) -> tauri::Builder<R> {
    builder
}

/// The directory of a worktree's checkout, from its `(project, feature)` key.
///
/// Deliberately shares nothing with `git`: the tests that need it build a
/// temp repo and read `git::branch_changes`/`file_diff` against it, so they
/// can't be run through a `#[tauri::command]` (only an app has the managed
/// state and the IPC harness), and they must not need a real worktrees root.
pub(crate) fn resolve_worktree_path(
    project: &str,
    feature: &str,
) -> Result<std::path::PathBuf, String> {
    corral_core::config::worktree_path(project, feature)
        .map_err(|e: corral_core::error::Error| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A macOS app launched from Finder/Dock/`open` inherits launchd's minimal
    // environment, not the user's shell: PATH has no Homebrew/pnpm/nvm
    // entries, and anything exported from `.zprofile`/`.zshrc` is missing.
    // Capture it here — before the Tauri builder spawns any worker thread —
    // so `std::env::set_var` is sound and every child corral later spawns
    // (agent PTYs, Run/Setup commands, git, gh) inherits the same environment
    // a terminal would have. See `corral_core::shell_env` for the merge rules.
    //
    // Linux `.desktop` launches have the same problem; only macOS is enabled
    // for now (a terminal-launched dev build already has the right env, and
    // this is the platform the bug was reported on).
    #[cfg(target_os = "macos")]
    let shell_env_started = std::time::Instant::now();
    #[cfg(target_os = "macos")]
    let shell_env = corral_core::shell_env::capture();

    // stderr (dev terminal) plus a rolling file under the data dir — a
    // bundled launch has no stderr anyone can read. See `logging`'s docs.
    logging::init();
    tracing::info!("corral starting");

    #[cfg(target_os = "macos")]
    match shell_env {
        Ok(vars) => {
            // SAFETY: no threads have been started yet — `run()` is called
            // straight from `main`, and the Tauri builder below is what
            // spawns them.
            let adopted = unsafe { corral_core::shell_env::apply(&vars) };
            tracing::info!(
                "shell_env: adopted {adopted} variables from the login shell ({}ms)",
                shell_env_started.elapsed().as_millis()
            );
        }
        Err(e) => tracing::warn!(
            "shell_env: could not read the login shell environment: {e} \
             (agents may not find Homebrew/pnpm/nvm binaries)"
        ),
    }

    // On Linux, Tauri's default custom-protocol content serving
    // (tauri://localhost) never completes navigation on this system's
    // webkit2gtk — the window stays stuck on about:blank. Real HTTP
    // navigation (the Vite dev server, and this plugin) works fine, so
    // bundled Linux builds serve assets the same way dev builds do. This is
    // specific to webkit2gtk/Wry: macOS (WKWebView) and Windows (WebView2)
    // serve the custom protocol correctly, so they keep the normal
    // `WebviewUrl::App` path (see the `url` selection in `setup` below).
    // Separately, the ipc:// command-dispatch channel needed its own fix —
    // see the `tauri` patch in the workspace Cargo.toml.
    let localhost_port = localhost_port();
    let builder = with_localhost_plugin(tauri::Builder::default(), localhost_port);

    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::session::SessionRegistry::default())
        .manage(commands::provision::Registry::default())
        .manage(commands::run::Registry::default())
        .manage(pr_poll::PrPollCache::default())
        .manage(files_cache::FilesIndexCache::default())
        .manage(corral_core::caffeinate::InhibitGuard::default())
        .invoke_handler(tauri::generate_handler![
            commands::system::notify_icon,
            commands::system::send_notification,
            commands::system::set_dock_badge,
            commands::system::home_dir,
            commands::system::window_chrome,
            commands::system::platform_defaults,
            commands::system::memory_usage,
            commands::session::session_memory_usage,
            commands::fonts::list_monospace_fonts,
            commands::system::copy_diagnostics,
            commands::projects::list_projects,
            commands::projects::project_icon,
            commands::projects::add_project,
            commands::projects::create_project,
            commands::projects::remove_project,
            commands::worktrees::list_worktrees,
            commands::worktrees::set_worktree_note,
            commands::worktrees::worktree_review_findings,
            commands::worktrees::worktree_review_dismissed,
            commands::worktrees::dismiss_review_finding,
            commands::worktrees::branch_changes,
            commands::worktrees::review_scope,
            commands::worktrees::file_diff,
            commands::worktrees::is_image_file,
            commands::worktrees::revert_file,
            commands::worktrees::stage_file,
            commands::worktrees::unstage_file,
            commands::worktrees::list_worktree_dir,
            commands::worktrees::read_worktree_file,
            commands::worktrees::create_worktree,
            commands::worktrees::remove_worktree,
            commands::worktrees::rename_worktree,
            commands::worktrees::merge_worktree,
            commands::worktrees::rebase_worktree,
            commands::worktrees::pr_read,
            commands::worktrees::github_capability,
            commands::worktrees::pr_checks,
            commands::worktrees::check_log,
            commands::worktrees::merge_methods,
            commands::worktrees::merge_pr,
            commands::worktrees::mark_pr_ready,
            commands::worktrees::watch_worktree,
            commands::worktrees::refresh_worktree_status,
            commands::system::save_pasted_image,
            commands::system::save_text_attachment,
            commands::linear::linear_search,
            commands::linear::linear_recent,
            commands::linear::linear_issue,
            commands::issues::github_issue_list,
            commands::issues::github_issue_get,
            commands::markdown_images::fetch_markdown_image,
            commands::linear::linear_set_api_key,
            commands::linear::linear_clear_api_key,
            commands::settings::linear_key_storage,
            commands::settings::linear_key_in_system_keychain,
            commands::settings::cli_link_status,
            commands::settings::install_cli_link,
            commands::system::open_in_zed,
            commands::system::open_terminal,
            commands::settings::get_settings,
            commands::settings::save_settings,
            commands::project_settings::get_project_settings,
            commands::project_settings::save_project_settings,
            commands::session::list_sessions,
            commands::session::start_session,
            commands::session::attach_session,
            commands::session::write_session,
            commands::session::set_output_transport,
            commands::session::read_session_output,
            commands::session::resize_session,
            commands::session::dump_session_terminal,
            commands::session::kill_session,
            commands::session::close_session,
            commands::provision::get_provision_output,
            commands::provision::rerun_provision,
            commands::provision::stop_provision,
            commands::provision::resize_provision,
            commands::run::start_run,
            commands::run::stop_run,
            commands::run::get_run_output,
            commands::run::resize_run,
            commands::run::resolve_run_command,
            commands::run::list_run_targets,
            browser_host::browser_ui_ready,
            browser_host::browser_ui_bounds,
            browser_host::browser_tab_new,
            browser_host::browser_tab_focus,
            browser_host::browser_tab_close,
            browser_host::browser_navigate,
            browser_host::browser_go_back,
            browser_host::browser_go_forward,
            browser_host::browser_reload,
            browser_host::browser_refresh_titles,
        ])
        .setup(move |app| {
            app.manage(browser_host::BrowserHosts::default());

            // Bundled Linux builds load from the localhost plugin (see the
            // `port`/`builder` setup above — capabilities/default.json grants
            // that origin the same permissions as local content via its
            // `remote.urls` wildcard, so no runtime capability is needed).
            // Dev builds and non-Linux platforms use the normal
            // custom-protocol asset serving.
            let url = match localhost_port {
                Some(port) => tauri::Url::parse(&format!("http://127.0.0.1:{port}"))
                    .map(WebviewUrl::External)
                    .expect("just-formatted loopback URL"),
                None => WebviewUrl::App(std::path::PathBuf::from("/")),
            };

            // `mut` only on macOS: that's the only platform whose block below
            // reassigns it, and `-D warnings` would otherwise fail the Linux
            // build with `unused_mut`.
            #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
            let mut builder = WebviewWindowBuilder::new(app, "main", url)
                .title("Corral")
                // Wide enough for the three panes at their defaults
                // (320 + 480 + 384 = 1184), with a little slack: at 1100 the
                // middle column was squeezed below its 480px floor on first
                // launch.
                .inner_size(1200.0, 740.0)
                // Must stay >= the app grid's hard floor (256px sidebar +
                // 480px min middle column + 280px changes pane = 1016px in
                // src/styles.css's `.app` rule), or the window can shrink
                // past what the layout can render and clip content. macOS
                // floors the sidebar at 280px instead of 256 (it has to clear
                // the traffic lights and toolbar), so keep this and that rule
                // in step: 280 + 480 + 280 = 1040.
                .min_inner_size(1040.0, 480.0)
                .decorations(should_decorate());

            // macOS-only: `title_bar_style` and `hidden_title` are
            // `#[cfg(target_os = "macos")]` on the builder, so calling them
            // unconditionally doesn't compile on Linux (CI caught this) — a
            // `cfg!` argument wouldn't help, the *method* is absent.
            //
            // `Overlay` extends the webview under a transparent title bar (tao
            // sets `fullsize_content_view`), so the lights float over the app
            // instead of sitting in a bar above it. It needs a *titled* window:
            // a `decorations(false)` window is borderless and `NSWindow` draws
            // no buttons for it. `hidden_title` hides the window's name, which
            // `Overlay` alone leaves in place.
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(macos_title_bar())
                    .hidden_title(true);
            }

            builder.build()?;

            // macOS resolves a notification's identity icon through
            // LaunchServices by bundle id, and months of local builds left
            // dozens of stale `dev.corral.desktop` records around (mounted old
            // DMG copies with the pre-Tahoe icon included). Refresh ours and
            // drop the rest, off the startup path — see
            // `notification_registration`.
            std::thread::spawn(notification_registration::repair_after_icon_change);

            // Self-healing: a worktree removed out-of-band (not through
            // corral's own `worktree::remove`) leaves orphaned entries in the
            // session store and note store — sweep those out once per launch.
            match corral_core::worktree::prune_orphaned_state() {
                Ok((0, 0, 0, 0, 0)) => {}
                Ok((sessions, notes, titles, reviews, dismissed)) => {
                    tracing::info!(
                        "pruned {sessions} orphaned session-store entries, \
                         {notes} orphaned worktree-note entries, \
                         {titles} orphaned worktree-title entries, \
                         {reviews} orphaned review-finding entries, \
                         {dismissed} orphaned review-dismissal entries"
                    );
                }
                Err(e) => tracing::warn!("failed to prune orphaned state: {e}"),
            }

            watch::spawn(app.handle().clone());
            app.manage(worktree_watch::spawn(app.handle().clone()));
            hook_listener::spawn(app.handle().clone());
            idle_timeout::spawn(app.handle().clone());
            conflict_poll::spawn(app.handle().clone());
            pr_poll::spawn(app.handle().clone());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // Releases the held `systemd-inhibit` process on a clean quit.
            // A hard crash/SIGKILL is covered separately by `PR_SET_PDEATHSIG`
            // in `caffeinate::spawn_inhibit` — the kernel kills the inhibitor
            // itself in that case, so this handler only needs the clean path.
            // Note: this is the *clean quit* path (normal quit / last window
            // closed). A hard kill (SIGTERM/SIGKILL, crash) bypasses it, so
            // agents can still be orphaned to launchd in that case.
            if let tauri::RunEvent::Exit = event {
                // Close any open corral browser windows first: their page
                // webviews hold remote content and must not outlive the
                // process that owns them.
                browser_host::shutdown_all(app_handle);
                // Stop every registered agent session (PTY child, paired
                // `opencode serve`, and the Opencode2 marker sweep) so no
                // agent process is orphaned to launchd when Corral quits.
                // Tauri does not drop managed state on exit, so `Session`'s
                // `Drop` backstop never runs on the quit path.
                let killed = app_handle
                    .state::<commands::session::SessionRegistry>()
                    .kill_all();
                if killed > 0 {
                    tracing::info!("exit: stopped {killed} session(s)");
                }
                app_handle
                    .state::<corral_core::caffeinate::InhibitGuard>()
                    .sync(false);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hyprland_falls_back_to_custom_chrome() {
        assert!(!decorations_for_desktop(Some("Hyprland")));
    }

    #[test]
    fn sway_falls_back_to_custom_chrome() {
        assert!(!decorations_for_desktop(Some("sway")));
    }

    #[test]
    fn matches_case_insensitively_within_a_colon_separated_list() {
        assert!(!decorations_for_desktop(Some("ubuntu:SWAY")));
    }

    #[test]
    fn gnome_gets_real_decorations() {
        assert!(decorations_for_desktop(Some("GNOME")));
    }

    #[test]
    fn kde_gets_real_decorations() {
        assert!(decorations_for_desktop(Some("KDE")));
    }

    #[test]
    fn unset_defaults_to_real_decorations() {
        assert!(decorations_for_desktop(None));
    }

    #[test]
    fn unknown_future_desktop_defaults_to_real_decorations() {
        assert!(decorations_for_desktop(Some("SomeFutureDE")));
    }

    /// macOS is the one platform whose chrome differs from the default: a
    /// *titled* window (so `NSWindow` draws its traffic lights) with an
    /// overlay title bar placing them over the webview. Only this platform has
    /// the chrome kinds to check; `decorations_decide_the_close_affordance`
    /// below covers the decoration → kind mapping everywhere.
    #[cfg(target_os = "macos")]
    #[test]
    fn window_chrome_is_macoss_own() {
        // A borderless (decorations=false) window has no traffic lights.
        assert!(should_decorate());
        assert_eq!(macos_title_bar(), tauri::TitleBarStyle::Overlay);
        // The frontend must be told about the traffic lights, never the
        // close-only fallback: guessing "undecorated ⇒ no controls" is
        // exactly what made macOS show WindowControls' X.
        assert_eq!(window_chrome_kind(), "macos");
    }

    /// The mapping the frontend's `window_chrome` answer is built from — pure,
    /// so it's checked on every platform (including macOS, which has no CI).
    #[test]
    fn decorations_decide_the_close_affordance() {
        assert_eq!(chrome_kind_for_decorations(true), "none");
        assert_eq!(chrome_kind_for_decorations(false), "close-only");
        // The Linux decision this is fed from still recognises tiling WMs.
        assert_eq!(
            chrome_kind_for_decorations(decorations_for_desktop(Some("Hyprland"))),
            "close-only"
        );
        assert_eq!(
            chrome_kind_for_decorations(decorations_for_desktop(Some("GNOME"))),
            "none"
        );
    }
}
