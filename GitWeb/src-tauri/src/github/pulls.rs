//! Pull requests: lists and searches, one PR with what decides whether it
//! can be merged, the rules of its base branch, its files and conversation,
//! and the writes (create, comment, review, merge, close).

use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::client::{join_messages, parse, repository_path, ApiResult, GitHub};
use super::issues::{any_of_terms, is_github_login, read_issue_comments, ApiIssueAuthor, PullRequestComment};
use crate::js;
use super::repos::ApiLogin;
use crate::error::AppResult;
use crate::msg;

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiHeadRepo {
    owner: Option<ApiLogin>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiHead {
    #[serde(rename = "ref")]
    name: String,
    sha: String,
    repo: Option<ApiHeadRepo>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiBase {
    #[serde(rename = "ref")]
    name: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiPullRequest {
    number: u64,
    title: String,
    body: Option<String>,
    state: String,
    draft: bool,
    merged_at: Option<String>,
    head: ApiHead,
    base: ApiBase,
    mergeable: Option<bool>,
    mergeable_state: Option<String>,
    user: ApiLogin,
    html_url: String,
    created_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub body: Option<String>,
    #[cfg_attr(test, ts(type = "'open' | 'closed'"))]
    pub state: String,
    pub draft: bool,
    pub merged: bool,
    pub head_ref: String,
    pub head_sha: String,
    /// Owner of the repository the head branch lives in: differs from the base's on PRs from forks.
    pub head_owner: Option<String>,
    pub base_ref: String,
    /// Only the single-PR endpoint reports these; null from lists, and from
    /// GitHub itself while it is still computing the merge.
    pub mergeable: Option<bool>,
    /// 'clean' | 'dirty' | 'blocked' | 'behind' | 'unstable' | 'draft' | 'unknown'
    pub mergeable_state: Option<String>,
    pub author_login: String,
    pub html_url: String,
    pub created_at: String,
}

fn to_pull_request(pr: ApiPullRequest) -> PullRequest {
    PullRequest {
        number: pr.number,
        title: pr.title,
        body: pr.body,
        state: pr.state,
        draft: pr.draft,
        merged: pr.merged_at.is_some_and(|at| !at.is_empty()),
        head_ref: pr.head.name,
        head_sha: pr.head.sha,
        head_owner: pr.head.repo.and_then(|repo| repo.owner).map(|owner| owner.login),
        base_ref: pr.base.name,
        mergeable: pr.mergeable,
        mergeable_state: pr.mergeable_state,
        author_login: pr.user.login,
        html_url: pr.html_url,
        created_at: pr.created_at,
    }
}

/// Pages of a PR list read, 100 each.
const MAX_PULL_REQUEST_PAGES: usize = 10;

pub async fn list_pull_requests(gh: &GitHub, owner: &str, repo: &str, state: Option<&str>, head_branch: Option<&str>) -> AppResult<Vec<PullRequest>> {
    let token = gh.require_token().await?;
    let head = match head_branch.filter(|b| !b.is_empty()) {
        Some(branch) => format!("&head={}", js::encode_uri_component(&format!("{owner}:{branch}"))),
        None => String::new(),
    };
    let path = format!("{}/pulls?state={}&per_page=100{head}", repository_path(owner, repo), state.unwrap_or("open"));
    // Newest first, page after page: the open ones are all there unless a
    // repository has more than MAX_PULL_REQUEST_PAGES pages of them; closed
    // ones are history, and only its newest part is listed.
    let (mut prs, mut more) = gh.get_pages::<ApiPullRequest>(&path, &token, 1).await?;
    // A few at a time: one after another, ten pages took over ten seconds.
    let mut rest = 2..=MAX_PULL_REQUEST_PAGES;
    while more {
        let wave: Vec<String> = rest.by_ref().take(3).map(|page| format!("{path}&page={page}")).collect();
        if wave.is_empty() {
            break;
        }
        for (page, next) in futures_util::future::try_join_all(wave.iter().map(|page| gh.get_pages::<ApiPullRequest>(page, &token, 1))).await? {
            more = next;
            prs.extend(page);
        }
    }
    Ok(prs.into_iter().map(to_pull_request).collect())
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiMergedAt {
    merged_at: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiSearchHit {
    number: u64,
    title: String,
    state: String,
    draft: Option<bool>,
    user: Option<ApiIssueAuthor>,
    created_at: String,
    html_url: String,
    pull_request: Option<ApiMergedAt>,
}

/// A pull request as GitHub's search lists it: no branches, but its author and whether it was merged.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PullRequestSearchHit {
    pub number: u64,
    pub title: String,
    #[cfg_attr(test, ts(type = "'open' | 'closed'"))]
    pub state: String,
    pub merged: bool,
    pub draft: bool,
    pub author_login: String,
    pub created_at: String,
    pub html_url: String,
}

/// Pull requests of owner/repo whose title or description has any of the
/// terms, and/or by one author, newest first. GitHub's search cannot filter
/// by file: pull_requests_for_commit covers that from the commits' side.
pub async fn search_pull_requests(gh: &GitHub, owner: &str, repo: &str, terms: &[String], author: Option<&str>, state: Option<&str>) -> AppResult<Vec<PullRequestSearchHit>> {
    let login = author.map(|a| js::trim(a).strip_prefix('@').unwrap_or(js::trim(a)).to_string()).filter(|l| !l.is_empty());
    if let Some(login) = login.as_ref().filter(|l| !is_github_login(l)) {
        return Err(msg!("github.invalidLogin", login).into());
    }
    let token = gh.require_token().await?;
    let state = state.unwrap_or("all");
    let mut parts = vec![format!("repo:{owner}/{repo}"), "is:pr".into(), "in:title,body".into()];
    if state != "all" {
        parts.push(format!("is:{state}"));
    }
    parts.extend(any_of_terms(terms));
    if let Some(login) = login {
        parts.push(format!("author:{login}"));
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Found {
        items: Vec<ApiSearchHit>,
    }
    let path = format!("/search/issues?q={}&sort=created&order=desc&per_page=30", js::encode_uri_component(&parts.join(" ")));
    let found: Found = gh.get(&path, &token).await?;
    Ok(found
        .items
        .into_iter()
        .map(|item| PullRequestSearchHit {
            number: item.number,
            title: item.title,
            state: item.state,
            merged: item.pull_request.and_then(|pr| pr.merged_at).is_some_and(|at| !at.is_empty()),
            draft: item.draft.unwrap_or(false),
            author_login: item.user.map(|u| u.login).unwrap_or_default(),
            created_at: item.created_at,
            html_url: item.html_url,
        })
        .collect())
}

/// The pull requests a commit came in through, its squash or merge commit
/// included. A commit GitHub doesn't have (only local, 422) came through
/// none; any other failure is reported, so it isn't mistaken for that.
pub async fn pull_requests_for_commit(gh: &GitHub, owner: &str, repo: &str, sha: &str) -> AppResult<Vec<PullRequest>> {
    static SHA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{7,40}$").unwrap());
    if !SHA.is_match(sha) {
        return Err(msg!("github.invalidCommit", sha).into());
    }
    let token = gh.require_token().await?;
    match gh.get::<Vec<ApiPullRequest>>(format!("{}/commits/{sha}/pulls", repository_path(owner, repo)), &token).await {
        Ok(prs) => Ok(prs.into_iter().map(to_pull_request).collect()),
        Err(err) if err.is(422) => Ok(Vec::new()),
        Err(err) => Err(err.into()),
    }
}

pub async fn get_pull_request(gh: &GitHub, owner: &str, repo: &str, number: u64) -> AppResult<PullRequest> {
    let token = gh.require_token().await?;
    let path = format!("{}/pulls/{number}", repository_path(owner, repo));
    let pr: ApiPullRequest = gh.get(&path, &token).await?;

    // GitHub computes `mergeable` lazily: the first read of a PR it has not
    // examined recently returns null and starts the check. One retry is
    // enough in practice, and a still-null answer is reported as it is. Only
    // open PRs are worth it: a closed or merged one reports null for good.
    let worth_retrying = pr.state == "open" && !pr.merged_at.as_ref().is_some_and(|at| !at.is_empty());
    if worth_retrying && pr.mergeable.is_none() {
        tokio::time::sleep(Duration::from_millis(1200)).await;
        if let Ok(retried) = gh.get::<ApiPullRequest>(&path, &token).await {
            return Ok(to_pull_request(retried));
        }
    }
    Ok(to_pull_request(pr))
}

#[derive(Clone, Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiApp {
    pub slug: Option<String>,
}

#[derive(Clone, Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiCheckOutput {
    pub title: Option<String>,
    pub summary: Option<String>,
    pub annotations_count: Option<u64>,
}

#[derive(Clone, Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiCheckRun {
    pub id: u64,
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub html_url: Option<String>,
    pub started_at: Option<String>,
    pub head_sha: Option<String>,
    check_suite: Option<ApiCheckSuite>,
    #[serde(rename = "app")]
    app: Option<ApiApp>,
    pub output: Option<ApiCheckOutput>,
}

#[derive(Clone, Deserialize, Default)]
#[serde(default)]
struct ApiCheckSuite {
    id: u64,
}

/// A workflow's run on a commit, and the suite holding its jobs' check runs.
#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiSuiteWorkflow {
    check_suite_id: u64,
    workflow_id: u64,
}

impl ApiCheckRun {
    fn suite(&self) -> u64 {
        self.check_suite.as_ref().map_or(0, |suite| suite.id)
    }

    pub fn is_actions(&self) -> bool {
        self.app.as_ref().and_then(|app| app.slug.as_deref()) == Some("github-actions")
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiCommitStatus {
    pub context: String,
    pub state: String,
    pub target_url: Option<String>,
    pub description: Option<String>,
}

/// Pages of a commit's statuses read, 100 contexts each: past them the report says it saw only part.
const MAX_STATUS_PAGES: u64 = 5;

#[derive(Deserialize, Default)]
#[serde(default)]
pub(super) struct ApiCombinedStatus {
    pub sha: String,
    pub total_count: u64,
    pub statuses: Vec<ApiCommitStatus>,
}

/// The latest status per context of a commit (`reference` already encoded
/// for the path), page after page: one page stops at 100 contexts.
pub(super) async fn read_combined_status(gh: &GitHub, base: &str, reference: &str, token: &str) -> ApiResult<ApiCombinedStatus> {
    parse(Value::Object(gh.get_counted_object(format!("{base}/commits/{reference}/status"), "statuses", token, MAX_STATUS_PAGES).await?))
}

/// One run per check name of each workflow. A workflow triggered by both push
/// and pull_request leaves one run per event on the same commit, under the same
/// name; the newest is the one that counts. A run not started yet (null) is
/// newer than any started one. Two workflows may both have a "build": GitHub is
/// asked which workflow each came from only then, and unanswered they count as one.
pub(super) async fn latest_check_runs(gh: &GitHub, base: &str, token: &str, runs: &[ApiCheckRun]) -> Vec<ApiCheckRun> {
    let mut workflows: HashMap<u64, u64> = HashMap::new();
    let repeated = |run: &&ApiCheckRun| run.is_actions() && runs.iter().any(|other| other.name == run.name && other.suite() != run.suite());
    if let Some(sha) = runs.iter().find(repeated).and_then(|run| run.head_sha.as_deref()) {
        let path = format!("{base}/actions/runs?head_sha={}", js::encode_uri_component(sha));
        if let Ok((found, _)) = gh.get_counted::<ApiSuiteWorkflow>(path, "workflow_runs", token, 1).await {
            workflows.extend(found.iter().map(|run| (run.check_suite_id, run.workflow_id)));
        }
    }
    let workflow = |run: &ApiCheckRun| workflows.get(&run.suite());
    let mut newest: Vec<ApiCheckRun> = Vec::new();
    for run in runs {
        match newest.iter_mut().find(|kept| kept.name == run.name && workflow(kept) == workflow(run)) {
            None => newest.push(run.clone()),
            Some(kept) => {
                let newer = match (&kept.started_at, &run.started_at) {
                    (None, _) => false,
                    (Some(_), None) => true,
                    (Some(kept_at), Some(at)) => at > kept_at,
                };
                if newer {
                    *kept = run.clone();
                }
            }
        }
    }
    newest
}

/// What a branch demands before changes land on it (rulesets + classic protection).
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BranchRules {
    /// Changes may only arrive through a pull request.
    pub requires_pull_request: bool,
    /// Null when neither rulesets nor protection could be read.
    pub required_checks: Option<Vec<String>>,
    pub required_approvals: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiContext {
    context: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiRuleParameters {
    required_status_checks: Option<Vec<ApiContext>>,
    required_approving_review_count: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiRule {
    #[serde(rename = "type")]
    kind: String,
    parameters: Option<ApiRuleParameters>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiReviewRule {
    required_approving_review_count: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiBranchProtection {
    required_pull_request_reviews: Option<ApiReviewRule>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiClassicChecks {
    contexts: Option<Vec<String>>,
    checks: Option<Vec<ApiContext>>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiProtectionSummary {
    required_status_checks: Option<ApiClassicChecks>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiBranch {
    protection: Option<ApiProtectionSummary>,
}

/// What the branch demands of changes headed into it. Requirements may come
/// from rulesets, classic protection, or both; any of the reads may be
/// refused (the protection endpoint is admin-only), so this never fails and
/// leaves null for what no read could establish.
async fn read_branch_rules(gh: &GitHub, token: &str, owner: &str, repo: &str, branch_name: &str, timeout: Option<Duration>) -> BranchRules {
    let base = repository_path(owner, repo);
    let branch = branch_name.split('/').map(js::encode_uri_component).collect::<Vec<_>>().join("/");
    let (rules, branch_info, protection) = futures_util::join!(
        gh.get_within::<Vec<ApiRule>>(format!("{base}/rules/branches/{branch}"), token, timeout),
        gh.get_within::<ApiBranch>(format!("{base}/branches/{branch}"), token, timeout),
        // Admin-only: the one place classic protection states its review rule.
        gh.get_within::<ApiBranchProtection>(format!("{base}/branches/{branch}/protection"), token, timeout),
    );

    let mut requires_pull_request = false;
    let mut required_checks: Option<Vec<String>> = None;
    let mut required_approvals: Option<u64> = None;
    if let Ok(rules) = rules {
        let checks = required_checks.get_or_insert_with(Vec::new);
        for rule in rules {
            let parameters = rule.parameters.unwrap_or_default();
            if rule.kind == "required_status_checks" {
                checks.extend(parameters.required_status_checks.unwrap_or_default().into_iter().map(|c| c.context));
            } else if rule.kind == "pull_request" {
                requires_pull_request = true;
                let count = parameters.required_approving_review_count.unwrap_or(0);
                required_approvals = Some(required_approvals.unwrap_or(0).max(count));
            }
        }
    }
    if let Ok(info) = branch_info {
        let classic = info.protection.and_then(|p| p.required_status_checks).unwrap_or_default();
        let checks = required_checks.get_or_insert_with(Vec::new);
        checks.extend(classic.contexts.unwrap_or_default());
        checks.extend(classic.checks.unwrap_or_default().into_iter().map(|c| c.context));
    }
    if let Ok(ApiBranchProtection { required_pull_request_reviews: Some(reviews) }) = protection {
        requires_pull_request = true;
        let count = reviews.required_approving_review_count.unwrap_or(0);
        required_approvals = Some(required_approvals.unwrap_or(0).max(count));
    }

    let required_checks = required_checks.map(|checks| {
        let mut unique: Vec<String> = Vec::new();
        for check in checks {
            if !unique.contains(&check) {
                unique.push(check);
            }
        }
        unique
    });
    BranchRules { requires_pull_request, required_checks, required_approvals }
}

/// Asked on every commit, in front of the user: a slow or absent network must
/// cost a few seconds, not the 30 s default, before the commit goes ahead.
const BRANCH_RULES_TIMEOUT: Duration = Duration::from_millis(5_000);

pub async fn get_branch_rules(gh: &GitHub, owner: &str, repo: &str, branch: &str) -> AppResult<BranchRules> {
    let token = gh.require_token().await?;
    Ok(read_branch_rules(gh, &token, owner, repo, branch, Some(BRANCH_RULES_TIMEOUT)).await)
}

/// A check run or a commit status on the PR's head commit, in one shape.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PullRequestCheck {
    pub name: String,
    /// 'queued' | 'in_progress' | 'completed' (commit statuses: 'pending' maps to 'in_progress').
    pub status: String,
    /// 'success' | 'failure' | 'neutral' | 'skipped' | 'cancelled' | 'timed_out' | 'error' | …; null while running.
    pub conclusion: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PullRequestReviewSummary {
    pub author_login: String,
    /// 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
    pub state: String,
}

/// What decides whether a PR can be merged right now.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PullRequestStatus {
    pub pr: PullRequest,
    pub checks: Vec<PullRequestCheck>,
    /// Set when the checks or statuses could not be read.
    #[cfg_attr(test, ts(as = "Option<String>"))]
    pub checks_error: Option<Value>,
    /// Latest review per reviewer.
    pub reviews: Vec<PullRequestReviewSummary>,
    /// Set when the reviews could not be read: an empty list then means "unknown".
    #[cfg_attr(test, ts(as = "Option<String>"))]
    pub reviews_error: Option<Value>,
    /// GitHub's own verdict on reviews; null when it could not be read.
    #[cfg_attr(test, ts(type = "'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NOT_REQUIRED' | null"))]
    pub review_decision: Option<String>,
    /// From branch protection and rulesets on the base branch; null when unreadable.
    pub required_checks: Option<Vec<String>>,
    pub required_approvals: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiCheckRuns {
    total_count: u64,
    check_runs: Vec<ApiCheckRun>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiReview {
    user: Option<ApiLogin>,
    state: String,
}

/// Everything that decides whether the merge button is green: mergeable_state,
/// the head commit's check runs and commit statuses, the reviews, and what
/// the base branch requires. Each side read may fail on its own: a
/// fine-grained token without "Checks" access must still get the reviews.
pub async fn get_pull_request_status(gh: &GitHub, owner: &str, repo: &str, number: u64) -> AppResult<PullRequestStatus> {
    let pr = get_pull_request(gh, owner, repo, number).await?;
    let token = gh.require_token().await?;
    let base = repository_path(owner, repo);
    let decision_query = "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewDecision } } }";
    let (rules, runs, statuses, reviews, decision) = futures_util::join!(
        read_branch_rules(gh, &token, owner, repo, &pr.base_ref, None),
        gh.get::<ApiCheckRuns>(format!("{base}/commits/{}/check-runs?per_page=100", pr.head_sha), &token),
        read_combined_status(gh, &base, &pr.head_sha, &token),
        gh.get_all::<ApiReview>(format!("{base}/pulls/{number}/reviews?per_page=100"), &token, 50),
        gh.graphql(&token, decision_query, json!({ "owner": owner, "repo": repo, "number": number }), false),
    );

    let mut checks = Vec::new();
    let mut check_errors = Vec::new();
    match runs {
        Ok(runs) => {
            checks.extend(latest_check_runs(gh, &base, &token, &runs.check_runs).await.into_iter().map(|r| PullRequestCheck { name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url }));
            if runs.total_count > runs.check_runs.len() as u64 {
                check_errors.push(serde_json::to_value(msg!("github.checkRunsTruncated", runs.check_runs.len(), runs.total_count))?);
            }
        }
        Err(err) => check_errors.push(err.error.to_value()),
    }
    // The combined status already holds only the latest state per context.
    match statuses {
        Ok(statuses) => {
            if statuses.total_count > statuses.statuses.len() as u64 {
                check_errors.push(serde_json::to_value(msg!("github.statusesTruncated", statuses.statuses.len(), statuses.total_count))?);
            }
            for status in statuses.statuses {
                let pending = status.state == "pending";
                checks.push(PullRequestCheck {
                    name: status.context,
                    status: if pending { "in_progress" } else { "completed" }.into(),
                    conclusion: if pending { None } else { Some(status.state) },
                    url: status.target_url,
                });
            }
        }
        Err(err) => check_errors.push(err.error.to_value()),
    }

    // Reviews come oldest first. A plain comment does not withdraw an earlier
    // approval or change request, so it only counts when it is all there is.
    let mut latest: Vec<PullRequestReviewSummary> = Vec::new();
    let reviews_error = match reviews {
        Ok(reviews) => {
            for review in reviews {
                let Some(user) = review.user.filter(|_| review.state != "PENDING") else { continue };
                match latest.iter_mut().find(|r| r.author_login == user.login) {
                    Some(previous) if review.state == "COMMENTED" && previous.state != "COMMENTED" => {}
                    Some(previous) => previous.state = review.state,
                    None => latest.push(PullRequestReviewSummary { author_login: user.login, state: review.state }),
                }
            }
            None
        }
        Err(err) => Some(err.error.to_value()),
    };

    let review_decision = decision.ok().and_then(|data| {
        let pull_request = data.get("repository").filter(|r| !r.is_null())?.get("pullRequest").filter(|p| js::truthy(Some(p)))?;
        Some(pull_request.get("reviewDecision").and_then(Value::as_str).unwrap_or("NOT_REQUIRED").to_string())
    });

    Ok(PullRequestStatus {
        pr,
        checks,
        checks_error: (!check_errors.is_empty()).then(|| join_messages(check_errors)),
        reviews: latest,
        reviews_error,
        review_decision,
        required_checks: rules.required_checks,
        required_approvals: rules.required_approvals,
    })
}

/// `input` goes to GitHub as the UI wrote it (title, body, head, base, draft).
pub async fn create_pull_request(gh: &GitHub, owner: &str, repo: &str, input: &Value) -> AppResult<PullRequest> {
    let token = gh.require_token().await?;
    let pr = gh.call(Method::POST, format!("{}/pulls", repository_path(owner, repo)), &token, Some(input)).await?;
    Ok(to_pull_request(parse(pr)?))
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PullRequestFile {
    pub filename: String,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub patch: Option<String>,
}

pub async fn list_pull_request_files(gh: &GitHub, owner: &str, repo: &str, number: u64) -> AppResult<Vec<PullRequestFile>> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiFile {
        filename: String,
        status: String,
        additions: u64,
        deletions: u64,
        patch: Option<String>,
    }
    let token = gh.require_token().await?;
    let files: Vec<ApiFile> = gh.get_all(format!("{}/pulls/{number}/files?per_page=100", repository_path(owner, repo)), &token, 50).await?;
    Ok(files
        .into_iter()
        .map(|f| PullRequestFile { filename: f.filename, status: f.status, additions: f.additions, deletions: f.deletions, patch: f.patch })
        .collect())
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiCreatedComment {
    id: u64,
    user: ApiLogin,
    body: String,
    created_at: String,
}

pub async fn list_pull_request_comments(gh: &GitHub, owner: &str, repo: &str, number: u64) -> AppResult<Vec<PullRequestComment>> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiReviewComment {
        id: u64,
        /// Null when the author's account was deleted.
        user: Option<ApiLogin>,
        body: String,
        created_at: String,
        path: String,
        line: Option<u64>,
    }
    let token = gh.require_token().await?;
    let review_path = format!("{}/pulls/{number}/comments?per_page=100", repository_path(owner, repo));
    let (conversation, review_comments) = futures_util::try_join!(
        read_issue_comments(gh, owner, repo, number, &token),
        gh.get_all::<ApiReviewComment>(&review_path, &token, 50)
    )?;
    let inline = review_comments.into_iter().map(|c| PullRequestComment {
        id: c.id,
        author_login: c.user.map(|user| user.login).unwrap_or_default(),
        body: match c.line {
            Some(line) => format!("`{}:{line}`\n\n{}", c.path, c.body),
            None => format!("`{}`\n\n{}", c.path, c.body),
        },
        created_at: c.created_at,
    });
    let mut all: Vec<PullRequestComment> = conversation.into_iter().chain(inline).collect();
    all.sort_by(|a, b| js::locale_compare(&a.created_at, &b.created_at));
    Ok(all)
}

/// Posts on the conversation of a pull request or an issue: GitHub has one
/// endpoint for both. The created comment is returned so the UI can show it
/// at once: the list endpoint often lags behind the write.
pub async fn add_pull_request_comment(gh: &GitHub, owner: &str, repo: &str, number: u64, body: &str) -> AppResult<PullRequestComment> {
    let token = gh.require_token().await?;
    let path = format!("{}/issues/{number}/comments", repository_path(owner, repo));
    let created: ApiCreatedComment = parse(gh.call(Method::POST, &path, &token, Some(&json!({ "body": body }))).await?)?;
    Ok(PullRequestComment { id: created.id, author_login: created.user.login, body: created.body, created_at: created.created_at })
}

/// GitHub refuses the merge (409) if the PR head is no longer `sha`.
#[allow(clippy::too_many_arguments)]
pub async fn merge_pull_request(gh: &GitHub, owner: &str, repo: &str, number: u64, method: &str, title: Option<String>, message: Option<String>, sha: Option<String>) -> AppResult<()> {
    let token = gh.require_token().await?;
    let mut body = Map::new();
    body.insert("merge_method".into(), method.into());
    for (key, value) in [("commit_title", title), ("commit_message", message), ("sha", sha)] {
        if let Some(value) = value {
            body.insert(key.into(), value.into());
        }
    }
    gh.call(Method::PUT, format!("{}/pulls/{number}/merge", repository_path(owner, repo)), &token, Some(&Value::Object(body))).await?;
    Ok(())
}

pub async fn set_pull_request_state(gh: &GitHub, owner: &str, repo: &str, number: u64, state: &str) -> AppResult<()> {
    let token = gh.require_token().await?;
    gh.call(Method::PATCH, format!("{}/pulls/{number}", repository_path(owner, repo)), &token, Some(&json!({ "state": state }))).await?;
    Ok(())
}

/// A single inline comment. The review endpoint would need a top-level body
/// too (GitHub requires it for the COMMENT event), which would publish the
/// same text twice: on the line and in the conversation timeline.
#[allow(clippy::too_many_arguments)]
pub async fn add_pull_request_review_comment(gh: &GitHub, owner: &str, repo: &str, number: u64, body: &str, commit_id: &str, path: &str, line: u64) -> AppResult<PullRequestComment> {
    let token = gh.require_token().await?;
    let url = format!("{}/pulls/{number}/comments", repository_path(owner, repo));
    let sent = json!({ "body": body, "commit_id": commit_id, "path": path, "line": line, "side": "RIGHT" });
    let created: ApiCreatedComment = parse(gh.call(Method::POST, &url, &token, Some(&sent)).await?)?;
    // The shape list_pull_request_comments gives inline comments.
    Ok(PullRequestComment { id: created.id, author_login: created.user.login, body: format!("`{path}:{line}`\n\n{}", created.body), created_at: created.created_at })
}

#[derive(Debug, Deserialize)]
pub struct ReviewCommentInput {
    pub path: String,
    pub body: String,
    pub line: u64,
}

#[allow(clippy::too_many_arguments)]
pub async fn submit_pull_request_review(gh: &GitHub, owner: &str, repo: &str, number: u64, event: &str, body: &str, commit_id: &str, comments: &[ReviewCommentInput]) -> AppResult<()> {
    let token = gh.require_token().await?;
    let comments: Vec<Value> = comments.iter().map(|c| json!({ "path": c.path, "body": c.body, "line": c.line, "side": "RIGHT" })).collect();
    let sent = json!({ "commit_id": commit_id, "event": event, "body": body, "comments": comments });
    gh.call(Method::POST, format!("{}/pulls/{number}/reviews", repository_path(owner, repo)), &token, Some(&sent)).await?;
    Ok(())
}

