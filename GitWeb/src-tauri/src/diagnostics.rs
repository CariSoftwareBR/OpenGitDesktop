//! Environment checks shown in Settings › Diagnóstico. They return plain
//! data; the UI owns every word shown for them. The UI can only name one of
//! the known fixes, never send a command.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::git::{self, GitOptions, GitResult};
use crate::ipc::{json, Args};
use crate::msg;

const GITHUB_HOST: &str = "github.com";
/// Below this the app still works, but some screens lose features
/// (safe.directory handling, newer status fields).
const MIN_RECOMMENDED_GIT: (u32, u32) = (2, 36);
/// Worst status first, then this order, so problems lead the list.
const DIAGNOSTIC_ORDER: [&str; 8] = ["git", "identity", "safeDirectory", "longPaths", "lfs", "ssh", "credentialHelper", "github"];

#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Fix {
    #[cfg_attr(test, ts(type = "'enableLongPaths' | 'trustRepository'"))]
    pub id: String,
    pub command: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DiagnosticCheck {
    #[cfg_attr(test, ts(type = "'git' | 'identity' | 'longPaths' | 'safeDirectory' | 'lfs' | 'ssh' | 'credentialHelper' | 'github'"))]
    pub id: String,
    #[cfg_attr(test, ts(type = "'ok' | 'warn' | 'error' | 'info'"))]
    pub status: String,
    #[cfg_attr(test, ts(type = "'ok' | 'notFound' | 'outdated' | 'missingName' | 'missingEmail' | 'missingBoth' | 'disabled' | 'dubiousOwnership' | 'usedButMissing' | 'notInstalled' | 'notConfigured' | 'notSignedIn' | 'tokenInvalid' | 'missingRepoScope' | 'unreachable'"))]
    pub reason: String,
    /// A value worth showing as-is: a version, a login, a helper name.
    pub value: Option<String>,
    #[cfg_attr(test, ts(inline))]
    pub fix: Option<Fix>,
}

fn check(id: &str, status: &str, reason: &str) -> DiagnosticCheck {
    DiagnosticCheck { id: id.into(), status: status.into(), reason: reason.into(), value: None, fix: None }
}

impl DiagnosticCheck {
    fn value(mut self, value: Option<String>) -> Self {
        self.value = value;
        self
    }

    fn fix(mut self, id: &str, command: String) -> Self {
        self.fix = Some(Fix { id: id.into(), command });
        self
    }
}

/// `git version 2.47.1.windows.1` → (2, 47, 1).
pub fn parse_git_version(output: &str) -> Option<(u32, u32, u32)> {
    static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"git version ([0-9]+)\.([0-9]+)(?:\.([0-9]+))?").unwrap());
    let captures = VERSION.captures(output)?;
    let part = |i: usize| captures.get(i).map_or(Some(0), |m| m.as_str().parse().ok());
    Some((part(1)?, part(2)?, part(3)?))
}

fn is_git_version_at_least(version: (u32, u32, u32), min: (u32, u32)) -> bool {
    version.0 > min.0 || (version.0 == min.0 && version.1 >= min.1)
}

/// `git@host:…` and `ssh://…` remotes go through the ssh client; https ones do not.
pub fn is_ssh_remote(url: Option<&str>) -> bool {
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^ssh://").unwrap());
    static SCP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^/\\:@\s]+@[^/\\:\s]+:").unwrap());
    let Some(trimmed) = url.map(str::trim) else { return false };
    if SCHEME.is_match(trimmed) {
        return true;
    }
    // `(?!//)` after the colon, which the regex crate has no lookahead for.
    SCP.find(trimmed).is_some_and(|m| !trimmed[m.end()..].starts_with("//"))
}

/// Worst status first, then the fixed order, so problems lead the list.
pub fn sort_checks(mut checks: Vec<DiagnosticCheck>) -> Vec<DiagnosticCheck> {
    let weight = |status: &str| match status {
        "error" => 0,
        "warn" => 1,
        "info" => 2,
        _ => 3,
    };
    let order = |id: &str| DIAGNOSTIC_ORDER.iter().position(|known| *known == id).map_or(-1, |i| i as i64);
    checks.sort_by_key(|c| (weight(&c.status), order(&c.id)));
    checks
}

/// Where the checks run: the user's home and git's own environment. Tests
/// point git at a config file of their own instead of the user's.
struct Probe {
    home: PathBuf,
    env: HashMap<String, String>,
}

impl Probe {
    async fn git(&self, args: &[&str], cwd: Option<&Path>) -> AppResult<GitResult> {
        git::read_with(args, cwd.unwrap_or(&self.home), GitOptions::env(self.env.clone())).await
    }

    async fn config_value(&self, key: &str) -> Option<String> {
        let result = self.git(&["config", "--get", key], None).await.ok()?;
        result.ok().then(|| result.stdout.trim().to_string()).filter(|value| !value.is_empty())
    }
}

async fn git_check(probe: &Probe) -> (DiagnosticCheck, bool) {
    let not_found = (check("git", "error", "notFound"), false);
    let Ok(result) = probe.git(&["--version"], None).await else { return not_found };
    let Some(version) = parse_git_version(&result.stdout) else { return not_found };
    let value = result.stdout.trim().trim_start_matches("git version ").to_string();
    let recent = is_git_version_at_least(version, MIN_RECOMMENDED_GIT);
    (check("git", if recent { "ok" } else { "warn" }, if recent { "ok" } else { "outdated" }).value(Some(value)), true)
}

async fn identity_check(probe: &Probe) -> DiagnosticCheck {
    let (name, email) = tokio::join!(
        probe.git(&["config", "--global", "--get", "user.name"], None),
        probe.git(&["config", "--global", "--get", "user.email"], None)
    );
    let present = |result: &AppResult<GitResult>| result.as_ref().ok().filter(|r| r.ok()).map(|r| r.stdout.trim().to_string()).filter(|v| !v.is_empty());
    match (present(&name), present(&email)) {
        (Some(name), Some(email)) => check("identity", "ok", "ok").value(Some(format!("{name} <{email}>"))),
        (None, None) => check("identity", "warn", "missingBoth"),
        (Some(_), None) => check("identity", "warn", "missingEmail"),
        (None, Some(_)) => check("identity", "warn", "missingName"),
    }
}

/// Windows only: without it, a path over 260 characters fails to check out.
async fn long_paths_check(probe: &Probe) -> DiagnosticCheck {
    let enabled = probe.config_value("core.longpaths").await.is_some_and(|value| value.eq_ignore_ascii_case("true"));
    if enabled {
        return check("longPaths", "ok", "ok");
    }
    check("longPaths", "warn", "disabled").fix("enableLongPaths", "git config --global core.longpaths true".into())
}

/// Git refuses to work in a repository owned by another user until it is trusted.
async fn safe_directory_check(probe: &Probe, cwd: &Path) -> DiagnosticCheck {
    static DUBIOUS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)dubious ownership|safe\.directory").unwrap());
    let shown = cwd.to_string_lossy().into_owned();
    if let Ok(result) = probe.git(&["rev-parse", "--git-dir"], Some(cwd)).await {
        if !result.ok() && DUBIOUS.is_match(&result.stderr) {
            let command = format!("git config --global --add safe.directory \"{}\"", shown.replace('\\', "/"));
            return check("safeDirectory", "error", "dubiousOwnership").value(Some(shown)).fix("trustRepository", command);
        }
    }
    check("safeDirectory", "ok", "ok").value(Some(shown))
}

async fn lfs_check(probe: &Probe, cwd: Option<&Path>) -> DiagnosticCheck {
    let installed = probe.git(&["lfs", "version"], None).await.ok().filter(GitResult::ok);
    if let Some(installed) = installed {
        let value = installed.stdout.split_whitespace().next().map(|word| word.trim_start_matches("git-lfs/").to_string());
        return check("lfs", "ok", "ok").value(value);
    }
    let used = match cwd {
        Some(cwd) => tokio::fs::read_to_string(cwd.join(".gitattributes")).await.is_ok_and(|text| text.contains("filter=lfs")),
        None => false,
    };
    if used {
        check("lfs", "error", "usedButMissing")
    } else {
        check("lfs", "info", "notInstalled")
    }
}

/// Only when the open repository's origin goes over SSH: otherwise ssh is irrelevant.
async fn ssh_check(cwd: Option<&Path>) -> Option<DiagnosticCheck> {
    let url = git::sync::get_remote_url(cwd?, "origin", false).await.ok().flatten();
    if !is_ssh_remote(url.as_deref()) {
        return None;
    }
    let options = crate::proc::RunOptions { timeout: Some(Duration::from_secs(10)), ..Default::default() };
    match crate::proc::run("ssh", &["-V".to_string()], options).await {
        Ok(output) if output.exit_code == Some(0) => {
            let text = format!("{}{}", output.stdout, output.stderr);
            Some(check("ssh", "ok", "ok").value(text.trim().lines().next().map(str::to_string)))
        }
        _ => Some(check("ssh", "error", "notFound")),
    }
}

/// Not a problem: the app signs GitHub remotes in with its own token. Other
/// hosts are the ones that need a helper.
async fn credential_helper_check(probe: &Probe) -> DiagnosticCheck {
    match probe.config_value("credential.helper").await {
        Some(helper) => check("credentialHelper", "ok", "ok").value(Some(helper)),
        None => check("credentialHelper", "info", "notConfigured"),
    }
}

/// Signed in, token still accepted, and allowed to work with private repositories.
async fn github_check(ctx: &Ctx) -> DiagnosticCheck {
    let token = match crate::remote::credential_key(GITHUB_HOST) {
        Ok(key) => crate::credentials::secret(ctx, &key).await.ok().flatten(),
        Err(_) => None,
    };
    let Some(token) = token else { return check("github", "info", "notSignedIn") };
    let Ok(url) = crate::remote::api_base_for_host(GITHUB_HOST) else { return check("github", "warn", "unreachable") };
    let request = crate::http::Request::get(format!("{url}/user"))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json");
    let options = crate::http::Options { timeout: Some(Duration::from_secs(15)), ..Default::default() };
    let Ok(response) = crate::http::fetch(request, options).await else { return check("github", "warn", "unreachable") };
    if response.status.as_u16() == 401 {
        return check("github", "error", "tokenInvalid");
    }
    if !response.ok() {
        return check("github", "warn", "unreachable");
    }
    let Ok(user) = response.json() else { return check("github", "warn", "unreachable") };
    let login = user.get("login").and_then(Value::as_str).map(str::to_string);
    // Classic and OAuth tokens list their scopes; fine-grained tokens send no
    // header at all, and their permissions cannot be read this way.
    let missing_repo = response
        .header("x-oauth-scopes")
        .is_some_and(|scopes| !scopes.split(',').map(str::trim).any(|scope| scope == "repo"));
    if missing_repo {
        return check("github", "warn", "missingRepoScope").value(login);
    }
    check("github", "ok", "ok").value(login)
}

async fn run_checks(ctx: &Ctx, probe: &Probe, cwd: Option<&Path>) -> Vec<DiagnosticCheck> {
    let (git_check, available) = git_check(probe).await;
    if !available {
        return vec![git_check];
    }
    let safe_directory = async {
        match cwd {
            Some(cwd) => Some(safe_directory_check(probe, cwd).await),
            None => None,
        }
    };
    let long_paths = async {
        if cfg!(windows) {
            Some(long_paths_check(probe).await)
        } else {
            None
        }
    };
    let (identity, safe_directory, long_paths, lfs, ssh, helper, github) = tokio::join!(
        identity_check(probe),
        safe_directory,
        long_paths,
        lfs_check(probe, cwd),
        ssh_check(cwd),
        credential_helper_check(probe),
        github_check(ctx)
    );
    let checks = [Some(git_check), Some(identity), safe_directory, long_paths, Some(lfs), ssh, Some(helper), Some(github)];
    sort_checks(checks.into_iter().flatten().collect())
}

/// Runs one of the known fixes, then the checks again so the screen shows the result.
async fn apply_fix(ctx: &Ctx, probe: &Probe, id: &str, cwd: Option<&Path>) -> AppResult<Vec<DiagnosticCheck>> {
    let args: Vec<String> = match (id, cwd) {
        ("enableLongPaths", _) => ["config", "--global", "core.longpaths", "true"].map(String::from).to_vec(),
        ("trustRepository", Some(cwd)) => {
            let path = cwd.to_string_lossy().replace('\\', "/");
            vec!["config".into(), "--global".into(), "--add".into(), "safe.directory".into(), path]
        }
        _ => return Err(msg!("diagnostics.unknownFix").into()),
    };
    git::check(git::run(&args, &probe.home, GitOptions::env(probe.env.clone())).await?, &["config"])?;
    Ok(run_checks(ctx, probe, cwd).await)
}

fn user_probe() -> Probe {
    Probe { home: std::env::home_dir().unwrap_or_else(std::env::temp_dir), env: HashMap::new() }
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let value = match channel {
        "diagnostics:run" => {
            let cwd: Option<PathBuf> = args.get::<Option<String>>(0)?.map(PathBuf::from);
            json(run_checks(ctx, &user_probe(), cwd.as_deref()).await)?
        }
        "diagnostics:fix" => {
            let id: String = args.get(0)?;
            let cwd: Option<PathBuf> = args.get::<Option<String>>(1)?.map(PathBuf::from);
            json(apply_fix(ctx, &user_probe(), &id, cwd.as_deref()).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn reads_git_versions_windows_builds_included() {
        assert_eq!(parse_git_version("git version 2.56.1.windows.1"), Some((2, 56, 1)));
        assert_eq!(parse_git_version("git version 2.39.5 (Apple Git-154)"), Some((2, 39, 5)));
        assert_eq!(parse_git_version("git version 2.40"), Some((2, 40, 0)));
        assert_eq!(parse_git_version("nope"), None);
        assert!(is_git_version_at_least((2, 36, 0), (2, 36)));
        assert!(!is_git_version_at_least((2, 35, 9), (2, 36)));
        assert!(is_git_version_at_least((3, 0, 0), (2, 36)));
    }

    #[test]
    fn tells_ssh_remotes_from_the_others() {
        assert!(is_ssh_remote(Some("git@github.com:acme/site.git")));
        assert!(is_ssh_remote(Some("ssh://git@host:2222/acme/site.git")));
        assert!(!is_ssh_remote(Some("https://github.com/acme/site.git")));
        assert!(!is_ssh_remote(Some("https://user@github.com/acme/site.git")));
        assert!(!is_ssh_remote(Some("C:\\repos\\site")));
        assert!(!is_ssh_remote(None));
    }

    /// A probe whose git reads only `global.gitconfig` in the test folder.
    fn test_probe(dir: &TempDir) -> Probe {
        let env = HashMap::from([
            ("GIT_CONFIG_GLOBAL".to_string(), dir.path("global.gitconfig")),
            ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
        ]);
        Probe { home: dir.0.clone(), env }
    }

    fn by_id(checks: &[DiagnosticCheck], id: &str) -> Option<DiagnosticCheck> {
        checks.iter().find(|c| c.id == id).cloned()
    }

    #[tokio::test]
    async fn runs_every_check_and_finds_git_a_missing_identity_and_the_sign_in_state() {
        let dir = TempDir::new("diag");
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        let checks = run_checks(&ctx, &test_probe(&dir), None).await;
        let git = by_id(&checks, "git").unwrap();
        assert_eq!(git.status, "ok");
        assert!(git.value.unwrap().chars().next().unwrap().is_ascii_digit());
        assert_eq!(by_id(&checks, "identity").map(|c| (c.status, c.reason)), Some(("warn".into(), "missingBoth".into())));
        assert_eq!(by_id(&checks, "github").map(|c| (c.status, c.reason)), Some(("info".into(), "notSignedIn".into())));
        // No repository: nothing repository-specific is checked.
        assert!(by_id(&checks, "safeDirectory").is_none() && by_id(&checks, "ssh").is_none());
        // Problems come first.
        assert!(checks[0].status == "warn" || checks[0].status == "error");
    }

    #[tokio::test]
    async fn sees_a_complete_identity() {
        let dir = TempDir::new("diag-identity");
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        let probe = test_probe(&dir);
        for (key, value) in [("user.name", "Ana"), ("user.email", "ana@x.com")] {
            git::run(&["config", "--global", key, value], &dir.0, GitOptions::env(probe.env.clone())).await.unwrap();
        }
        let identity = by_id(&run_checks(&ctx, &probe, None).await, "identity").unwrap();
        assert_eq!((identity.status.as_str(), identity.value.as_deref()), ("ok", Some("Ana <ana@x.com>")));
    }

    #[tokio::test]
    async fn checks_ssh_only_for_ssh_remotes_and_flags_lfs_used_but_missing() {
        let dir = TempDir::new("diag-repo");
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        let repo = std::path::PathBuf::from(dir.dir("repo"));
        crate::testing::init_repo(&repo);
        crate::testing::git(&repo, &["remote", "add", "origin", "git@github.com:acme/site.git"]);
        std::fs::write(repo.join(".gitattributes"), "*.psd filter=lfs diff=lfs merge=lfs -text\n").unwrap();
        let checks = run_checks(&ctx, &test_probe(&dir), Some(&repo)).await;
        assert_eq!(by_id(&checks, "safeDirectory").unwrap().status, "ok");
        assert!(by_id(&checks, "ssh").is_some());
        // Either git-lfs is installed here (ok) or the repository needs it (error), never the quiet "info".
        assert!(["ok", "error"].contains(&by_id(&checks, "lfs").unwrap().status.as_str()));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn offers_and_applies_the_long_paths_fix() {
        let dir = TempDir::new("diag-longpaths");
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        let probe = test_probe(&dir);
        let before = by_id(&run_checks(&ctx, &probe, None).await, "longPaths").unwrap();
        assert_eq!(before.status, "warn");
        assert_eq!(before.fix, Some(Fix { id: "enableLongPaths".into(), command: "git config --global core.longpaths true".into() }));
        let after = by_id(&apply_fix(&ctx, &probe, "enableLongPaths", None).await.unwrap(), "longPaths").unwrap();
        assert_eq!((after.status.as_str(), after.fix), ("ok", None));
    }

    #[tokio::test]
    async fn refuses_unknown_fixes() {
        let dir = TempDir::new("diag-fix");
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        assert_eq!(apply_fix(&ctx, &test_probe(&dir), "rm -rf", None).await.unwrap_err(), msg!("diagnostics.unknownFix").into());
    }
}
