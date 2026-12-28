//! Reads that happen on every start, signed in or not (the Messages tab and
//! the remote-tips check), and the answers to them.

use std::future::Future;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use regex::Regex;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use super::client::{parse, ApiError, ApiResult, GitHub};
use crate::js;
use crate::error::AppResult;
use crate::http::is_same_origin;
use crate::msg;

/// Runs `read` with the stored token. None means there is no working
/// sign-in, which is not an error here. A dead token is not deleted:
/// get_session owns that decision.
async fn when_signed_in<T, F: Future<Output = ApiResult<T>>>(gh: &GitHub, read: impl FnOnce(String) -> F) -> AppResult<Option<T>> {
    let Some(token) = gh.stored_token().await? else { return Ok(None) };
    match read(token).await {
        Ok(value) => Ok(Some(value)),
        Err(err) if err.is(401) => Ok(None),
        Err(err) => Err(err.into()),
    }
}

// --- remote branch tips ---

/// One repository and the branches whose tips are wanted.
#[derive(Clone, Debug, Deserialize)]
pub struct TipsQuery {
    pub owner: String,
    pub repo: String,
    pub branches: Vec<String>,
}

/// Branch name → commit it points to on the server; null when that branch does not exist there.
pub type RemoteBranchTips = Map<String, Value>;

// GitHub resolves the repositories of one query one after another: 30 in a
// single query took ~1.3 s, three queries of 10 sent together ~0.65 s. At
// most five in flight, to stay clear of the limit on concurrent requests.
const TIPS_PER_QUERY: usize = 10;
const TIPS_QUERIES_IN_FLIGHT: usize = 5;

/// Where the listed branches point on the server, for many repositories at
/// once: a few GraphQL requests instead of one `git fetch` per repository. A
/// repository the token cannot see comes back None. None overall when there
/// is no working sign-in for the host.
pub async fn get_remote_branch_tips(gh: &GitHub, repos: &[TipsQuery]) -> AppResult<Option<Vec<Option<RemoteBranchTips>>>> {
    when_signed_in(gh, |token| async move {
        let chunks: Vec<&[TipsQuery]> = repos.chunks(TIPS_PER_QUERY).collect();
        let mut answers = Vec::new();
        for wave in chunks.chunks(TIPS_QUERIES_IN_FLIGHT) {
            let batch = futures_util::future::try_join_all(wave.iter().map(|chunk| query_branch_tips(gh, &token, chunk))).await?;
            answers.extend(batch.into_iter().flatten());
        }
        Ok(answers)
    })
    .await
}

async fn query_branch_tips(gh: &GitHub, token: &str, chunk: &[TipsQuery]) -> ApiResult<Vec<Option<RemoteBranchTips>>> {
    let mut params = Vec::new();
    let mut fields = Vec::new();
    let mut variables = Map::new();
    for (i, r) in chunk.iter().enumerate() {
        params.extend([format!("$o{i}: String!"), format!("$n{i}: String!")]);
        variables.insert(format!("o{i}"), r.owner.clone().into());
        variables.insert(format!("n{i}"), r.repo.clone().into());
        let refs: Vec<String> = r
            .branches
            .iter()
            .enumerate()
            .map(|(j, branch)| {
                params.push(format!("$b{i}_{j}: String!"));
                variables.insert(format!("b{i}_{j}"), format!("refs/heads/{branch}").into());
                format!("b{j}: ref(qualifiedName: $b{i}_{j}) {{ target {{ oid }} }}")
            })
            .collect();
        fields.push(format!("r{i}: repository(owner: $o{i}, name: $n{i}) {{ {} }}", refs.join(" ")));
    }
    // partial: one repository the token cannot see must not hide the others.
    let query = format!("query({}) {{ {} }}", params.join(", "), fields.join(" "));
    let data = gh.graphql(token, &query, Value::Object(variables), true).await?;
    Ok(chunk
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let node = data.get(format!("r{i}")).filter(|node| js::truthy(Some(node)))?;
            Some(
                r.branches
                    .iter()
                    .enumerate()
                    .map(|(j, branch)| {
                        let oid = node.get(format!("b{j}")).and_then(|b| b.get("target")).and_then(|t| t.get("oid")).filter(|oid| !oid.is_null());
                        (branch.clone(), oid.cloned().unwrap_or(Value::Null))
                    })
                    .collect(),
            )
        })
        .collect())
}

// --- notifications ---

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiSubject {
    title: String,
    #[serde(rename = "type")]
    kind: String,
    url: Option<String>,
    latest_comment_url: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiNotificationRepository {
    full_name: String,
    html_url: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiNotification {
    id: String,
    reason: String,
    updated_at: String,
    subject: ApiSubject,
    repository: ApiNotificationRepository,
}

/// An unread item from GitHub's notifications: a pull request, an issue, a mention, and so on.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GitHubNotification {
    pub id: String,
    /// GitHub's subject type, such as PullRequest or Issue.
    pub kind: String,
    /// Why GitHub notified this account, such as review_requested or mention.
    pub reason: String,
    pub title: String,
    pub repo_full_name: String,
    pub html_url: String,
    pub updated_at: String,
}

/// The page to open: GitHub only gives the API address of a subject, and not even that for some kinds.
fn notification_web_url(notification: &ApiNotification) -> String {
    static SUBJECT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/(pulls|issues|commits)/([^/]+)$").unwrap());
    let repo = &notification.repository.html_url;
    if let Some(found) = notification.subject.url.as_deref().and_then(|url| SUBJECT.captures(url)) {
        let section = match &found[1] {
            "pulls" => "pull",
            "issues" => "issues",
            _ => "commit",
        };
        return format!("{repo}/{section}/{}", &found[2]);
    }
    match notification.subject.kind.as_str() {
        "Release" => format!("{repo}/releases"),
        "Discussion" => format!("{repo}/discussions"),
        "CheckSuite" => format!("{repo}/actions"),
        _ => repo.clone(),
    }
}

/// Pages of notifications read, 50 each.
const MAX_NOTIFICATION_PAGES: usize = 10;

/// Unread notifications, newest first. Invitations are left out: they have their own list, with their own actions.
pub async fn get_notifications(gh: &GitHub) -> AppResult<Option<Vec<GitHubNotification>>> {
    when_signed_in(gh, |token| async move {
        // 50 a page is the most this endpoint gives; past the pages read only the oldest are left out.
        let (notifications, _) = gh.get_pages::<ApiNotification>("/notifications?per_page=50", &token, MAX_NOTIFICATION_PAGES).await?;
        Ok(notifications
            .iter()
            .filter(|n| n.subject.kind != "RepositoryInvitation")
            .map(|n| GitHubNotification {
                id: n.id.clone(),
                kind: n.subject.kind.clone(),
                reason: n.reason.clone(),
                title: n.subject.title.clone(),
                repo_full_name: n.repository.full_name.clone(),
                html_url: notification_web_url(n),
                updated_at: n.updated_at.clone(),
            })
            .collect())
    })
    .await
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiAuthor {
    login: String,
    avatar_url: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiCommitText {
    message: String,
}

/// What a subject's address answers with: an issue, a pull request, a comment, a release or a commit.
#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiMessage {
    /// Issues, pull requests and comments.
    user: Option<ApiAuthor>,
    /// Releases and commits.
    author: Option<ApiAuthor>,
    body: Option<String>,
    commit: Option<ApiCommitText>,
    html_url: Option<String>,
}

/// What was written in the subject of a notification, and by whom.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct NotificationMessage {
    /// GitHub can leave this out, for instance when the account was deleted.
    pub author: Option<String>,
    pub avatar_url: Option<String>,
    /// Markdown, as it was written.
    pub text: String,
    /// The page of the message itself, such as the comment.
    pub html_url: Option<String>,
}

/// The message behind a notification: the latest comment, or the description
/// when a review was asked for or nobody commented yet. None when GitHub gives
/// no address for it (discussions, CI).
pub async fn get_notification_message(gh: &GitHub, thread_id: &str) -> AppResult<Option<NotificationMessage>> {
    let token = gh.require_token().await?;
    let thread: ApiNotification = gh.get(format!("/notifications/threads/{}", js::encode_uri_component(thread_id)), &token).await?;
    let (subject, latest) = (thread.subject.url, thread.subject.latest_comment_url);
    let address = if thread.reason == "review_requested" { subject.or(latest) } else { latest.or(subject) };
    // The token rides along, so only an address on the API host asked for is followed.
    let base = gh.rest_base()?;
    let Some(url) = address.filter(|url| is_same_origin(url, &base)) else { return Ok(None) };
    let message: ApiMessage = parse(gh.send(Method::GET, &url, &token, None, None).await?.0)?;
    let author = message.user.or(message.author).filter(|author| !author.login.is_empty());
    let (author, avatar_url) = author.map_or((None, None), |author| (Some(author.login), author.avatar_url));
    let text = message.body.or(message.commit.map(|commit| commit.message)).unwrap_or_default();
    Ok(Some(NotificationMessage { author, avatar_url, text, html_url: message.html_url }))
}

pub async fn mark_notification_read(gh: &GitHub, thread_id: &str) -> AppResult<()> {
    let token = gh.require_token().await?;
    gh.call(Method::PATCH, format!("/notifications/threads/{}", js::encode_uri_component(thread_id)), &token, None).await?;
    Ok(())
}

/// Up to `last_read_at`, so something that arrives after the list was read stays unread.
pub async fn mark_all_notifications_read(gh: &GitHub, last_read_at: &str) -> AppResult<()> {
    let token = gh.require_token().await?;
    gh.call(Method::PUT, "/notifications", &token, Some(&json!({ "last_read_at": last_read_at }))).await?;
    Ok(())
}

// --- stars ---

const RECENT_STARS_DAYS: i64 = 30;
const RECENT_STARS_LIMIT: usize = 20;

/// Someone starring a repository the signed-in account owns or works on through an organization.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepositoryStar {
    pub repo_full_name: String,
    pub login: String,
    pub avatar_url: String,
    pub profile_url: String,
    pub starred_at: String,
}

/// `Date.parse` of an ISO time, in ms; None where JavaScript reads NaN.
fn parse_time(text: &str) -> Option<i128> {
    OffsetDateTime::parse(text, &Rfc3339).ok().map(|t| t.unix_timestamp_nanos() / 1_000_000)
}

/// GitHub doesn't notify about stars, so they are read from the repositories
/// themselves: the latest few of each is enough to catch up between checks.
/// Costs a single GraphQL request however many repositories there are.
pub async fn get_recent_stars(gh: &GitHub) -> AppResult<Option<Vec<RepositoryStar>>> {
    when_signed_in(gh, |token| async move {
        let data = gh
            .graphql(
                &token,
                "query { viewer { login repositories(first: 100, ownerAffiliations: [OWNER, ORGANIZATION_MEMBER], orderBy: { field: PUSHED_AT, direction: DESC }) { nodes { nameWithOwner stargazers(first: 5, orderBy: { field: STARRED_AT, direction: DESC }) { edges { starredAt node { login avatarUrl url } } } } } } }",
                json!({}),
                true,
            )
            .await?;
        let viewer = data.get("viewer").filter(|v| !v.is_null());
        let text = |value: Option<&Value>, key: &str| value.and_then(|v| v.get(key)).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        let Some(viewer_login) = text(viewer, "login") else { return Err(ApiError::new(200, msg!("github.requestRejected", 200))) };
        let since = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i128).unwrap_or(0) - (RECENT_STARS_DAYS * 24 * 60 * 60 * 1000) as i128;
        let nodes = viewer.and_then(|v| v.get("repositories")).and_then(|r| r.get("nodes")).and_then(Value::as_array).cloned().unwrap_or_default();
        let mut stars: Vec<(i128, RepositoryStar)> = Vec::new();
        for repository in &nodes {
            let Some(repo_full_name) = text(Some(repository), "nameWithOwner") else { continue };
            let edges = repository.get("stargazers").and_then(|s| s.get("edges")).and_then(Value::as_array).cloned().unwrap_or_default();
            for edge in &edges {
                let node = edge.get("node").filter(|n| !n.is_null());
                let (Some(starred_at), Some(login)) = (text(Some(edge), "starredAt"), text(node, "login")) else { continue };
                let Some(at) = parse_time(&starred_at).filter(|&at| at >= since) else { continue };
                if login == viewer_login {
                    continue;
                }
                let field = |key: &str| node.and_then(|n| n.get(key)).filter(|v| !v.is_null()).map(js::string).unwrap_or_default();
                stars.push((at, RepositoryStar { repo_full_name: repo_full_name.clone(), avatar_url: field("avatarUrl"), profile_url: field("url"), login, starred_at }));
            }
        }
        stars.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
        Ok(stars.into_iter().take(RECENT_STARS_LIMIT).map(|(_, star)| star).collect())
    })
    .await
}

// --- invitations received ---

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiInvitedRepository {
    full_name: String,
    private: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiInviter {
    login: String,
    avatar_url: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiReceivedInvitation {
    id: u64,
    html_url: String,
    permissions: String,
    created_at: String,
    expired: Option<bool>,
    repository: ApiInvitedRepository,
    inviter: Option<ApiInviter>,
}

/// An invitation the signed-in account received to join someone's repository.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ReceivedInvitation {
    pub id: u64,
    pub repo_full_name: String,
    /// The invitation's page on GitHub.
    pub html_url: String,
    pub is_private: bool,
    /// GitHub can leave this out, for instance when the account that invited was deleted.
    pub inviter_login: Option<String>,
    pub inviter_avatar_url: Option<String>,
    pub role: String,
    pub created_at: String,
}

/// Pending invitations. Expired ones are left out because GitHub no longer lets anyone act on them.
pub async fn get_received_invitations(gh: &GitHub) -> AppResult<Option<Vec<ReceivedInvitation>>> {
    when_signed_in(gh, |token| async move {
        let invitations: Vec<ApiReceivedInvitation> = gh.get_all("/user/repository_invitations?per_page=100", &token, 50).await?;
        Ok(invitations
            .into_iter()
            .filter(|invitation| invitation.expired != Some(true))
            .map(|invitation| {
                let (inviter_login, inviter_avatar_url) = match invitation.inviter {
                    Some(inviter) => (Some(inviter.login), inviter.avatar_url),
                    None => (None, None),
                };
                ReceivedInvitation {
                    id: invitation.id,
                    repo_full_name: invitation.repository.full_name,
                    html_url: invitation.html_url,
                    is_private: invitation.repository.private.unwrap_or(false),
                    inviter_login,
                    inviter_avatar_url,
                    role: invitation.permissions,
                    created_at: invitation.created_at,
                }
            })
            .collect())
    })
    .await
}

/// A 404 means the invitation was cancelled, already answered, or expired since the list was read.
pub async fn answer_invitation(gh: &GitHub, invitation_id: u64, accept: bool) -> AppResult<()> {
    let token = gh.require_token().await?;
    let method = if accept { Method::PATCH } else { Method::DELETE };
    match gh.call(method, &format!("/user/repository_invitations/{invitation_id}"), &token, None).await {
        Ok(_) => Ok(()),
        Err(err) if err.is(404) => Err(ApiError::new(404, msg!("github.invitationGone")).into()),
        Err(err) => Err(err.into()),
    }
}

