//! Publishing a local repository: the GitHub repository is created, set as
//! origin, and the current branch pushed with upstream.

use std::path::Path;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::client::GitHub;
use super::repos::{create_repository, CreateRepositoryInput};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::git::repo::scan_history;
use crate::git::sync::{first_line, get_remote_url, push_branch};
use crate::git::{check, read, run, GitOptions};
use crate::sensitive::finding_paths;
use crate::settings::get_settings;
use crate::{bail, js, msg};

pub const HOST: &str = "github.com";

/// What GitHub accepts as a repository name: spaces become dashes, anything
/// else outside `A-Za-z0-9._-` goes, at most 100 characters. The UI shows the
/// same rule (src/shared/github.ts, locked by test/fixtures/sharedRules.json).
pub fn sanitize_repository_name(value: &str) -> String {
    let mut name = String::new();
    let mut in_space = false;
    for c in js::trim(value).chars() {
        if js::is_space(c) {
            if !in_space {
                name.push('-');
            }
            in_space = true;
        } else {
            in_space = false;
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                name.push(c);
            }
        }
    }
    // Only ASCII is left, so 100 characters are 100 UTF-16 units.
    name.chars().take(100).collect()
}

#[derive(Debug, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, optional_fields))]
pub struct PublishRepositoryInput {
    /// Account or organization login; the signed-in user's own login creates it under the account.
    pub owner: String,
    pub name: String,
    pub description: String,
    pub private: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct PublishRepositoryResult {
    pub full_name: String,
    pub html_url: String,
    pub branch: String,
}

/// Everything that can be refused is checked before the repository exists, so
/// a refusal never leaves an empty repository behind; only the push itself can
/// fail afterwards, and its error says the repository is already there and
/// how to finish.
pub async fn publish_repository(ctx: &Ctx, gh: &GitHub, cwd: &Path, input: &PublishRepositoryInput) -> AppResult<PublishRepositoryResult> {
    let name = sanitize_repository_name(&input.name);
    if name.is_empty() || name == "." || name == ".." {
        bail!(msg!("publish.invalidName"));
    }
    if get_remote_url(cwd, "origin", false).await?.is_some() {
        bail!(msg!("publish.hasRemote"));
    }
    if !read(&["rev-parse", "-q", "--verify", "HEAD"], cwd).await?.ok() {
        bail!(msg!("publish.noCommits"));
    }
    let branch = read(&["symbolic-ref", "--short", "-q", "HEAD"], cwd).await?;
    let branch_name = branch.stdout.trim().to_string();
    if !branch.ok() || branch_name.is_empty() {
        bail!(msg!("publish.noBranch"));
    }

    // Block mode holds here as it does for commits. Warn mode was already
    // asked in the dialog or the approval card.
    let settings = get_settings(&ctx.user_data);
    if settings.get("sensitiveCheck") == Some(&Value::Bool(true)) && settings.get("sensitiveCheckMode").and_then(Value::as_str) == Some("block") {
        let found = scan_history(cwd).await?;
        if !found.findings.is_empty() {
            bail!(msg!("publish.blocked", finding_paths(&found.findings).join(", ")));
        }
    }

    let created = create_repository(
        gh,
        &CreateRepositoryInput { owner: input.owner.clone(), name, description: js::trim(&input.description).to_string(), private: input.private },
    )
    .await?;
    let add = ["remote", "add", "origin", &created.clone_url];
    check(run(&add, cwd, GitOptions::default()).await?, &add[..3])?;
    if let Err(err) = push_branch(ctx, cwd, &branch_name, true).await {
        let reason = match err {
            AppError::Raw(text) => {
                let line = first_line(&text).unwrap_or_default();
                Value::String(if line.ends_with('.') { line.to_string() } else { format!("{line}.") })
            }
            other => other.to_value(),
        };
        bail!(msg!("publish.pushFailed", created.html_url, reason));
    }
    Ok(PublishRepositoryResult { full_name: created.full_name, html_url: created.html_url, branch: branch_name })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::save_secret;
    use crate::credentials::tests::FakeCipher;
    use crate::http::tests::serve;
    use crate::remote::credential_key;
    use crate::testing::{git, init_repo, TempDir};
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    struct Setup {
        repo: TempDir,
        data: TempDir,
        gh: GitHub,
        ctx: Ctx,
        created: Arc<Mutex<Vec<Value>>>,
    }

    /// A repository, block mode on, and a GitHub that "creates" the repository
    /// as `clone_url`, so the push at the end is real.
    fn setup(clone_url: &str) -> Setup {
        let (repo, data) = (TempDir::new("publish"), TempDir::new("publish-data"));
        init_repo(&repo.0);
        crate::settings::set_app_settings(&data.0, json!({ "sensitiveCheck": true, "sensitiveCheckMode": "block" }).as_object().unwrap().clone()).unwrap();
        save_secret(&data.0, &FakeCipher, &credential_key(HOST).unwrap(), "token").unwrap();
        let created = Arc::new(Mutex::new(Vec::new()));
        let (log, clone_url) = (created.clone(), clone_url.to_string());
        let reply = |status: u16, body: Value| (status, vec![("Content-Type".to_string(), "application/json".to_string())], body.to_string().into_bytes());
        let base = serve(move |seen| {
            if seen.method == "GET" {
                return reply(200, json!({ "login": "paulo" }));
            }
            let body: Value = serde_json::from_str(&seen.body).unwrap();
            log.lock().unwrap().push(body.clone());
            let name = body["name"].as_str().unwrap();
            reply(201, json!({ "full_name": format!("paulo/{name}"), "html_url": format!("https://github.com/paulo/{name}"), "clone_url": clone_url }))
        });
        let gh = GitHub::at(&base, &data.0, HOST);
        let (ctx, _) = Ctx::for_test(data.0.clone());
        Setup { repo, data, gh, ctx, created }
    }

    fn input() -> PublishRepositoryInput {
        PublishRepositoryInput { owner: "paulo".into(), name: "Meu Projeto".into(), description: String::new(), private: true }
    }

    fn key(err: AppError) -> String {
        match err {
            AppError::Msg(msg) => msg.key.to_string(),
            AppError::Raw(text) => text,
        }
    }

    #[test]
    fn keeps_what_github_accepts_and_turns_spaces_into_dashes() {
        assert_eq!(sanitize_repository_name("  Meu Projeto  "), "Meu-Projeto");
        assert_eq!(sanitize_repository_name("ação/x"), "aox");
        assert_eq!(sanitize_repository_name(&"a".repeat(120)).len(), 100);
    }

    #[tokio::test]
    async fn refuses_before_creating_anything_when_there_are_no_commits_or_there_is_already_an_origin() {
        let s = setup("unused");
        let _ = &s.data;
        assert_eq!(key(publish_repository(&s.ctx, &s.gh, &s.repo.0, &input()).await.unwrap_err()), "publish.noCommits");
        git(&s.repo.0, &["commit", "-q", "--allow-empty", "-m", "init"]);
        git(&s.repo.0, &["remote", "add", "origin", "https://example.com/x.git"]);
        assert_eq!(key(publish_repository(&s.ctx, &s.gh, &s.repo.0, &input()).await.unwrap_err()), "publish.hasRemote");
        assert!(s.created.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn blocks_on_a_secret_anywhere_in_the_history_even_one_deleted_later() {
        let s = setup("unused");
        std::fs::write(s.repo.0.join(".env"), "DB=postgres://u:p@localhost/db\n").unwrap();
        git(&s.repo.0, &["add", ".env"]);
        git(&s.repo.0, &["commit", "-q", "-m", "add env"]);
        std::fs::remove_file(s.repo.0.join(".env")).unwrap();
        git(&s.repo.0, &["commit", "-q", "-am", "remove env"]);
        let err = publish_repository(&s.ctx, &s.gh, &s.repo.0, &input()).await.unwrap_err();
        assert_eq!(err, msg!("publish.blocked", ".env").into());
        assert!(s.created.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn creates_the_repository_sets_origin_and_pushes_the_branch_with_upstream() {
        let bare = TempDir::new("publish-remote");
        git(&bare.0, &["init", "-q", "--bare"]);
        let bare_path = crate::paths::text(&bare.0);
        let s = setup(&bare_path);
        std::fs::write(s.repo.0.join("README.md"), "# Demo\n").unwrap();
        git(&s.repo.0, &["add", "."]);
        git(&s.repo.0, &["commit", "-q", "-m", "init"]);

        let result = publish_repository(&s.ctx, &s.gh, &s.repo.0, &input()).await.unwrap();
        assert_eq!(
            result,
            PublishRepositoryResult { full_name: "paulo/Meu-Projeto".into(), html_url: "https://github.com/paulo/Meu-Projeto".into(), branch: "main".into() }
        );
        assert_eq!(*s.created.lock().unwrap(), [json!({ "name": "Meu-Projeto", "private": true, "auto_init": false })]);
        assert_eq!(git(&s.repo.0, &["remote", "get-url", "origin"]), bare_path);
        assert_eq!(git(&s.repo.0, &["rev-parse", "--abbrev-ref", "main@{upstream}"]), "origin/main");
        assert_eq!(git(&bare.0, &["log", "--format=%s", "main"]), "init");
    }
}
