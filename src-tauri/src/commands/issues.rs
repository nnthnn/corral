//! GitHub-issue lookup for the ticket picker (the "attach a ticket" action,
//! which derives its source — see `ticketSourceFor` in the frontend).
//!
//! Same shape as `commands::linear`: `async` + `spawn_blocking`, because these
//! shell out to `gh` (a network call). No credential crosses the boundary; `gh`
//! owns auth, and every call runs in the project's repo so `gh` resolves the
//! right remote.

use super::StrErr;

use corral_core::github::{self, GithubCapability};

/// The GitHub verdict for this project's repo. The capability is what lets a
/// not-ready call fail with the right sentence before spawning anything.
fn capability(project: &str) -> corral_core::Result<GithubCapability> {
    let repo = corral_core::config::repo_path(project)?;
    Ok(github::capability(&repo))
}

/// Open issues of `project`'s repo. `query` is the picker's search text (empty
/// = recent open issues). Read-only.
#[tauri::command]
pub async fn github_issue_list(
    project: String,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<corral_core::issue::GhIssueSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cap = capability(&project)?;
        let dir = corral_core::config::repo_path(&project)?;
        corral_core::issue::list_open_issues(&cap, &dir, &query, limit.unwrap_or(10))
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()
}

/// One issue, including its body, for attaching to the agent. Read-only.
#[tauri::command]
pub async fn github_issue_get(
    project: String,
    number: u64,
) -> Result<corral_core::issue::GhIssue, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cap = capability(&project)?;
        let dir = corral_core::config::repo_path(&project)?;
        corral_core::issue::read_issue(&cap, &dir, number)
    })
    .await
    .map_err(|e| e.to_string())?
    .str_err()
}
