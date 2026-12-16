//! Fetch a remote image referenced from markdown for the webview.
//!
//! The PR tab renders GitHub markdown with embedded screenshots
//! (`github.com/user-attachments/...`, private-repo image URLs, …) and file
//! previews can reference external images. A direct `<img src>` to those in
//! the webview either 404s (no `gh` auth), is blocked by the host's headers,
//! or is unreachable for a third-party host. The renderer rewrites every
//! remote `<img src>` to a `data:` URL fetched here instead:
//! [`corral_core::markdown_images`] does the fetching (GitHub-hosted URLs via
//! `gh api` for the user's auth, others with a plain GET), capped and
//! type-sniffed, and cached in memory per URL.
//!
//! `async` + `spawn_blocking` like every other network command
//! (`commands::issues`, `commands::linear`): this shells out to `gh` or opens
//! an HTTP connection, and neither belongs on an IPC thread.

use super::StrErr;

/// The fetched image for `url`, as `{ mime, data }` (base64) — or `{ mime,
/// data }` of an already-cached copy. `project` selects the repo whose
/// `gh api` login is used for GitHub-hosted URLs; optional because a file
/// preview can be rendered without a worktree, in which case the app's own
/// cwd is used for `gh` (still the same user's login).
#[tauri::command]
pub async fn fetch_markdown_image(
    url: String,
    project: Option<String>,
) -> Result<corral_core::markdown_images::FetchedImage, String> {
    if let Some(image) = corral_core::markdown_images::cached(&url) {
        return Ok(image);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = match project {
            Some(project) => corral_core::config::repo_path(&project)?,
            None => std::env::current_dir()?,
        };
        corral_core::markdown_images::fetch_image(&dir, &url)
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()
}
