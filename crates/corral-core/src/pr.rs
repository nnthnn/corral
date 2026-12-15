//! Query a worktree's PR from GitHub via the `gh` CLI.
//!
//! Reads the current state (`open`, `merged`, or `closed`) and metadata (number, URL,
//! draft status) of the PR associated with the worktree's branch, together with
//! that same PR's title/body/review decision/comments, in **one** `gh pr view`
//! round trip. Inline review comments are read separately — see [`read_pr`].
//! Shells out to `gh` the same way `git.rs`
//! shells out to `git` — `gh` owns auth (`gh auth login`), corral just drives
//! it.

use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::checks::{
    self, GhAuthor, GhComment, GhCommit, GhPrDetailsWithComments, GhReview, PrComment,
    PrCommentLocation, PrDetails,
};
use crate::error::{Error, Result};
use crate::log_err::LogErr;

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
    if with_details && let Err(err) = read_inline_comments(dir, &info, &mut details) {
        tracing::warn!(
            "read_pr: could not read inline comments for PR #{}: {err}",
            info.number
        );
    }
    Ok(Some(PrRead { info, details }))
}

#[derive(Deserialize)]
struct GhInlineComment {
    pull_request_review_id: Option<u64>,
    user: Option<GhAuthor>,
    body: String,
    created_at: String,
    html_url: String,
    path: String,
    line: Option<u64>,
    original_line: Option<u64>,
    side: Option<String>,
}

#[derive(Deserialize)]
struct GhRestReview {
    id: u64,
    node_id: String,
    user: Option<GhAuthor>,
    body: String,
    submitted_at: Option<String>,
    state: String,
    html_url: String,
}

fn read_inline_comments(dir: &Path, info: &PrInfo, details: &mut PrDetails) -> Result<()> {
    // The PR URL identifies the base repository even when the worktree is on a fork.
    let url = url::Url::parse(&info.url).map_err(|err| Error::Gh {
        command: "gh pr view".into(),
        stderr: format!("Invalid pull request URL: {err}"),
    })?;
    let Some((repo, _)) = url.path().trim_start_matches('/').rsplit_once("/pull/") else {
        return Ok(());
    };
    let Some(host) = url.host_str() else {
        return Ok(());
    };
    let endpoint = format!("repos/{repo}/pulls/{}", info.number);
    let inline = gh_api_pages(dir, host, &format!("{endpoint}/comments?per_page=100"))?;
    if inline.is_empty() {
        return Ok(());
    }
    let reviews = gh_api_pages(dir, host, &format!("{endpoint}/reviews?per_page=100"))
        .log_warn("read_pr: could not group inline comments by review")
        .unwrap_or_default();
    group_inline_comments(&mut details.comments, inline, reviews);
    Ok(())
}

fn gh_api_pages<T: DeserializeOwned>(dir: &Path, host: &str, endpoint: &str) -> Result<Vec<T>> {
    let stdout =
        crate::github::run_bounded(dir, &["api", "--hostname", host, "--paginate", endpoint])
            .map_err(|err| err.into_error(&format!("gh api {endpoint}")))?;
    rest_array_pages(stdout.0.as_bytes())
}

fn rest_array_pages<T: DeserializeOwned>(stdout: &[u8]) -> Result<Vec<T>> {
    // Older gh versions can emit each page as a separate JSON array.
    let pages = serde_json::Deserializer::from_slice(stdout)
        .into_iter::<Vec<T>>()
        .collect::<serde_json::Result<Vec<_>>>()?;
    Ok(pages.into_iter().flatten().collect())
}

fn group_inline_comments(
    comments: &mut Vec<PrComment>,
    inline: Vec<GhInlineComment>,
    reviews: Vec<GhRestReview>,
) {
    let mut by_review: HashMap<Option<u64>, Vec<PrComment>> = HashMap::new();
    for comment in inline {
        by_review
            .entry(comment.pull_request_review_id)
            .or_default()
            .push(PrComment {
                id: comment.html_url.clone(),
                author: comment.user.map_or_else(String::new, |user| user.login),
                body: comment.body,
                created_at: comment.created_at,
                url: comment.html_url,
                review_state: String::new(),
                location: Some(PrCommentLocation {
                    path: comment.path,
                    line: comment.line.or(comment.original_line),
                    base_side: comment.side.as_deref() == Some("LEFT"),
                    outdated: comment.line.is_none() && comment.original_line.is_some(),
                }),
                inline_comments: Vec::new(),
            });
    }
    for review in reviews {
        let Some(mut inline_comments) = by_review.remove(&Some(review.id)) else {
            continue;
        };
        inline_comments.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        let id = format!("review:{}", review.node_id);
        if let Some(comment) = comments.iter_mut().find(|comment| comment.id == id) {
            comment.url = review.html_url;
            comment.inline_comments = inline_comments;
        } else if let Some(submitted_at) = review.submitted_at {
            comments.push(PrComment {
                id,
                author: review.user.map_or_else(String::new, |user| user.login),
                body: review.body,
                created_at: submitted_at,
                url: review.html_url,
                review_state: review.state,
                location: None,
                inline_comments,
            });
        }
    }
    comments.extend(by_review.into_values().flatten());
    comments.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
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
    fn inline_comments_attach_to_their_review_even_without_a_summary() {
        let (_, _, mut details) = pr_view_from_json(
            r#"{"number":42,"url":"https://github.com/x/y/pull/42","state":"OPEN","isDraft":false,"reviews":[
                {"id":"first","author":{"login":"bot"},"body":"One finding","state":"COMMENTED","submittedAt":"2026-11-18T00:00:00Z"},
                {"id":"second","author":{"login":"bot"},"body":"","state":"COMMENTED","submittedAt":"2026-11-18T00:01:00Z"}
            ]}"#,
        )
        .unwrap();
        let inline = serde_json::from_str(
            r#"[
                {"pull_request_review_id":2,"user":{"login":"bot"},"body":"Second finding","created_at":"2026-11-18T00:01:00Z","html_url":"https://x/2","path":"src/b.rs","line":null,"original_line":12,"side":"LEFT"},
                {"pull_request_review_id":1,"user":{"login":"bot"},"body":"First finding","created_at":"2026-11-18T00:00:00Z","html_url":"https://x/1","path":"src/a.rs","line":8,"original_line":7}
            ]"#,
        )
        .unwrap();
        let reviews = serde_json::from_str(
            r#"[
                {"id":1,"node_id":"first","user":{"login":"bot"},"body":"One finding","state":"COMMENTED","submitted_at":"2026-11-18T00:00:00Z","html_url":"https://x/review-1"},
                {"id":2,"node_id":"second","user":{"login":"bot"},"body":"","state":"COMMENTED","submitted_at":"2026-11-18T00:01:00Z","html_url":"https://x/review-2"}
            ]"#,
        )
        .unwrap();

        group_inline_comments(&mut details.comments, inline, reviews);

        assert_eq!(details.comments.len(), 2);
        let first = &details.comments[0];
        assert_eq!(first.body, "One finding");
        assert_eq!(first.inline_comments[0].body, "First finding");
        assert_eq!(
            first.inline_comments[0].location.as_ref().unwrap().line,
            Some(8)
        );
        let second = &details.comments[1];
        assert!(second.body.is_empty());
        assert_eq!(second.inline_comments[0].body, "Second finding");
        let location = second.inline_comments[0].location.as_ref().unwrap();
        assert_eq!(location.line, Some(12));
        assert!(location.base_side);
        assert!(location.outdated);
    }

    #[test]
    fn inline_comments_survive_missing_review_metadata_and_separate_rest_pages() {
        let inline = rest_array_pages(
            br#"[
                {"pull_request_review_id":null,"body":"Unassociated","created_at":"2026-11-18T00:00:00Z","html_url":"https://x/1","path":"src/a.rs","line":8}
            ][
                {"pull_request_review_id":2,"body":"Missing review","created_at":"2026-11-18T00:01:00Z","html_url":"https://x/2","path":"src/b.rs","line":12}
            ]"#,
        )
        .unwrap();
        let mut comments = Vec::new();

        group_inline_comments(&mut comments, inline, Vec::new());

        assert_eq!(comments.len(), 2);
        assert_eq!(comments[0].body, "Unassociated");
        assert_eq!(comments[1].body, "Missing review");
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
