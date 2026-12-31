//! The branches the user protected from the assistant (Settings › AI
//! actions). The UI refuses before showing an approval card; this is the last
//! word, on every call the assistant's tools make (`byAssistant` in ipc.rs),
//! with the branch read from git itself. The user's own actions never pass here.

use std::future::Future;
use std::path::Path;

use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::git::{cwd_arg, history::read_branch_and_head, in_one_turn, read};
use crate::github::{client::GitHub, pull_request_base};
use crate::ipc::{blocking, Args};
use crate::{msg, settings};

/// A trailing `*` matches a prefix (`release/*`). The UI has the same rule in
/// src/shared/settings.ts.
pub fn is_protected_branch(branch: &str, patterns: &[String]) -> bool {
    !branch.is_empty()
        && patterns.iter().any(|pattern| match pattern.strip_suffix('*') {
            Some(prefix) => branch.starts_with(prefix),
            None => branch == pattern,
        })
}

/// The branch a commit made now would land on. HEAD is detached while a
/// rebase is stopped: the branch it will move is in the rebase's own files.
async fn current_branch(cwd: &Path) -> AppResult<Option<String>> {
    if let (Some(branch), _) = read_branch_and_head(cwd).await? {
        return Ok(Some(branch));
    }
    for file in ["rebase-merge/head-name", "rebase-apply/head-name"] {
        let path = read(&["rev-parse", "--git-path", file], cwd).await?;
        let path = cwd.join(path.stdout.trim());
        if let Ok(name) = blocking(move || std::fs::read_to_string(path)).await {
            return Ok(name.trim().strip_prefix("refs/heads/").map(str::to_string));
        }
    }
    Ok(None)
}

/// The branches a plain `git push` made now would change on the remote. With
/// the user's push.default it need not be the one named like the current one.
async fn pushed_branches(cwd: &Path) -> AppResult<Vec<String>> {
    let mut branches: Vec<String> = current_branch(cwd).await?.into_iter().collect();
    let target = read(&["rev-parse", "--symbolic-full-name", "@{push}"], cwd).await?;
    if target.ok() {
        // refs/remotes/<remote>/<branch>
        branches.extend(target.stdout.trim().strip_prefix("refs/remotes/").and_then(|name| name.split_once('/')).map(|(_, branch)| branch.to_string()));
    }
    // "matching" pushes every local branch the remote also has.
    if read(&["config", "--get", "push.default"], cwd).await?.stdout.trim() == "matching" {
        let local = read(&["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], cwd).await?;
        branches.extend(local.stdout.lines().map(String::from));
    }
    Ok(branches)
}

/// Which argument names the repository whose current branch `channel` changes.
fn repo_argument(channel: &str) -> Option<usize> {
    match channel {
        // They add commits to, rewrite or publish the current branch.
        "git:commitAmend" | "git:resetSoftHead" | "git:undoUnpublishedCommit" | "git:continueOperation" | "git:runLocalRebase"
        | "github:publishRepository" | "git:push" | "git:forcePush" => Some(0),
        "git:merge" | "git:revertCommit" => Some(1),
        "git:commit" => Some(2),
        _ => None,
    }
}

/// Runs a call of the assistant's if it may. The branch is read in the same
/// turn of the repository's queue as `call`, so a checkout that was waiting
/// there cannot slip in between.
pub async fn run_allowed<T>(ctx: &Ctx, channel: &str, args: &Args<'_>, call: impl Future<Output = AppResult<T>>) -> AppResult<T> {
    let checked = async {
        assert_allowed(ctx, channel, args).await?;
        call.await
    };
    match repo_argument(channel) {
        Some(index) => in_one_turn(&cwd_arg(args, index)?, checked).await,
        None => checked.await,
    }
}

/// Refuses a call of the assistant's that would change a protected branch.
async fn assert_allowed(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<()> {
    check(ctx, channel, args, |host| GitHub::new(ctx, host)).await
}

/// `github`: the GitHub of a host, which the tests answer for.
pub async fn check(ctx: &Ctx, channel: &str, args: &Args<'_>, github: impl FnOnce(&str) -> GitHub) -> AppResult<()> {
    let dir = ctx.user_data.clone();
    let settings = blocking(move || settings::load_settings(&dir)).await?;
    let patterns = settings.get("aiProtectedBranches").map(settings::sanitize_branch_list).unwrap_or_default();
    if patterns.is_empty() {
        return Ok(());
    }

    let mut touched: Vec<String> = Vec::new();
    match channel {
        "git:push" | "git:forcePush" => {
            touched.extend(pushed_branches(&cwd_arg(args, 0)?).await?);
            touched.extend(args.get::<Option<String>>(1)?);
        }
        "github:mergePullRequest" => touched.push(pull_request_base(&github(&args.get::<String>(0)?), args).await?),
        "git:deleteIntegratedBranches" => {
            let mut names: Vec<String> = args.get(1)?;
            names.retain(|name| is_protected_branch(name.strip_prefix("origin/").unwrap_or(name), &patterns) || is_protected_branch(name, &patterns));
            return if names.is_empty() { Ok(()) } else { Err(msg!("ai.protectedBranchDeleteBlocked", names.join(", ")).into()) };
        }
        _ => {
            if let Some(index) = repo_argument(channel) {
                touched.extend(current_branch(&cwd_arg(args, index)?).await?);
            }
        }
    }
    match touched.iter().find(|branch| is_protected_branch(branch, &patterns)) {
        Some(branch) => Err(msg!("ai.protectedBranchBlocked", branch).into()),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::error::AppError;
    use crate::testing::{commit_file, git, repo, TempDir};

    #[tokio::test]
    async fn the_branch_is_read_once_the_calls_turn_comes() {
        let (data, dir) = (protecting(json!(["main"])), repo("ai-rules-queue"));
        commit_file(&dir.0, "a.txt", "a\n", "first");
        git(&dir.0, &["checkout", "-q", "-b", "feature"]);
        let (ctx, _) = Ctx::for_test(data.0.clone());

        // The user's checkout holds the queue when the assistant's call arrives.
        let turn = crate::git::lock(&dir.0).await;
        let cwd = dir.0.to_string_lossy().into_owned();
        let undoing = tokio::spawn(async move {
            let args = json!([cwd]);
            let args = Args(args.as_array().unwrap());
            let undo = crate::git::run(&["reset", "-q", "--soft", "HEAD"], Path::new(&cwd), Default::default());
            run_allowed(&ctx, "git:resetSoftHead", &args, undo).await
        });
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        git(&dir.0, &["checkout", "-q", "main"]);
        drop(turn);
        assert_eq!(undoing.await.unwrap().map(|_| ()), blocked("main"));

        // On another branch the call runs, taking the queue it is already in.
        git(&dir.0, &["checkout", "-q", "feature"]);
        let args = json!([dir.0.to_string_lossy()]);
        let args = Args(args.as_array().unwrap());
        let (ctx, _) = Ctx::for_test(data.0.clone());
        let status = crate::git::run(&["status"], &dir.0, Default::default());
        assert!(run_allowed(&ctx, "git:resetSoftHead", &args, status).await.unwrap().ok());
    }

    async fn ask(data: &TempDir, channel: &str, args: Value) -> AppResult<()> {
        let (ctx, _) = Ctx::for_test(data.0.clone());
        assert_allowed(&ctx, channel, &Args(args.as_array().unwrap())).await
    }

    fn protecting(branches: Value) -> TempDir {
        let data = TempDir::new("ai-rules");
        settings::set_app_settings(&data.0, json!({ "aiProtectedBranches": branches }).as_object().unwrap().clone()).unwrap();
        data
    }

    fn blocked(branch: &str) -> AppResult<()> {
        Err(AppError::from(msg!("ai.protectedBranchBlocked", branch)))
    }

    /// Every channel that changes the current branch, with the repository where it takes it.
    fn writes(cwd: &str) -> Vec<(&'static str, Value)> {
        vec![
            ("git:commit", json!(["x", "", cwd])),
            ("git:commitAmend", json!([cwd])),
            ("git:resetSoftHead", json!([cwd])),
            ("git:undoUnpublishedCommit", json!([cwd, "abc"])),
            ("git:continueOperation", json!([cwd])),
            ("git:runLocalRebase", json!([cwd, []])),
            ("git:merge", json!(["feature", cwd])),
            ("git:revertCommit", json!(["abc", cwd])),
            ("git:push", json!([cwd])),
            ("git:forcePush", json!([cwd, "feature"])),
            ("github:publishRepository", json!([cwd, {}])),
        ]
    }

    #[tokio::test]
    async fn refuses_every_write_on_a_protected_branch_and_only_there() {
        let data = protecting(json!(["main"]));
        let dir = repo("ai-rules-repo");
        commit_file(&dir.0, "a.txt", "a\n", "one");
        let cwd = dir.0.to_string_lossy().into_owned();
        for (channel, args) in writes(&cwd) {
            assert_eq!(ask(&data, channel, args).await, blocked("main"), "{channel}");
        }
        assert_eq!(ask(&data, "git:status", json!([cwd])).await, Ok(()));
        assert_eq!(ask(&data, "git:pull", json!([cwd])).await, Ok(()));

        // A tag of the same name does not hide the branch.
        git(&dir.0, &["tag", "main"]);
        assert_eq!(ask(&data, "git:commit", json!(["x", "", cwd])).await, blocked("main"));
        git(&dir.0, &["tag", "-d", "main"]);

        git(&dir.0, &["switch", "-q", "-c", "feature"]);
        for (channel, args) in writes(&cwd) {
            assert_eq!(ask(&data, channel, args).await, Ok(()), "{channel}");
        }
        // Pushing another branch by name counts as well.
        assert_eq!(ask(&data, "git:push", json!([cwd, "main"])).await, blocked("main"));
    }

    #[tokio::test]
    async fn sees_the_branch_a_stopped_rebase_will_move() {
        let data = protecting(json!(["release/*"]));
        let dir = repo("ai-rules-rebase");
        commit_file(&dir.0, "a.txt", "a\n", "one");
        git(&dir.0, &["switch", "-q", "-c", "release/1.0"]);
        commit_file(&dir.0, "a.txt", "release\n", "on release");
        git(&dir.0, &["switch", "-q", "main"]);
        commit_file(&dir.0, "a.txt", "main\n", "on main");
        git(&dir.0, &["switch", "-q", "release/1.0"]);
        let rebase = std::process::Command::new("git").args(["rebase", "main"]).current_dir(&dir.0).output().unwrap();
        assert!(!rebase.status.success());
        assert_eq!(ask(&data, "git:continueOperation", json!([dir.0.to_string_lossy()])).await, blocked("release/1.0"));
    }

    #[tokio::test]
    async fn refuses_to_delete_protected_branches_and_names_them() {
        let data = protecting(json!(["main", "release/*"]));
        let ask = |names: Value| ask(&data, "git:deleteIntegratedBranches", json!(["C:/r", names]));
        assert_eq!(ask(json!(["old"])).await, Ok(()));
        assert_eq!(
            ask(json!(["old", "release/1.0", "origin/main"])).await,
            Err(msg!("ai.protectedBranchDeleteBlocked", "release/1.0, origin/main").into())
        );
    }

    #[tokio::test]
    async fn refuses_a_push_that_would_land_on_a_protected_branch_under_another_name() {
        let data = protecting(json!(["main"]));
        let dir = repo("ai-rules-push");
        commit_file(&dir.0, "a.txt", "a\n", "one");
        git(&dir.0, &["remote", "add", "origin", "."]);
        git(&dir.0, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        git(&dir.0, &["checkout", "-q", "-b", "feature", "origin/main"]);
        let cwd = dir.0.to_string_lossy().into_owned();
        for (mode, expected) in [("simple", Ok(())), ("upstream", blocked("main")), ("matching", blocked("main"))] {
            git(&dir.0, &["config", "push.default", mode]);
            for channel in ["git:push", "git:forcePush"] {
                assert_eq!(ask(&data, channel, json!([cwd])).await, expected, "{mode} {channel}");
            }
        }
    }
}
