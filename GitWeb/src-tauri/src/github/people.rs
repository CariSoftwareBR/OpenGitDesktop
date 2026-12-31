//! Who has access to a repository, and finding the people to give it to.

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::client::{parse, repository_path, ApiError, GitHub};
use crate::js;
use crate::error::AppResult;
use crate::msg;

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiCollaborator {
    login: String,
    avatar_url: String,
    role_name: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiInvitee {
    login: String,
    avatar_url: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiInvitation {
    id: u64,
    invitee: Option<ApiInvitee>,
    permissions: String,
    created_at: String,
    expired: Option<bool>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepositoryInvitation {
    pub id: u64,
    /// Null when the invitation went to an e-mail address with no account behind it.
    pub login: Option<String>,
    pub avatar_url: Option<String>,
    pub role: String,
    pub created_at: String,
    pub expired: bool,
}

fn to_invitation(invitation: ApiInvitation) -> RepositoryInvitation {
    let (login, avatar_url) = match invitation.invitee {
        Some(invitee) => (Some(invitee.login), invitee.avatar_url),
        None => (None, None),
    };
    RepositoryInvitation { id: invitation.id, login, avatar_url, role: invitation.permissions, created_at: invitation.created_at, expired: invitation.expired.unwrap_or(false) }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepositoryCollaborator {
    pub login: String,
    pub avatar_url: String,
    /// A standard role, or the name of a custom role defined by the organization.
    pub role: String,
    /// False when access only comes from the organization or a team, which this repository cannot take away.
    pub direct: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepositoryCollaborators {
    /// As GitHub reports it: the remote URL can still name the owner from before a transfer or rename.
    pub owner_login: String,
    #[cfg_attr(test, ts(type = "'user' | 'org'"))]
    pub owner_kind: &'static str,
    /// GitHub only lists collaborators to accounts with write access or higher.
    pub can_view: bool,
    pub can_administer: bool,
    pub collaborators: Vec<RepositoryCollaborator>,
    pub invitations: Vec<RepositoryInvitation>,
    /// Set when the invitations could not be read: an empty list then means "unknown", not "none".
    #[cfg_attr(test, ts(as = "Option<String>"))]
    pub invitations_error: Option<Value>,
}

/// Who has access and what the signed-in account may do about it.
/// Invitations may fail on their own: a list of collaborators without them
/// is still worth showing.
pub async fn get_repository_collaborators(gh: &GitHub, owner: &str, repo: &str) -> AppResult<RepositoryCollaborators> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiOwner {
        login: String,
        #[serde(rename = "type")]
        kind: String,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiAccess {
        admin: Option<bool>,
        push: Option<bool>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiRepository {
        owner: ApiOwner,
        permissions: Option<ApiAccess>,
    }
    let token = gh.require_token().await?;
    let base = repository_path(owner, repo);
    let info: ApiRepository = gh.get(&base, &token).await?;
    let owner_login = info.owner.login;
    let owner_kind = if info.owner.kind == "Organization" { "org" } else { "user" };
    let permissions = info.permissions.unwrap_or_default();
    let can_administer = permissions.admin.unwrap_or(false);
    let can_view = can_administer || permissions.push.unwrap_or(false);
    if !can_view {
        return Ok(RepositoryCollaborators { owner_login, owner_kind, can_view, can_administer, collaborators: vec![], invitations: vec![], invitations_error: None });
    }

    let list = |affiliation: &str| gh.get_all::<ApiCollaborator>(format!("{base}/collaborators?affiliation={affiliation}&per_page=100"), &token, 50);
    // On a personal repository everyone is direct, so asking twice would only cost a request.
    let read_direct = async {
        if owner_kind == "org" {
            list("direct").await.map(Some)
        } else {
            Ok(None)
        }
    };
    let (everyone, direct) = match futures_util::try_join!(list("all"), read_direct) {
        Ok(lists) => lists,
        // An organization can refuse this list to a sign-in that works
        // everywhere else, so a bare "Forbidden" would not say where to go next.
        Err(err) if owner_kind == "org" && (err.is(403) || err.is(404)) => {
            return Err(ApiError::new(err.status, msg!("github.collaboratorsForbidden", err.error.to_value())).into());
        }
        Err(err) => return Err(err.into()),
    };
    let direct: Option<Vec<String>> = direct.map(|list| list.into_iter().map(|c| c.login).collect());

    let mut invitations = Vec::new();
    let mut invitations_error = None;
    if can_administer {
        match gh.get_all::<ApiInvitation>(format!("{base}/invitations?per_page=100"), &token, 50).await {
            Ok(list) => invitations = list.into_iter().map(to_invitation).collect(),
            Err(err) => invitations_error = Some(err.error.to_value()),
        }
    }

    let mut collaborators: Vec<RepositoryCollaborator> = everyone
        .into_iter()
        .map(|c| RepositoryCollaborator { direct: direct.as_ref().is_none_or(|d| d.contains(&c.login)), login: c.login, avatar_url: c.avatar_url, role: c.role_name })
        .collect();
    collaborators.sort_by(|a, b| js::locale_compare(&a.login, &b.login));
    Ok(RepositoryCollaborators { owner_login, owner_kind, can_view, can_administer, collaborators, invitations, invitations_error })
}

/// The account GitHub links to an e-mail that signs commits.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitAuthor {
    /// Lowercase.
    pub email: String,
    pub login: String,
    pub avatar_url: String,
}

/// Who signed the latest commits on GitHub. Asked by repository, so that no
/// e-mail is sent anywhere to find out whose it is.
pub async fn get_commit_authors(gh: &GitHub, owner: &str, repo: &str) -> AppResult<Vec<CommitAuthor>> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiSignature {
        email: Option<String>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiGitCommit {
        author: Option<ApiSignature>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiCommit {
        commit: ApiGitCommit,
        /// Null, or `{}`, when the e-mail belongs to no account.
        author: Option<ApiInvitee>,
    }
    let token = gh.require_token().await?;
    let commits: Vec<ApiCommit> = gh.get(format!("{}/commits?per_page=100", repository_path(owner, repo)), &token).await?;
    let mut authors: Vec<CommitAuthor> = Vec::new();
    for ApiCommit { commit, author } in commits {
        let email = commit.author.and_then(|signature| signature.email).unwrap_or_default().to_lowercase();
        let Some(ApiInvitee { login, avatar_url: Some(avatar_url) }) = author else { continue };
        if !email.is_empty() && !avatar_url.is_empty() && !authors.iter().any(|known| known.email == email) {
            authors.push(CommitAuthor { email, login, avatar_url });
        }
    }
    Ok(authors)
}

const USER_SEARCH_LIMIT: u64 = 8;

/// One account offered while typing who to invite.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GitHubUserSuggestion {
    pub login: String,
    /// The profile name, when the person set one. It is what tells two similar logins apart.
    pub name: Option<String>,
    pub avatar_url: String,
}

/// A people search: how many accounts matched, and the few best of them that came back.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GitHubUserSearchResult {
    pub total: u64,
    pub users: Vec<GitHubUserSuggestion>,
}

/// Accounts matching a login or profile name. GraphQL because the REST
/// search leaves the name out, and the name is how someone recognizes the
/// right person.
pub async fn search_users(gh: &GitHub, query: &str) -> AppResult<GitHubUserSearchResult> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    #[serde(rename_all = "camelCase")]
    struct Node {
        login: Option<String>,
        name: Option<String>,
        avatar_url: Option<String>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    #[serde(rename_all = "camelCase")]
    struct Search {
        user_count: u64,
        nodes: Vec<Option<Node>>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Data {
        search: Search,
    }
    let token = gh.require_token().await?;
    let data = gh
        .graphql(
            &token,
            "query($q: String!, $first: Int!) { search(query: $q, type: USER, first: $first) { userCount nodes { ... on User { login name avatarUrl } } } }",
            json!({ "q": format!("{query} type:user"), "first": USER_SEARCH_LIMIT }),
            false,
        )
        .await?;
    let Data { search } = parse(data)?;
    let users = search
        .nodes
        .into_iter()
        .flatten()
        .filter_map(|node| {
            let login = node.login.filter(|l| !l.is_empty())?;
            Some(GitHubUserSuggestion { login, name: node.name.filter(|n| !n.is_empty()), avatar_url: node.avatar_url.unwrap_or_default() })
        })
        .collect();
    Ok(GitHubUserSearchResult { total: search.user_count, users })
}

/// The person with exactly this login, or None when there is none: a search only brings its best few matches.
pub async fn get_user(gh: &GitHub, login: &str) -> AppResult<Option<GitHubUserSuggestion>> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiAccount {
        login: String,
        name: Option<String>,
        avatar_url: String,
        #[serde(rename = "type")]
        kind: String,
    }
    let token = gh.require_token().await?;
    match gh.get::<ApiAccount>(format!("/users/{}", js::encode_uri_component(login)), &token).await {
        // An organization has the same kind of login, but can't be a collaborator.
        Ok(user) => Ok((user.kind == "User").then(|| GitHubUserSuggestion { login: user.login, name: user.name.filter(|n| !n.is_empty()), avatar_url: user.avatar_url })),
        Err(err) if err.is(404) => Ok(None),
        Err(err) => Err(err.into()),
    }
}

/// 201 means GitHub sent an invitation; 204 means access changed right away.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum AddCollaboratorResult {
    Invited { invitation: RepositoryInvitation },
    Added,
}

/// The write endpoint still takes the role names GitHub used before read/write.
fn api_permission(role: &str) -> Option<&'static str> {
    Some(match role {
        "read" => "pull",
        "triage" => "triage",
        "write" => "push",
        "maintain" => "maintain",
        "admin" => "admin",
        _ => return None,
    })
}

/// Adds a person, or changes the role of one already there: GitHub has a
/// single endpoint for both. Without a role GitHub applies its default, and
/// on personal repositories a role is not accepted at all.
pub async fn add_collaborator(gh: &GitHub, owner: &str, repo: &str, username: &str, role: Option<&str>) -> AppResult<AddCollaboratorResult> {
    let token = gh.require_token().await?;
    // An unknown role reads as undefined: JSON.stringify leaves it out.
    let body = match role.filter(|r| !r.is_empty()) {
        Some(role) => match api_permission(role) {
            Some(permission) => json!({ "permission": permission }),
            None => json!({}),
        },
        None => json!({}),
    };
    let path = format!("{}/collaborators/{}", repository_path(owner, repo), js::encode_uri_component(username));
    match gh.call(Method::PUT, &path, &token, Some(&body)).await {
        Ok(Value::Null) => Ok(AddCollaboratorResult::Added),
        Ok(invitation) => Ok(AddCollaboratorResult::Invited { invitation: to_invitation(parse(invitation)?) }),
        Err(err) if err.is(404) => Err(ApiError::new(404, msg!("github.collaboratorNotFound", username)).into()),
        Err(err) => Err(err.into()),
    }
}

pub async fn remove_collaborator(gh: &GitHub, owner: &str, repo: &str, username: &str) -> AppResult<()> {
    let token = gh.require_token().await?;
    let path = format!("{}/collaborators/{}", repository_path(owner, repo), js::encode_uri_component(username));
    gh.call(Method::DELETE, &path, &token, None).await?;
    Ok(())
}

pub async fn cancel_repository_invitation(gh: &GitHub, owner: &str, repo: &str, invitation_id: u64) -> AppResult<()> {
    let token = gh.require_token().await?;
    gh.call(Method::DELETE, format!("{}/invitations/{invitation_id}", repository_path(owner, repo)), &token, None).await?;
    Ok(())
}
