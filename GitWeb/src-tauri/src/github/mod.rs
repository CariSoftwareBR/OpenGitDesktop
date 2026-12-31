//! GitHub: sign-in (Device Flow or a typed token), repositories, forks, pull
//! requests, issues, CI and Actions, collaborators and the Messages tab.
//! The UI names a host and gets back mapped objects. No channel here returns
//! an access token; `github:loginWithPat` takes one and keeps it, and
//! `github:listUserReposWithToken` uses one without keeping it.

mod actions;
mod ci_log;
pub mod client;
mod device_flow;
pub mod inbox;
mod issues;
mod people;
mod publish;
mod pulls;
pub mod repos;
mod workflow_file;
#[cfg(test)]
mod tests;

use serde_json::{Map, Value};

use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::ipc::{json, Args};

use client::GitHub;

/// The branch the pull request of a `github:mergePullRequest` call lands on.
pub async fn pull_request_base(gh: &GitHub, args: &Args<'_>) -> AppResult<String> {
    Ok(pulls::get_pull_request(gh, &args.get::<String>(1)?, &args.get::<String>(2)?, args.get(3)?).await?.base_ref)
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    // The GitHub of the host in the first argument.
    let gh = || -> AppResult<GitHub> { Ok(GitHub::new(ctx, &args.get::<String>(0)?)) };
    let text = |index: usize| args.get::<String>(index);
    let number = |index: usize| args.get::<u64>(index);
    let value = match channel {
        "github:getOAuthAppInfo" => json(device_flow::get_oauth_app_info())?,
        "github:deviceFlowStart" => json(device_flow::start_device_flow(&text(0)?, device_flow::LOGIN_ORIGIN).await?)?,
        "github:deviceFlowPoll" => json(device_flow::poll_device_flow(&text(0)?, device_flow::LOGIN_ORIGIN, |host| GitHub::new(ctx, host)).await)?,
        "github:deviceFlowCancel" => json(device_flow::cancel_device_flow(&text(0)?))?,

        "github:getSession" => json(repos::get_session(&gh()?).await?)?,
        "github:loginWithPat" => json(repos::save_token(&gh()?, &text(1)?).await?)?,
        "github:logout" => json(gh()?.delete_token().await?)?,
        "identity:githubSuggestion" => json(repos::get_identity_suggestion(&gh()?).await?)?,

        "github:listUserRepos" => json(repos::list_user_repos(&gh()?).await?)?,
        "github:listRepositoryOwners" => json(repos::list_repository_owners(&gh()?).await?)?,
        // The cwd comes first here: a repository is only ever published to github.com.
        "github:publishRepository" => {
            let gh = GitHub::new(ctx, publish::HOST);
            json(publish::publish_repository(ctx, &gh, std::path::Path::new(&text(0)?), &args.get(1)?).await?)?
        }
        "github:getForkSource" => json(repos::get_fork_source(&gh()?, &text(1)?, &text(2)?).await?)?,
        "github:forkRepository" => {
            let input: repos::ForkInput = args.get(3)?;
            json(repos::fork_repository(&gh()?, &text(1)?, &text(2)?, &input, Default::default()).await?)?
        }
        "github:listUserReposWithToken" => json(repos::list_user_repos_with_token(&gh()?, &text(1)?).await?)?,
        "github:searchRepositories" => json(repos::search_repositories(&gh()?, &text(1)?, &text(2)?, args.get(3)?).await?)?,

        "github:getRepositoryCollaborators" => json(people::get_repository_collaborators(&gh()?, &text(1)?, &text(2)?).await?)?,
        "github:getCommitAuthors" => json(people::get_commit_authors(&gh()?, &text(1)?, &text(2)?).await?)?,
        "github:searchUsers" => json(people::search_users(&gh()?, &text(1)?).await?)?,
        "github:getUser" => json(people::get_user(&gh()?, &text(1)?).await?)?,
        "github:addCollaborator" => {
            let role: Option<String> = args.get(4)?;
            json(people::add_collaborator(&gh()?, &text(1)?, &text(2)?, &text(3)?, role.as_deref()).await?)?
        }
        "github:removeCollaborator" => json(people::remove_collaborator(&gh()?, &text(1)?, &text(2)?, &text(3)?).await?)?,
        "github:cancelRepositoryInvitation" => json(people::cancel_repository_invitation(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,

        "github:getReceivedInvitations" => json(inbox::get_received_invitations(&gh()?).await?)?,
        "github:acceptInvitation" => json(inbox::answer_invitation(&gh()?, number(1)?, true).await?)?,
        "github:declineInvitation" => json(inbox::answer_invitation(&gh()?, number(1)?, false).await?)?,
        "github:getNotifications" => json(inbox::get_notifications(&gh()?).await?)?,
        "github:getNotificationMessage" => json(inbox::get_notification_message(&gh()?, &text(1)?).await?)?,
        "github:markNotificationRead" => json(inbox::mark_notification_read(&gh()?, &text(1)?).await?)?,
        "github:markAllNotificationsRead" => json(inbox::mark_all_notifications_read(&gh()?, &text(1)?).await?)?,
        "github:getRecentStars" => json(inbox::get_recent_stars(&gh()?).await?)?,

        "github:listPullRequests" => {
            let (state, head): (Option<String>, Option<String>) = (args.get(3)?, args.get(4)?);
            json(pulls::list_pull_requests(&gh()?, &text(1)?, &text(2)?, state.as_deref(), head.as_deref()).await?)?
        }
        "github:searchPullRequests" => {
            let (terms, author, state): (Vec<String>, Option<String>, Option<String>) = (args.get(3)?, args.get(4)?, args.get(5)?);
            json(pulls::search_pull_requests(&gh()?, &text(1)?, &text(2)?, &terms, author.as_deref(), state.as_deref()).await?)?
        }
        "github:pullRequestsForCommit" => json(pulls::pull_requests_for_commit(&gh()?, &text(1)?, &text(2)?, &text(3)?).await?)?,
        "github:getPullRequest" => json(pulls::get_pull_request(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:getBranchRules" => json(pulls::get_branch_rules(&gh()?, &text(1)?, &text(2)?, &text(3)?).await?)?,
        "github:getPullRequestStatus" => json(pulls::get_pull_request_status(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:createPullRequest" => json(pulls::create_pull_request(&gh()?, &text(1)?, &text(2)?, &args.get::<Value>(3)?).await?)?,
        "github:listPullRequestFiles" => json(pulls::list_pull_request_files(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:listPullRequestComments" => json(pulls::list_pull_request_comments(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:addPullRequestComment" => json(pulls::add_pull_request_comment(&gh()?, &text(1)?, &text(2)?, number(3)?, &text(4)?).await?)?,
        "github:mergePullRequest" => {
            let (title, message, sha) = (args.get(5)?, args.get(6)?, args.get(7)?);
            json(pulls::merge_pull_request(&gh()?, &text(1)?, &text(2)?, number(3)?, &text(4)?, title, message, sha).await?)?
        }
        "github:setPullRequestState" => json(pulls::set_pull_request_state(&gh()?, &text(1)?, &text(2)?, number(3)?, &text(4)?).await?)?,
        "github:addPullRequestReviewComment" => {
            let line = number(7)?;
            json(pulls::add_pull_request_review_comment(&gh()?, &text(1)?, &text(2)?, number(3)?, &text(4)?, &text(5)?, &text(6)?, line).await?)?
        }
        "github:submitPullRequestReview" => {
            let comments: Option<Vec<pulls::ReviewCommentInput>> = args.get(7)?;
            json(pulls::submit_pull_request_review(&gh()?, &text(1)?, &text(2)?, number(3)?, &text(4)?, &text(5)?, &text(6)?, &comments.unwrap_or_default()).await?)?
        }

        "github:listIssues" => {
            let filters: issues::IssueFilters = args.get(3)?;
            json(issues::list_issues(&gh()?, &text(1)?, &text(2)?, &filters).await?)?
        }
        "github:getIssue" => json(issues::get_issue(&gh()?, &text(1)?, &text(2)?, number(3)?, args.get(4)?).await?)?,
        "github:createIssue" => {
            let input: issues::CreateIssueInput = args.get(3)?;
            json(issues::create_issue(&gh()?, &text(1)?, &text(2)?, &input).await?)?
        }
        "github:setIssueState" => {
            let reason: Option<String> = args.get(5)?;
            json(issues::set_issue_state(&gh()?, &text(1)?, &text(2)?, number(3)?, &text(4)?, reason.as_deref()).await?)?
        }

        "github:getCiFailures" => json(actions::get_ci_failures(&gh()?, &text(1)?, &text(2)?, &text(3)?).await?)?,
        "github:listWorkflowRuns" => {
            let branch: Option<String> = args.get(4)?;
            json(actions::list_workflow_runs(&gh()?, &text(1)?, &text(2)?, &text(3)?, branch.as_deref(), number(5)?).await?)?
        }
        "github:getWorkflowRun" => json(actions::get_workflow_run(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:listWorkflowJobs" => json(actions::list_workflow_jobs(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:getJobLog" => json(actions::get_job_log(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:rerunWorkflowRun" => {
            let only_failed: Option<bool> = args.get(4)?;
            json(actions::rerun_workflow_run(&gh()?, &text(1)?, &text(2)?, number(3)?, only_failed.unwrap_or(false)).await?)?
        }
        "github:cancelWorkflowRun" => json(actions::cancel_workflow_run(&gh()?, &text(1)?, &text(2)?, number(3)?).await?)?,
        "github:listWorkflows" => json(actions::list_workflows(&gh()?, &text(1)?, &text(2)?).await?)?,
        "github:getWorkflowDispatch" => json(actions::get_workflow_dispatch(&gh()?, &text(1)?, &text(2)?, &text(3)?, &text(4)?).await?)?,
        "github:dispatchWorkflow" => {
            let inputs: Map<String, Value> = args.get(5)?;
            json(actions::dispatch_workflow(&gh()?, &text(1)?, &text(2)?, number(3)?, &text(4)?, &inputs).await?)?
        }
        "github:setWorkflowEnabled" => {
            let enabled: Option<bool> = args.get(4)?;
            json(actions::set_workflow_enabled(&gh()?, &text(1)?, &text(2)?, number(3)?, enabled.unwrap_or(false)).await?)?
        }
        "github:checkWorkflowFile" => json(workflow_file::check_workflow_file(&text(0)?))?,
        "github:getActionVersions" => json(actions::get_action_versions(&gh()?, &text(1)?).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}
