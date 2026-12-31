//! CI: what failed on a commit and why, and the Actions tab (runs, jobs,
//! logs, workflows, manual runs, the versions an action has).

use std::sync::LazyLock;
use std::time::Duration;

use base64::Engine;
use regex::Regex;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::ci_log::{ci_log_excerpt, ci_log_text, is_exit_code_notice, DEFAULT_MAX_CHARS, MAX_LOG_CHARS};
use super::client::{repository_path, ApiError, ApiResult, GitHub};
use crate::js;
use super::pulls::{latest_check_runs, read_combined_status, ApiCheckRun, ApiCombinedStatus};
use super::repos::ApiLogin;
use super::workflow_file::{parse_workflow_dispatch, WorkflowDispatchForm};
use crate::error::AppResult;
use crate::http::{self, Options, Request};
use crate::msg;

/// A cancelled check also leaves the commit red, and saying nothing failed would hide it.
const FAILED_CONCLUSIONS: [&str; 4] = ["failure", "timed_out", "startup_failure", "cancelled"];
/// The log's end is where the error is; of a bigger log only this much of the end is downloaded into memory.
const LOG_TAIL_BYTES: usize = 2_000_000;
/// Pages of check runs read for one commit: past that, the report says it saw only part.
const MAX_CHECK_RUN_PAGES: u64 = 5;
/// Logs are read for the first few failures only: each one is a download.
const MAX_FAILURE_DETAILS: usize = 3;
/// A log of hundreds of MB takes longer than an API call's 30 s to come down, even keeping only its end.
const LOG_TIMEOUT: Duration = Duration::from_millis(180_000);
const MAX_ANNOTATIONS: usize = 20;

fn is_failed(conclusion: Option<&str>) -> bool {
    conclusion.is_some_and(|c| FAILED_CONCLUSIONS.contains(&c))
}

/// An Actions job's whole log. GitHub answers with a redirect to a
/// short-lived storage link, which is followed without the token: that
/// belongs to the API only.
async fn read_job_log(gh: &GitHub, owner: &str, repo: &str, job_id: u64, token: &str) -> ApiResult<String> {
    let url = format!("{}{}/actions/jobs/{job_id}/logs", gh.rest_base()?, repository_path(owner, repo));
    let request = Request::get(url).header("Authorization", format!("Bearer {token}")).header("Accept", "application/vnd.github+json");
    let mut response = http::fetch(request, Options::default()).await?;
    // Only the end is kept as it downloads: that is where the error is, and a log can be hundreds of MB.
    if let Some(location) = response.header("location").filter(|_| (300..400).contains(&response.status.as_u16())).map(str::to_string) {
        response = http::fetch(Request::get(location), Options { keep_last_bytes: Some(LOG_TAIL_BYTES), timeout: Some(LOG_TIMEOUT), ..Default::default() }).await?;
    }
    let status = response.status.as_u16();
    if !response.ok() {
        let message = if status == 404 || status == 410 { msg!("github.ciLogGone") } else { msg!("github.requestRejected", status) };
        return Err(ApiError::new(status, message));
    }
    Ok(response.text())
}

/// One failed check on a commit, with what GitHub can say about why.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CheckFailure {
    pub name: String,
    pub url: Option<String>,
    /// The run's own title and summary, or a commit status's description.
    pub summary: Option<String>,
    /// Names of the job's steps that failed (GitHub Actions only).
    pub failed_steps: Vec<String>,
    /// Errors the run pinned to files ("path:line message").
    pub annotations: Vec<String>,
    /// Up to how many more annotations there are than those listed.
    pub annotations_left_out: u64,
    /// The part of the job's log around the error (GitHub Actions only).
    pub log_excerpt: Option<String>,
    /// Why the log could not be read, when it was looked for.
    #[cfg_attr(test, ts(as = "Option<String>"))]
    pub log_error: Option<Value>,
    /// Steps, annotations and log were not fetched: only the first few failures get them.
    pub details_skipped: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiAnnotation {
    path: String,
    start_line: Option<u64>,
    // GitHub documents both as nullable.
    annotation_level: Option<String>,
    message: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiStepConclusion {
    name: String,
    conclusion: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiJobSteps {
    steps: Option<Vec<ApiStepConclusion>>,
}

async fn describe_failed_run(gh: &GitHub, owner: &str, repo: &str, run: &ApiCheckRun, token: &str, with_details: bool) -> CheckFailure {
    let output = run.output.as_ref();
    let parts: Vec<&str> = [output.and_then(|o| o.title.as_deref()), output.and_then(|o| o.summary.as_deref())].into_iter().flatten().filter(|p| !p.is_empty()).collect();
    let mut failure = CheckFailure {
        name: run.name.clone(),
        url: run.html_url.clone(),
        summary: (!parts.is_empty()).then(|| parts.join(" — ")),
        failed_steps: Vec::new(),
        annotations: Vec::new(),
        annotations_left_out: 0,
        log_excerpt: None,
        log_error: None,
        details_skipped: !with_details,
    };
    if !with_details {
        return failure;
    }
    let base = repository_path(owner, repo);
    let count = output.and_then(|o| o.annotations_count).unwrap_or(0);
    // Each part may fail on its own: a token without Actions access still gets the annotations.
    let read_annotations = async {
        if count == 0 {
            return Ok::<_, ApiError>(Vec::new());
        }
        // The first pages only: the count says how many were left unread.
        Ok(gh.get_pages::<ApiAnnotation>(format!("{base}/check-runs/{}/annotations?per_page=100", run.id), token, 3).await?.0)
    };
    // An Actions check run has the same id as its job.
    let read_job = async {
        if !run.is_actions() {
            return Ok(None);
        }
        gh.get::<ApiJobSteps>(format!("{base}/actions/jobs/{}", run.id), token).await.map(Some)
    };
    let read_log = async {
        if !run.is_actions() {
            return Ok(None);
        }
        read_job_log(gh, owner, repo, run.id, token).await.map(Some)
    };
    let (annotations, job, log) = futures_util::join!(read_annotations, read_job, read_log);
    if let Ok(annotations) = annotations {
        let read = annotations.len() as u64;
        let failing: Vec<ApiAnnotation> = annotations
            .into_iter()
            .filter(|a| a.annotation_level.as_deref() == Some("failure") && !a.message.as_deref().is_some_and(is_exit_code_notice))
            .collect();
        let total_failing = failing.len() as u64;
        failure.annotations = failing
            .into_iter()
            .take(MAX_ANNOTATIONS)
            .map(|a| {
                let line = a.start_line.filter(|&l| l != 0).map(|l| format!(":{l}")).unwrap_or_default();
                format!("{}{line} {}", a.path, a.message.unwrap_or_default())
            })
            .collect();
        // Failures past those shown, and any annotation not read at all (whose level is unknown).
        let unread = count.saturating_sub(read);
        failure.annotations_left_out = total_failing - failure.annotations.len() as u64 + unread;
    }
    if let Ok(Some(job)) = job {
        // A step cut off by a timeout or a cancellation ends that way, not as "failure".
        failure.failed_steps = job.steps.unwrap_or_default().into_iter().filter(|s| is_failed(s.conclusion.as_deref())).map(|s| s.name).collect();
    }
    match log {
        Ok(log) => failure.log_excerpt = log.filter(|l| !l.is_empty()).map(|l| ci_log_excerpt(&l, DEFAULT_MAX_CHARS)),
        Err(err) => failure.log_error = Some(err.error.to_value()),
    }
    failure
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CiFailureReport {
    /// The commit the checks ran on.
    pub sha: String,
    /// Checks still queued or running.
    pub pending: Vec<String>,
    pub failures: Vec<CheckFailure>,
    /// Checks on the commit beyond the pages read: a report with none failed is then not the whole story.
    pub unread: u64,
    /// Why the check runs could not be read; the commit statuses are still reported.
    #[cfg_attr(test, ts(as = "Option<String>"))]
    pub checks_error: Option<Value>,
    /// Why the commit statuses could not be read; the check runs are still reported.
    #[cfg_attr(test, ts(as = "Option<String>"))]
    pub statuses_error: Option<Value>,
}

/// What failed on a commit (a SHA or a branch name) and why: the failed check
/// runs with their annotations and, for GitHub Actions, the failed steps and
/// the part of the log around the error; and the failed commit statuses of
/// other CI.
pub async fn get_ci_failures(gh: &GitHub, owner: &str, repo: &str, reference: &str) -> AppResult<CiFailureReport> {
    let token = gh.require_token().await?;
    let base = repository_path(owner, repo);
    let path = js::encode_uri_component(reference);
    // Each list may fail on its own (a token without Checks access still reads statuses): the report says which.
    let (checks_read, statuses_read) = futures_util::join!(
        gh.get_counted::<ApiCheckRun>(format!("{base}/commits/{path}/check-runs?filter=latest"), "check_runs", &token, MAX_CHECK_RUN_PAGES),
        read_combined_status(gh, &base, &path, &token),
    );
    let (checks, checks_error) = match checks_read {
        Ok(checks) => (checks, None),
        Err(err) if statuses_read.is_err() => return Err(err.into()),
        Err(err) => ((Vec::new(), 0), Some(err.error.to_value())),
    };
    let (statuses, statuses_error) = match statuses_read {
        Ok(statuses) => (statuses, None),
        Err(err) => (ApiCombinedStatus::default(), Some(err.error.to_value())),
    };
    let (items, total) = checks;
    let latest = latest_check_runs(gh, &base, &token, &items).await;
    let failed_runs: Vec<&ApiCheckRun> = latest.iter().filter(|r| r.status == "completed" && is_failed(r.conclusion.as_deref())).collect();
    let mut failures =
        futures_util::future::join_all(failed_runs.iter().enumerate().map(|(i, run)| describe_failed_run(gh, owner, repo, run, &token, i < MAX_FAILURE_DETAILS))).await;
    for status in statuses.statuses.iter().filter(|s| s.state == "failure" || s.state == "error") {
        failures.push(CheckFailure {
            name: status.context.clone(),
            url: status.target_url.clone(),
            summary: status.description.clone(),
            failed_steps: Vec::new(),
            annotations: Vec::new(),
            annotations_left_out: 0,
            log_excerpt: None,
            log_error: None,
            details_skipped: false,
        });
    }
    let sha = Some(statuses.sha.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| latest.first().and_then(|r| r.head_sha.clone()).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| reference.to_string());
    let pending = latest
        .iter()
        .filter(|r| r.status != "completed")
        .map(|r| r.name.clone())
        .chain(statuses.statuses.iter().filter(|s| s.state == "pending").map(|s| s.context.clone()))
        .collect();
    let unread = total.saturating_sub(items.len() as u64) + statuses.total_count.saturating_sub(statuses.statuses.len() as u64);
    Ok(CiFailureReport { sha, pending, failures, unread, checks_error, statuses_error })
}

// --- Actions ---

#[derive(Deserialize, Default)]
#[serde(default)]
struct ApiWorkflowRun {
    id: u64,
    name: Option<String>,
    display_title: Option<String>,
    run_number: u64,
    run_attempt: Option<u64>,
    event: String,
    status: Option<String>,
    conclusion: Option<String>,
    head_branch: Option<String>,
    head_sha: String,
    actor: Option<ApiLogin>,
    created_at: String,
    run_started_at: Option<String>,
    updated_at: String,
    html_url: String,
}

/// One run of a GitHub Actions workflow.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorkflowRun {
    pub id: u64,
    /// The workflow's name ("CI").
    pub workflow: String,
    /// What the run is about: the commit message's first line, or the pull request's title.
    pub title: String,
    pub number: u64,
    pub attempt: u64,
    /// What started it: push, pull_request, schedule, workflow_dispatch…
    pub event: String,
    /// 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending'.
    pub status: String,
    /// 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | …; null until it finishes.
    pub conclusion: Option<String>,
    pub branch: Option<String>,
    pub sha: String,
    pub actor: Option<String>,
    pub created_at: String,
    /// When this attempt started: later than createdAt after a re-run.
    pub started_at: String,
    pub updated_at: String,
    pub url: String,
}

fn to_workflow_run(run: ApiWorkflowRun) -> WorkflowRun {
    WorkflowRun {
        id: run.id,
        workflow: run.name.unwrap_or_default(),
        title: run.display_title.unwrap_or_default(),
        number: run.run_number,
        attempt: run.run_attempt.unwrap_or(1),
        event: run.event,
        status: run.status.unwrap_or_else(|| "queued".into()),
        conclusion: run.conclusion,
        branch: run.head_branch,
        sha: run.head_sha,
        actor: run.actor.map(|a| a.login),
        started_at: run.run_started_at.unwrap_or_else(|| run.created_at.clone()),
        created_at: run.created_at,
        updated_at: run.updated_at,
        url: run.html_url,
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorkflowRunPage {
    /// Runs matching the filter, across every page.
    pub total: u64,
    pub runs: Vec<WorkflowRun>,
}

pub const WORKFLOW_RUNS_PER_PAGE: u64 = 20;
/// Every status of a run that has not finished; "requested" only lasts an instant before "queued".
const ACTIVE_STATUSES: [&str; 4] = ["in_progress", "queued", "waiting", "pending"];
/// The conclusions the tab shows as failed: "failure" alone leaves out the other two.
const FAILED_STATUSES: [&str; 3] = ["failure", "timed_out", "startup_failure"];

/// The repository's workflow runs, newest first, a page at a time; `branch` narrows them to one branch.
pub async fn list_workflow_runs(gh: &GitHub, owner: &str, repo: &str, filter: &str, branch: Option<&str>, page: u64) -> AppResult<WorkflowRunPage> {
    let token = gh.require_token().await?;
    let branch = branch.filter(|b| !b.is_empty());
    // Without a page: get_counted adds its own.
    let query = |status: Option<&str>, paging: Option<(u64, u64)>| {
        let paging = paging.map(|(per_page, page)| (per_page.to_string(), page.to_string()));
        let mut pairs: Vec<(&str, &str)> = Vec::new();
        pairs.extend(status.map(|s| ("status", s)));
        pairs.extend(branch.map(|b| ("branch", b)));
        if let Some((per_page, page)) = &paging {
            pairs.extend([("per_page", per_page.as_str()), ("page", page.as_str())]);
        }
        format!("{}/actions/runs?{}", repository_path(owner, repo), js::search_params(pairs))
    };
    if filter == "all" {
        #[derive(Deserialize, Default)]
        #[serde(default)]
        struct Found {
            total_count: u64,
            workflow_runs: Vec<ApiWorkflowRun>,
        }
        let found: Found = gh.get(&query(None, Some((WORKFLOW_RUNS_PER_PAGE, page))), &token).await?;
        return Ok(WorkflowRunPage { total: found.total_count, runs: found.workflow_runs.into_iter().map(to_workflow_run).collect() });
    }
    // GitHub filters one status at a time, and "still going" (or "failed") is
    // several. Each list comes newest first, so the newest `needed` of all of
    // them are among the newest `needed` of each: those are read and the page
    // is cut here, so pages neither repeat nor skip a run.
    let needed = page * WORKFLOW_RUNS_PER_PAGE;
    let statuses: &[&str] = if filter == "active" { &ACTIVE_STATUSES } else { &FAILED_STATUSES };
    let lists = futures_util::future::try_join_all(
        statuses.iter().map(|status| gh.get_counted::<ApiWorkflowRun>(query(Some(status), None), "workflow_runs", &token, needed.div_ceil(100))),
    )
    .await?;
    let total = lists.iter().map(|(_, total)| total).sum();
    // A run that changed status between two of the reads can be in both: the last read wins, in the first's place.
    let mut by_id: Vec<ApiWorkflowRun> = Vec::new();
    for run in lists.into_iter().flat_map(|(items, _)| items) {
        match by_id.iter_mut().find(|kept| kept.id == run.id) {
            Some(kept) => *kept = run,
            None => by_id.push(run),
        }
    }
    let mut runs: Vec<WorkflowRun> = by_id.into_iter().map(to_workflow_run).collect();
    runs.sort_by(|a, b| js::locale_compare(&b.created_at, &a.created_at));
    let start = ((page.saturating_sub(1)) * WORKFLOW_RUNS_PER_PAGE) as usize;
    Ok(WorkflowRunPage { total, runs: runs.into_iter().skip(start).take(WORKFLOW_RUNS_PER_PAGE as usize).collect() })
}

/// One run as it is now: the selected one, once it is no longer on the page listed.
pub async fn get_workflow_run(gh: &GitHub, owner: &str, repo: &str, run_id: u64) -> AppResult<WorkflowRun> {
    let token = gh.require_token().await?;
    Ok(to_workflow_run(gh.get(format!("{}/actions/runs/{run_id}", repository_path(owner, repo)), &token).await?))
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorkflowStep {
    pub number: u64,
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
}

/// One job of a run, with its steps.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorkflowJob {
    pub id: u64,
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub url: Option<String>,
    pub steps: Vec<WorkflowStep>,
}

/// The jobs of a run's latest attempt, with their steps.
pub async fn list_workflow_jobs(gh: &GitHub, owner: &str, repo: &str, run_id: u64) -> AppResult<Vec<WorkflowJob>> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiStep {
        number: u64,
        name: String,
        status: String,
        conclusion: Option<String>,
        started_at: Option<String>,
        completed_at: Option<String>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiJob {
        id: u64,
        name: String,
        status: String,
        conclusion: Option<String>,
        started_at: Option<String>,
        completed_at: Option<String>,
        html_url: Option<String>,
        steps: Option<Vec<ApiStep>>,
    }
    let token = gh.require_token().await?;
    // A matrix can have hundreds of jobs; GitHub allows up to 256 in one run.
    let path = format!("{}/actions/runs/{run_id}/jobs?filter=latest", repository_path(owner, repo));
    let jobs = gh.get_counted_all::<ApiJob>(&path, "jobs", &token, 3).await?;
    Ok(jobs
        .into_iter()
        .map(|job| WorkflowJob {
            id: job.id,
            name: job.name,
            status: job.status,
            conclusion: job.conclusion,
            started_at: job.started_at,
            completed_at: job.completed_at,
            url: job.html_url,
            steps: job
                .steps
                .unwrap_or_default()
                .into_iter()
                .map(|s| WorkflowStep { number: s.number, name: s.name, status: s.status, conclusion: s.conclusion, started_at: s.started_at, completed_at: s.completed_at })
                .collect(),
        })
        .collect())
}

/// A job's log, cleaned for reading.
pub async fn get_job_log(gh: &GitHub, owner: &str, repo: &str, job_id: u64) -> AppResult<String> {
    let token = gh.require_token().await?;
    Ok(ci_log_text(&read_job_log(gh, owner, repo, job_id, &token).await?, MAX_LOG_CHARS))
}

/// Runs the workflow again: every job, or only those that failed.
pub async fn rerun_workflow_run(gh: &GitHub, owner: &str, repo: &str, run_id: u64, only_failed: bool) -> AppResult<()> {
    let token = gh.require_token().await?;
    let action = if only_failed { "rerun-failed-jobs" } else { "rerun" };
    gh.call(Method::POST, format!("{}/actions/runs/{run_id}/{action}", repository_path(owner, repo)), &token, None).await?;
    Ok(())
}

pub async fn cancel_workflow_run(gh: &GitHub, owner: &str, repo: &str, run_id: u64) -> AppResult<()> {
    let token = gh.require_token().await?;
    gh.call(Method::POST, format!("{}/actions/runs/{run_id}/cancel", repository_path(owner, repo)), &token, None).await?;
    Ok(())
}

/// A workflow file the repository has on GitHub.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct Workflow {
    pub id: u64,
    pub name: String,
    /// `.github/workflows/build.yml`
    pub path: String,
    /// 'active' | 'disabled_manually' | 'disabled_inactivity' | …; only 'active' runs.
    pub state: String,
    pub url: String,
}

/// The repository's workflows on GitHub, by name.
pub async fn list_workflows(gh: &GitHub, owner: &str, repo: &str) -> AppResult<Vec<Workflow>> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiWorkflow {
        id: u64,
        name: String,
        path: String,
        state: String,
        html_url: String,
    }
    let token = gh.require_token().await?;
    let workflows = gh.get_counted_all::<ApiWorkflow>(format!("{}/actions/workflows", repository_path(owner, repo)), "workflows", &token, 5).await?;
    let mut workflows: Vec<Workflow> = workflows.into_iter().map(|w| Workflow { id: w.id, name: w.name, path: w.path, state: w.state, url: w.html_url }).collect();
    workflows.sort_by(|a, b| js::locale_compare(&a.name, &b.name));
    Ok(workflows)
}

/// The versions of a GitHub Action (the `uses:` of a workflow step), as GitHub has them now.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ActionVersions {
    /// owner/repo.
    pub action: String,
    /// Tag of the latest release, or null when it has none.
    pub latest: Option<String>,
    /// Major tags ("v7", "v6"…), newest first.
    pub majors: Vec<String>,
}

/// What versions an action has now: the model's own knowledge of them goes stale.
pub async fn get_action_versions(gh: &GitHub, action: &str) -> AppResult<ActionVersions> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Release {
        tag_name: Option<String>,
    }
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Tag {
        #[serde(rename = "ref")]
        name: String,
    }
    static MAJOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^v[0-9]+$").unwrap());
    let token = gh.require_token().await?;
    let mut parts = action.split('/');
    // A missing part reads as JavaScript's undefined.
    let owner = parts.next().unwrap_or("undefined").to_string();
    let repo = parts.next().unwrap_or("undefined").to_string();
    let base = repository_path(&owner, &repo);
    // 404 when the action publishes no releases: its tags still say what
    // exists. Any other failure is not "no releases", and is reported.
    let read_release = async {
        match gh.get::<Release>(format!("{base}/releases/latest"), &token).await {
            Ok(release) => Ok(Some(release)),
            Err(err) if err.is(404) => Ok(None),
            Err(err) => Err(err),
        }
    };
    // Every v… tag, past the first page too: an action with many releases has its newest majors further on.
    let read_tags = gh.get_all::<Tag>(format!("{base}/git/matching-refs/tags/v?per_page=100"), &token, 10);
    let (release, tags) = futures_util::try_join!(read_release, read_tags)?;
    let mut majors: Vec<String> = tags.into_iter().map(|t| t.name.replacen("refs/tags/", "", 1)).filter(|tag| MAJOR.is_match(tag)).collect();
    let major = |tag: &str| tag[1..].parse::<f64>().unwrap_or(f64::NAN);
    majors.sort_by(|a, b| major(b).partial_cmp(&major(a)).unwrap_or(std::cmp::Ordering::Equal));
    Ok(ActionVersions { action: format!("{owner}/{repo}"), latest: release.and_then(|r| r.tag_name), majors })
}

/// Whether the workflow, as it is on `reference`, can be run by hand, and what it asks for. GitHub runs that version of the file.
pub async fn get_workflow_dispatch(gh: &GitHub, owner: &str, repo: &str, path: &str, reference: &str) -> AppResult<WorkflowDispatchForm> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct ApiContent {
        content: Option<String>,
        encoding: Option<String>,
    }
    let token = gh.require_token().await?;
    let file_path = path.split('/').map(js::encode_uri_component).collect::<Vec<_>>().join("/");
    let url = format!("{}/contents/{file_path}?ref={}", repository_path(owner, repo), js::encode_uri_component(reference));
    let file: ApiContent = gh.get(&url, &token).await?;
    let content = file.content.filter(|c| !c.is_empty() && file.encoding.as_deref() == Some("base64"));
    let Some(content) = content else { return Ok(WorkflowDispatchForm { dispatchable: false, inputs: Vec::new() }) };
    // Like Node's Buffer.from(…, 'base64'): line breaks and other strays are skipped, padding optional.
    let clean: String = content.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '-' | '_')).collect();
    let clean = clean.replace('-', "+").replace('_', "/");
    let bytes = base64::engine::general_purpose::STANDARD_NO_PAD.decode(clean.trim_end_matches('=')).unwrap_or_default();
    Ok(parse_workflow_dispatch(&String::from_utf8_lossy(&bytes)))
}

/// Runs a workflow by hand on a branch, with the values for its fields.
pub async fn dispatch_workflow(gh: &GitHub, owner: &str, repo: &str, workflow_id: u64, reference: &str, inputs: &Map<String, Value>) -> AppResult<()> {
    let token = gh.require_token().await?;
    let body = json!({ "ref": reference, "inputs": inputs });
    gh.call(Method::POST, format!("{}/actions/workflows/{workflow_id}/dispatches", repository_path(owner, repo)), &token, Some(&body)).await?;
    Ok(())
}

pub async fn set_workflow_enabled(gh: &GitHub, owner: &str, repo: &str, workflow_id: u64, enabled: bool) -> AppResult<()> {
    let token = gh.require_token().await?;
    let action = if enabled { "enable" } else { "disable" };
    gh.call(Method::PUT, format!("{}/actions/workflows/{workflow_id}/{action}", repository_path(owner, repo)), &token, None).await?;
    Ok(())
}
