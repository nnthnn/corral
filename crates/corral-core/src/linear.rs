//! Minimal Linear GraphQL client for looking up tickets and attaching their
//! bodies to an agent session.
//!
//! Deliberately small: two read-only queries (search + a single issue) over
//! Linear's public GraphQL endpoint, authenticated with a personal API key.
//! The key is passed in by the caller (from `Settings.linear_api_key`) so this
//! module has no opinion about where it's stored.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::{Error, Result};

const ENDPOINT: &str = "https://api.linear.app/graphql";

/// A named thing Linear gives a color (`WorkflowState`, `Project`), so the
/// name and its display color can't drift apart as sibling fields — a row
/// that borrowed another field's color would be a type error, not a review
/// catch. `color` is a hex string (`#5E6AD2`); it's an `Option` because a
/// payload that omits it must not fail the whole list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NamedColor {
    pub name: String,
    pub color: Option<String>,
    /// The workflow-state category (`completed`, `started`, …). Only a
    /// workflow state has one; projects don't, so it's `None` for them.
    /// `#[serde(default)]` so a payload without it still parses.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

impl NamedColor {
    /// Whether this is a finished state — Linear's `completed` ("Done") or
    /// `canceled` ("Canceled" / "Won't do"). The picker hides these.
    fn is_finished(&self) -> bool {
        matches!(self.kind.as_deref(), Some("completed" | "canceled"))
    }
}

/// Summary row returned by [`search`] — enough for a result list without
/// pulling whole ticket bodies for every hit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LinearIssueSummary {
    pub id: String,
    pub identifier: String,
    pub title: String,
    pub url: String,
    /// Workflow state (e.g. "In Progress"), when Linear returned one.
    pub state: Option<NamedColor>,
    /// Team name, when Linear returned one.
    pub team: Option<String>,
    /// The issue's project (`None` for issues that aren't in one — Linear
    /// makes the field optional).
    pub project: Option<NamedColor>,
}

/// A full ticket, including its description, ready to be formatted into an
/// attachment for the agent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LinearIssue {
    pub id: String,
    pub identifier: String,
    pub title: String,
    /// Markdown body. `None` when the ticket has no description.
    pub description: Option<String>,
    pub url: String,
    pub state: Option<NamedColor>,
    pub team: Option<String>,
    pub project: Option<NamedColor>,
    pub assignee: Option<String>,
    pub priority: Option<String>,
    pub labels: Vec<String>,
}

impl LinearIssue {
    fn summary(&self) -> LinearIssueSummary {
        LinearIssueSummary {
            id: self.id.clone(),
            identifier: self.identifier.clone(),
            title: self.title.clone(),
            url: self.url.clone(),
            state: self.state.clone(),
            team: self.team.clone(),
            project: self.project.clone(),
        }
    }
}

/// The picker is for picking work to do, so it never offers finished tickets.
/// Linear's state types are stable across teams even when every team names its
/// states differently (`Done` / `Shipped` / `Won't do`), which is why this
/// filters on the type and not the name. Applied to the search *and* the recent
/// list: a ticket that was Done ten minutes ago is exactly what the default
/// list would otherwise surface first. Not a `const &str` because GraphQL
/// variables (and the `issues(filter:)` argument) need JSON, and the test below
/// asserts on the same literal the queries send.
fn hide_finished_filter() -> Value {
    json!({ "state": { "type": { "nin": ["completed", "canceled"] } } })
}

const SEARCH_QUERY: &str = r#"
query CorralSearchIssues($term: String!, $first: Int!, $filter: IssueFilter) {
  searchIssues(term: $term, first: $first, filter: $filter) {
    nodes {
      id
      identifier
      title
      url
      state { name color type }
      team { name }
      project { name color }
    }
  }
}
"#;

/// The dialog's default list: recently updated issues, newest first. No
/// assignee filter — a single-user workspace wants everything, and a team
/// workspace benefits from seeing recent activity even on tickets that aren't
/// assigned to the viewer.
const RECENT_QUERY: &str = r#"
query CorralRecentIssues($first: Int!, $filter: IssueFilter) {
  issues(first: $first, orderBy: updatedAt, filter: $filter) {
    nodes {
      id
      identifier
      title
      url
      state { name color type }
      team { name }
      project { name color }
    }
  }
}
"#;

const ISSUE_QUERY: &str = r#"
query CorralIssue($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    description
    url
    state { name color }
    team { name }
    project { name color }
    assignee { name }
    priorityLabel
    labels { nodes { name } }
  }
}
"#;

/// Shared agent for both calls. Like the opencode HTTP helpers, bound connect
/// and response-read time so a wedged request can't hang a command forever.
fn http_agent() -> &'static ureq::Agent {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    AGENT.get_or_init(|| {
        ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .timeout_connect(Some(Duration::from_secs(5)))
                .timeout_recv_response(Some(Duration::from_secs(20)))
                .build(),
        )
    })
}

/// Whether `query` looks like a Linear issue identifier (`ENG-123`) rather
/// than free text. Team keys are alphanumeric and the numeric half is digits
/// only, so `auth-bug` (a plausible search term) is correctly *not* treated as
/// an identifier, and a bare `2-3` or `2024-12` doesn't either — the key needs
/// at least one letter. Split out for tests; exact-identifier lookups use
/// `issue(id:)` because `searchIssues` is full-text and can miss identifiers.
fn is_issue_identifier(query: &str) -> bool {
    let Some((key, number)) = query.split_once('-') else {
        return false;
    };
    !key.is_empty()
        && key.len() <= 16
        && key.chars().all(|c| c.is_ascii_alphanumeric())
        && key.chars().any(|c| c.is_ascii_alphabetic())
        && !number.is_empty()
        && number.chars().all(|c| c.is_ascii_digit())
}

fn str_at(value: &Value, pointer: &str) -> Option<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// A nested object (`state`/`project`) as a [`NamedColor`], or `None` when it's
/// absent or has no name — the name is what the row displays, so a colorful
/// nameless object is worthless.
fn named_color_at(value: &Value, pointer: &str) -> Option<NamedColor> {
    let name = str_at(value, &format!("{pointer}/name"))?;
    Some(NamedColor {
        name,
        color: str_at(value, &format!("{pointer}/color")),
        kind: str_at(value, &format!("{pointer}/type")),
    })
}

fn parse_summary(node: &Value) -> Option<LinearIssueSummary> {
    Some(LinearIssueSummary {
        id: str_at(node, "/id")?,
        identifier: str_at(node, "/identifier")?,
        title: str_at(node, "/title")?,
        url: str_at(node, "/url").unwrap_or_default(),
        state: named_color_at(node, "/state"),
        team: str_at(node, "/team/name"),
        project: named_color_at(node, "/project"),
    })
}

/// Parse an `IssueConnection`'s `nodes` array at `pointer` into summaries,
/// dropping malformed entries. Shared by search and the recent list.
fn summaries_at(body: &Value, pointer: &str) -> Vec<LinearIssueSummary> {
    body.pointer(pointer)
        .and_then(Value::as_array)
        .map(|nodes| nodes.iter().filter_map(parse_summary).collect())
        .unwrap_or_default()
}

/// [`summaries_at`], minus finished tickets. The query already asks Linear not
/// to return them (see [`hide_finished_filter`]); this also drops any that slip
/// through, so the picker's "no Done tickets" rule holds even if a filter
/// expression is ignored or a state leaves its type out.
fn visible_summaries_at(body: &Value, pointer: &str) -> Vec<LinearIssueSummary> {
    summaries_at(body, pointer)
        .into_iter()
        .filter(|issue| !issue.state.as_ref().is_some_and(NamedColor::is_finished))
        .collect()
}

fn parse_issue(node: &Value) -> Option<LinearIssue> {
    Some(LinearIssue {
        id: str_at(node, "/id")?,
        identifier: str_at(node, "/identifier")?,
        title: str_at(node, "/title")?,
        description: str_at(node, "/description"),
        url: str_at(node, "/url").unwrap_or_default(),
        state: named_color_at(node, "/state"),
        team: str_at(node, "/team/name"),
        project: named_color_at(node, "/project"),
        assignee: str_at(node, "/assignee/name"),
        priority: str_at(node, "/priorityLabel"),
        labels: node
            .pointer("/labels/nodes")
            .and_then(Value::as_array)
            .map(|labels| labels.iter().filter_map(|l| str_at(l, "/name")).collect())
            .unwrap_or_default(),
    })
}

/// Linear reports GraphQL failures with HTTP 200 and a top-level `errors`
/// array, so they have to be checked explicitly rather than relying on the
/// HTTP status.
fn graphql_error_message(body: &Value) -> Option<String> {
    let errors = body.get("errors")?.as_array()?;
    let messages: Vec<&str> = errors
        .iter()
        .filter_map(|e| e.get("message").and_then(Value::as_str))
        .collect();
    (!messages.is_empty()).then(|| messages.join("; "))
}

fn graphql(api_key: &str, query: &str, variables: Value) -> Result<Value> {
    let response = http_agent()
        .post(ENDPOINT)
        .header("Authorization", api_key)
        .header("Accept", "application/json")
        .send_json(json!({ "query": query, "variables": variables }));

    let mut response = match response {
        Ok(response) => response,
        Err(ureq::Error::StatusCode(401)) => {
            return Err(Error::Other(
                "Linear rejected the API key (401). Check it under Settings → Linear.".into(),
            ));
        }
        Err(ureq::Error::StatusCode(code)) => {
            return Err(Error::Other(format!("Linear returned HTTP {code}.")));
        }
        Err(e) => {
            return Err(Error::Other(format!("could not reach Linear: {e}")));
        }
    };

    let body: Value = response
        .body_mut()
        .read_json()
        .map_err(|e| Error::Other(format!("Linear returned an unreadable response: {e}")))?;
    if let Some(message) = graphql_error_message(&body) {
        return Err(Error::Other(format!("Linear API error: {message}")));
    }
    Ok(body)
}

fn require_key(api_key: &str) -> Result<&str> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(Error::Other(
            "No Linear API key is set. Add one under Settings → Linear.".into(),
        ));
    }
    Ok(key)
}

/// Look up a single issue by identifier (or UUID). `Ok(None)` when Linear
/// returns no such issue.
fn issue_optional(api_key: &str, id: &str) -> Result<Option<LinearIssue>> {
    let body = graphql(api_key, ISSUE_QUERY, json!({ "id": id.trim() }))?;
    let Some(node) = body.pointer("/data/issue").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    parse_issue(node)
        .map(Some)
        .ok_or_else(|| Error::Other("Linear returned an unexpected issue shape.".into()))
}

/// Fetch a single issue. Errors when Linear has no such issue, with a message
/// suitable for surfacing directly to the user.
pub fn issue(api_key: &str, id: &str) -> Result<LinearIssue> {
    let key = require_key(api_key)?;
    issue_optional(key, id)?
        .ok_or_else(|| Error::Other(format!("Linear issue {id:?} was not found.")))
}

/// Search Linear issues by identifier or free text. An exact identifier is
/// tried first (via `issue(id:)`), then full-text search, so typing `ENG-123`
/// works even though `searchIssues` may not index identifiers.
pub fn search(api_key: &str, query: &str, limit: u32) -> Result<Vec<LinearIssueSummary>> {
    let key = require_key(api_key)?;
    let query = query.trim();
    if query.is_empty() {
        return Ok(Vec::new());
    }

    if is_issue_identifier(query)
        && let Some(issue) = issue_optional(key, query)?
    {
        return Ok(vec![issue.summary()]);
    }

    let body = graphql(
        key,
        SEARCH_QUERY,
        json!({ "term": query, "first": limit.clamp(1, 50), "filter": hide_finished_filter() }),
    )?;
    Ok(visible_summaries_at(&body, "/data/searchIssues/nodes"))
}

/// Recently updated issues, newest first — the dialog's default list when the
/// search field is empty. Finished tickets are excluded like in [`search`].
pub fn recent(api_key: &str, limit: u32) -> Result<Vec<LinearIssueSummary>> {
    let key = require_key(api_key)?;
    let body = graphql(
        key,
        RECENT_QUERY,
        json!({ "first": limit.clamp(1, 50), "filter": hide_finished_filter() }),
    )?;
    Ok(visible_summaries_at(&body, "/data/issues/nodes"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_issue_identifiers_but_not_free_text() {
        assert!(is_issue_identifier("ENG-123"));
        assert!(is_issue_identifier("ABC2-7"));
        assert!(!is_issue_identifier("auth-bug"));
        assert!(!is_issue_identifier("ENG-"));
        assert!(!is_issue_identifier("-123"));
        assert!(!is_issue_identifier("ENG-12a"));
        assert!(!is_issue_identifier("plain text"));
        // Numeric-only keys aren't Linear team keys — treat them as text
        // instead of burning an `issue(id:)` round-trip on every date.
        assert!(!is_issue_identifier("2-3"));
        assert!(!is_issue_identifier("2024-12"));
    }

    #[test]
    fn parses_a_search_summary() {
        let node: Value = serde_json::from_str(
            // `r##"` rather than `r#"`: the hex colors contain a `"#`
            // sequence, which would close a single-hash raw string.
            r##"{
                "id": "uuid-1",
                "identifier": "ENG-123",
                "title": "Fix login timeout",
                "url": "https://linear.app/acme/issue/ENG-123",
                "state": { "name": "In Progress", "color": "#f2c94c", "type": "started" },
                "team": { "name": "Engineering" },
                "project": { "name": "Q3 Auth", "color": "#5e6ad2" }
            }"##,
        )
        .unwrap();
        let summary = parse_summary(&node).unwrap();
        assert_eq!(summary.identifier, "ENG-123");
        assert_eq!(
            summary.state,
            Some(NamedColor {
                name: "In Progress".into(),
                color: Some("#f2c94c".into()),
                kind: Some("started".into()),
            })
        );
        assert_eq!(summary.team.as_deref(), Some("Engineering"));
        assert_eq!(
            summary.project,
            Some(NamedColor {
                name: "Q3 Auth".into(),
                color: Some("#5e6ad2".into()),
                kind: None,
            })
        );
    }

    #[test]
    fn parses_connection_nodes_and_skips_malformed_entries() {
        let body: Value = serde_json::from_str(
            r#"{"data":{"issues":{"nodes":[
                {"id":"u1","identifier":"ENG-1","title":"One","state":{"name":"Todo","type":"unstarted"}},
                {"id":"u2","title":"Missing identifier"},
                {"id":"u3","identifier":"ENG-3","title":"Three"}
            ]}}}"#,
        )
        .unwrap();
        let rows = summaries_at(&body, "/data/issues/nodes");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].identifier, "ENG-1");
        assert_eq!(rows[1].identifier, "ENG-3");
        // No `project` in the payload (or a null one) is the normal case:
        // most issues aren't in a project, and it must not fail the parse.
        assert_eq!(rows[0].project, None);
        // A state with no color is still a state: the name is what matters,
        // and a missing color degrades to the neutral badge rather than
        // dropping the whole field. The workflow type rides along, parsed
        // from `type` — that's what tells a finished ticket from an open one.
        assert_eq!(
            rows[0].state,
            Some(NamedColor {
                name: "Todo".into(),
                color: None,
                kind: Some("unstarted".into()),
            })
        );
    }

    #[test]
    fn hides_completed_and_canceled_tickets_even_if_the_payload_returns_them() {
        // The queries ask Linear to exclude these (see `hide_finished_filter`),
        // but the picker is for picking work to do, so a server that ignores
        // the filter — or a state payload missing `type` — must not leak a Done
        // ticket into the list. Named states vary per team ("Shipped", "Won't
        // do"), which is why the type is what decides, not the name.
        let body: Value = serde_json::from_str(
            r#"{"data":{"searchIssues":{"nodes":[
                {"id":"a","identifier":"ENG-1","title":"Open","state":{"name":"In Progress","type":"started"}},
                {"id":"b","identifier":"ENG-2","title":"Finished","state":{"name":"Shipped","type":"completed"}},
                {"id":"c","identifier":"ENG-3","title":"Canceled","state":{"name":"Won't do","type":"canceled"}},
                {"id":"d","identifier":"ENG-4","title":"Backlog","state":{"name":"Backlog","type":"backlog"}},
                {"id":"e","identifier":"ENG-5","title":"No state"},
                {"id":"f","identifier":"ENG-6","title":"No type","state":{"name":"Done"}}
            ]}}}"#,
        )
        .unwrap();
        let rows = visible_summaries_at(&body, "/data/searchIssues/nodes");
        let identifiers: Vec<&str> = rows.iter().map(|r| r.identifier.as_str()).collect();
        // A state-less ticket is still shown: missing data is not "finished".
        // Neither is a state that reports no type.
        assert_eq!(identifiers, vec!["ENG-1", "ENG-4", "ENG-5", "ENG-6"]);
    }

    #[test]
    fn both_lists_ask_linear_to_hide_finished_tickets() {
        let filter = hide_finished_filter();
        let hidden = filter
            .pointer("/state/type/nin")
            .and_then(Value::as_array)
            .expect("filter must exclude by state type");
        assert_eq!(hidden, &vec![json!("completed"), json!("canceled")]);
        // The variable has to be declared and wired in for Linear to apply it;
        // that is the only reason the queries pass it.
        for query in [SEARCH_QUERY, RECENT_QUERY] {
            assert!(query.contains("$filter: IssueFilter"), "{query}");
            assert!(query.contains("filter: $filter"), "{query}");
            // The type is only useful if the payload asks for it.
            assert!(query.contains("state { name color type }"), "{query}");
        }
    }

    #[test]
    fn parses_a_full_issue() {
        let node: Value = serde_json::from_str(
            r##"{
                "id": "uuid-1",
                "identifier": "ENG-123",
                "title": "Fix login timeout",
                "description": "Sessions expire too early.\n\nRepro steps...",
                "url": "https://linear.app/acme/issue/ENG-123",
                "state": { "name": "Todo", "color": "#e2e2e2" },
                "team": { "name": "Engineering" },
                "project": { "name": "Q3 Auth", "color": "#5e6ad2" },
                "assignee": { "name": "Ada" },
                "priorityLabel": "High",
                "labels": { "nodes": [{ "name": "bug" }, { "name": "auth" }] }
            }"##,
        )
        .unwrap();
        let issue = parse_issue(&node).unwrap();
        assert_eq!(issue.assignee.as_deref(), Some("Ada"));
        assert_eq!(issue.priority.as_deref(), Some("High"));
        assert_eq!(issue.labels, vec!["bug", "auth"]);
        assert_eq!(
            issue.project.as_ref().map(|p| p.name.as_str()),
            Some("Q3 Auth")
        );
        assert_eq!(
            issue.state.as_ref().and_then(|s| s.color.as_deref()),
            Some("#e2e2e2")
        );
        assert_eq!(
            issue.project.as_ref().and_then(|p| p.color.as_deref()),
            Some("#5e6ad2")
        );
        assert!(issue.description.unwrap().contains("Repro steps"));
    }

    #[test]
    fn issue_without_description_parses_as_none() {
        let node: Value = serde_json::from_str(
            r#"{"id": "u", "identifier": "ENG-1", "title": "T", "description": null,
                "labels": { "nodes": [] }}"#,
        )
        .unwrap();
        assert_eq!(parse_issue(&node).unwrap().description, None);
    }

    #[test]
    fn surfaces_graphql_errors_from_a_200_response() {
        let body: Value = serde_json::from_str(
            r#"{"errors":[{"message":"Entity not found"},{"message":"second"}]}"#,
        )
        .unwrap();
        assert_eq!(
            graphql_error_message(&body).as_deref(),
            Some("Entity not found; second")
        );
        assert!(graphql_error_message(&json!({"data": {}})).is_none());
    }

    #[test]
    fn empty_api_key_fails_without_a_network_call() {
        let err = search("  ", "ENG-123", 20).unwrap_err().to_string();
        assert!(err.contains("No Linear API key"), "{err}");
        let err = issue("", "ENG-123").unwrap_err().to_string();
        assert!(err.contains("No Linear API key"), "{err}");
        let err = recent("", 10).unwrap_err().to_string();
        assert!(err.contains("No Linear API key"), "{err}");
    }

    #[test]
    fn empty_query_returns_no_results() {
        // `require_key` runs first, so pass a non-empty key; the empty-query
        // short-circuit must happen before any network call.
        assert!(search("lin_api_test", "   ", 20).unwrap().is_empty());
    }
}
