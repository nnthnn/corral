//! GitHub check-run status, PR comments, merge, and the details half of
//! `gh pr view` — shells out to `gh` the same way `pr.rs` does; `gh` owns
//! auth, corral just drives it. There is exactly one `gh pr view` per read:
//! `pr::read_pr` issues it and hands the metadata here (see
//! `pr_details_from_view`), so the status and the details can't disagree.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckBucket {
    Pass,
    Fail,
    Pending,
    Skipping,
    Cancel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckRun {
    pub name: String,
    pub workflow: String,
    pub bucket: CheckBucket,
    pub url: String,
}

/// Coarse aggregate of a PR's check runs — just enough for the sidebar to
/// show "CI running"/"CI failed" for every worktree without shipping the full
/// per-check list (`checksByWtId`, which the PR tab fetches on demand).
/// `total == 0` means "PR has no checks configured"; the whole summary is
/// held as `Option` by callers so "unknown / no PR" stays distinct from
/// "known to have no checks".
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChecksSummary {
    pub total: u32,
    pub pending: u32,
    /// Terminal non-pass runs — `fail` plus `cancel`, since a cancelled run
    /// is equally "something didn't pass and needs a look".
    pub failed: u32,
}

impl ChecksSummary {
    /// Whether nothing is still running and nothing failed — i.e. every
    /// check either passed or was skipped.
    pub fn is_green(&self) -> bool {
        self.pending == 0 && self.failed == 0
    }
}

/// Fold a full check-run list into the coarse [`ChecksSummary`].
pub fn summarize_checks(checks: &[CheckRun]) -> ChecksSummary {
    let mut summary = ChecksSummary::default();
    for check in checks {
        summary.total += 1;
        match check.bucket {
            CheckBucket::Pending => summary.pending += 1,
            CheckBucket::Fail | CheckBucket::Cancel => summary.failed += 1,
            CheckBucket::Pass | CheckBucket::Skipping => {}
        }
    }
    summary
}

#[derive(Deserialize)]
struct GhCheck {
    name: String,
    workflow: String,
    bucket: String,
    link: String,
}

/// Maps `gh pr checks --json name,workflow,bucket,link`'s stdout. An
/// unrecognized bucket string falls back to `Pending` rather than erroring —
/// `gh` may add new bucket values corral doesn't know about yet, and
/// "pending" is the safe (non-mergeable) default.
pub fn checks_from_json(json: &str) -> Result<Vec<CheckRun>> {
    let raw: Vec<GhCheck> = serde_json::from_str(json)?;
    Ok(raw
        .into_iter()
        .map(|c| CheckRun {
            name: c.name,
            workflow: c.workflow,
            bucket: match c.bucket.as_str() {
                "pass" => CheckBucket::Pass,
                "fail" => CheckBucket::Fail,
                "skipping" => CheckBucket::Skipping,
                "cancel" => CheckBucket::Cancel,
                _ => CheckBucket::Pending,
            },
            url: c.link,
        })
        .collect())
}

/// One comment on a PR: an issue comment, a review body, or a message in an
/// inline review thread (a thread's root or one of its replies — see
/// [`PrReviewThread`], where threads and their resolved state live).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrComment {
    /// Stable identity for the frontend's list key: the issue comment's URL,
    /// `review:<id>` for a review (`gh` exposes no per-review URL), or the
    /// review-thread comment's GraphQL node id (`PRRC_…`).
    pub id: String,
    pub author: String,
    pub body: String,
    pub created_at: String,
    /// Link to the comment on GitHub. Empty for reviews, which `gh` gives no
    /// URL for.
    pub url: String,
    /// Empty for an ordinary issue comment; otherwise GitHub's review state
    /// (`APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`) — reviews
    /// with a body show up in the same timeline on github.com.
    #[serde(default)]
    pub review_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<PrCommentLocation>,
}

/// One review thread as GitHub's GraphQL API reports it — the unit github.com
/// shows as a collapsible conversation box (file + line header, the root
/// comment, its replies, and a resolved badge).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrReviewThread {
    /// GraphQL node id of the thread.
    pub id: String,
    pub resolved: bool,
    pub path: String,
    pub line: Option<u64>,
    pub original_line: Option<u64>,
    #[serde(default)]
    pub outdated: bool,
    #[serde(default)]
    pub base_side: bool,
    /// Reviewer who marked the thread resolved, if any.
    #[serde(default)]
    pub resolved_by: Option<String>,
    /// Root comment, then replies oldest first. A thread always has at least
    /// this one comment.
    pub comments: Vec<PrComment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrCommentLocation {
    pub path: String,
    pub line: Option<u64>,
    #[serde(default)]
    pub base_side: bool,
    #[serde(default)]
    pub outdated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrReview {
    /// `review:<node id>`, the same id the review's card carries in
    /// [`PrDetails::comments`] when it has a body — so the timeline can tell
    /// "this review already has a card" exactly, not by author and time.
    #[serde(default)]
    pub id: String,
    pub author: String,
    /// `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, or `DISMISSED`.
    pub state: String,
    pub submitted_at: String,
}

/// One commit on the PR, for the PR pane's timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrCommit {
    pub oid: String,
    /// The commit message's first line.
    pub headline: String,
    /// ISO 8601 UTC, like every other timestamp here.
    pub committed_at: String,
    /// The first author's GitHub login, else their git name; empty when `gh`
    /// reported neither.
    pub author: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrDetails {
    /// The PR these details describe. Carried on the details themselves (not
    /// threaded in by the caller) so a consumer can tell whether they still
    /// match the PR that's open — a branch can close a PR and open a new one,
    /// and a details fetch can land after that.
    pub number: u64,
    /// The head commit these details describe, as GitHub reported it in the
    /// same `gh pr view`. A push moves it without changing the number, and
    /// GitHub's review decision is per-head-commit — so this is what says
    /// whether a review decision still applies (DEV-84). Allowed to be absent:
    /// a `gh` that doesn't report one must leave "no evidence" rather than a
    /// value that changes on every read.
    ///
    /// Serialised even when absent, so it matches `PrInfo.version`'s shape on
    /// the wire (`string | null` on the frontend, never `undefined`).
    #[serde(default)]
    pub head_sha: Option<String>,
    pub title: String,
    pub body: String,
    /// GitHub login of the PR's author.
    pub author: String,
    /// GitHub's review decision: `APPROVED`, `CHANGES_REQUESTED`,
    /// `REVIEW_REQUIRED`, or an empty string when no review is required.
    #[serde(default)]
    pub review_decision: String,
    pub comments: Vec<PrComment>,
    /// Every submitted review, in submission order — the Approvals panel
    /// folds them down to each reviewer's latest state. Kept separate from
    /// `comments` because a review may have no body.
    #[serde(default)]
    pub reviews: Vec<PrReview>,
    /// When the PR was opened (ISO 8601 UTC); empty when `gh` didn't say.
    /// The timeline's first entry.
    #[serde(default)]
    pub created_at: String,
    /// The PR's commits, oldest first. Defaulted so a details record stored
    /// before this field existed still reads.
    #[serde(default)]
    pub commits: Vec<PrCommit>,
    /// When the PR was merged (`mergedAt`), ISO 8601 UTC; empty for an open
    /// or closed PR, or when `gh` didn't say. The settled pane's outcome line
    /// ("Merged ... ago") and the timeline's closing entry.
    #[serde(default)]
    pub merged_at: String,
    /// GitHub login of whoever merged it (`mergedBy`, `None` when `gh`
    /// reported no actor — auto-merge, a deleted account, or a non-merged
    /// PR). Serialised even when absent, like `head_sha`: the frontend
    /// declares `string | null`.
    #[serde(default)]
    pub merged_by: Option<String>,
    /// The commit the PR was merged into (`mergeCommit.oid`), empty for a
    /// closed/unmerged PR or a merge GitHub hasn't finished creating.
    #[serde(default)]
    pub merge_commit: String,
    /// Branch the PR targets (`baseRefName`, e.g. `main`), empty when `gh`
    /// didn't report one. Names the destination in "Merged into main".
    #[serde(default)]
    pub base_ref: String,
    /// Inline review threads, grouped the way github.com shows them: one
    /// conversation per file+line, root comment and its replies together,
    /// resolved threads kept with their resolved state. Read from the
    /// PR's GraphQL `reviewThreads` connection. Empty when the PR has no
    /// inline comments (or the read didn't ask for them); `#[serde(default)]`
    /// so a details record written before this field existed still reads.
    #[serde(default)]
    pub review_threads: Vec<PrReviewThread>,
    /// Set when the review-thread read failed (network, GraphQL error, auth)
    /// so `review_threads` being empty means "couldn't read them", not "the
    /// PR has no inline comments". The pane shows a caption instead of
    /// pretending the list is complete; cleared on a later read that succeeds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_threads_error: Option<String>,
    /// True when the thread list stopped at the page cap and may be missing
    /// later threads; the pane says the list is partial rather than showing
    /// it as complete.
    #[serde(default)]
    pub review_threads_capped: bool,
}

impl PrDetails {
    /// Every inline review comment across `review_threads`, flat and oldest
    /// first — the list `corral review`-style hand-offs (Add to chat) and
    /// comment counts read. Each carries its file/line location, so a reply
    /// is attributed to the same line as its thread's root.
    pub fn inline_comments(&self) -> Vec<&PrComment> {
        let mut all: Vec<&PrComment> = self
            .review_threads
            .iter()
            .flat_map(|t| t.comments.iter())
            .collect();
        all.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        all
    }
}

#[derive(Deserialize)]
pub(crate) struct GhAuthor {
    pub(crate) login: String,
}

/// A `{ login }` object in a GraphQL answer (`resolvedBy: { login }`, a
/// comment's `author`), nullable — a deleted account or an unattributed
/// comment comes back as `null`.
#[derive(Deserialize)]
pub(crate) struct GhLogin {
    #[serde(default)]
    pub(crate) login: String,
}

/// Parses just the metadata fields of a `gh pr view` answer — test-only. The
/// production path is `pr::read_pr`, which parses the status and the details
/// out of one answer together; these tests exercise only the details half's
/// mapping.
///
/// Deserialized through `pr::GhPrView`, the one shape that defines `gh`'s
/// answer, and split into parts — the same path `read_pr` takes.
#[cfg(test)]
pub(crate) fn pr_details_from_json(json: &str) -> Result<PrDetails> {
    let (_, _, details) = crate::pr::pr_view_from_json(json)?;
    Ok(details)
}

#[derive(Deserialize)]
pub(crate) struct GhComment {
    pub(crate) author: GhAuthor,
    pub(crate) body: String,
    #[serde(rename = "createdAt")]
    created_at: String,
    url: String,
}

/// One node of `gh api graphql`'s `reviewThreads { nodes { … } }` connection.
#[derive(Deserialize)]
pub(crate) struct GhThreadNode {
    pub(crate) id: String,
    #[serde(rename = "isResolved")]
    is_resolved: bool,
    #[serde(rename = "isOutdated", default)]
    is_outdated: bool,
    #[serde(rename = "path", default)]
    path: String,
    #[serde(rename = "line", default)]
    line: Option<u64>,
    #[serde(rename = "originalLine", default)]
    original_line: Option<u64>,
    #[serde(rename = "diffSide", default)]
    diff_side: Option<String>,
    #[serde(rename = "resolvedBy", default)]
    resolved_by: Option<GhLogin>,
    #[serde(default)]
    comments: GhThreadComments,
}

/// One review thread as `gh api graphql` returns it (the PR's `reviewThreads`
/// connection). Parsed in `pr.rs` and mapped to [`PrReviewThread`].
pub(crate) struct GhReviewThread {
    pub(crate) id: String,
    pub(crate) is_resolved: bool,
    pub(crate) path: String,
    pub(crate) line: Option<u64>,
    pub(crate) original_line: Option<u64>,
    pub(crate) is_outdated: bool,
    pub(crate) diff_side: Option<String>,
    pub(crate) resolved_by: Option<String>,
    pub(crate) comments: Vec<PrReviewThreadComment>,
}

/// A paginated comment connection (`comments(first: 100)`).
#[derive(Default, Deserialize)]
pub(crate) struct GhThreadComments {
    #[serde(rename = "pageInfo", default)]
    page_info: GhPageInfo,
    #[serde(rename = "nodes", default)]
    nodes: Vec<GhThreadCommentNode>,
}

impl GhThreadComments {
    pub(crate) fn merge(&mut self, mut next: GhThreadComments) {
        self.page_info = next.page_info;
        self.nodes.append(&mut next.nodes);
    }

    pub(crate) fn has_next_page(&self) -> bool {
        self.page_info.has_next_page
    }

    pub(crate) fn end_cursor(&self) -> Option<&str> {
        self.page_info.end_cursor.as_deref()
    }

    pub(crate) fn into_parts(self) -> (bool, Vec<GhThreadCommentNode>) {
        (self.page_info.has_next_page, self.nodes)
    }
}

/// A cursor-paginated connection (`reviewThreads(first: N, after: …)`).
#[derive(Deserialize)]
pub(crate) struct GhThreadConnection {
    #[serde(rename = "pageInfo", default)]
    pub(crate) page_info: GhPageInfo,
    #[serde(rename = "nodes", default)]
    nodes: Vec<GhThreadNode>,
}

/// The shape of the `reviewThreads` page query's `data` envelope:
/// `{ repository: { pullRequest: { reviewThreads: {…} } } }`.
#[derive(Deserialize)]
pub(crate) struct GhThreadsPage {
    pub(crate) repository: Option<GhThreadsRepo>,
}

impl GhThreadsPage {
    /// The `reviewThreads` connection from a parsed page, or `None` when the
    /// repository / PR / connection is missing (a closed or deleted PR).
    pub(crate) fn into_connection(self) -> Option<GhThreadConnection> {
        Some(self.repository?.pull_request?.review_threads)
    }
}

impl GhThreadConnection {
    pub(crate) fn into_parts(self) -> (bool, Option<String>, Vec<GhThreadNode>) {
        (
            self.page_info.has_next_page,
            self.page_info.end_cursor,
            self.nodes,
        )
    }
}

#[derive(Deserialize)]
pub(crate) struct GhThreadsRepo {
    #[serde(rename = "pullRequest")]
    pub(crate) pull_request: Option<GhThreadsPullRequest>,
}

#[derive(Deserialize)]
pub(crate) struct GhThreadsPullRequest {
    #[serde(rename = "reviewThreads")]
    pub(crate) review_threads: GhThreadConnection,
}

#[derive(Default, Deserialize)]
pub(crate) struct GhPageInfo {
    #[serde(rename = "hasNextPage", default)]
    pub(crate) has_next_page: bool,
    #[serde(rename = "endCursor", default)]
    pub(crate) end_cursor: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct GhThreadCommentNode {
    #[serde(default)]
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) author: Option<GhLogin>,
    #[serde(default)]
    pub(crate) body: String,
    #[serde(rename = "createdAt", default)]
    pub(crate) created_at: String,
    #[serde(default)]
    pub(crate) url: String,
}

/// One entry of `gh pr view --json commits`.
#[derive(Deserialize)]
pub(crate) struct GhCommit {
    oid: String,
    #[serde(rename = "messageHeadline", default)]
    message_headline: String,
    #[serde(rename = "committedDate", default)]
    committed_date: String,
    #[serde(default)]
    authors: Vec<GhCommitAuthor>,
}

/// One of a commit's authors as `gh pr view --json commits` prints it. `gh`
/// flattens GraphQL's `{ name, email, user { id, login } }` into
/// `{ name, email, id, login }` (`api/export_pr.go`), so `login` sits beside
/// `name`, and is empty when the git author isn't linked to a GitHub account.
#[derive(Deserialize)]
struct GhCommitAuthor {
    #[serde(default)]
    login: String,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
pub(crate) struct GhReview {
    pub(crate) id: String,
    pub(crate) author: GhAuthor,
    pub(crate) body: String,
    #[serde(rename = "submittedAt")]
    submitted_at: String,
    state: String,
}

/// The metadata half of one `gh pr view` answer — `corral_core::pr::read_pr`'s
/// `GhPrView` hands this over so a single subprocess serves both the status
/// ([`crate::pr::PrInfo`]) and the details. Split out like this (rather than
/// parsed from stdout twice) so the two halves can't be read from different
/// JSON.
///
/// `pub(crate)` because it's plumbing between `pr.rs` and here, not a shape
/// any caller outside this crate builds. The raw wire shapes below are shared
/// with `pr.rs`: its `GhPrView` deserializes the same fields, so `gh`'s JSON is
/// defined once, here.
pub(crate) struct GhPrDetailsWithComments {
    pub number: u64,
    pub head_sha: Option<String>,
    pub title: String,
    pub body: String,
    pub author: GhAuthor,
    pub review_decision: String,
    pub comments: Vec<GhComment>,
    pub reviews: Vec<GhReview>,
    pub created_at: String,
    pub commits: Vec<GhCommit>,
    pub merged_at: String,
    pub merged_by: Option<String>,
    pub merge_commit: String,
    pub base_ref: String,
    /// Defaults to empty for the status-only placeholder, where nothing asked
    /// for threads.
    pub review_threads: Vec<GhReviewThread>,
    /// Why the thread read failed, if it did (`read_pr` sets this).
    pub review_threads_error: Option<String>,
    /// Whether the thread list hit the page cap (`read_pr` sets this).
    pub review_threads_capped: bool,
}

/// Maps the metadata fields of `gh pr view --json
/// number,title,body,author,reviewDecision,comments,reviews` onto
/// [`PrDetails`].
///
/// Issue comments and review bodies are folded into one chronological list,
/// mirroring github.com's timeline: a review such as "nice, much better"
/// (submitted with an approve) is a comment the user expects to see, but
/// `gh`'s `comments` field only carries issue comments. Reviews with an empty
/// body are skipped — they'd render as blank "No content." cards, and the
/// summary card's Approvals column already reports the review decision.
pub(crate) fn pr_details_from_view(raw: GhPrDetailsWithComments) -> PrDetails {
    let mut reviews: Vec<PrReview> = raw
        .reviews
        .iter()
        .map(|r| PrReview {
            id: format!("review:{}", r.id),
            author: r.author.login.clone(),
            state: r.state.clone(),
            submitted_at: r.submitted_at.clone(),
        })
        .collect();
    // Inline review threads are their own list on the details (see
    // `PrReviewThread`), not comments: a review's thread replies are a
    // conversation with its own resolved state, not extra text on the
    // review body.
    let mut comments: Vec<PrComment> = raw
        .comments
        .into_iter()
        .map(|c| PrComment {
            id: c.url.clone(),
            author: c.author.login,
            body: c.body,
            created_at: c.created_at,
            url: c.url,
            review_state: String::new(),
            location: None,
        })
        .collect();
    comments.extend(
        raw.reviews
            .into_iter()
            .filter(|r| !r.body.trim().is_empty())
            .map(|r| PrComment {
                id: format!("review:{}", r.id),
                author: r.author.login,
                body: r.body,
                created_at: r.submitted_at,
                url: String::new(),
                review_state: r.state,
                location: None,
            }),
    );
    // Both timestamp fields are ISO 8601 UTC (`...Z`), so lexicographic order
    // is chronological — GitHub's timeline shows the two kinds interleaved.
    comments.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    // Likewise oldest-first, so the frontend can fold each reviewer down to
    // their latest review by taking the last entry.
    reviews.sort_by(|a, b| a.submitted_at.cmp(&b.submitted_at));
    let mut commits: Vec<PrCommit> = raw
        .commits
        .into_iter()
        .map(|c| {
            let author = c
                .authors
                .into_iter()
                .next()
                .map(|a| if a.login.is_empty() { a.name } else { a.login })
                .unwrap_or_default();
            PrCommit {
                oid: c.oid,
                headline: c.message_headline,
                committed_at: c.committed_date,
                author,
            }
        })
        .collect();
    // `gh` lists them in branch order already; sorted anyway so the timeline
    // never depends on that.
    commits.sort_by(|a, b| a.committed_at.cmp(&b.committed_at));
    let mut review_threads: Vec<PrReviewThread> = raw
        .review_threads
        .into_iter()
        .map(PrReviewThread::from)
        // A thread with no comments has nothing to show; GitHub never emits
        // one, but a deserialized record could.
        .filter(|t| !t.comments.is_empty())
        .collect();
    let review_threads_error = raw.review_threads_error;
    let review_threads_capped = raw.review_threads_capped;
    for thread in &mut review_threads {
        thread
            .comments
            .sort_by(|a, b| a.created_at.cmp(&b.created_at));
    }
    // Oldest thread first — a thread's position in the conversation follows
    // its root comment, the same way issue comments and reviews are ordered.
    review_threads.sort_by(|a, b| {
        fn at(t: &PrReviewThread) -> &str {
            t.comments.first().map_or("", |c| c.created_at.as_str())
        }
        at(a).cmp(at(b)).then_with(|| a.id.cmp(&b.id))
    });
    PrDetails {
        number: raw.number,
        head_sha: raw.head_sha,
        title: raw.title,
        body: raw.body,
        author: raw.author.login,
        review_decision: raw.review_decision,
        comments,
        reviews,
        created_at: raw.created_at,
        commits,
        merged_at: raw.merged_at,
        merged_by: raw.merged_by,
        merge_commit: raw.merge_commit,
        base_ref: raw.base_ref,
        review_threads,
        review_threads_error,
        review_threads_capped,
    }
}

impl PrComment {
    /// One entry from `gh api graphql`'s `reviewThreads` connection: carries
    /// its thread's file/line location so every comment (root or reply) is
    /// attributable in a flat list.
    pub(crate) fn from_thread_comment(
        c: PrReviewThreadComment,
        path: &str,
        line: Option<u64>,
        base_side: bool,
        outdated: bool,
    ) -> PrComment {
        PrComment {
            id: c.id,
            author: c.author,
            body: c.body,
            created_at: c.created_at,
            url: c.url,
            review_state: String::new(),
            location: Some(PrCommentLocation {
                path: path.to_string(),
                line,
                base_side,
                outdated,
            }),
        }
    }
}

pub(crate) struct PrReviewThreadComment {
    pub(crate) id: String,
    pub(crate) author: String,
    pub(crate) body: String,
    pub(crate) created_at: String,
    pub(crate) url: String,
}

/// A thread node while its comments may still be paged: keeps the comment
/// connection (not just the first page's nodes) so a follow-up page can be
/// appended before mapping to [`PrReviewThread`].
pub(crate) struct PendingThread {
    node: GhThreadNode,
    pub(crate) comments: GhThreadComments,
}

impl PendingThread {
    pub(crate) fn from_node(mut node: GhThreadNode) -> Self {
        let comments = std::mem::take(&mut node.comments);
        Self { node, comments }
    }

    pub(crate) fn thread_id(&self) -> &str {
        &self.node.id
    }

    /// The thread in the wire shape `pr_details_from_view` consumes, so a
    /// parsed thread and a synthesized one go through the same mapping.
    pub(crate) fn into_gh_review_thread(self) -> GhReviewThread {
        let node = self.node;
        let (_, nodes) = self.comments.into_parts();
        GhReviewThread {
            id: node.id,
            is_resolved: node.is_resolved,
            path: node.path,
            line: node.line,
            original_line: node.original_line,
            is_outdated: node.is_outdated,
            diff_side: node.diff_side,
            resolved_by: node.resolved_by.map(|r| r.login),
            comments: nodes
                .into_iter()
                .map(|c| PrReviewThreadComment {
                    id: c.id,
                    author: c.author.map_or_else(String::new, |a| a.login),
                    body: c.body,
                    created_at: c.created_at,
                    url: c.url,
                })
                .collect(),
        }
    }

    pub(crate) fn into_review_thread(self) -> PrReviewThread {
        PrReviewThread::from(self.into_gh_review_thread())
    }
}

/// The `data` half of the follow-up comments query:
/// `{ node: { ... on PullRequestReviewThread { comments } } }`.
#[derive(Deserialize)]
pub(crate) struct NodeThreadCommentsData {
    #[serde(default)]
    pub(crate) node: Option<NodeThreadCommentsNode>,
}

#[derive(Deserialize)]
pub(crate) struct NodeThreadCommentsNode {
    #[serde(default)]
    pub(crate) comments: GhThreadComments,
}

impl From<GhReviewThread> for PrReviewThread {
    fn from(raw: GhReviewThread) -> Self {
        let line = raw.line.or(raw.original_line);
        let base_side = raw.diff_side.as_deref() == Some("LEFT");
        let comments: Vec<PrComment> = raw
            .comments
            .into_iter()
            .map(|c| PrComment::from_thread_comment(c, &raw.path, line, base_side, raw.is_outdated))
            .collect();
        PrReviewThread {
            id: raw.id,
            resolved: raw.is_resolved,
            path: raw.path,
            line,
            original_line: raw.original_line,
            outdated: raw.is_outdated,
            base_side,
            resolved_by: raw.resolved_by,
            comments,
        }
    }
}

/// Parses the run ID out of a `gh pr checks` check's `link`, e.g.
/// `https://github.com/owner/repo/actions/runs/123456/job/789` -> `"123456"`.
/// Returns `None` if the URL doesn't contain a numeric `/runs/<id>` segment.
pub fn run_id_from_check_url(url: &str) -> Option<&str> {
    let after = url.split("/runs/").nth(1)?;
    let id = after.split('/').next()?;
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(id)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum MergePrResult {
    Merged,
    /// GitHub rejected the merge — `reason` is its stderr (e.g. "required
    /// status check ... is expected"). Empty stderr falls back to a generic
    /// `"no reason given"` so the UI never shows a blank reason.
    /// Client-side check gating in the
    /// frontend is a UX nicety; this is the authoritative outcome.
    Rejected {
        reason: String,
    },
}

pub fn merge_pr_result_from_output(success: bool, stderr: &str) -> MergePrResult {
    if success {
        MergePrResult::Merged
    } else {
        let reason = stderr.trim();
        MergePrResult::Rejected {
            reason: if reason.is_empty() {
                "no reason given".to_string()
            } else {
                reason.to_string()
            },
        }
    }
}

/// Whether `stderr` from a `gh pr ...` command means "the PR (or its checks)
/// aren't available yet" rather than a real failure — GitHub's
/// eventual-consistency window right after a PR is created, or a worktree
/// with no PR at all. Callers treat this as empty data instead of an error,
/// so a freshly-pushed PR doesn't flash a "couldn't refresh" banner while
/// GitHub catches up.
///
/// Must stay *narrow* (DEV-92). An answer here is stored as a confirmed "no
/// PR", which suppresses every explanation a surface could give — including
/// the GitHub-availability hint — so only `gh`'s own sentences count, anchored
/// at the start of a line. Matching the phrase anywhere would let an HTTP
/// error page or a GraphQL message that merely quotes it pass for an answer.
/// The auth/permission failures are kept out by the same rule rather than by
/// an earlier stage: `gh`'s wording for them ("Bad credentials…", "You are not
/// logged into any GitHub hosts…") never opens a line with any of the
/// phrases, so they fall through to `Error::Gh` and `github::classify` — which
/// the PR read path never needs to call first for this to be correct.
pub(crate) fn is_no_pr_yet(stderr: &str) -> bool {
    const PHRASES: [&str; 3] = [
        "no pull requests found",
        "no checks reported",
        "no commit found on the pull request",
    ];
    stderr.lines().any(|line| {
        let line = line.trim_start();
        PHRASES.iter().any(|phrase| line.starts_with(phrase))
    })
}

/// The open PR's check runs for the current branch in `dir` —
/// `gh pr checks --json name,workflow,bucket,link`. Returns an empty `Vec`
/// if there's no PR yet or it has no checks configured, rather than erroring
/// (mirrors `pr::read_pr`'s "no PR yet" -> `Ok(None)` convention).
pub fn pr_checks(dir: &Path) -> Result<Vec<CheckRun>> {
    let stdout = match crate::github::run_bounded(
        dir,
        &["pr", "checks", "--json", "name,workflow,bucket,link"],
    ) {
        Ok((stdout, _)) => stdout,
        Err(crate::github::GhRunError::Failed(stderr)) if is_no_pr_yet(&stderr) => {
            return Ok(Vec::new());
        }
        Err(err) => return Err(err.into_error("gh pr checks")),
    };
    checks_from_json(&stdout)
}

/// How many trailing lines of a failed check's log to keep — enough context
/// to diagnose without flooding the PTY/agent context on a huge log.
const LOG_TAIL_LINES: usize = 200;

fn tail_lines(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join("\n")
}

/// The failing job's log for one check run, truncated to its last
/// [`LOG_TAIL_LINES`] lines — `gh run view <run_id> --log-failed`, where
/// `run_id` is parsed out of the check's `link` URL.
pub fn check_log(dir: &Path, check_url: &str) -> Result<String> {
    let run_id = run_id_from_check_url(check_url)
        .ok_or_else(|| Error::Other(format!("couldn't parse a run id out of {check_url:?}")))?;
    let (stdout, _) = crate::github::run_bounded(dir, &["run", "view", run_id, "--log-failed"])
        .map_err(|err| err.into_error("gh run view"))?;
    Ok(tail_lines(&stdout, LOG_TAIL_LINES))
}

/// How `gh pr merge` merges the PR. The UI's merge button lets the user pick
/// one (and remembers the last pick); GitHub rejects a method the repo doesn't
/// allow with its own message, which comes back as `MergePrResult::Rejected`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MergeMethod {
    Merge,
    Squash,
    Rebase,
}

impl MergeMethod {
    /// The `gh pr merge` flag for this method. There is no default to fall
    /// back on: `--squash`/`--merge`/`--rebase` each set GitHub's
    /// `mergeMethod`, and omitting all three leaves `gh` with nothing to send
    /// from a captured subprocess.
    pub fn flag(self) -> &'static str {
        match self {
            MergeMethod::Merge => "--merge",
            MergeMethod::Squash => "--squash",
            MergeMethod::Rebase => "--rebase",
        }
    }
}

/// The three merge methods, in menu order — the fallback for every lookup
/// failure, so the UI keeps offering everything and GitHub stays the
/// authority.
const ALL_MERGE_METHODS: [MergeMethod; 3] =
    [MergeMethod::Merge, MergeMethod::Squash, MergeMethod::Rebase];

/// Parses `gh api graphql`'s `repository { mergeCommitAllowed squashMergeAllowed
/// rebaseMergeAllowed }` answer into the allowed methods, in [`MergeMethod`]
/// order. Each flag is `Option<bool>`: `null` (the token can't see the repo's
/// settings) is treated like a lookup failure and returns all three; an
/// explicit all-false set returns an empty list (no method is allowed —
/// the caller must not re-offer ones GitHub would reject).
pub fn merge_methods_from_graphql_json(json: &str) -> Vec<MergeMethod> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RepoFlags {
        #[serde(default)]
        merge_commit_allowed: Option<bool>,
        #[serde(default)]
        squash_merge_allowed: Option<bool>,
        #[serde(default)]
        rebase_merge_allowed: Option<bool>,
    }
    #[derive(Deserialize)]
    struct Data {
        repository: Option<RepoFlags>,
    }
    #[derive(Deserialize)]
    struct Envelope {
        #[serde(default)]
        data: Option<Data>,
    }
    let Ok(envelope) = serde_json::from_str::<Envelope>(json) else {
        return ALL_MERGE_METHODS.to_vec();
    };
    let Some(flags) = envelope.data.and_then(|d| d.repository) else {
        return ALL_MERGE_METHODS.to_vec();
    };
    let (Some(merge), Some(squash), Some(rebase)) = (
        flags.merge_commit_allowed,
        flags.squash_merge_allowed,
        flags.rebase_merge_allowed,
    ) else {
        return ALL_MERGE_METHODS.to_vec();
    };
    [
        (MergeMethod::Merge, merge),
        (MergeMethod::Squash, squash),
        (MergeMethod::Rebase, rebase),
    ]
    .into_iter()
    .filter_map(|(method, allowed)| allowed.then_some(method))
    .collect()
}

/// The merge methods the PR's *base* repo allows — the repo `gh pr merge`
/// targets, which for a fork PR isn't necessarily origin.
///
/// Finds the base repo from `gh pr view --json url`: the PR URL always names
/// the repo that hosts the PR — the base repo, even for a cross-repo/fork PR
/// (`https://github.com/<base owner>/<base repo>/pull/<n>`). Then asks
/// `gh api graphql --hostname <host>` for that repo's three merge flags (the
/// REST repo payload returns `null` for these on repos the token can't
/// administer, while the GraphQL booleans are readable with plain repo
/// access). The host from the PR URL is passed via `--hostname`, so GitHub
/// Enterprise hosts work too.
///
/// Any failure — either `gh` call, an unparsable URL, a `null` flag, an
/// unparseable answer — returns all three methods, today's behavior: the menu
/// shows everything and GitHub rejects a method the repo forbids with its own
/// message.
pub fn merge_methods(dir: &Path) -> Vec<MergeMethod> {
    let view = match crate::github::run_bounded(dir, &["pr", "view", "--json", "url"]) {
        Ok((stdout, _)) => stdout,
        Err(err) => {
            tracing::warn!(
                "merge_methods: gh pr view failed: {}",
                err.into_error("gh pr view")
            );
            return ALL_MERGE_METHODS.to_vec();
        }
    };
    let Some((host, owner, repo)) = base_repo_from_pr_json(&view) else {
        tracing::warn!("merge_methods: could not determine the PR's base repository");
        return ALL_MERGE_METHODS.to_vec();
    };
    let args = merge_methods_graphql_args(&host, &owner, &repo);
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match crate::github::run_bounded(dir, &arg_refs) {
        Ok((stdout, _)) => merge_methods_from_graphql_json(&stdout),
        Err(err) => {
            tracing::warn!(
                "merge_methods: gh api graphql failed: {}",
                err.into_error("gh api graphql")
            );
            ALL_MERGE_METHODS.to_vec()
        }
    }
}

/// The `gh api graphql` argv for `merge_methods`'s repo-flag query. The
/// endpoint is the literal `graphql` (`gh api` switches on that word for
/// GraphQL mode) and the host is a separate `--hostname` flag — embedding the
/// host in the endpoint path makes `gh api` treat it as a REST endpoint.
fn merge_methods_graphql_args(host: &str, owner: &str, repo: &str) -> Vec<String> {
    // owner/name go over as typed `-F` variables, never spliced into the query
    // text, so they can't change the query's shape.
    const QUERY: &str = "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed } }";
    vec![
        "api".into(),
        "graphql".into(),
        "--hostname".into(),
        host.into(),
        "-f".into(),
        format!("query={QUERY}"),
        "-F".into(),
        format!("owner={owner}"),
        "-F".into(),
        format!("name={repo}"),
    ]
}

/// `(host, owner, repo)` of the PR's base repository from `gh pr view --json
/// url`'s output (`https://<host>/<owner>/<repo>/pull/<n>`).
fn base_repo_from_pr_json(json: &str) -> Option<(String, String, String)> {
    #[derive(Deserialize)]
    struct PrView {
        #[serde(default)]
        url: String,
    }
    let view: PrView = serde_json::from_str(json).ok()?;
    let url = url::Url::parse(&view.url).ok()?;
    base_repo_from_pr_url(&url)
}

/// `(host, owner, repo)` for a PR URL `https://<host>/<owner>/<repo>/pull/<n>`.
fn base_repo_from_pr_url(url: &url::Url) -> Option<(String, String, String)> {
    let host = url.host_str()?.to_string();
    let path = url.path().trim_start_matches('/');
    let (repo_path, _) = path.rsplit_once("/pull/")?;
    let (owner, repo) = repo_path.split_once('/')?;
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some((host, owner.to_string(), repo.to_string()))
}

/// Merges the current branch's open PR with `method` — `gh pr merge
/// --merge|--squash|--rebase`.
/// GitHub enforces branch-protection required checks server-side regardless
/// of what corral's UI shows, so a rejection here is always authoritative
/// (see `MergePrResult::Rejected`).
pub fn merge_pr(dir: &Path, method: MergeMethod) -> Result<MergePrResult> {
    match crate::github::run_bounded(dir, &["pr", "merge", method.flag()]) {
        Ok((_, stderr)) => Ok(merge_pr_result_from_output(true, &stderr)),
        // `gh` ran and said no: GitHub rejected the merge with a message,
        // the authoritative outcome. A failure to *run* it (missing `gh`, an
        // unreadable worktree), a bare exit status/signal (`Exited`), or a
        // request that timed out (`TimedOut`) is not a reported rejection —
        // the merge may even have landed server-side — so surface it as an
        // error rather than "GitHub didn't merge the PR".
        Err(crate::github::GhRunError::Failed(stderr)) => {
            Ok(merge_pr_result_from_output(false, &stderr))
        }
        Err(err) => Err(err.into_error("gh pr merge")),
    }
}

/// Marks the current branch's draft PR as ready for review —
/// `gh pr ready`.
pub fn mark_pr_ready(dir: &Path) -> Result<()> {
    crate::github::run_bounded(dir, &["pr", "ready"])
        .map_err(|err| err.into_error("gh pr ready"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_from_json_maps_all_known_buckets() {
        let json = r#"[
            {"name":"build","workflow":"ci.yml","bucket":"pass","link":"https://x/1"},
            {"name":"test","workflow":"ci.yml","bucket":"fail","link":"https://x/2"},
            {"name":"lint","workflow":"ci.yml","bucket":"pending","link":"https://x/3"},
            {"name":"docs","workflow":"ci.yml","bucket":"skipping","link":"https://x/4"},
            {"name":"deploy","workflow":"ci.yml","bucket":"cancel","link":"https://x/5"}
        ]"#;
        let checks = checks_from_json(json).unwrap();
        assert_eq!(checks.len(), 5);
        assert_eq!(checks[0].bucket, CheckBucket::Pass);
        assert_eq!(checks[1].bucket, CheckBucket::Fail);
        assert_eq!(checks[2].bucket, CheckBucket::Pending);
        assert_eq!(checks[3].bucket, CheckBucket::Skipping);
        assert_eq!(checks[4].bucket, CheckBucket::Cancel);
        assert_eq!(checks[0].name, "build");
        assert_eq!(checks[0].url, "https://x/1");
    }

    #[test]
    fn checks_from_json_defaults_unknown_bucket_to_pending() {
        let json =
            r#"[{"name":"x","workflow":"w","bucket":"weird_new_value","link":"https://x/1"}]"#;
        assert_eq!(
            checks_from_json(json).unwrap()[0].bucket,
            CheckBucket::Pending
        );
    }

    fn run(bucket: CheckBucket) -> CheckRun {
        CheckRun {
            name: "c".into(),
            workflow: "w".into(),
            bucket,
            url: "https://x".into(),
        }
    }

    #[test]
    fn summarize_checks_counts_total_pending_and_failed() {
        let summary = summarize_checks(&[
            run(CheckBucket::Pass),
            run(CheckBucket::Pending),
            run(CheckBucket::Pending),
            run(CheckBucket::Fail),
            run(CheckBucket::Cancel),
            run(CheckBucket::Skipping),
        ]);
        assert_eq!(summary.total, 6);
        assert_eq!(summary.pending, 2);
        // Both fail and cancel count as "failed" for the sidebar's purposes.
        assert_eq!(summary.failed, 2);
        assert!(!summary.is_green());
    }

    #[test]
    fn summarize_checks_is_green_when_only_pass_and_skip() {
        let summary = summarize_checks(&[run(CheckBucket::Pass), run(CheckBucket::Skipping)]);
        assert_eq!(summary.total, 2);
        assert_eq!(summary.pending, 0);
        assert_eq!(summary.failed, 0);
        assert!(summary.is_green());
    }

    #[test]
    fn summarize_checks_of_empty_list_is_green_with_zero_total() {
        let summary = summarize_checks(&[]);
        assert_eq!(summary.total, 0);
        assert!(summary.is_green());
    }

    #[test]
    fn pr_details_from_json_maps_title_body_and_comments() {
        // The status fields are what the single `gh pr view` answers alongside the
        // details — this is `pr_read`'s one payload, split by `pr::GhPrView`.
        let json = r###"{"number":42,"url":"https://x/pull/42","state":"OPEN","isDraft":false,"title":"Add feature","body":"## Summary\n- did a thing","author":{"login":"octocat"},"reviewDecision":"REVIEW_REQUIRED","comments":[{"author":{"login":"github-actions"},"body":"CI note","createdAt":"2026-07-15T00:00:00Z","url":"https://x/c1"}]}"###;
        let details = pr_details_from_json(json).unwrap();
        assert_eq!(details.number, 42);
        assert_eq!(details.title, "Add feature");
        assert_eq!(details.body, "## Summary\n- did a thing");
        assert_eq!(details.author, "octocat");
        assert_eq!(details.review_decision, "REVIEW_REQUIRED");
        assert_eq!(details.comments.len(), 1);
        assert_eq!(details.comments[0].id, "https://x/c1");
        assert_eq!(details.comments[0].author, "github-actions");
        assert_eq!(details.comments[0].body, "CI note");
        assert_eq!(details.comments[0].url, "https://x/c1");
        assert_eq!(details.comments[0].review_state, "");
    }

    #[test]
    fn pr_details_from_json_includes_review_bodies_in_chronological_order() {
        // `gh pr view --json comments` only returns issue comments — a review
        // submitted with a body (what github.com shows as a timeline comment)
        // lives under `reviews` instead. Regression: the PR tab said "No
        // comments yet" for a PR whose only comment was an approving review.
        let json = r#"{
            "number":7,
            "url":"https://x/pull/7",
            "state":"OPEN",
            "isDraft":false,
            "title":"t",
            "body":"b",
            "author":{"login":"octocat"},
            "comments":[
                {"author":{"login":"alice"},"body":"later issue comment","createdAt":"2026-11-18T20:00:00Z","url":"https://x/c2"},
                {"author":{"login":"alice"},"body":"earlier issue comment","createdAt":"2026-11-18T18:00:00Z","url":"https://x/c1"}
            ],
            "reviews":[
                {"id":"PRR_1","author":{"login":"jhsu"},"body":"nice, much better","submittedAt":"2026-11-18T19:24:44Z","state":"APPROVED"},
                {"id":"PRR_2","author":{"login":"bob"},"body":"","submittedAt":"2026-11-18T21:00:00Z","state":"COMMENTED"}
            ]
        }"#;
        let details = pr_details_from_json(json).unwrap();
        assert_eq!(details.number, 7);
        // The bodyless review is dropped; the rest interleave by time.
        assert_eq!(details.comments.len(), 3);
        assert_eq!(details.comments[0].body, "earlier issue comment");
        assert_eq!(details.comments[1].body, "nice, much better");
        assert_eq!(details.comments[2].body, "later issue comment");
        // Review entries get a synthetic key (no URL from `gh`) and keep their
        // review state so the UI can say "approved these changes".
        assert_eq!(details.comments[1].id, "review:PRR_1");
        assert_eq!(details.comments[1].url, "");
        assert_eq!(details.comments[1].review_state, "APPROVED");
        assert_eq!(details.comments[1].author, "jhsu");
        assert_eq!(details.comments[1].created_at, "2026-11-18T19:24:44Z");
        // The Approvals panel keeps every review (even a bodyless one) so it
        // can show who reviewed and in what state, oldest first.
        assert_eq!(details.reviews.len(), 2);
        assert_eq!(details.reviews[0].author, "jhsu");
        assert_eq!(details.reviews[0].state, "APPROVED");
        assert_eq!(details.reviews[1].author, "bob");
        assert_eq!(details.reviews[1].state, "COMMENTED");
        // Each review carries the same id as its card, so the timeline can
        // tell which reviews already have one.
        assert_eq!(details.reviews[0].id, details.comments[1].id);
        assert_eq!(details.reviews[1].id, "review:PRR_2");
    }

    #[test]
    fn pr_details_from_json_handles_no_comments() {
        let json = r#"{"number":3,"url":"https://x/pull/3","state":"OPEN","isDraft":false,"title":"t","body":"b","author":{"login":"a"},"comments":[]}"#;
        let details = pr_details_from_json(json).unwrap();
        assert!(details.comments.is_empty());
        assert!(details.reviews.is_empty());
        // `reviewDecision` is absent when no review is required — defaults to
        // empty rather than failing the whole parse.
        assert_eq!(details.review_decision, "");
    }

    #[test]
    fn run_id_from_check_url_extracts_numeric_run_id() {
        assert_eq!(
            run_id_from_check_url("https://github.com/o/r/actions/runs/123456/job/789"),
            Some("123456")
        );
    }

    #[test]
    fn run_id_from_check_url_none_without_runs_segment() {
        assert_eq!(run_id_from_check_url("https://github.com/o/r/pull/1"), None);
    }

    #[test]
    fn run_id_from_check_url_none_when_segment_not_numeric() {
        assert_eq!(
            run_id_from_check_url("https://github.com/o/r/actions/runs/abc/job/789"),
            None
        );
    }

    #[test]
    fn merge_pr_result_from_output_maps_success() {
        assert!(matches!(
            merge_pr_result_from_output(true, ""),
            MergePrResult::Merged
        ));
    }

    #[test]
    fn merge_method_serializes_as_its_name_and_maps_to_the_gh_flag() {
        // The wire name the frontend sends (`"merge"`/`"squash"`/`"rebase"`),
        // and the `gh pr merge` flag each maps to.
        let pairs = [
            (MergeMethod::Merge, "\"merge\"", "--merge"),
            (MergeMethod::Squash, "\"squash\"", "--squash"),
            (MergeMethod::Rebase, "\"rebase\"", "--rebase"),
        ];
        for (method, json, flag) in pairs {
            assert_eq!(serde_json::to_string(&method).unwrap(), json);
            assert_eq!(method.flag(), flag);
            let parsed: MergeMethod = serde_json::from_str(json).unwrap();
            assert_eq!(parsed, method);
        }
    }

    #[test]
    fn merge_methods_from_graphql_json_keeps_only_allowed_flags_in_order() {
        // Shape recorded from `gh api graphql` (query in `merge_methods`).
        let json = r#"{"data":{"repository":{"mergeCommitAllowed":false,"squashMergeAllowed":true,"rebaseMergeAllowed":true}}}"#;
        assert_eq!(
            merge_methods_from_graphql_json(json),
            vec![MergeMethod::Squash, MergeMethod::Rebase]
        );
        let only_squash = r#"{"data":{"repository":{"mergeCommitAllowed":false,"squashMergeAllowed":true,"rebaseMergeAllowed":false}}}"#;
        assert_eq!(
            merge_methods_from_graphql_json(only_squash),
            vec![MergeMethod::Squash]
        );
    }

    #[test]
    fn merge_methods_from_graphql_json_keeps_an_explicit_all_false_empty() {
        // A repo that allows nothing comes back empty: the UI shows neither
        // method nor menu (falls back to the remembered setting only).
        let json = r#"{"data":{"repository":{"mergeCommitAllowed":false,"squashMergeAllowed":false,"rebaseMergeAllowed":false}}}"#;
        assert!(merge_methods_from_graphql_json(json).is_empty());
    }

    #[test]
    fn merge_methods_from_graphql_json_falls_back_to_all_when_null_or_unparseable() {
        let all = vec![MergeMethod::Merge, MergeMethod::Squash, MergeMethod::Rebase];
        assert_eq!(merge_methods_from_graphql_json("not json"), all);
        assert_eq!(merge_methods_from_graphql_json("{}"), all);
        // `null` flags (the token can't see the repo's settings) are a lookup
        // failure, not "nothing allowed".
        assert_eq!(
            merge_methods_from_graphql_json(
                r#"{"data":{"repository":{"mergeCommitAllowed":null,"squashMergeAllowed":null,"rebaseMergeAllowed":null}}}"#
            ),
            all
        );
        assert_eq!(merge_methods_from_graphql_json(r#"{"data":{}}"#), all);
    }

    #[test]
    fn base_repo_from_pr_json_reads_the_url_for_same_repo_and_fork_prs() {
        // Real `gh pr view --json url,isCrossRepository -R cli/cli 15389`
        // (same-repo) and `… 15381` (fork PR) output: the URL names the base
        // repo — cli/cli — in both cases, never the fork.
        for json in [
            r#"{"isCrossRepository":false,"url":"https://github.com/cli/cli/pull/15389"}"#,
            r#"{"isCrossRepository":true,"url":"https://github.com/cli/cli/pull/15381"}"#,
        ] {
            assert_eq!(
                base_repo_from_pr_json(json),
                Some((
                    "github.com".to_string(),
                    "cli".to_string(),
                    "cli".to_string()
                )),
                "{json}"
            );
        }
        assert_eq!(base_repo_from_pr_json("{}"), None);
        assert_eq!(base_repo_from_pr_json(r#"{"url":"not a url"}"#), None);
    }

    #[test]
    fn base_repo_from_pr_json_keeps_the_hostname_for_enterprise_hosts() {
        let json = r#"{"url":"https://ghe.example.com/o/r/pull/1"}"#;
        assert_eq!(
            base_repo_from_pr_json(json),
            Some((
                "ghe.example.com".to_string(),
                "o".to_string(),
                "r".to_string()
            ))
        );
    }

    #[test]
    fn merge_methods_graphql_args_use_the_graphql_word_and_hostname_flag() {
        // `gh api` only enters GraphQL mode when the endpoint arg is the
        // literal `graphql`; the host must be a separate `--hostname` flag —
        // `/{host}/graphql` is a REST path and 404s.
        let args = merge_methods_graphql_args("ghe.example.com", "cli", "cli");
        assert_eq!(
            &args[0..5],
            ["api", "graphql", "--hostname", "ghe.example.com", "-f"]
        );
        assert_eq!(
            args[5],
            r#"query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed } }"#
        );
        // owner/name travel as typed variables, not spliced into the query.
        assert_eq!(&args[6..], ["-F", "owner=cli", "-F", "name=cli"]);
    }

    /// A `gh` shell shim on PATH that records its argv and answers the two
    /// calls `merge_methods` makes. `api_ok: false` makes the `api` call exit
    /// nonzero. Unix-only: shell script.
    #[cfg(unix)]
    fn fake_gh(
        pr_view_json: &str,
        graphql_json: &str,
        api_ok: bool,
    ) -> (tempfile::TempDir, std::path::PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("argv.log");
        let api_arm = if api_ok {
            format!("  printf '%s' '{graphql_json}'\n")
        } else {
            "  echo 'HTTP 404' >&2\n  exit 1\n".to_string()
        };
        let script = format!(
            r#"#!/bin/sh
printf '%s\n' "$*" >> "{log}"
if [ "$1" = "pr" ]; then
  printf '%s' '{pr_view_json}'
elif [ "$1" = "api" ]; then
{api_arm}else
  echo "unexpected gh call: $*" >&2
  exit 1
fi
"#,
            log = log.display(),
        );
        let gh = dir.path().join("gh");
        std::fs::write(&gh, script).unwrap();
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        (dir, log)
    }

    /// Runs `merge_methods` with a fake `gh` first on PATH. `github::run_bounded`
    /// resolves `gh` through PATH, so the env mutation is held under the
    /// process-wide `bin::resolve_executable` lock (`crate::bin::path_lock`)
    /// for the duration of the call — other tests (e.g. diagnostics' report
    /// walk, which resolves `gh` via `github::probe`) read PATH too. Returns
    /// the methods and the argv lines `gh` saw.
    #[cfg(unix)]
    fn run_merge_methods_with_gh(
        pr_view_json: &str,
        graphql_json: &str,
        api_ok: bool,
    ) -> (Vec<MergeMethod>, String) {
        let _guard = crate::bin::path_lock();
        let (dir, log) = fake_gh(pr_view_json, graphql_json, api_ok);
        let old_path = std::env::var_os("PATH");
        let mut paths = vec![dir.path().to_path_buf()];
        paths.extend(std::env::split_paths(
            old_path.as_deref().unwrap_or_default(),
        ));
        // SAFETY: the process-wide path lock is held for the whole mutation
        // window, so no other test reads PATH concurrently.
        unsafe { std::env::set_var("PATH", std::env::join_paths(paths).unwrap()) };
        // `run_bounded` runs `gh` with `dir` as cwd, so it must be a real dir.
        let cwd = tempfile::tempdir().unwrap();
        let result = merge_methods(cwd.path());
        // Drop any probe cached while the fake `gh` was on PATH before the
        // path lock is released, so later tests see the real `gh` again.
        crate::github::forget_cache();
        // SAFETY: same lock as above; restoring the process PATH.
        unsafe {
            match old_path {
                Some(p) => std::env::set_var("PATH", p),
                None => std::env::remove_var("PATH"),
            }
        }
        let logged = std::fs::read_to_string(&log).unwrap_or_default();
        (result, logged)
    }

    #[cfg(unix)]
    #[test]
    fn merge_methods_calls_gh_pr_view_then_graphql_and_filters_the_flags() {
        // Fork PR: the URL still names the base repo (cli/cli). Real
        // `gh pr view --json url,isCrossRepository -R cli/cli 15381` output.
        let (methods, logged) = run_merge_methods_with_gh(
            r#"{"isCrossRepository":true,"url":"https://github.com/cli/cli/pull/15381"}"#,
            r#"{"data":{"repository":{"mergeCommitAllowed":false,"squashMergeAllowed":true,"rebaseMergeAllowed":true}}}"#,
            true,
        );
        assert_eq!(methods, vec![MergeMethod::Squash, MergeMethod::Rebase]);
        let lines: Vec<&str> = logged.lines().collect();
        assert_eq!(lines.len(), 2, "{logged}");
        assert_eq!(lines[0], "pr view --json url");
        // Literal `graphql` endpoint (not `/<host>/graphql`) + `--hostname`,
        // with owner/name as typed variables rather than spliced into the
        // query text.
        assert!(
            lines[1].starts_with(
                "api graphql --hostname github.com -f query=query($owner: String!, $name: String!)"
            ),
            "{logged}"
        );
        assert!(lines[1].ends_with("-F owner=cli -F name=cli"), "{logged}");
    }

    #[cfg(unix)]
    #[test]
    fn merge_methods_falls_back_to_all_when_gh_api_fails_or_flags_are_null() {
        let all = vec![MergeMethod::Merge, MergeMethod::Squash, MergeMethod::Rebase];
        // `null` flags (token can't see settings) → all three.
        let (methods, _) = run_merge_methods_with_gh(
            r#"{"url":"https://github.com/cli/cli/pull/1"}"#,
            r#"{"data":{"repository":{"mergeCommitAllowed":null,"squashMergeAllowed":null,"rebaseMergeAllowed":null}}}"#,
            true,
        );
        assert_eq!(methods, all);
        // `gh api graphql` exits nonzero → all three.
        let (methods, _) =
            run_merge_methods_with_gh(r#"{"url":"https://github.com/cli/cli/pull/1"}"#, "", false);
        assert_eq!(methods, all);
    }

    #[test]
    fn merge_pr_result_from_output_maps_failure_with_trimmed_reason() {
        let result = merge_pr_result_from_output(false, "  required check missing  \n");
        match result {
            MergePrResult::Rejected { reason } => assert_eq!(reason, "required check missing"),
            _ => panic!("expected Rejected"),
        }
    }

    #[test]
    fn merge_pr_result_from_output_falls_back_when_stderr_is_empty() {
        let result = merge_pr_result_from_output(false, "   \n");
        match result {
            MergePrResult::Rejected { reason } => assert_eq!(reason, "no reason given"),
            _ => panic!("expected Rejected"),
        }
    }

    #[test]
    fn is_no_pr_yet_recognizes_github_eventual_consistency_errors() {
        assert!(is_no_pr_yet("no pull requests found"));
        assert!(is_no_pr_yet("no pull requests found for branch \"feat/x\""));
        assert!(is_no_pr_yet("no checks reported on the 'feat/x' branch"));
        assert!(is_no_pr_yet("no commit found on the pull request"));
        // `gh` prints its messages after a blank line in some failures.
        assert!(is_no_pr_yet(
            "failed to run git: exit status 128\nno pull requests found"
        ));
        assert!(!is_no_pr_yet("some other error"));
    }

    #[test]
    fn is_no_pr_yet_ignores_the_phrase_inside_a_larger_failure() {
        // DEV-92: a failure that merely *contains* the sentence is not an
        // answer. Storing one as "no PR" hides why nothing loaded.
        assert!(!is_no_pr_yet(
            "HTTP 403: Resource not accessible (https://api.github.com/graphql)"
        ));
        assert!(!is_no_pr_yet(
            "GraphQL: Could not resolve to a Repository; no pull requests found"
        ));
        // A failure body that quotes the sentence mid-line. The old
        // `contains` matcher accepted this and stored it as a confirmed "no
        // PR", which is exactly what DEV-92 reported.
        assert!(!is_no_pr_yet(
            "non-200 OK status code: 422 Unprocessable Entity body: {\"message\":\"Validation Failed: no pull requests found for this branch\"}"
        ));
        // The auth/permission failures DEV-92 was filed about: never "no PR".
        // Nothing here runs `github::classify` first — the phrases simply don't
        // open a line, so these fall through to `Error::Gh`, where classify can
        // name them. The frontend gets a reason instead of a confirmed answer.
        for text in [
            "HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login -h github.com",
            "You are not logged into any GitHub hosts. Run gh auth login to authenticate.",
        ] {
            assert!(!is_no_pr_yet(text), "{text:?}");
            assert_eq!(
                crate::github::classify(&Error::Gh {
                    command: "gh pr view".into(),
                    stderr: text.into(),
                }),
                Some(crate::github::GhState::Unauthenticated),
                "{text:?} must be classified instead"
            );
        }
    }
}

#[cfg(test)]
mod thread_tests {
    use super::*;

    fn thread_node(json: &str) -> GhThreadNode {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn parses_a_graphql_thread_with_replies_and_resolved_state() {
        let json = concat!(
            "{",
            "\"id\":\"PRRT_1\",",
            "\"isResolved\":true,",
            "\"isOutdated\":false,",
            "\"path\":\"frontend/src/main/contexts/app-context.tsx\",",
            "\"line\":267,",
            "\"originalLine\":267,",
            "\"diffSide\":\"RIGHT\",",
            "\"resolvedBy\":{\"login\":\"mrunia\"},",
            "\"comments\":{",
            "\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},",
            "\"nodes\":[",
            "{\"id\":\"PRRC_1\",\"author\":{\"login\":\"cursor\"},\"body\":\"Finding body\",\"createdAt\":\"2026-12-15T21:41:37Z\",\"url\":\"https://x/1\"},",
            "{\"id\":\"PRRC_2\",\"author\":{\"login\":\"mrunia\"},\"body\":\"fine?\",\"createdAt\":\"2026-12-16T16:40:29Z\",\"url\":\"https://x/2\"}",
            "]}}"
        );
        let node = thread_node(json);
        let pending = PendingThread::from_node(node);
        assert!(!pending.comments.has_next_page());
        assert_eq!(pending.thread_id(), "PRRT_1");
        assert_eq!(pending.comments.end_cursor(), None);
        let thread = pending.into_review_thread();
        assert!(thread.resolved);
        assert!(!thread.outdated);
        assert_eq!(thread.path, "frontend/src/main/contexts/app-context.tsx");
        assert_eq!(thread.line, Some(267));
        assert_eq!(thread.resolved_by.as_deref(), Some("mrunia"));
        assert!(!thread.base_side);
        assert_eq!(thread.comments.len(), 2);
        assert_eq!(thread.comments[0].id, "PRRC_1");
        assert_eq!(thread.comments[0].author, "cursor");
        assert_eq!(thread.comments[0].body, "Finding body");
        assert_eq!(
            thread.comments[0].location.as_ref().unwrap().path,
            "frontend/src/main/contexts/app-context.tsx"
        );
        assert_eq!(thread.comments[1].author, "mrunia");
        assert!(thread.comments[1].location.is_some());
    }

    #[test]
    fn a_thread_on_the_base_side_or_outdated_carries_that_location() {
        let json = concat!(
            "{\"id\":\"PRRT_2\",\"isResolved\":false,\"isOutdated\":true,",
            "\"path\":\"a.rs\",\"line\":null,\"originalLine\":12,\"diffSide\":\"LEFT\",",
            "\"resolvedBy\":null,",
            "\"comments\":{\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},",
            "\"nodes\":[{\"id\":\"PRRC_3\",\"author\":null,\"body\":\"x\",\"createdAt\":\"2026-12-15T00:00:00Z\",\"url\":\"u\"}]}}"
        );
        let thread = PendingThread::from_node(thread_node(json)).into_review_thread();
        assert!(!thread.resolved);
        assert!(thread.outdated);
        assert!(thread.base_side);
        assert_eq!(thread.line, Some(12));
        assert_eq!(thread.line, thread.original_line);
        let location = thread.comments[0].location.as_ref().unwrap();
        assert_eq!(location.line, Some(12));
        assert!(location.outdated);
        assert!(location.base_side);
        assert_eq!(thread.comments[0].author, ""); // deleted account
    }

    #[test]
    fn thread_flags_round_trip_through_pr_details() {
        let json = r#"{"number":1,"url":"https://x","state":"OPEN","isDraft":false,"title":"t","body":"b","author":{"login":"a"},"comments":[],"review_decision":""}"#;
        let mut d = pr_details_from_json(json).unwrap();
        assert_eq!(d.review_threads_error, None);
        assert!(!d.review_threads_capped);
        // What `pr.rs` sets when the thread read failed (or was truncated).
        d.review_threads_error = Some("network down".into());
        d.review_threads_capped = true;
        let wire = serde_json::to_string(&d).unwrap();
        let back: PrDetails = serde_json::from_str(&wire).unwrap();
        assert_eq!(back.review_threads_error.as_deref(), Some("network down"));
        assert!(back.review_threads_capped);
        // Errors are omitted from the wire when absent, so an old record
        // (or a healthy read) doesn't carry a null.
        let ok = pr_details_from_json(json).unwrap();
        let wire_ok = serde_json::to_string(&ok).unwrap();
        assert!(!wire_ok.contains("review_threads_error"), "{wire_ok}");
    }

    #[test]
    fn commentless_threads_are_dropped_and_threads_sort_by_their_root_time() {
        let page: GhThreadsPage = serde_json::from_str(concat!(
            "{\"repository\":{\"pullRequest\":{\"reviewThreads\":{\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},\"nodes\":[",
            "{\"id\":\"PRRT_empty\",\"isResolved\":false,\"path\":\"a.rs\",\"line\":1,\"comments\":{\"pageInfo\":{\"hasNextPage\":false},\"nodes\":[]}},",
            "{\"id\":\"PRRT_late\",\"isResolved\":false,\"path\":\"b.rs\",\"line\":2,\"comments\":{\"pageInfo\":{\"hasNextPage\":false},\"nodes\":[{\"id\":\"c1\",\"author\":{\"login\":\"a\"},\"body\":\"late\",\"createdAt\":\"2026-12-15T12:00:00Z\",\"url\":\"u1\"}]}},",
            "{\"id\":\"PRRT_early\",\"isResolved\":false,\"path\":\"c.rs\",\"line\":3,\"comments\":{\"pageInfo\":{\"hasNextPage\":false},\"nodes\":[{\"id\":\"c2\",\"author\":{\"login\":\"a\"},\"body\":\"early\",\"createdAt\":\"2026-12-15T09:00:00Z\",\"url\":\"u2\"},{\"id\":\"c3\",\"author\":{\"login\":\"b\"},\"body\":\"reply\",\"createdAt\":\"2026-12-15T13:00:00Z\",\"url\":\"u3\"}]}}",
            "]}}}}"
        ))
        .unwrap();
        let details = pr_details_from_view(GhPrDetailsWithComments {
            number: 1,
            head_sha: None,
            title: String::new(),
            body: String::new(),
            author: GhAuthor {
                login: String::new(),
            },
            review_decision: String::new(),
            comments: Vec::new(),
            reviews: Vec::new(),
            created_at: String::new(),
            commits: Vec::new(),
            merged_at: String::new(),
            merged_by: None,
            merge_commit: String::new(),
            base_ref: String::new(),
            review_threads: page
                .into_connection()
                .unwrap()
                .into_parts()
                .2
                .into_iter()
                .map(|n| PendingThread::from_node(n).into_gh_review_thread())
                .collect(),
            review_threads_error: None,
            review_threads_capped: false,
        });
        let ids: Vec<&str> = details
            .review_threads
            .iter()
            .map(|t| t.id.as_str())
            .collect();
        assert_eq!(ids, vec!["PRRT_early", "PRRT_late"]);
        // Replies sort under their root by time.
        assert_eq!(details.review_threads[0].comments[0].body, "early");
        assert_eq!(details.review_threads[0].comments[1].body, "reply");
    }

    #[test]
    fn a_thread_longer_than_one_comments_page_reports_them() {
        let json = concat!(
            "{\"id\":\"PRRT_3\",\"isResolved\":false,\"isOutdated\":false,\"path\":\"a.rs\",\"line\":1,",
            "\"comments\":{\"pageInfo\":{\"hasNextPage\":true,\"endCursor\":\"Y3Vyc29yOjE\"},",
            "\"nodes\":[{\"id\":\"PRRC_1\",\"author\":{\"login\":\"a\"},\"body\":\"one\",\"createdAt\":\"2026-12-15T00:00:00Z\",\"url\":\"u1\"}]}}"
        );
        let mut pending = PendingThread::from_node(thread_node(json));
        assert!(pending.comments.has_next_page());
        assert_eq!(pending.comments.end_cursor(), Some("Y3Vyc29yOjE"));
        let more: GhThreadComments = serde_json::from_str(concat!(
            "{\"pageInfo\":{\"hasNextPage\":false,\"endCursor\":null},",
            "\"nodes\":[{\"id\":\"PRRC_2\",\"author\":{\"login\":\"b\"},\"body\":\"two\",\"createdAt\":\"2026-12-15T00:01:00Z\",\"url\":\"u2\"}]}"
        )).unwrap();
        pending.comments.merge(more);
        let thread = pending.into_review_thread();
        assert_eq!(thread.comments.len(), 2);
        assert_eq!(thread.comments[1].id, "PRRC_2");
    }
}
