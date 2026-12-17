//! Query a worktree's PR from GitHub via the `gh` CLI.
//!
//! Reads the current state (`open`, `merged`, or `closed`) and metadata (number, URL,
//! draft status) of the PR associated with the worktree's branch, together with
//! that same PR's title/body/review decision/comments, in **one** `gh pr view`
//! round trip. Inline review comments are read separately — see [`read_pr`].
//! Shells out to `gh` the same way `git.rs`
//! shells out to `git` — `gh` owns auth (`gh auth login`), corral just drives
//! it.

use std::path::Path;

use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::checks::{
    self, GhAuthor, GhComment, GhCommit, GhPrDetailsWithComments, GhReview, PrDetails,
};
use crate::error::{Error, Result};

/// A PR's lifecycle state as GitHub reports it. Authoritative for "was this
/// merged" — unlike local git-ancestry checks, it's correct regardless of
/// merge strategy: a GitHub squash-merge creates a brand-new commit that
/// would never satisfy `git merge-base --is-ancestor`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrState {
    Open,
    Merged,
    Closed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrInfo {
    pub number: u32,
    pub url: String,
    pub state: PrState,
    pub is_draft: bool,
    /// GitHub's review decision for the PR's current head commit: `APPROVED`,
    /// `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or empty when no review is
    /// required. Part of the status (not the details) because a push can change
    /// it without changing number or state — it is the one verdict a push moves
    /// — so the status-only read must carry it too (DEV-84).
    #[serde(default)]
    pub review_decision: String,
    /// The PR's current head commit. GitHub's review decision — and every
    /// review a details answer carries — applies to *this* commit: a push
    /// moves it while the number stays put, so this is the other half of
    /// "is the cached details answer still about this PR?" (DEV-84).
    ///
    /// Serialised even when absent (`null`, not omitted): the frontend's
    /// `PrInfo.version` is `string | null`, and `detailsAreCurrent` compares
    /// it against `PrDetails.head_sha`, so a missing field arriving as
    /// `undefined` would make the two halves different shapes. A `gh` that
    /// doesn't report one leaves "no evidence" either way — falsy on both
    /// sides, which that comparison already treats as no match.
    #[serde(default)]
    pub version: Option<String>,
}

/// Everything one `gh pr view` said about a worktree's PR: the status the app
/// gates its UI on, and the details it renders. Produced together by
/// [`read_pr`] and stored together, so "the status says there's a PR but the
/// details say there isn't" isn't a state this crate can express.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrRead {
    pub info: PrInfo,
    pub details: PrDetails,
}

/// Shape of `gh pr view --json
/// number,url,state,isDraft,headRefOid,title,body,author,reviewDecision,comments,reviews,createdAt,commits`'s
/// stdout — the status and details field lists merged into one request.
#[derive(Deserialize)]
struct GhPrView {
    number: u32,
    url: String,
    state: String,
    #[serde(rename = "isDraft")]
    is_draft: bool,
    /// The head branch's tip as of the PR's last sync — used to reject a PR
    /// that no longer corresponds to the branch currently checked out (a
    /// reused branch name that `gh pr view` still resolves to a long-merged
    /// PR). `None` when GitHub didn't report one.
    #[serde(rename = "headRefOid", default)]
    head_ref_oid: Option<String>,
    // The details half, absent from a status-only read (`read_pr_status`)
    // *except* `reviewDecision`: that one belongs to the status — a push can
    // change it without changing number or state, and the frontend keeps a
    // status-only record's verdict on screen (`detailsKey` in
    // `src/lib/pr.ts`, DEV-84) — so `read_pr_status` asks for it too.
    // Defaulted rather than required so one wire shape serves both field
    // lists: the rest parse as the same empty placeholder the frontend's
    // `statusOnlyRead` builds.
    #[serde(default)]
    title: String,
    #[serde(default)]
    body: String,
    #[serde(default = "default_author")]
    author: GhAuthor,
    #[serde(rename = "reviewDecision", default)]
    review_decision: String,
    #[serde(default)]
    comments: Vec<GhComment>,
    #[serde(default)]
    reviews: Vec<GhReview>,
    #[serde(rename = "createdAt", default)]
    created_at: String,
    #[serde(default)]
    commits: Vec<GhCommit>,
    // How the PR ended, for the settled (merged/closed) pane's outcome line.
    // Defaulted like the rest of the details half so a status-only read (which
    // doesn't ask for these) parses as the same empty placeholder.
    // `null`, not just absent, for an open PR (`gh` prints `"mergedAt":null`).
    // `default` only covers a missing key, so this must be `Option` or the
    // parse fails on every open PR whose answer includes the field.
    #[serde(rename = "mergedAt", default)]
    merged_at: Option<String>,
    #[serde(rename = "mergedBy", default)]
    merged_by: Option<GhAuthor>,
    #[serde(rename = "mergeCommit", default)]
    merge_commit: Option<GhMergeCommit>,
    #[serde(rename = "baseRefName", default)]
    base_ref: String,
}

/// `mergeCommit` as `gh pr view --json mergeCommit` prints it: an object with
/// an `oid`, or `null` for a PR that wasn't merged (closed, open).
#[derive(Deserialize)]
struct GhMergeCommit {
    #[serde(default)]
    oid: String,
}

/// `author`'s stand-in when a status-only read didn't ask for it. `login` is
/// the only field the details mapping reads, and it maps onto
/// `PrDetails.author` — so this is the empty author, not a fake one.
fn default_author() -> GhAuthor {
    GhAuthor {
        login: String::new(),
    }
}

impl GhPrView {
    /// Splits one parsed answer into the status and the details. The details
    /// half is handed to `checks.rs` as-is (its comment/review folding, and
    /// the wire shapes it reads, live there) — both halves come from the same
    /// JSON, which is the whole point of the single-request read.
    fn into_parts(self) -> (PrInfo, Option<String>, PrDetails) {
        let state = match self.state.as_str() {
            "MERGED" => PrState::Merged,
            "CLOSED" => PrState::Closed,
            _ => PrState::Open,
        };
        let info = PrInfo {
            number: self.number,
            url: self.url,
            state,
            is_draft: self.is_draft,
            // The same head oid the lineage check reads below — surfaced
            // rather than discarded, so the frontend can tell one version of
            // the PR from the next (DEV-84).
            version: self.head_ref_oid.clone(),
            // The verdict is the status's too: a status-only sync must be able
            // to refresh an approval a push dismissed, so this cannot live on
            // the details half alone (DEV-84).
            review_decision: self.review_decision.clone(),
        };
        let details = checks::pr_details_from_view(GhPrDetailsWithComments {
            number: self.number as u64,
            head_sha: self.head_ref_oid.clone(),
            title: self.title,
            body: self.body,
            author: self.author,
            review_decision: self.review_decision,
            comments: self.comments,
            reviews: self.reviews,
            created_at: self.created_at,
            commits: self.commits,
            merged_at: self.merged_at.unwrap_or_default(),
            merged_by: self.merged_by.map(|a| a.login),
            merge_commit: self.merge_commit.map(|c| c.oid).unwrap_or_default(),
            base_ref: self.base_ref,
            review_threads: Vec::new(),
            review_threads_error: None,
            review_threads_capped: false,
        });
        (info, self.head_ref_oid, details)
    }
}

/// Parse `gh pr view` output into [`PrInfo`], the head ref oid, and the
/// [`PrDetails`]. The head oid is returned separately so [`read_pr`] can check
/// whether the PR actually belongs to the current branch's history.
pub(crate) fn pr_view_from_json(json: &str) -> Result<(PrInfo, Option<String>, PrDetails)> {
    let raw: GhPrView = serde_json::from_str(json)?;
    Ok(raw.into_parts())
}

/// Whether `head` and the current `HEAD` sit on the same commit lineage (one
/// is an ancestor of the other) — the criterion for "this PR is about the
/// branch checked out in `dir`". `git merge-base --is-ancestor` exits 0 for
/// ancestor and 1 for not-ancestor; [`crate::git::git`] surfaces both the
/// non-ancestor and error cases as `Err`, so `.is_ok()` means "is ancestor".
fn same_lineage(dir: &Path, head: &str) -> bool {
    let is_ancestor =
        |a: &str, b: &str| crate::git::git(dir, &["merge-base", "--is-ancestor", a, b]).is_ok();
    is_ancestor(head, "HEAD") || is_ancestor("HEAD", head)
}

/// The current branch's PR in `dir`, if one has ever been opened for it —
/// status and details from **one** `gh pr view`, supplemented by inline review
/// comments from `gh api`. `Ok(None)` means either "no
/// PR exists yet" or "the PR GitHub has for this branch name belongs to a
/// *different* branch" — a reused branch name would otherwise inherit a
/// long-merged PR's state (see [`same_lineage`]).
///
/// This replaced two separate calls (`pr_status`, then `pr_details`). GitHub
/// is eventually consistent — a push or a fresh PR can make one call answer
/// "no pull requests found" for a moment — so two calls could contradict
/// each other: the status named PR #42 while the details said there was none,
/// and nothing in the frontend could ever reconcile that pair (see DEV-80).
/// One request, one answer: either both halves describe the same PR or there
/// is no PR.
pub fn read_pr(dir: &Path) -> Result<Option<PrRead>> {
    read_pr_impl(dir, true)
}

/// `read_pr`, but for callers that only need the status — `pr_poll`'s sidebar
/// badge, and the frontend's `syncPr(wt, { details: false })` by way of the
/// `pr_read` command's `details: false`: skips the details fields in the
/// `--json` field list, so `gh` doesn't serialise a PR's title/body/comments/
/// reviews over the pipe for an answer that gets discarded. Same parsing, same
/// lineage check, same `Ok(None)` convention — the `details` in the result are
/// blank (empty title/body, no comments), the same placeholder the frontend's
/// `statusOnlyRead` builds, because nothing asked for them. Callers must not
/// render them. `reviewDecision` is *not* one of those: it is part of the
/// status (see `read_pr_impl`), so a status-only read still says whether the
/// PR is approved for the commit it names.
pub fn read_pr_status(dir: &Path) -> Result<Option<PrRead>> {
    read_pr_impl(dir, false)
}

/// Both readers use `gh pr view` for status and lineage. Only the details read
/// asks for the extra fields and follows up for inline comments.
fn read_pr_impl(dir: &Path, with_details: bool) -> Result<Option<PrRead>> {
    // The status fields every caller needs, plus the details block only a
    // details-capable caller asked for (see `read_pr_status`'s doc comment).
    // `reviewDecision` sits with the status, not the details: it is the one
    // verdict a push can change without changing number or state, and the
    // frontend must not keep a status-only record's approval on screen after a
    // push dismissed it — see `detailsKey` in `src/lib/pr.ts` (DEV-84).
    const STATUS_FIELDS: &str = "number,url,state,isDraft,headRefOid,reviewDecision";
    // `createdAt` and `commits` feed the PR pane's timeline (opened, then
    // each run of commits between reviews and comments). `commits` is bounded
    // by `gh` itself: its query asks for the first 100 commits, each a few
    // hundred bytes (headline, body, authors, two dates; `--json` can't select
    // subfields), so a details read grows by tens of KB at most. It runs on tab
    // activation and Refresh, not on the background poll (`STATUS_FIELDS`
    // only). The pane says when it hit that cap, since what's cut is the
    // *newest* commits.
    // `mergedAt,mergedBy,mergeCommit,baseRefName` are the settled pane's
    // outcome line ("Merged into main by X, 2 days ago" + merge commit) — tiny
    // fields, read only alongside the details because that is when the pane
    // renders history.
    const DETAILS_FIELDS: &str = "title,body,author,comments,reviews,createdAt,commits,mergedAt,mergedBy,mergeCommit,baseRefName";
    let fields = if with_details {
        format!("{STATUS_FIELDS},{DETAILS_FIELDS}")
    } else {
        STATUS_FIELDS.to_string()
    };
    let stdout = match crate::github::run_bounded(dir, &["pr", "view", "--json", &fields]) {
        Ok((stdout, _)) => stdout,
        Err(crate::github::GhRunError::Failed(stderr)) if checks::is_no_pr_yet(&stderr) => {
            return Ok(None);
        }
        Err(err) => return Err(err.into_error("gh pr view")),
    };
    let (info, head_ref_oid, mut details) = pr_view_from_json(&stdout)?;
    if let Some(head) = head_ref_oid.as_deref()
        && !same_lineage(dir, head)
    {
        tracing::debug!(
            "read_pr: PR #{} head {head} is not on the current branch's lineage; treating as no PR",
            info.number
        );
        return Ok(None);
    }
    if with_details && let Err(err) = read_review_threads(dir, &info, &mut details) {
        // A failed thread read must not cost the description or the review
        // history: the pane renders the rest of the PR; only the inline
        // review conversations are missing. Record why, so the pane can
        // say "couldn't load review threads" instead of showing an empty
        // list as if the PR had none.
        tracing::warn!(
            "read_pr: could not read inline review threads for PR #{}: {err}",
            info.number
        );
        details.review_threads_error = Some(err.to_string());
    }
    Ok(Some(PrRead { info, details }))
}

/// How many review threads one GraphQL page asks for. Threads are paged in
/// 50s so a PR with hundreds of inline comments doesn't need one giant
/// request (or silently see only the first page — `gh api graphql` has no
/// `--paginate` for cursor connections).
const THREADS_PER_PAGE: u32 = 50;
/// Upper bound on thread pages fetched for one read. 20 × 50 = 1,000 threads,
/// far past any real PR; the bound keeps a pathological PR from spawning an
/// unbounded chain of `gh api graphql` calls. When it is reached the result
/// is flagged (`review_threads_capped`) so the UI can say the list may be
/// incomplete instead of presenting a truncated list as complete.
const MAX_THREAD_PAGES: usize = 20;
/// Comments fetched per thread in the thread query, and the size of a
/// follow-up page when a thread has more replies than this.
const COMMENTS_PER_PAGE: u32 = 100;
const MAX_COMMENT_PAGES: usize = 10;

/// `owner`/`repo` for the PR's base repository — taken from the PR URL so the
/// read targets the same repository even when the worktree is on a fork. The
/// URL is `https://<host>/<owner>/<repo>/pull/<n>`.
fn repo_from_pr_url(url: &url::Url) -> Option<(String, String, String)> {
    let host = url.host_str()?.to_string();
    let path = url.path().trim_start_matches('/');
    let (repo_path, _) = path.rsplit_once("/pull/")?;
    let (owner, repo) = repo_path.split_once('/')?;
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some((host, owner.to_string(), repo.to_string()))
}

/// Result of reading a PR's review threads: the threads and whether the last
/// page's `hasNextPage` said there were more than [`MAX_THREAD_PAGES`] allowed.
struct ReadThreads {
    threads: Vec<checks::PrReviewThread>,
    capped: bool,
}

/// Fetch the PR's inline review threads — github.com's conversations: one
/// entry per file+line, with the root comment and its replies, and whether a
/// reviewer resolved it. Replaces the per-review REST comments list, which
/// flattened a Bugbot-style review's several findings (and their replies)
/// into one body. Paged by thread cursor, with each thread's comments paged
/// separately when a thread has more than [`COMMENTS_PER_PAGE`].
fn read_review_threads(dir: &Path, info: &PrInfo, details: &mut PrDetails) -> Result<()> {
    let url = url::Url::parse(&info.url).map_err(|err| Error::Gh {
        command: "gh pr view".into(),
        stderr: format!("Invalid pull request URL: {err}"),
    })?;
    let Some((host, owner, repo)) = repo_from_pr_url(&url) else {
        return Ok(());
    };
    let ReadThreads { threads, capped } =
        fetch_review_threads(dir, &host, &owner, &repo, info.number)?;
    details.review_threads = threads;
    details.review_threads_capped = capped;
    Ok(())
}

/// The paginated read itself, split out so the cap flag is visible to tests
/// without going through `gh`.
fn fetch_review_threads(
    dir: &Path,
    host: &str,
    owner: &str,
    repo: &str,
    number: u32,
) -> Result<ReadThreads> {
    let query = format!(
        r#"query($owner: String!, $repo: String!, $number: Int!, $after: String, $comments: Int!) {{
  repository(owner: $owner, name: $repo) {{
    pullRequest(number: $number) {{
      reviewThreads(first: {THREADS_PER_PAGE}, after: $after) {{
        pageInfo {{ hasNextPage endCursor }}
        nodes {{
          id isResolved isOutdated path line originalLine diffSide
          resolvedBy {{ login }}
          comments(first: $comments) {{
            pageInfo {{ hasNextPage endCursor }}
            nodes {{ id author {{ login }} body createdAt url }}
          }}
        }}
      }}
    }}
  }}
}}"#
    );
    let mut threads: Vec<checks::PrReviewThread> = Vec::new();
    let mut after: Option<String> = None;
    let mut capped = false;
    let mut variables = vec![
        (
            "owner".to_string(),
            serde_json::Value::String(owner.to_string()),
        ),
        (
            "repo".to_string(),
            serde_json::Value::String(repo.to_string()),
        ),
        (
            "number".to_string(),
            serde_json::Value::Number(serde_json::Number::from(number)),
        ),
        (
            "comments".to_string(),
            serde_json::Value::Number(serde_json::Number::from(COMMENTS_PER_PAGE)),
        ),
    ];
    for page_index in 0..MAX_THREAD_PAGES {
        // `$after` is a real GraphQL variable (a cursor is an opaque string
        // GitHub chooses; it must never be spliced into the query text).
        variables.retain(|(name, _)| name != "after");
        if let Some(cursor) = &after {
            variables.push((
                "after".to_string(),
                serde_json::Value::String(cursor.clone()),
            ));
        }
        let envelope: GhEnvelope<checks::GhThreadsPage> =
            graphql_json(dir, host, &query, &variables)?;
        let page = envelope.into_ok()?;
        let Some(connection) = page.and_then(checks::GhThreadsPage::into_connection) else {
            break;
        };
        let (has_next, cursor, nodes) = connection.into_parts();
        for node in nodes {
            let mut pending = checks::PendingThread::from_node(node);
            // A thread longer than one comments page: top up its replies.
            if pending.comments.has_next_page() {
                let thread_id = pending.thread_id().to_string();
                if let Err(err) = read_more_thread_comments(dir, host, &thread_id, &mut pending) {
                    tracing::warn!("read_pr: could not read every reply in a review thread: {err}");
                }
            }
            threads.push(pending.into_review_thread());
        }
        if !has_next || cursor.is_none() {
            break;
        }
        if page_index + 1 == MAX_THREAD_PAGES {
            // There is at least one more page and we are out of budget: the
            // list is partial, say so rather than show it as complete.
            capped = true;
            break;
        }
        after = cursor;
    }
    Ok(ReadThreads { threads, capped })
}

/// Page through the rest of one thread's comments with its node id:
/// `node(id: $id) { ... on PullRequestReviewThread { comments(first:, after:) } }`.
fn read_more_thread_comments(
    dir: &Path,
    host: &str,
    thread_id: &str,
    pending: &mut checks::PendingThread,
) -> Result<()> {
    const QUERY: &str = r#"query($id: ID!, $after: String, $comments: Int!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: $comments, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id author { login } body createdAt url }
      }
    }
  }
}"#;
    let mut after = pending.comments.end_cursor().map(str::to_string);
    for _ in 0..MAX_COMMENT_PAGES {
        let Some(cursor) = after.clone() else {
            break;
        };
        let variables = vec![
            (
                "id".to_string(),
                serde_json::Value::String(thread_id.to_string()),
            ),
            ("after".to_string(), serde_json::Value::String(cursor)),
            (
                "comments".to_string(),
                serde_json::Value::Number(serde_json::Number::from(COMMENTS_PER_PAGE)),
            ),
        ];
        let envelope: GhEnvelope<checks::NodeThreadCommentsData> =
            graphql_json(dir, host, QUERY, &variables)?;
        let Some(more) = envelope.into_ok()?.and_then(|d| d.node).map(|n| n.comments) else {
            break;
        };
        let has_next = more.has_next_page();
        after = more.end_cursor().map(str::to_string);
        pending.comments.merge(more);
        if !has_next {
            break;
        }
    }
    Ok(())
}

/// A `gh api graphql` answer's envelope: `{ data, errors }`. GraphQL reports a
/// rejected query with HTTP 200 and a non-empty `errors` array, so that has
/// to be checked before `data` is read as an answer.
#[derive(Deserialize)]
#[serde(bound(deserialize = "T: serde::de::DeserializeOwned"))]
struct GhEnvelope<T> {
    #[serde(default)]
    data: Option<T>,
    #[serde(default)]
    errors: Vec<GhGraphqlError>,
}

#[derive(Deserialize)]
struct GhGraphqlError {
    #[serde(default)]
    message: String,
}

impl<T> GhEnvelope<T> {
    fn into_ok(mut self) -> Result<Option<T>> {
        if !self.errors.is_empty() {
            let messages: Vec<String> = self
                .errors
                .iter()
                .map(|e| e.message.clone())
                .filter(|m| !m.is_empty())
                .collect();
            return Err(Error::Gh {
                command: "gh api graphql".into(),
                stderr: if messages.is_empty() {
                    "GraphQL request failed".into()
                } else {
                    messages.join("; ")
                },
            });
        }
        let data = self.data.take();
        Ok(data)
    }
}

/// The `gh api graphql` argv for `query` + `variables`. Every variable goes
/// over as a typed `-F key=value` flag (strings stay strings, numbers stay
/// numbers) — never spliced into the query text — so an opaque cursor is
/// passed through verbatim and a value can't change the query's shape.
fn graphql_args(host: &str, query: &str, variables: &[(String, serde_json::Value)]) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "api".into(),
        "--hostname".into(),
        host.into(),
        "graphql".into(),
        "-f".into(),
        format!("query={query}"),
    ];
    for (name, value) in variables {
        let arg = match value {
            serde_json::Value::String(s) => format!("{name}={s}"),
            other => format!("{name}={other}"),
        };
        args.push("-F".into());
        args.push(arg);
    }
    args
}

/// Run one `gh api graphql` query with `variables` and parse its
/// `{ data, errors }` envelope.
fn graphql_json<T: DeserializeOwned>(
    dir: &Path,
    host: &str,
    query: &str,
    variables: &[(String, serde_json::Value)],
) -> Result<GhEnvelope<T>> {
    let args = graphql_args(host, query, variables);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let stdout = crate::github::run_bounded(dir, &arg_refs)
        .map_err(|err| err.into_error("gh api graphql"))?;
    serde_json::from_str(&stdout.0).map_err(|err| Error::Gh {
        command: "gh api graphql".into(),
        stderr: format!("could not parse GraphQL answer: {err}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The full field set `read_pr` asks for; `state`/`isDraft`/etc. are the
    /// same names `gh` prints.
    fn full_json(state: &str, is_draft: bool, head: Option<&str>) -> String {
        let head = head
            .map(|h| format!(r#","headRefOid":"{h}""#))
            .unwrap_or_default();
        format!(
            r###"{{"number":42,"url":"https://github.com/x/y/pull/42","state":"{state}","isDraft":{is_draft}{head},"title":"Add feature","body":"## Summary","author":{{"login":"octocat"}},"reviewDecision":"APPROVED","comments":[],"reviews":[]}}"###
        )
    }

    #[test]
    fn graphql_args_passes_variables_as_typed_flags_not_query_text() {
        let args = graphql_args(
            "github.com",
            "query($after: String) { x }",
            &[
                (
                    "after".to_string(),
                    serde_json::Value::String("Y3Vyc29yOjE".into()),
                ),
                ("number".to_string(), serde_json::Value::Number(2828.into())),
            ],
        );
        // The query is one `-f query=…` flag; the cursor and number are `-F`
        // variables, so neither can alter the query text.
        assert_eq!(
            args[0..5],
            ["api", "--hostname", "github.com", "graphql", "-f"]
        );
        assert_eq!(args[5], "query=query($after: String) { x }");
        assert_eq!(args[6..], ["-F", "after=Y3Vyc29yOjE", "-F", "number=2828"]);
    }

    #[test]
    fn repo_from_pr_url_takes_owner_and_repo_from_the_pr_url() {
        let url =
            url::Url::parse("https://github.com/GetWhys-Engineering/GetWhys/pull/2828").unwrap();
        assert_eq!(
            repo_from_pr_url(&url),
            Some((
                "github.com".into(),
                "GetWhys-Engineering".into(),
                "GetWhys".into()
            ))
        );
        let url = url::Url::parse("https://github.example.com/o/r/pull/1").unwrap();
        assert_eq!(
            repo_from_pr_url(&url),
            Some(("github.example.com".into(), "o".into(), "r".into()))
        );
        assert_eq!(
            repo_from_pr_url(&url::Url::parse("https://github.com/o").unwrap()),
            None
        );
    }

    #[test]
    fn a_graphql_threads_page_maps_to_review_threads_with_replies_and_resolved_state() {
        // The shape `gh api graphql` answers for the PR's `reviewThreads`
        // connection: one thread per file/line, the root comment and its
        // replies together, and `isResolved` from the PR's resolver.
        let page: GhEnvelope<checks::GhThreadsPage> = serde_json::from_str(concat!(
            "{\"data\":{\"repository\":{\"pullRequest\":{\"reviewThreads\":{",
            "\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},",
            "\"nodes\":[",
            "{\"id\":\"PRRT_1\",\"isResolved\":true,\"isOutdated\":false,",
            "\"path\":\"src/app.tsx\",\"line\":267,\"originalLine\":267,\"diffSide\":\"RIGHT\",",
            "\"resolvedBy\":{\"login\":\"mrunia\"},",
            "\"comments\":{\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},\"nodes\":[",
            "{\"id\":\"PRRC_1\",\"author\":{\"login\":\"cursor\"},\"body\":\"Finding\",\"createdAt\":\"2026-12-15T21:41:37Z\",\"url\":\"https://x/1\"},",
            "{\"id\":\"PRRC_2\",\"author\":{\"login\":\"mrunia\"},\"body\":\"fine?\",\"createdAt\":\"2026-12-16T16:40:29Z\",\"url\":\"https://x/2\"}",
            "]}},",
            "{\"id\":\"PRRT_2\",\"isResolved\":false,\"isOutdated\":false,",
            "\"path\":\"src/b.ts\",\"line\":12,\"originalLine\":12,\"diffSide\":\"RIGHT\",\"resolvedBy\":null,",
            "\"comments\":{\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},\"nodes\":[",
            "{\"id\":\"PRRC_3\",\"author\":{\"login\":\"cursor\"},\"body\":\"Other\",\"createdAt\":\"2026-12-15T21:42:00Z\",\"url\":\"https://x/3\"}",
            "]}}]}}}}}"
        )).unwrap();
        let conn = page
            .into_ok()
            .unwrap()
            .and_then(checks::GhThreadsPage::into_connection)
            .unwrap();
        let (has_next, cursor, nodes) = conn.into_parts();
        assert!(!has_next);
        assert_eq!(cursor, None);
        let threads: Vec<checks::PrReviewThread> = nodes
            .into_iter()
            .map(|n| checks::PendingThread::from_node(n).into_review_thread())
            .collect();
        assert_eq!(threads.len(), 2);
        let first = &threads[0];
        assert_eq!(first.id, "PRRT_1");
        assert!(first.resolved);
        assert_eq!(first.resolved_by.as_deref(), Some("mrunia"));
        assert_eq!(first.path, "src/app.tsx");
        assert_eq!(first.line, Some(267));
        assert_eq!(first.comments.len(), 2);
        assert_eq!(first.comments[0].author, "cursor");
        assert_eq!(first.comments[1].author, "mrunia");
        // The second thread is separate — not folded into the first review.
        let second = &threads[1];
        assert_eq!(second.path, "src/b.ts");
        assert!(!second.resolved);
        assert_eq!(second.comments[0].body, "Other");
    }

    #[test]
    fn graphql_errors_are_reported_instead_of_treated_as_an_empty_answer() {
        // GraphQL answers HTTP 200 with an `errors` array when a query is
        // rejected; the read must say why rather than return "no threads".
        let page: GhEnvelope<checks::GhThreadsPage> = serde_json::from_str(
            r#"{"data":null,"errors":[{"message":"Resource not accessible"}]}"#,
        )
        .unwrap();
        let err = match page.into_ok() {
            Ok(_) => panic!("expected a GraphQL error"),
            Err(err) => err,
        };
        assert!(err.to_string().contains("Resource not accessible"), "{err}");
    }

    #[test]
    fn an_absent_head_oid_serialises_as_null_not_omitted() {
        // The frontend declares `version`/`head_sha` as `string | null`, and
        // `detailsAreCurrent` compares the two halves. Omitting the field
        // would hand the frontend `undefined` instead — a different shape for
        // the same "no evidence" answer, which is exactly the kind of drift
        // that makes a comparison quietly read `false`.
        let (info, _, details) = pr_view_from_json(&full_json("OPEN", false, None)).unwrap();
        let read = PrRead { info, details };
        let wire = serde_json::to_string(&read).unwrap();
        assert!(wire.contains(r#""version":null"#), "{wire}");
        assert!(wire.contains(r#""head_sha":null"#), "{wire}");
    }

    #[test]
    fn pr_view_from_json_maps_open_state() {
        let (info, head, _) = pr_view_from_json(&full_json("OPEN", false, None)).unwrap();
        assert_eq!(info.number, 42);
        assert_eq!(info.url, "https://github.com/x/y/pull/42");
        assert_eq!(info.state, PrState::Open);
        assert!(!info.is_draft);
        // GitHub omitted `headRefOid`: "no evidence", not an empty string that
        // would compare unequal to an equally absent `PrDetails.head_sha`.
        assert_eq!(info.version, None);
        assert_eq!(head, None);
    }

    #[test]
    fn pr_view_from_json_maps_merged_state() {
        let (info, _, _) = pr_view_from_json(&full_json("MERGED", false, None)).unwrap();
        assert_eq!(info.state, PrState::Merged);
    }

    #[test]
    fn pr_view_from_json_maps_closed_state() {
        let (info, _, _) = pr_view_from_json(&full_json("CLOSED", false, None)).unwrap();
        assert_eq!(info.state, PrState::Closed);
    }

    #[test]
    fn pr_view_from_json_reads_draft_flag() {
        let (info, _, _) = pr_view_from_json(&full_json("OPEN", true, None)).unwrap();
        assert!(info.is_draft);
    }

    #[test]
    fn pr_view_from_json_reads_head_ref_oid() {
        let (info, head, details) = pr_view_from_json(&full_json(
            "MERGED",
            false,
            Some("799cfd6903dfadd3aaef1effb3e6327db8379692"),
        ))
        .unwrap();
        assert_eq!(info.state, PrState::Merged);
        assert_eq!(
            head.as_deref(),
            Some("799cfd6903dfadd3aaef1effb3e6327db8379692")
        );
        // The same oid reaches the frontend on both halves of the one answer:
        // `PrInfo.version` is the status's copy, `PrDetails.head_sha` the
        // details'. `detailsAreCurrent` compares them (DEV-84).
        assert_eq!(
            info.version.as_deref(),
            Some("799cfd6903dfadd3aaef1effb3e6327db8379692")
        );
        assert_eq!(
            details.head_sha.as_deref(),
            Some("799cfd6903dfadd3aaef1effb3e6327db8379692")
        );
    }

    #[test]
    fn pr_view_from_json_reads_the_details_from_the_same_answer() {
        let json = r#"{
            "number":7,
            "url":"https://github.com/x/y/pull/7",
            "state":"OPEN",
            "isDraft":false,
            "title":"t",
            "body":"b",
            "author":{"login":"octocat"},
            "reviewDecision":"CHANGES_REQUESTED",
            "comments":[
                {"author":{"login":"alice"},"body":"a thought","createdAt":"2026-11-18T18:00:00Z","url":"https://x/c1"}
            ],
            "reviews":[
                {"id":"PRR_1","author":{"login":"jhsu"},"body":"please change","submittedAt":"2026-11-18T19:24:44Z","state":"CHANGES_REQUESTED"}
            ]
        }"#;
        let (info, _, details) = pr_view_from_json(json).unwrap();
        // The status and the details describe the same PR — the number is
        // taken from the one JSON that answered both, not from a second call.
        assert_eq!(info.number, 7);
        assert_eq!(details.number, 7);
        assert_eq!(details.title, "t");
        assert_eq!(details.body, "b");
        assert_eq!(details.author, "octocat");
        assert_eq!(details.review_decision, "CHANGES_REQUESTED");
        assert_eq!(details.comments.len(), 2);
        assert_eq!(details.comments[0].body, "a thought");
        assert_eq!(details.comments[1].review_state, "CHANGES_REQUESTED");
        assert_eq!(details.reviews.len(), 1);
        // No `headRefOid` in this answer: both halves stay `None` rather than
        // being given a placeholder that could never match.
        assert_eq!(info.version, None);
        assert_eq!(details.head_sha, None);
    }

    #[test]
    fn pr_view_from_json_defaults_absent_optional_fields() {
        // A PR with no review required and no comment/review arrays at all:
        // the single request must still parse, the way the details-only read
        // used to.
        let json = r#"{"number":3,"url":"https://x","state":"OPEN","isDraft":false,"title":"t","body":"b","author":{"login":"a"},"comments":[]}"#;
        let (_, head, details) = pr_view_from_json(json).unwrap();
        assert_eq!(head, None);
        assert_eq!(details.review_decision, "");
        assert!(details.reviews.is_empty());
    }

    #[test]
    fn pr_view_from_json_reads_the_timeline_fields() {
        // `createdAt` and `commits` feed the PR pane's timeline. Commits come
        // back oldest first whatever order `gh` lists them in, each named by
        // its first author's login, falling back to the git name.
        let json = r#"{"number":7,"url":"https://x","state":"OPEN","isDraft":false,"title":"t","body":"b","author":{"login":"a"},"comments":[],"createdAt":"2026-12-12T10:00:00Z","commits":[
            {"oid":"bbb","messageHeadline":"Second","committedDate":"2026-12-12T11:00:00Z","authors":[{"name":"Nathan","email":"n@x","id":"","login":""}]},
            {"oid":"aaa","messageHeadline":"First","committedDate":"2026-12-12T09:00:00Z","authors":[{"name":"Nathan","email":"n@x","id":"U_1","login":"nnthnn"}]}
        ]}"#;
        let (_, _, details) = pr_view_from_json(json).unwrap();
        assert_eq!(details.created_at, "2026-12-12T10:00:00Z");
        let commits: Vec<(&str, &str, &str)> = details
            .commits
            .iter()
            .map(|c| (c.oid.as_str(), c.headline.as_str(), c.author.as_str()))
            .collect();
        assert_eq!(
            commits,
            vec![("aaa", "First", "nnthnn"), ("bbb", "Second", "Nathan")]
        );
    }

    #[test]
    fn pr_view_from_json_reads_the_merge_outcome_fields() {
        let json = r#"{"number":7,"url":"https://x","state":"MERGED","isDraft":false,"title":"t","body":"b","author":{"login":"a"},"comments":[],"mergedAt":"2026-12-13T20:00:00Z","mergedBy":{"login":"sarah"},"mergeCommit":{"oid":"abc1234"},"baseRefName":"main"}"#;
        let (_, _, details) = pr_view_from_json(json).unwrap();
        assert_eq!(details.merged_at, "2026-12-13T20:00:00Z");
        assert_eq!(details.merged_by.as_deref(), Some("sarah"));
        assert_eq!(details.merge_commit, "abc1234");
        assert_eq!(details.base_ref, "main");

        // A closed/unmerged PR: no actor, no merge commit — and the fields
        // serialise as `null`/empty rather than being omitted, matching the
        // frontend's `string | null` / `string` shapes. `gh` prints explicit
        // `null` for these on an unmerged PR (not just leaving them out), so
        // a plain `String` field with `#[serde(default)]` rejects the answer.
        let json = r#"{"number":8,"url":"https://x","state":"CLOSED","isDraft":false,"mergedAt":null,"mergedBy":null,"mergeCommit":null}"#;
        let (_, _, details) = pr_view_from_json(json).unwrap();
        assert_eq!(details.merged_at, "");
        assert_eq!(details.merged_by, None);
        assert_eq!(details.merge_commit, "");
        assert_eq!(details.base_ref, "");
        let wire = serde_json::to_string(&details).unwrap();
        assert!(wire.contains(r#""merged_by":null"#), "{wire}");

        // An open PR with the full field list: `gh` returns nulls for all
        // three merge-outcome fields; this must parse, not error the read.
        let json = r#"{"number":9,"url":"https://x","state":"OPEN","isDraft":false,"title":"t","body":"b","author":{"login":"a"},"comments":[],"mergedAt":null,"mergedBy":null,"mergeCommit":null,"baseRefName":"main"}"#;
        let (info, _, details) = pr_view_from_json(json).unwrap();
        assert_eq!(info.number, 9);
        assert_eq!(details.merged_at, "");
        assert_eq!(details.merged_by, None);
        assert_eq!(details.merge_commit, "");
    }

    #[test]
    fn pr_view_from_json_parses_a_status_only_answer() {
        // What `read_pr_status`'s field list gets back: no title/body/author/
        // comments/reviews at all. The status half has to be intact; the
        // details half is the empty placeholder `statusOnlyRead` builds.
        let json = r#"{"number":9,"url":"https://x","state":"OPEN","isDraft":false}"#;
        let (info, head, details) = pr_view_from_json(json).unwrap();
        assert_eq!(info.number, 9);
        assert_eq!(info.state, PrState::Open);
        assert_eq!(head, None);
        assert_eq!(details.number, 9);
        assert_eq!(details.title, "");
        assert_eq!(details.body, "");
        assert_eq!(details.author, "");
        assert_eq!(details.review_decision, "");
        assert!(details.comments.is_empty());
        assert!(details.reviews.is_empty());
    }

    #[test]
    fn a_status_only_answer_still_carries_the_review_decision() {
        // `read_pr_status` asks for `reviewDecision` with the status fields:
        // it is the one verdict a push can change without changing number or
        // state, and the frontend keeps a status-only record's status half on
        // screen (DEV-84). If it ever drifts back into the details half, a
        // status sync would silently stop refreshing the approval.
        let json = r#"{"number":9,"url":"https://x","state":"OPEN","isDraft":false,"headRefOid":"abc","reviewDecision":"APPROVED"}"#;
        let (info, _, details) = pr_view_from_json(json).unwrap();
        assert_eq!(info.version.as_deref(), Some("abc"));
        assert_eq!(details.head_sha.as_deref(), Some("abc"));
        // The verdict is on the *status*, which is what a status-only sync
        // stores and what every surface reads it from (DEV-84).
        assert_eq!(info.review_decision, "APPROVED");
        assert_eq!(details.review_decision, "APPROVED");
        // …and the rest of the details half is still the placeholder.
        assert_eq!(details.title, "");
        assert!(details.comments.is_empty());
    }

    #[test]
    fn pr_view_from_json_errors_on_garbage() {
        assert!(pr_view_from_json("not json").is_err());
    }
}
