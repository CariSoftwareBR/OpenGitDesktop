//! Issues, and the conversation GitHub keeps the same way for issues and
//! pull requests.

use std::sync::LazyLock;

use regex::Regex;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::client::{parse, repository_path, ApiResult, GitHub};
use crate::js;
use crate::error::AppResult;
use crate::msg;

/// A GitHub login: a user's or organization's name (with `_` when a company
/// manages the account), or an app's "name[bot]".
/// (src/shared/github.ts isGitHubLogin)
pub fn is_github_login(login: &str) -> bool {
    static BOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\[bot\]$").unwrap());
    static OWNER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$").unwrap());
    OWNER.is_match(&BOT.replace(login, ""))
}

/// GitHub allows at most five OR between terms in one search.
const MAX_SEARCH_TERMS: usize = 6;

/// The terms as one search clause matching any of them. Every term is
/// quoted: one like "repo:other/x" or "is:open" is then a word to find, not a
/// qualifier.
pub fn any_of_terms(terms: &[String]) -> Option<String> {
    let words: Vec<String> =
        terms.iter().take(MAX_SEARCH_TERMS).map(|term| js::trim(&term.replace('"', "")).to_string()).filter(|t| !t.is_empty()).map(|t| format!("\"{t}\"")).collect();
    match words.len() {
        0 => None,
        1 => words.into_iter().next(),
        _ => Some(format!("({})", words.join(" OR "))),
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiIssueAuthor {
    pub login: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiIssueComment {
    id: u64,
    user: Option<ApiIssueAuthor>,
    body: String,
    created_at: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PullRequestComment {
    pub id: u64,
    pub author_login: String,
    pub body: String,
    pub created_at: String,
}

fn to_issue_comment(c: ApiIssueComment) -> PullRequestComment {
    PullRequestComment { id: c.id, author_login: c.user.map(|u| u.login).unwrap_or_default(), body: c.body, created_at: c.created_at }
}

/// The conversation of an issue or a pull request: both are issues to GitHub.
pub(super) async fn read_issue_comments(gh: &GitHub, owner: &str, repo: &str, number: u64, token: &str) -> ApiResult<Vec<PullRequestComment>> {
    let comments: Vec<ApiIssueComment> = gh.get_all(format!("{}/issues/{number}/comments?per_page=100", repository_path(owner, repo)), token, 50).await?;
    Ok(comments.into_iter().map(to_issue_comment).collect())
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiIssue {
    number: u64,
    title: String,
    body: Option<String>,
    state: String,
    state_reason: Option<String>,
    user: Option<ApiIssueAuthor>,
    /// Names, or objects with one.
    labels: Vec<Value>,
    assignees: Option<Vec<ApiIssueAuthor>>,
    comments: u64,
    created_at: String,
    html_url: String,
    /// Present when the "issue" is really a pull request.
    pull_request: Option<Value>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Issue {
    pub number: u64,
    pub title: String,
    pub body: Option<String>,
    #[cfg_attr(test, ts(type = "'open' | 'closed'"))]
    pub state: String,
    pub state_reason: Option<String>,
    pub author_login: String,
    pub labels: Vec<String>,
    pub assignees: Vec<String>,
    pub comments: u64,
    pub created_at: String,
    pub html_url: String,
}

fn to_issue(issue: ApiIssue) -> Issue {
    let labels = issue
        .labels
        .iter()
        .filter_map(|label| match label {
            Value::String(name) => Some(name.clone()),
            other => other.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).map(str::to_string),
        })
        .collect();
    Issue {
        number: issue.number,
        title: issue.title,
        body: issue.body,
        state: issue.state,
        state_reason: issue.state_reason,
        author_login: issue.user.map(|u| u.login).unwrap_or_default(),
        labels,
        assignees: issue.assignees.unwrap_or_default().into_iter().map(|a| a.login).collect(),
        comments: issue.comments,
        created_at: issue.created_at,
        html_url: issue.html_url,
    }
}

/// A page of issues; `more` when GitHub has others past it.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct IssueList {
    pub issues: Vec<Issue>,
    pub more: bool,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
pub struct IssueFilters {
    #[cfg_attr(test, ts(type = "'open' | 'closed' | 'all'"))]
    pub state: String,
    /// Words to find in the title or body: any of them.
    pub terms: Option<Vec<String>>,
    /// Comma-separated label names, all required.
    pub labels: Option<String>,
    pub assignee: Option<String>,
    pub author: Option<String>,
}

const ISSUE_PAGE: usize = 50;
/// Pages of the repository's issues and pull requests read to fill one page of issues.
const ISSUE_SCAN_PAGES: usize = 4;

/// Issues of owner/repo, newest first. With terms it is GitHub's search, the
/// only way to match words; otherwise the list endpoint. Both count pull
/// requests as issues, and those are left out.
pub async fn list_issues(gh: &GitHub, owner: &str, repo: &str, filters: &IssueFilters) -> AppResult<IssueList> {
    let token = gh.require_token().await?;
    let assignee = filters.assignee.as_deref().filter(|l| !l.is_empty());
    let author = filters.author.as_deref().filter(|l| !l.is_empty());
    for login in [assignee, author].into_iter().flatten() {
        if !is_github_login(login) {
            return Err(msg!("github.invalidLogin", login).into());
        }
    }
    let labels: Vec<&str> = filters.labels.as_deref().unwrap_or("").split(',').map(js::trim).filter(|l| !l.is_empty()).collect();
    if let Some(words) = any_of_terms(filters.terms.as_deref().unwrap_or_default()) {
        let mut parts = vec![format!("repo:{owner}/{repo}"), "is:issue".into(), "in:title,body".into(), words];
        if filters.state != "all" {
            parts.push(format!("is:{}", filters.state));
        }
        parts.extend(labels.iter().map(|label| format!("label:\"{}\"", label.replace('"', ""))));
        parts.extend(assignee.map(|login| format!("assignee:{login}")));
        parts.extend(author.map(|login| format!("author:{login}")));
        #[derive(Deserialize, Default)]
        #[serde(default)]
        struct Found {
            total_count: u64,
            items: Vec<ApiIssue>,
        }
        let path = format!("/search/issues?q={}&sort=created&order=desc&per_page={ISSUE_PAGE}", js::encode_uri_component(&parts.join(" ")));
        let found: Found = gh.get(&path, &token).await?;
        let more = found.total_count > found.items.len() as u64;
        return Ok(IssueList { issues: found.items.into_iter().map(to_issue).collect(), more });
    }
    let per_page = ISSUE_PAGE.to_string();
    let joined_labels = labels.join(",");
    let mut params = vec![("state", filters.state.as_str()), ("per_page", per_page.as_str()), ("sort", "created"), ("direction", "desc")];
    if !labels.is_empty() {
        params.push(("labels", &joined_labels));
    }
    params.extend(assignee.map(|login| ("assignee", login)));
    params.extend(author.map(|login| ("creator", login)));
    // This list mixes in pull requests: a page of them alone would read as
    // "no issues", so the next pages are read too.
    let mut issues: Vec<ApiIssue> = Vec::new();
    let mut more = false;
    for page in 1..=ISSUE_SCAN_PAGES {
        if issues.len() >= ISSUE_PAGE {
            break;
        }
        let page = page.to_string();
        let query = js::search_params(params.iter().copied().chain([("page", page.as_str())]));
        let list: Vec<ApiIssue> = gh.get(format!("{}/issues?{query}", repository_path(owner, repo)), &token).await?;
        // A full page, even one thinned by the pull requests taken out, may have a next one.
        more = list.len() == ISSUE_PAGE;
        issues.extend(list.into_iter().filter(|issue| !issue.pull_request.as_ref().is_some_and(|v| js::truthy(Some(v)))));
        if !more {
            break;
        }
    }
    let more = more || issues.len() > ISSUE_PAGE;
    Ok(IssueList { issues: issues.into_iter().take(ISSUE_PAGE).map(to_issue).collect(), more })
}

#[derive(Debug, PartialEq, Serialize)]
pub struct IssueWithComments {
    pub issue: Issue,
    pub comments: Vec<PullRequestComment>,
}

/// One issue and up to its `last_comments` newest comments (none by
/// default). A number that is a pull request is refused: those have their
/// own tools.
pub async fn get_issue(gh: &GitHub, owner: &str, repo: &str, number: u64, last_comments: Option<f64>) -> AppResult<IssueWithComments> {
    let token = gh.require_token().await?;
    let base = repository_path(owner, repo);
    let issue: ApiIssue = gh.get(format!("{base}/issues/{number}"), &token).await?;
    if issue.pull_request.as_ref().is_some_and(|v| js::truthy(Some(v))) {
        return Err(msg!("github.issueIsPullRequest", number).into());
    }
    let last = last_comments.unwrap_or(0.0);
    if last.is_nan() || last <= 0.0 || issue.comments == 0 {
        return Ok(IssueWithComments { issue: to_issue(issue), comments: Vec::new() });
    }
    // Oldest first, a page at a time: the newest are on the last page, and
    // the one before it when that page is short.
    const PER_PAGE: u64 = 100;
    let last_page = issue.comments.div_ceil(PER_PAGE);
    let first_page = 1.max(last_page as i64 - (last / PER_PAGE as f64).ceil() as i64) as u64;
    let pages = futures_util::future::try_join_all(
        (first_page..=last_page).map(|page| gh.get::<Vec<ApiIssueComment>>(format!("{base}/issues/{number}/comments?per_page={PER_PAGE}&page={page}"), &token)),
    )
    .await?;
    let comments: Vec<ApiIssueComment> = pages.into_iter().flatten().collect();
    // slice(-n), whose n JavaScript truncates: under one keeps them all.
    let keep = last.trunc() as usize;
    let skip = if keep == 0 { 0 } else { comments.len().saturating_sub(keep) };
    Ok(IssueWithComments { issue: to_issue(issue), comments: comments.into_iter().skip(skip).map(to_issue_comment).collect() })
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
pub struct CreateIssueInput {
    pub title: String,
    pub body: Option<String>,
    pub labels: Option<Vec<String>>,
}

pub async fn create_issue(gh: &GitHub, owner: &str, repo: &str, input: &CreateIssueInput) -> AppResult<Issue> {
    let token = gh.require_token().await?;
    let mut body = Map::new();
    body.insert("title".into(), input.title.clone().into());
    if let Some(text) = input.body.as_ref().filter(|b| !b.is_empty()) {
        body.insert("body".into(), text.clone().into());
    }
    if let Some(labels) = input.labels.as_ref().filter(|l| !l.is_empty()) {
        body.insert("labels".into(), labels.clone().into());
    }
    let created = gh.call(Method::POST, format!("{}/issues", repository_path(owner, repo)), &token, Some(&Value::Object(body))).await?;
    Ok(to_issue(parse(created)?))
}

pub async fn set_issue_state(gh: &GitHub, owner: &str, repo: &str, number: u64, state: &str, reason: Option<&str>) -> AppResult<()> {
    let token = gh.require_token().await?;
    let body = if state == "closed" {
        json!({ "state": state, "state_reason": reason.unwrap_or("completed") })
    } else {
        json!({ "state": state, "state_reason": "reopened" })
    };
    gh.call(Method::PATCH, format!("{}/issues/{number}", repository_path(owner, repo)), &token, Some(&body)).await?;
    Ok(())
}
