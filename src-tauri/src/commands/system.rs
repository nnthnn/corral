//! Misc host-integration commands: notification icon, clipboard-paste temp
//! files, and launching an external editor.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use corral_core::log_err::LogErr;

use super::StrErr;

/// How long a pasted-image or text-attachment temp file is kept before it's
/// considered stale and swept up. Generous, since these only need to outlive
/// the terminal drag/paste (or "Add to chat") action that references the
/// path.
const TEMP_FILE_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// Absolute path to the app icon for use as a notification icon. The icon is
/// embedded at compile time and written to the cache dir, so the path is
/// valid in both `tauri dev` and bundled builds.
///
/// The file is rewritten whenever its bytes don't match the embedded icon —
/// not just when it's missing. It used to be write-once, which meant a user
/// who had run any earlier build kept pointing every notification at the old
/// logo forever, even after the bundled icon changed.
///
/// This is the **Linux** banner icon (`notify-rust`'s `icon`, a D-Bus
/// `app_icon` string). macOS ignores that field entirely: its banner icon is
/// the app identity's own icon, which `show_notification` overrides per
/// notification through `mac-notification-sys` (see the macOS arm there).
#[tauri::command]
pub fn notify_icon(app: tauri::AppHandle) -> Option<String> {
    use tauri::Manager;
    const ICON: &[u8] = include_bytes!("../../icons/128x128.png");
    let dir = app.path().app_cache_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join("corral-notify.png");
    let up_to_date = std::fs::read(&path).is_ok_and(|cached| cached == ICON);
    if !up_to_date {
        std::fs::write(&path, ICON).ok()?;
    }
    Some(path.to_string_lossy().into_owned())
}

/// Point mac-notification-sys at corral's own bundle identifier before the
/// first notification is sent.
///
/// Left to itself, its `ensure_application_set()` runs an AppleScript lookup
/// (`get id of application "use_default"`) to find a bundle id. Nothing is
/// installed under that name, and AppleScript's answer to "app not found" is a
/// "Choose Application — Where is use_default?" panel on screen. It then falls
/// back to `com.apple.Finder`, so the notification is attributed to Finder.
/// Calling `set_application` first (the same thing tauri-plugin-notification
/// does) skips that path entirely: it resolves the id with LaunchServices,
/// installs the bundle-identifier hook, and marks the one-time init done.
#[cfg(target_os = "macos")]
fn init_notification_bundle(app: &tauri::AppHandle) {
    use std::sync::Once;

    static INIT: Once = Once::new();
    INIT.call_once(|| {
        // Only a binary inside an .app bundle actually *is* Corral, so only it
        // should claim Corral's identifier: macOS routes a notification's click
        // to whatever app registers that identifier, which for a `just run` /
        // `just build` binary would be the installed copy, not this process.
        // Unbundled builds (dev included) get Terminal, the same attribution
        // tauri-plugin-notification uses in dev.
        let bundled = std::env::current_exe()
            .map(|exe| exe.to_string_lossy().contains(".app/Contents/MacOS/"))
            .unwrap_or(false);
        let bundle = if bundled {
            app.config().identifier.as_str()
        } else {
            "com.apple.Terminal"
        };
        let _ = notify_rust::set_application(bundle);
    });
}

/// Sends an OS notification whose default (body-click) action focuses the
/// main window. Replaces the frontend's non-actionable `sendNotification`
/// path — see `src/lib/notifications.ts::alertWorktree`.
///
/// Returns the id to pass back as `replace_key` to update this same banner in
/// place, so a worktree that fires several alerts in a row (a `Stop` and then
/// an idle prompt, say) leaves one banner that gets rewritten instead of a
/// stack of them. `None` means the platform can't do that — macOS'
/// `notify_rust` has no notion of a replaceable notification — and the
/// frontend then suppresses the follow-up rather than posting a second one.
///
/// `async` + `spawn_blocking`: on Linux `Notification::show` is a blocking DBus
/// round trip to the notification daemon, and a non-`async` command body runs
/// inline on the GTK main thread — so a wedged or busy daemon (config reload,
/// rate limiting, several sessions finishing a turn at once) froze the whole
/// window, not just the toast. Only the send moves: the error is flattened to
/// a `String` inside the closure so no `notify_rust::Error` has to cross a
/// thread boundary, `init_notification_bundle` stays here (it's a cheap
/// once-per-process initialiser, and its macOS `set_application` lookup is not
/// thread-specific), and the action-waiting thread is still spawned after.
///
/// On macOS the banner is posted through `mac-notification-sys` on a plain
/// thread (its `send()` blocks until the banner is dismissed — it returns the
/// click that focuses the window), so the `spawn_blocking` path below is the
/// Linux one only. A macOS post is still a fire-and-forget command from the
/// frontend's point of view: the returned id is always `None`, since macOS
/// banners aren't replaceable.
#[tauri::command]
pub async fn send_notification(
    app: tauri::AppHandle,
    title: String,
    body: String,
    icon: Option<String>,
    replace_key: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let _ = &replace_key;
        init_notification_bundle(&app);

        // On macOS the send is a blocking `mac-notification-sys` call that
        // parks until the banner is dismissed, so it runs on its own thread
        // rather than occupying a worker in Tokio's shared `spawn_blocking`
        // pool (every `spawn_blocking` command in the app draws from it).
        std::thread::spawn(move || {
            if let Err(e) = show_notification_macos(&app, &title, &body, icon.as_deref()) {
                tracing::warn!("send_notification: {e}");
            }
        });
        Ok(None)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let (key, handle) = tauri::async_runtime::spawn_blocking(move || {
            show_notification(&title, &body, icon.as_deref(), replace_key.as_deref())
        })
        .await
        .map_err(|e| format!("failed to show notification: {e}"))??;

        let app = app.clone();
        std::thread::spawn(move || {
            handle.wait_for_action(|action| {
                if action == "default" {
                    focus_main_window(&app);
                }
            });
        });

        Ok(key)
    }
}

/// Builds and shows the banner on the calling thread. Split out of
/// `send_notification` so the blocking send runs inside `spawn_blocking`.
/// Returns the server-assigned replaceable id (Linux only) together with the
/// handle whose `wait_for_action` the caller parks on a thread.
#[cfg(not(target_os = "macos"))]
fn show_notification(
    title: &str,
    body: &str,
    icon: Option<&str>,
    replace_key: Option<&str>,
) -> Result<(Option<String>, notify_rust::NotificationHandle), String> {
    let mut notification = notify_rust::Notification::new();
    notification.summary(title);
    notification.body(body);
    if let Some(icon) = icon {
        notification.icon(icon);
    }
    // "default" is the action the notification daemon fires when the body
    // is clicked (e.g. mako's `on-button-left=invoke-default-action`).
    notification.action("default", "Focus Corral");
    // `Notification::id` is what makes the next `show()` take over this
    // same banner rather than stack a new one. Only Linux has it; the
    // frontend only ever hands back a string this command produced, so an
    // unparseable one can only be a stale/buggy caller and is deliberately
    // ignored (the alert posts as a new banner) rather than failing the
    // whole notification.
    #[cfg(target_os = "linux")]
    if let Some(key) = replace_key.and_then(|k| k.parse::<u32>().ok()) {
        notification.id(key);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = replace_key;

    let handle = notification
        .show()
        .map_err(|e| format!("failed to show notification: {e}"))?;

    // The server-assigned id, for the caller to hand back as `replace_key`.
    #[cfg(target_os = "linux")]
    let key = Some(handle.id().to_string());
    #[cfg(not(target_os = "linux"))]
    let key = None;

    Ok((key, handle))
}

/// The macOS banner, sent through `mac-notification-sys` directly.
///
/// `notify-rust`'s macOS backend never reads `Notification::icon` — its ObjC
/// bridge only sets `contentImage` (from `path_to_image`, a right-side
/// image) and otherwise leaves the left-side tile to the app identity's own
/// icon. `icon` is a Linux-only D-Bus field, so passing it changed nothing on
/// macOS and the banner kept showing whatever macOS had cached as Corral's
/// identity (the old transparent cut-out, which macOS then wraps in a light
/// tile).
///
/// `mac-notification-sys`'s `app_icon` is that left-side tile: it becomes
/// `NSUserNotification._identityImage`, so the banner shows the icon we name
/// — the full-bleed opaque red app tile (`icons/128x128.png`), matching the
/// Dock icon — regardless of what macOS has cached.
///
/// Click-to-focus rides `MainButton::SingleAction`: `send()` blocks on this
/// thread until the user clicks (or dismisses) the banner, and on a click
/// this thread focuses the main window itself. The caller runs this on its
/// own thread, not the Tokio `spawn_blocking` pool.
#[cfg(target_os = "macos")]
fn show_notification_macos(
    app: &tauri::AppHandle,
    title: &str,
    body: &str,
    icon: Option<&str>,
) -> Result<Option<String>, String> {
    let notification = mac_notification(title, body, icon);
    let clicked = matches!(
        notification
            .send()
            .map_err(|e| format!("failed to show notification: {e}"))?,
        mac_notification_sys::NotificationResponse::Click
            | mac_notification_sys::NotificationResponse::ActionButton(_)
    );
    if clicked {
        focus_main_window(app);
    }
    Ok(None)
}

/// The banner object `show_notification_macos` posts: title, body, the
/// click-to-focus action, and — the whole point — `app_icon(icon)`, which
/// `mac-notification-sys` turns into `_identityImage` so the banner's
/// left-side tile is the icon we hand it rather than macOS's cached identity.
#[cfg(target_os = "macos")]
fn mac_notification<'a>(
    title: &'a str,
    body: &'a str,
    icon: Option<&'a str>,
) -> mac_notification_sys::Notification<'a> {
    let mut notification = mac_notification_sys::Notification::new();
    notification.title(title).message(body);
    notification.main_button(mac_notification_sys::MainButton::SingleAction(
        "Focus Corral",
    ));
    if let Some(icon) = icon {
        notification.app_icon(icon);
    }
    notification
}

/// Sets the application icon's badge (the red counter dot next to the Dock
/// tile on macOS) to `label`, or clears it when `label` is `None`/empty.
///
/// This is a Cocoa call (`NSApp.dockTile.badgeLabel`), so macOS takes it
/// directly — worth doing by hand rather than going through
/// `tauri-plugin-notification`'s bundled `setBadgeCount` (which does the same
/// thing) so corral keeps its own notification surface in one place.
///
/// **A bundled build already gets a dot from AppKit.** A notification sent by
/// an `.app` is attributed to it, and macOS draws its own indicator on that
/// app's Dock tile until the notification is clicked (which also focuses the
/// window, so the two clear together). What this command adds is the unbundled
/// case — `just run` / `just build` / dev — where the notification is
/// attributed to Terminal and corral's own tile would otherwise never show
/// anything. Calling it in the bundled case just draws the same dot
/// explicitly, which is harmless.
///
/// Every other platform does nothing: Linux's badge (a Unity launcher count)
/// is toolkit-specific rather than an API — and wouldn't show on this system's
/// Hyprland setup anyway — and Windows taskbar badges need a Shell overlay
/// this app doesn't implement. Doing nothing is correct there, so the frontend
/// can call this unconditionally without branching per platform.
///
/// `NSDockTile` is main-thread-only, and "non-`async`" does not mean "on the
/// main thread": Tauri's `respond_async_serialized` runs *every* command on
/// Tokio, so a plain body would mutate AppKit from a worker thread (an
/// `NSMainThreadAssertion` in a debug build, a silently dropped call in
/// release). The Cocoa call is therefore queued with `run_on_main_thread`,
/// the same pattern as `kill_session_best_effort`'s browser teardown.
#[tauri::command]
pub async fn set_dock_badge(app: tauri::AppHandle, label: Option<String>) {
    #[cfg(target_os = "macos")]
    if let Err(e) = app.run_on_main_thread(move || set_macos_dock_badge(label)) {
        tracing::warn!("set_dock_badge: failed to queue the dock tile update: {e}");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, label);
}

/// Runs on the main thread — only ever call it through `run_on_main_thread`.
#[cfg(target_os = "macos")]
fn set_macos_dock_badge(label: Option<String>) {
    use objc2_app_kit::NSApplication;
    use objc2_foundation::{MainThreadMarker, NSString};

    let Some(mtm) = MainThreadMarker::new() else {
        tracing::warn!("set_dock_badge: not on the main thread");
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    let label = label.filter(|l| !l.is_empty());
    let ns_label = label.as_deref().map(NSString::from_str);
    app.dockTile().setBadgeLabel(ns_label.as_deref());

    // A process with no Dock tile (accessory activation policy, e.g. an
    // `LSUIElement` helper) accepts the label and draws nothing, so read it
    // back and say so rather than leaving a silently-ineffective call.
    let shown = app.dockTile().badgeLabel().map(|l| l.to_string());
    if shown.as_deref() != label.as_deref() {
        tracing::warn!(
            "set_dock_badge: asked for {label:?} but the Dock tile holds {shown:?} \
             (activation policy {})",
            activation_policy(app.activationPolicy()),
        );
    }
}

#[cfg(target_os = "macos")]
fn activation_policy(policy: objc2_app_kit::NSApplicationActivationPolicy) -> &'static str {
    use objc2_app_kit::NSApplicationActivationPolicy as Policy;
    match policy {
        Policy::Regular => "regular",
        Policy::Accessory => "accessory (no Dock tile)",
        Policy::Prohibited => "prohibited",
        _ => "unknown",
    }
}

/// Raise and focus the main window (best-effort; a Wayland compositor may
/// ignore a focus request that isn't backed by an xdg-activation token).
fn focus_main_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Writes a pasted clipboard image to a uniquely-named temp file and returns
/// its path, so it can be inserted into a terminal as a real file path (the
/// same way an OS-level file drop is handled) instead of trying to push raw
/// image bytes through a terminal keystroke.
///
/// `async` + `spawn_blocking`: Ctrl+V is an interactive path, and the PNG
/// encode + write + stale-file sweep otherwise ran inline on the GTK main
/// thread — the same thread that has to repaint the terminal. The body lives
/// in `write_pasted_image` so tests can call it directly.
#[tauri::command]
pub async fn save_pasted_image(bytes: Vec<u8>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || write_pasted_image(&bytes))
        .await
        .map_err(|e| format!("failed to save pasted image: {e}"))?
}

fn write_pasted_image(bytes: &[u8]) -> Result<String, String> {
    cleanup_stale_temp_files_in(
        &std::env::temp_dir(),
        "corral-paste-",
        ".png",
        SystemTime::now(),
        TEMP_FILE_MAX_AGE,
    );

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .str_err()?
        .as_nanos();
    let path = std::env::temp_dir().join(format!("corral-paste-{nanos}.png"));
    std::fs::write(&path, bytes).str_err()?;
    Ok(path.to_string_lossy().into_owned())
}

/// Writes text (a failed check's job log, PR comments) to a uniquely-named
/// temp file and returns its path, so "Add to chat" can hand it to the agent
/// as a referenced file — same reasoning as `save_pasted_image` — instead of
/// pasting the whole thing inline and flooding the terminal with text.
///
/// `async` + `spawn_blocking` for the same reason as `save_pasted_image`: it
/// sits on the interactive "Add to chat" path.
#[tauri::command]
pub async fn save_text_attachment(text: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || write_text_attachment(&text))
        .await
        .map_err(|e| format!("failed to save text attachment: {e}"))?
}

fn write_text_attachment(text: &str) -> Result<String, String> {
    cleanup_stale_temp_files_in(
        &std::env::temp_dir(),
        "corral-attach-",
        ".txt",
        SystemTime::now(),
        TEMP_FILE_MAX_AGE,
    );

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .str_err()?
        .as_nanos();
    let path = std::env::temp_dir().join(format!("corral-attach-{nanos}.txt"));
    std::fs::write(&path, text.as_bytes()).str_err()?;
    Ok(path.to_string_lossy().into_owned())
}

/// Remove temp files in `dir` matching `prefix`/`suffix` last modified more
/// than `max_age` before `now`. Best-effort: an unreadable directory or a
/// file that fails to remove (e.g. still open elsewhere) just logs and moves
/// on, since this piggybacks on every paste/attach rather than being the
/// source of truth for temp-file hygiene.
fn cleanup_stale_temp_files_in(
    dir: &Path,
    prefix: &str,
    suffix: &str,
    now: SystemTime,
    max_age: Duration,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let matches = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.starts_with(prefix) && name.ends_with(suffix));
        if !matches {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            continue;
        };
        if age > max_age {
            std::fs::remove_file(&path)
                .log_warn(&format!("failed to remove stale temp file {path:?}"));
        }
    }
}

/// The current user's home directory, so the frontend can shorten absolute
/// paths to `~/...` for display.
#[tauri::command]
pub fn home_dir() -> Option<String> {
    corral_core::config::home_dir()
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

/// Which window-chrome arrangement this platform is in — see
/// `lib.rs::window_chrome_kind`. The window itself is built in `lib.rs`, so
/// the decision lives beside it and this is only the IPC surface.
#[tauri::command]
pub fn window_chrome() -> &'static str {
    crate::window_chrome_kind()
}

/// Compile-time platform facts shared with the webview: whether this platform
/// has the macOS `/usr/local/bin/corral` link action (Settings' "CLI" row)
/// and the `Co-Authored-By` trailer string. Both are compile-time facts, so
/// the webview never has to guess "am I on a Mac?" from a UA or media-query —
/// the same reason `window_chrome` lives in Rust.
/// `cli_link_supported` is kept here rather than on `cli_link_status` so the
/// row can decide whether to ask at all: on Linux the answer is always "not
/// applicable", and not mounting the row there is simpler than rendering a
/// disabled one.
#[derive(serde::Serialize)]
pub struct PlatformDefaults {
    cli_link_supported: bool,
    /// The `Co-Authored-By` trailer agent commits carry when the co-author
    /// trailer setting is on — `corral_core::onboarding::CO_AUTHOR_TRAILER`,
    /// so Settings' hint can't drift from the prompt that actually emits it.
    co_author_trailer: &'static str,
    /// Whether the agent terminal should pull PTY output with
    /// `read_session_output` instead of receiving `session-output` events:
    /// true on macOS, where WKWebView's per-event `evaluateJavaScript` calls
    /// get dropped while the main thread is busy (see
    /// `commands::session::Inner::pending_pulls`). A compile-time fact, like
    /// `window_chrome`'s macOS case, so the frontend never guesses it from
    /// the user agent. (The commands themselves stay registered on every
    /// platform — the build's command-registration check wants one list —
    /// and on non-macOS the flag is simply false and nothing calls them.)
    session_output_pull: bool,
    /// Whether this is macOS, where ⌘ is the copy/paste modifier: the agent
    /// terminal treats ⌘V as a paste (with the clipboard-image fallback),
    /// and the shortcuts sheet renders chords with ⌘/⇧. A compile-time fact so
    /// the frontend never guesses it from the user agent.
    is_macos: bool,
}

#[tauri::command]
pub fn platform_defaults() -> PlatformDefaults {
    PlatformDefaults {
        cli_link_supported: corral_core::cli_install::supported(),
        co_author_trailer: corral_core::onboarding::CO_AUTHOR_TRAILER,
        session_output_pull: cfg!(target_os = "macos"),
        is_macos: cfg!(target_os = "macos"),
    }
}

/// Total resident memory (RSS) of this process and all its descendants, in
/// bytes, or `None` when the process snapshot fails (see
/// `corral_core::process`). Polled by the sidebar header to answer "is this
/// eating my RAM" across parallel agents.
///
/// `async` + `spawn_blocking`: the walk reads the whole process table every
/// poll (every 5 s, per window), and a non-`async` body runs inline on the
/// GTK main thread. No single walk is expensive, but it repeats forever and
/// scales with session count — exactly the situation corral exists to
/// create. Caching is deliberately *not* added on top: the poll interval is
/// already coarse, and a cache would show stale numbers right after an agent
/// exits, which is when the number is most interesting.
#[tauri::command]
pub async fn memory_usage() -> Option<u64> {
    tauri::async_runtime::spawn_blocking(corral_core::process::total_rss_bytes)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!("memory_usage: process walk panicked: {e}");
            None
        })
}

/// A Markdown "corral diagnostics" block for a bug report: the same snapshot
/// `corral doctor` prints, plus the tail of the app's own log file (which a
/// bundled launch would otherwise never let anyone see). The frontend copies
/// the returned string straight to the clipboard — nothing here reads the
/// network or writes to disk.
///
/// `async` for dispatch reasons, not for awaiting inside: a non-`async`
/// command runs inline on the IPC thread (in practice the GTK main loop), so
/// the probes below — up to nine sequential subprocesses with 3–8s timeouts,
/// including `gh auth status` and a full `git status` scan per worktree —
/// froze every window for seconds. `spawn_blocking` moves the whole blocking
/// body to Tauri's thread pool, same shape as `list_monospace_fonts`. See
/// `start_session`'s comment for the full explanation of the split.
#[tauri::command]
pub async fn copy_diagnostics(app: tauri::AppHandle) -> Result<String, String> {
    let version = format!(
        "{} ({})",
        app.package_info().version,
        env!("VERGEN_GIT_SHA")
    );
    tauri::async_runtime::spawn_blocking(move || {
        let report = corral_core::diagnostics::collect(&version, "corral-app");
        let mut out = corral_core::diagnostics::render_markdown(&report);
        out.push_str(&format!(
            "\n### recent log tail\n\n```\n{}\n```\n",
            app_log_tail()
        ));
        out
    })
    .await
    .map_err(|e| format!("diagnostics failed: {e}"))
}

/// The last lines of this process's rolling log, with a clear placeholder
/// when no log file could be written (stderr-only fallback).
fn app_log_tail() -> String {
    match crate::logging::tail(LOG_TAIL_LINES) {
        Some(text) if !text.is_empty() => text,
        _ => "(no log file yet — logs may be going to stderr only)".to_string(),
    }
}

/// How much of the log the diagnostics blob carries. Enough for several
/// startup + failure cycles without making the paste unwieldy.
const LOG_TAIL_LINES: usize = 400;

/// Whether `command` is Zed's CLI (or a path ending in it): `zed`, or the
/// legacy `zeditor` name some Linux packages still install. The one editor
/// here that takes `-n` for "new window".
fn is_zed(command: &str) -> bool {
    std::path::Path::new(command)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name == "zed" || name == "zeditor")
}

/// Opens `path` in `editor_command`.
///
/// The name is historical: the header's "Open with" menu passes whichever
/// editor the user picked (Zed, VS Code, Cursor, …), not only Zed. `-n` is
/// Zed's "new window" flag and is harmless to the others here — editors that
/// don't take a new-window flag mostly treat an unknown argument as a path,
/// so it is only passed for Zed to avoid opening `<worktree>/../-n`.
#[tauri::command]
pub fn open_in_zed(path: String, editor_command: String) -> Result<(), String> {
    let mut command = std::process::Command::new(&editor_command);
    if is_zed(&editor_command) {
        command.arg("-n");
    }
    command
        .arg(&path)
        .spawn()
        .map_err(|e| format!("failed to launch {editor_command}: {e}"))?;
    Ok(())
}

/// Terminal-specific way of asking for a starting directory. Kitty's flag is
/// `--directory`/`-d`, not `--working-directory` (Ghostty), and
/// macOS's `open` takes an app plus the folder to hand it — `open -a Terminal
/// <dir>` is the macOS equivalent of `--working-directory`. Matched on the
/// command's file name so a full path (e.g. `/usr/bin/kitty`) still resolves
/// correctly.
fn terminal_args(terminal_command: &str, path: &str) -> Vec<String> {
    let program_name = std::path::Path::new(terminal_command)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(terminal_command);
    match program_name {
        "kitty" => vec!["--directory".to_string(), path.to_string()],
        // WezTerm has no `--working-directory`; `start --cwd <dir>` opens a
        // window (or a tab in the running GUI) with the shell already there.
        "wezterm" => vec!["start".to_string(), "--cwd".to_string(), path.to_string()],
        // Otty's CLI takes `open <dir>` (used by the macOS branch above and
        // on Linux); it doesn't advertise `--working-directory`.
        "otty" | "otty-cli" => vec!["open".to_string(), path.to_string()],
        "open" => vec!["-a".to_string(), "Terminal".to_string(), path.to_string()],
        _ => vec![format!("--working-directory={path}")],
    }
}

/// Whether `name` is Otty's CLI (`otty` or `otty-cli`). Homebrew installs
/// `otty` as a symlink to `Otty.app/Contents/MacOS/otty-cli`, so either name
/// — or the full path to either — means Otty.
///
/// Only used by the macOS branches of `open_terminal`; kept compiled in
/// tests everywhere so the name rule is tested on every platform.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_otty(name: &str) -> bool {
    std::path::Path::new(name)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name == "otty" || name == "otty-cli")
}

#[cfg(target_os = "macos")]
fn macos_terminal_app(terminal_command: &str, path: &str) -> Option<Command> {
    let mut command = Command::new("/usr/bin/open");
    let bundle = match terminal_command {
        "Terminal" => "com.apple.Terminal",
        "iTerm2" => "com.googlecode.iterm2",
        "ghostty" if corral_core::bin::resolve_executable("ghostty").is_none() => {
            "com.mitchellh.ghostty"
        }
        "Warp" => {
            let mut url = url::Url::parse("warp://action/new_window").expect("valid Warp URL");
            url.query_pairs_mut().append_pair("path", path);
            // URL query decoders can read a form-encoded '+' as a literal plus.
            command.arg(url.as_str().replace('+', "%20"));
            return Some(command);
        }
        _ => return None,
    };
    command.args(["-b", bundle, path]);
    Some(command)
}

#[cfg(target_os = "macos")]
fn macos_terminal_executable(terminal_command: &str) -> PathBuf {
    let configured = PathBuf::from(terminal_command);
    let (executable, bundle_path) = match terminal_command {
        "Otty" => ("otty-cli", "Otty.app/Contents/MacOS/otty-cli"),
        "kitty" => ("kitty", "kitty.app/Contents/MacOS/kitty"),
        "wezterm" => ("wezterm", "WezTerm.app/Contents/MacOS/wezterm"),
        _ if is_otty(terminal_command) => {
            return corral_core::bin::resolve_executable(terminal_command)
                .and_then(|path| path.canonicalize().ok())
                .filter(|path| path.ends_with("otty-cli"))
                .unwrap_or(configured);
        }
        _ => return configured,
    };
    corral_core::bin::resolve_executable(executable)
        .or_else(|| {
            corral_core::config::home_dir()
                .ok()
                .map(|home| home.join("Applications"))
                .into_iter()
                .chain([PathBuf::from("/Applications")])
                .find_map(|dir| {
                    corral_core::bin::resolve_executable(dir.join(bundle_path).to_str()?)
                })
        })
        .unwrap_or_else(|| PathBuf::from(executable))
}

/// Runs a launcher that must finish before returning (macOS `/usr/bin/open`
/// and Otty's CLI), turning a non-zero exit into the error string.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn run_terminal_launcher(command: &mut Command, name: &str) -> Result<(), String> {
    let output = command
        .output()
        .map_err(|e| format!("failed to launch {name}: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "{name} exited with {}: {}",
            output.status,
            stderr.trim()
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn open_terminal(path: String, terminal_command: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        if let Some(mut command) = macos_terminal_app(&terminal_command, &path) {
            return run_terminal_launcher(&mut command, &terminal_command);
        }

        #[cfg(target_os = "macos")]
        let executable = macos_terminal_executable(&terminal_command);
        // Off macOS the command is run as named. The one alias worth
        // honoring is Otty's: the menu offers `otty` (the Homebrew name),
        // but a Linux install may only have `otty-cli` on PATH. Matched on
        // the file name (like `is_otty` on macOS), so a full path to an
        // `otty` binary is aliased too.
        #[cfg(not(target_os = "macos"))]
        let executable = {
            let configured = PathBuf::from(&terminal_command);
            let named_otty = configured.file_name().and_then(|n| n.to_str()) == Some("otty");
            if named_otty
                && corral_core::bin::resolve_executable(&terminal_command).is_none()
                && corral_core::bin::resolve_executable("otty-cli").is_some()
            {
                PathBuf::from("otty-cli")
            } else {
                configured
            }
        };

        #[cfg(target_os = "macos")]
        if is_otty(executable.to_str().unwrap_or(&terminal_command)) {
            run_terminal_launcher(Command::new(&executable).args(["open", &path]), "otty-cli")?;
            // Otty's CLI creates the window without activating the app.
            return run_terminal_launcher(
                Command::new("/usr/bin/open").args(["-b", "io.appmakes.otty"]),
                "Otty",
            );
        }

        let mut command = Command::new(&executable);
        command.args(terminal_args(
            executable.to_str().unwrap_or(&terminal_command),
            &path,
        ));
        command
            .spawn()
            .map_err(|e| format!("failed to launch {terminal_command}: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("failed to open terminal: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::{
        cleanup_stale_temp_files_in, is_otty, is_zed, terminal_args, write_pasted_image,
        write_text_attachment,
    };
    #[cfg(target_os = "macos")]
    use super::{macos_terminal_app, macos_terminal_executable};
    use std::time::{Duration, SystemTime};

    #[test]
    fn is_zed_recognises_the_zed_and_legacy_zeditor_names() {
        assert!(is_zed("zed"));
        assert!(is_zed("zeditor"));
        assert!(is_zed("/usr/bin/zed"));
        assert!(is_zed("/usr/bin/zeditor"));
        assert!(is_zed("/Applications/Zed.app/Contents/MacOS/zed"));
        // `-n` is Zed-specific; the menu's other editors must not receive it.
        assert!(!is_zed("code"));
        assert!(!is_zed("/usr/local/bin/cursor"));
        assert!(!is_zed("nvim"));
        assert!(!is_zed("zed-helper"));
    }

    #[test]
    fn terminal_args_uses_combined_working_directory_flag_for_ghostty() {
        assert_eq!(
            terminal_args("ghostty", "/some/path"),
            vec!["--working-directory=/some/path".to_string()]
        );
    }

    #[test]
    fn terminal_args_uses_directory_flag_for_kitty() {
        assert_eq!(
            terminal_args("kitty", "/some/path"),
            vec!["--directory".to_string(), "/some/path".to_string()]
        );
    }

    #[test]
    fn terminal_args_uses_open_subcommand_for_otty() {
        // The same `open <dir>` form on every platform (the catalogue's
        // command is `otty`; a legacy Linux install may only have `otty-cli`).
        for program in ["otty", "otty-cli", "/usr/bin/otty-cli"] {
            assert_eq!(
                terminal_args(program, "/some path"),
                vec!["open".to_string(), "/some path".to_string()],
                "{program}"
            );
        }
    }

    #[test]
    fn terminal_args_uses_start_cwd_for_wezterm() {
        assert_eq!(
            terminal_args("wezterm", "/some/path"),
            vec![
                "start".to_string(),
                "--cwd".to_string(),
                "/some/path".to_string()
            ]
        );
    }

    #[test]
    fn is_otty_matches_otty_and_its_cli_name() {
        assert!(is_otty("otty"));
        assert!(is_otty("otty-cli"));
        assert!(is_otty("/opt/homebrew/bin/otty"));
        assert!(is_otty("/Applications/Otty.app/Contents/MacOS/otty-cli"));
        assert!(!is_otty("ghostty"));
        assert!(!is_otty("kitty"));
        assert!(!is_otty("otty-helper"));
    }

    #[test]
    fn terminal_args_uses_open_app_terminal_for_macos() {
        assert_eq!(
            terminal_args("open", "/some/path"),
            vec![
                "-a".to_string(),
                "Terminal".to_string(),
                "/some/path".to_string()
            ]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_resolves_the_installed_otty_alias() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        // Homebrew installs `otty` as a symlink to the CLI inside the app
        // bundle; `open_terminal` recognizes it by either resolved name.
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("otty-cli");
        let alias = dir.path().join("otty");
        std::fs::write(&cli, "").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&cli, &alias).unwrap();

        let executable = macos_terminal_executable(alias.to_str().unwrap());
        assert_eq!(executable, cli.canonicalize().unwrap());
        assert!(is_otty(executable.to_str().unwrap()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_keeps_legacy_open_on_path() {
        assert!(macos_terminal_app("open", "/some path").is_none());
        assert_eq!(
            macos_terminal_executable("open"),
            std::path::Path::new("open")
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_terminal_apps_receive_the_worktree_directory() {
        let path = "/some path/é & #+";
        for (preset, bundle) in [
            ("Terminal", "com.apple.Terminal"),
            ("iTerm2", "com.googlecode.iterm2"),
        ] {
            let command = macos_terminal_app(preset, path).unwrap();
            assert_eq!(command.get_program(), "/usr/bin/open");
            assert!(command.get_args().eq(["-b", bundle, path]));
        }

        let command = macos_terminal_app("Warp", path).unwrap();
        assert_eq!(command.get_program(), "/usr/bin/open");
        let url = url::Url::parse(command.get_args().next().unwrap().to_str().unwrap()).unwrap();
        assert!(url.as_str().contains("some%20path"));
        assert!(!url.as_str().contains('+'));
        assert_eq!(url.scheme(), "warp");
        assert_eq!(url.host_str(), Some("action"));
        assert_eq!(url.path(), "/new_window");
        let (key, value) = url.query_pairs().next().unwrap();
        assert_eq!(key, "path");
        assert_eq!(value, path);
    }

    #[test]
    fn terminal_args_matches_on_binary_name_not_full_path() {
        assert_eq!(
            terminal_args("/usr/bin/kitty", "/some/path"),
            vec!["--directory".to_string(), "/some/path".to_string()]
        );
    }

    #[test]
    fn cleanup_removes_matching_files_older_than_max_age() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("corral-paste-123.png");
        std::fs::write(&path, b"fake png").unwrap();

        cleanup_stale_temp_files_in(
            dir.path(),
            "corral-paste-",
            ".png",
            SystemTime::now(),
            Duration::ZERO,
        );

        assert!(!path.exists(), "stale file should be removed");
    }

    #[test]
    fn cleanup_keeps_matching_files_within_max_age() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("corral-paste-123.png");
        std::fs::write(&path, b"fake png").unwrap();

        cleanup_stale_temp_files_in(
            dir.path(),
            "corral-paste-",
            ".png",
            SystemTime::now(),
            Duration::from_secs(3600),
        );

        assert!(path.exists(), "fresh file should be kept");
    }

    #[test]
    fn cleanup_ignores_files_that_dont_match_prefix_or_suffix() {
        let dir = tempfile::TempDir::new().unwrap();
        let unrelated = dir.path().join("notes.txt");
        std::fs::write(&unrelated, b"hello").unwrap();

        cleanup_stale_temp_files_in(
            dir.path(),
            "corral-paste-",
            ".png",
            SystemTime::now(),
            Duration::ZERO,
        );

        assert!(unrelated.exists(), "non-matching files must be left alone");
    }

    #[test]
    fn save_pasted_image_writes_bytes_to_a_unique_temp_path() {
        let bytes = vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4];
        let path1 = write_pasted_image(&bytes).unwrap();
        let path2 = write_pasted_image(&bytes).unwrap();

        assert_ne!(path1, path2, "each paste should get a unique filename");
        assert_eq!(std::fs::read(&path1).unwrap(), bytes);
        assert_eq!(std::fs::read(&path2).unwrap(), bytes);

        std::fs::remove_file(&path1).unwrap();
        std::fs::remove_file(&path2).unwrap();
    }

    #[test]
    fn save_text_attachment_writes_text_to_a_unique_temp_path() {
        let path1 = write_text_attachment("log line 1").unwrap();
        let path2 = write_text_attachment("log line 2").unwrap();

        assert_ne!(path1, path2, "each attach should get a unique filename");
        assert_eq!(std::fs::read_to_string(&path1).unwrap(), "log line 1");
        assert_eq!(std::fs::read_to_string(&path2).unwrap(), "log line 2");

        std::fs::remove_file(&path1).unwrap();
        std::fs::remove_file(&path2).unwrap();
    }
}
