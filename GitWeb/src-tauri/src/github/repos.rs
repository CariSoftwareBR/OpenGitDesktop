//! The sign-in (a token validated against /user), the account's
//! repositories and organizations, new repositories and forks.

use std::time::{Duration, Instant};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::client::{parse, repository_path, ApiResult, GitHub};
use crate::js;
use crate::error::AppResult;
use crate::msg;
use crate::remote::is_valid_github_host;

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiUser {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiLogin {
    pub login: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiParent {
    full_name: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiPermissions {
    push: Option<bool>,
}

/// A repository as GitHub returns it; the fork fields only on single reads.
#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiRepo {
    full_name: String,
    html_url: Option<String>,
    default_branch: Option<String>,
    name: String,
    owner: ApiLogin,
    clone_url: String,
    private: bool,
    description: Option<String>,
    language: Option<String>,
    pushed_at: Option<String>,
    updated_at: Option<String>,
    fork: Option<bool>,
    archived: Option<bool>,
    stargazers_count: Option<u64>,
    forks_count: Option<u64>,
    /// In KB; 0 for a repository with no commits.
    size: Option<u64>,
    permissions: Option<ApiPermissions>,
    parent: Option<ApiParent>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GitHubUser {
    pub login: String,
    pub name: Option<String>,
    pub avatar_url: String,
}

impl From<ApiUser> for GitHubUser {
    fn from(user: ApiUser) -> Self {
        GitHubUser { login: user.login, name: user.name, avatar_url: user.avatar_url }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GitHubRepoSummary {
    pub full_name: String,
    pub name: String,
    pub owner: String,
    pub clone_url: String,
    pub private: bool,
    pub description: Option<String>,
    pub language: Option<String>,
    /// Last push (falls back to last update), ISO 8601.
    pub updated_at: Option<String>,
    pub fork: bool,
    pub archived: bool,
}

fn to_repo(repo: &ApiRepo) -> GitHubRepoSummary {
    GitHubRepoSummary {
        full_name: repo.full_name.clone(),
        name: repo.name.clone(),
        owner: repo.owner.login.clone(),
        clone_url: repo.clone_url.clone(),
        private: repo.private,
        description: repo.description.clone(),
        language: repo.language.clone(),
        updated_at: repo.pushed_at.clone().or_else(|| repo.updated_at.clone()),
        fork: repo.fork.unwrap_or(false),
        archived: repo.archived.unwrap_or(false),
    }
}

// --- session ---

/// Validates a token against /user without keeping it.
pub async fn fetch_user(gh: &GitHub, token: &str) -> ApiResult<GitHubUser> {
    Ok(gh.get::<ApiUser>("/user", token).await?.into())
}

/// Where the user types the host (a GitHub Enterprise name) instead of it
/// being parsed from a remote: refused with a message in the app's language.
fn assert_typed_host(host: &str) -> AppResult<()> {
    if is_valid_github_host(host) {
        Ok(())
    } else {
        Err(msg!("github.invalidHost", host).into())
    }
}

/// Keeps a token only after it proves valid, so a typo never gets stored.
pub async fn save_token(gh: &GitHub, token: &str) -> AppResult<GitHubUser> {
    assert_typed_host(&gh.host)?;
    let trimmed = js::trim(token);
    if trimmed.is_empty() {
        return Err(msg!("github.tokenRequired").into());
    }
    let user = fetch_user(gh, trimmed).await?;
    gh.save_token(trimmed).await?;
    Ok(user)
}

/// None when there is no stored token or it no longer works: not an error.
///
/// A 401 means the grant was revoked (or the token deleted), so the stored
/// credential is dead and is removed here: git's auth env injects the stored
/// token and switches the credential helper off, so a dead one left behind
/// makes push and fetch fail instead of falling back to the system's
/// credential manager. Anything else (offline, 5xx, rate limit) is no proof
/// the token is bad: it keeps the credential and is reported as the error it
/// is, not as "signed out".
pub async fn get_session(gh: &GitHub) -> AppResult<Option<GitHubUser>> {
    let Some(token) = gh.stored_token().await? else { return Ok(None) };
    match fetch_user(gh, &token).await {
        Ok(user) => Ok(Some(user)),
        Err(err) if err.is(401) => {
            gh.delete_dead_token(&token).await?;
            Ok(None)
        }
        Err(err) => Err(err.into()),
    }
}

/// What the signed-in GitHub account offers for a profile.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GithubIdentitySuggestion {
    pub login: String,
    pub name: Option<String>,
    /// The no-reply address: always available, keeps the real e-mail private.
    pub noreply: String,
    /// Verified addresses, when the token may read them (scope user:email); otherwise only the public one.
    pub emails: Vec<String>,
}

/// Name and e-mails the signed-in account could commit with. /user/emails
/// needs the user:email scope, which a token may lack: then only the public
/// e-mail (if any) and the no-reply address are offered.
pub async fn get_identity_suggestion(gh: &GitHub) -> AppResult<GithubIdentitySuggestion> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Me {
        id: u64,
        login: String,
        name: Option<String>,
        email: Option<String>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Email {
        email: String,
        verified: bool,
    }
    let token = gh.require_token().await?;
    let user: Me = gh.get("/user", &token).await?;
    let emails: Vec<String> = match gh.get::<Vec<Email>>("/user/emails", &token).await {
        Ok(listed) => listed.into_iter().filter(|e| e.verified).map(|e| e.email).collect(),
        Err(_) => user.email.iter().filter(|e| !e.is_empty()).cloned().collect(),
    };
    // src/shared/identity.ts githubNoreplyEmail.
    let noreply = format!("{}+{}@users.noreply.github.com", user.id, user.login);
    let emails = emails.into_iter().filter(|e| e.to_lowercase() != noreply.to_lowercase()).collect();
    Ok(GithubIdentitySuggestion { login: user.login, name: user.name, noreply, emails })
}

// --- repositories ---

pub async fn list_user_repos(gh: &GitHub) -> AppResult<Vec<GitHubRepoSummary>> {
    let token = gh.require_token().await?;
    list_user_repos_with_token(gh, &token).await
}

/// The "Personal Token" tab lists repositories for a token the user just
/// typed, for an account deliberately not the signed-in one, so this takes
/// the token instead of reading the store, and never keeps it.
pub async fn list_user_repos_with_token(gh: &GitHub, token: &str) -> AppResult<Vec<GitHubRepoSummary>> {
    assert_typed_host(&gh.host)?;
    // Most recently updated first: past the pages read (5000 repositories,
    // an enterprise member sees every internal one) only the oldest are left
    // out, as before, instead of the whole list failing.
    let (repos, _) = gh.get_pages_in_waves::<ApiRepo>("/user/repos?per_page=100&sort=updated", js::trim(token), 50).await?;
    Ok(repos.iter().map(to_repo).collect())
}

const REPO_SEARCH_MAX: f64 = 30.0;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct RepositorySearchItem {
    #[serde(flatten)]
    pub repo: GitHubRepoSummary,
    pub stars: u64,
    pub forks: u64,
    pub html_url: Option<String>,
}

/// A GitHub-wide repository search: how many matched, and the page that came back.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepositorySearchResult {
    pub total: u64,
    #[cfg_attr(test, ts(inline))]
    pub items: Vec<RepositorySearchItem>,
}

/// Public repositories anywhere on the host. The query keeps GitHub's search
/// qualifiers (language:, stars:>, topic:) on purpose: they are how a search
/// gets narrowed. The search runs with the account's token, which would also
/// bring the private ones it can see: is:public keeps them out.
pub async fn search_repositories(gh: &GitHub, query: &str, sort: &str, limit: Option<f64>) -> AppResult<RepositorySearchResult> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Found {
        total_count: u64,
        items: Vec<ApiRepo>,
    }
    let token = gh.require_token().await?;
    // Math.min(Math.max(1, limit), 30): a missing limit stays NaN.
    let per_page = limit.unwrap_or(f64::NAN).clamp(1.0, REPO_SEARCH_MAX);
    let (q, per_page) = (format!("{query} is:public"), js::number(per_page));
    let mut pairs = vec![("q", q.as_str()), ("per_page", per_page.as_str())];
    if sort != "best-match" {
        pairs.push(("sort", sort));
    }
    let found: Found = gh.get(format!("/search/repositories?{}", js::search_params(pairs)), &token).await?;
    let items = found
        .items
        .into_iter()
        .map(|repo| RepositorySearchItem {
            // updated_at, not the last push to_repo prefers: it is what sort=updated orders by.
            repo: GitHubRepoSummary { updated_at: repo.updated_at.clone(), ..to_repo(&repo) },
            stars: repo.stargazers_count.unwrap_or(0),
            forks: repo.forks_count.unwrap_or(0),
            html_url: repo.html_url,
        })
        .collect();
    Ok(RepositorySearchResult { total: found.total_count, items })
}

// --- new repositories ---

/// Where a new repository can be created: the signed-in account or one of its organizations.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepositoryOwner {
    pub login: String,
    #[cfg_attr(test, ts(type = "'user' | 'org'"))]
    pub kind: &'static str,
    pub avatar_url: String,
}

/// The account plus its organizations. An organization that has not approved
/// this OAuth app, or a token without read:org, simply leaves orgs out: the
/// account itself is always offered. Any other failure (offline, 5xx, rate
/// limit) is reported: an empty list would read as "no organizations".
pub async fn list_repository_owners(gh: &GitHub) -> AppResult<Vec<RepositoryOwner>> {
    let token = gh.require_token().await?;
    let me: ApiUser = gh.get("/user", &token).await?;
    let mut owners = vec![RepositoryOwner { login: me.login, kind: "user", avatar_url: me.avatar_url }];
    let orgs: Vec<ApiUser> = match gh.get_all("/user/orgs?per_page=100", &token, 5).await {
        Ok(orgs) => orgs,
        Err(err) if err.is(403) => Vec::new(),
        Err(err) => return Err(err.into()),
    };
    owners.extend(orgs.into_iter().map(|org| RepositoryOwner { login: org.login, kind: "org", avatar_url: org.avatar_url }));
    Ok(owners)
}

#[derive(Debug, Deserialize)]
pub struct CreateRepositoryInput {
    pub owner: String,
    pub name: String,
    pub description: String,
    pub private: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedRepository {
    pub full_name: String,
    pub html_url: String,
    pub clone_url: String,
}

/// POST /user/repos, or /orgs/{org}/repos when `owner` is not the signed-in
/// account. Never auto-initialized: the local history is what gets pushed.
pub async fn create_repository(gh: &GitHub, input: &CreateRepositoryInput) -> AppResult<CreatedRepository> {
    let token = gh.require_token().await?;
    let me: ApiUser = gh.get("/user", &token).await?;
    let path = if input.owner.to_lowercase() == me.login.to_lowercase() {
        "/user/repos".to_string()
    } else {
        format!("/orgs/{}/repos", js::encode_uri_component(&input.owner))
    };
    let mut body = Map::new();
    body.insert("name".into(), input.name.clone().into());
    if !input.description.is_empty() {
        body.insert("description".into(), input.description.clone().into());
    }
    body.insert("private".into(), input.private.into());
    body.insert("auto_init".into(), false.into());
    let repo: ApiRepo = parse(gh.call(Method::POST, &path, &token, Some(&Value::Object(body))).await?)?;
    let html_url = repo.html_url.unwrap_or_else(|| format!("https://{}/{}", gh.host, repo.full_name));
    Ok(CreatedRepository { full_name: repo.full_name, html_url, clone_url: repo.clone_url })
}

// --- forks ---

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ForkedRepository {
    pub owner: String,
    pub name: String,
    pub full_name: String,
    pub clone_url: String,
    pub html_url: String,
}

fn to_forked(repo: &ApiRepo, host: &str) -> ForkedRepository {
    ForkedRepository {
        owner: repo.owner.login.clone(),
        name: repo.name.clone(),
        full_name: repo.full_name.clone(),
        clone_url: repo.clone_url.clone(),
        html_url: repo.html_url.clone().unwrap_or_else(|| format!("https://{host}/{}", repo.full_name)),
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ForkSource {
    pub owner: String,
    pub name: String,
    pub full_name: String,
    pub description: Option<String>,
    pub html_url: Option<String>,
    pub clone_url: String,
    pub default_branch: Option<String>,
    pub stars: u64,
    pub forks: u64,
    pub private: bool,
    pub archived: bool,
    /// The repository is itself a fork of this one ("owner/repo").
    pub parent_full_name: Option<String>,
    /// The signed-in account can push here, so a fork is optional.
    pub can_push: bool,
    /// The account owns it: GitHub does not fork a repository into its own owner.
    pub owned_by_viewer: bool,
    /// The signed-in account's login, the default owner of the fork.
    pub viewer_login: String,
    /// A fork of it the account already has, under the account's login.
    pub existing_fork: Option<ForkedRepository>,
}

/// The repository to fork, plus what the dialog needs to say about it:
/// whether the account owns it or can already push, and a fork the account
/// already has under its login (GitHub would hand that one back instead of a
/// new copy).
pub async fn get_fork_source(gh: &GitHub, owner: &str, repo: &str) -> AppResult<ForkSource> {
    let token = gh.require_token().await?;
    let path = repository_path(owner, repo);
    let read_source = async {
        gh.get::<ApiRepo>(&path, &token).await.map_err(|err| {
            if err.is(404) {
                msg!("github.forkSourceNotFound", format!("{owner}/{repo}")).into()
            } else {
                err
            }
        })
    };
    let (source, me) = futures_util::try_join!(read_source, gh.get::<ApiUser>("/user", &token))?;
    let owned_by_viewer = source.owner.login.to_lowercase() == me.login.to_lowercase();

    let mut existing_fork = None;
    if !owned_by_viewer {
        if let Ok(mine) = gh.get::<ApiRepo>(&repository_path(&me.login, &source.name), &token).await {
            let parent = mine.parent.as_ref().map(|p| p.full_name.to_lowercase());
            if mine.fork == Some(true) && parent == Some(source.full_name.to_lowercase()) {
                existing_fork = Some(to_forked(&mine, &gh.host));
            }
        }
    }

    Ok(ForkSource {
        owner: source.owner.login,
        name: source.name,
        full_name: source.full_name,
        description: source.description,
        html_url: source.html_url,
        clone_url: source.clone_url,
        default_branch: source.default_branch,
        stars: source.stargazers_count.unwrap_or(0),
        forks: source.forks_count.unwrap_or(0),
        private: source.private,
        archived: source.archived.unwrap_or(false),
        parent_full_name: source.parent.map(|p| p.full_name),
        can_push: source.permissions.and_then(|p| p.push).unwrap_or(false),
        owned_by_viewer,
        viewer_login: me.login,
        existing_fork,
    })
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
pub struct ForkInput {
    /// An organization to fork into; omitted, the fork goes to the account.
    pub organization: Option<String>,
    /// Copy only the default branch, as github.com suggests.
    pub default_branch_only: Option<bool>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ForkResult {
    #[serde(flatten)]
    pub fork: ForkedRepository,
    /// Clone URL of the original, to add as the `upstream` remote.
    pub upstream_clone_url: String,
    /// The original's default branch, the one `upstream` follows.
    pub upstream_default_branch: Option<String>,
}

pub struct ForkTiming {
    pub poll: Duration,
    pub timeout: Duration,
}

impl Default for ForkTiming {
    fn default() -> Self {
        ForkTiming { poll: Duration::from_millis(2000), timeout: Duration::from_millis(120_000) }
    }
}

/// POST /repos/{owner}/{repo}/forks, then waits for the copy. GitHub answers
/// 202 at once and copies the git data in the background; cloning before it
/// finishes gets an empty repository. The fork is ready once it has a branch,
/// which a source with no commits never gets: that one is not waited for.
pub async fn fork_repository(gh: &GitHub, owner: &str, repo: &str, input: &ForkInput, timing: ForkTiming) -> AppResult<ForkResult> {
    let token = gh.require_token().await?;
    let source: ApiRepo = gh.get(&repository_path(owner, repo), &token).await?;
    let mut body = Map::new();
    if let Some(organization) = input.organization.as_ref().filter(|o| !o.is_empty()) {
        body.insert("organization".into(), organization.clone().into());
    }
    if let Some(only) = input.default_branch_only {
        body.insert("default_branch_only".into(), only.into());
    }
    let path = format!("{}/forks", repository_path(owner, repo));
    let fork: ApiRepo = parse(gh.call(Method::POST, &path, &token, Some(&Value::Object(body))).await?)?;
    let result = ForkResult { fork: to_forked(&fork, &gh.host), upstream_clone_url: source.clone_url, upstream_default_branch: source.default_branch };
    if source.size == Some(0) {
        return Ok(result);
    }

    let branches_path = format!("{}/branches?per_page=1", repository_path(&fork.owner.login, &fork.name));
    let deadline = Instant::now() + timing.timeout;
    loop {
        // 404 (not there yet) or 409 (still empty) while GitHub copies it:
        // keep waiting. Anything else (a dead token, no network) is a real failure.
        let branches = match gh.get::<Vec<Value>>(&branches_path, &token).await {
            Ok(branches) => branches,
            Err(err) if err.is(404) || err.is(409) => Vec::new(),
            Err(err) => return Err(err.into()),
        };
        if !branches.is_empty() {
            return Ok(result);
        }
        if Instant::now() >= deadline {
            return Err(msg!("github.forkNotReady", result.fork.html_url).into());
        }
        tokio::time::sleep(timing.poll).await;
    }
}
