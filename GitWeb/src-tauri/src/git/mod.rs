//! Git, run as the `git` program: same behaviour as the user's own git
//! (config, hooks, credential helpers, LFS), nothing reimplemented.
//!
//! Commands that write are serialized per repository, so two of them never
//! race over `.git/index.lock`; reads skip that queue (a status refresh does
//! not wait behind a push) and run with GIT_OPTIONAL_LOCKS=0, so they never
//! take the index lock either.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::OwnedMutexGuard;

use crate::ctx::Ctx;
use crate::error::{AppError, AppResult, Msg};
use crate::ipc::Args;
use crate::msg;
use crate::proc::{self, ChunkFn, RunError, RunOptions};

/// Status, staging, diffs, commits, case collisions, init.
pub mod repo;
/// Branches, worktrees, log and history, commit details, blame, tags, stats, local rebase.
pub mod history;
/// Remotes: clone, fetch, pull, push, upstream, update status, branch integration, identity.
pub mod sync;
/// Merge, revert, conflicts, stashes, repository files, .gitignore, scans.
pub mod ops;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const NETWORK_TIMEOUT: Duration = Duration::from_secs(30 * 60);
// checkout: Git LFS downloads its files during it.
const NETWORK_COMMANDS: [&str; 6] = ["checkout", "clone", "fetch", "lfs", "pull", "push"];

/// Record and field separators for `--format` output.
pub const RS: char = '\x1e';
pub const FS: char = '\x1f';

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GitResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
}

impl GitResult {
    pub fn ok(&self) -> bool {
        self.exit_code == Some(0)
    }
}

#[derive(Default)]
pub struct GitOptions<'a> {
    pub env: HashMap<String, String>,
    pub stdin: Option<String>,
    /// Each stderr chunk as it arrives: git writes progress there.
    pub on_stderr: Option<ChunkFn>,
    /// The process id right after spawn, so the caller can cancel it.
    pub on_spawn: Option<Box<dyn FnOnce(u32) + Send + 'a>>,
}

impl GitOptions<'_> {
    pub fn env(env: HashMap<String, String>) -> Self {
        GitOptions { env, ..Default::default() }
    }

    pub fn stdin(stdin: impl Into<String>) -> Self {
        GitOptions { stdin: Some(stdin.into()), ..Default::default() }
    }
}

/// The queue key: path variants of one folder (slashes, a trailing
/// separator, and on Windows the case) share one queue.
pub fn queue_key(cwd: &Path) -> String {
    let absolute = std::path::absolute(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let text = absolute.to_string_lossy();
    let trimmed = text.trim_end_matches(['/', '\\']);
    if cfg!(windows) {
        trimmed.to_lowercase()
    } else {
        trimmed.to_string()
    }
}

tokio::task_local! {
    /// The queue whose turn `in_one_turn` already holds for the running call.
    static HELD: String;
}

/// `cwd`'s queue. Reached through a link or a junction, it is still the same repository.
fn real_queue_key(cwd: &Path) -> String {
    let real = crate::fsops::fs_realpath(crate::paths::text(cwd));
    queue_key(real.as_ref().map_or(cwd, Path::new))
}

/// Holds `cwd`'s queue for a sequence of commands that must not interleave
/// with any other write (run them with `exec`, which does not queue again).
/// None inside `in_one_turn`, which holds it already.
pub async fn lock(cwd: &Path) -> Option<OwnedMutexGuard<()>> {
    static QUEUES: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(Default::default);
    let key = real_queue_key(cwd);
    if HELD.try_with(|held| *held == key).unwrap_or(false) {
        return None;
    }
    let queue = QUEUES.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entry(key).or_default().clone();
    Some(queue.lock_owned().await)
}

/// Runs `work`, which takes `cwd`'s queue by itself, as part of one single
/// turn. `work` must not wait on a spawned task that uses the queue.
pub async fn in_one_turn<T>(cwd: &Path, work: impl Future<Output = T>) -> T {
    let _turn = lock(cwd).await;
    HELD.scope(real_queue_key(cwd), work).await
}

/// A command that may write: waits its turn in the repository's queue.
pub async fn run<S: AsRef<str>>(args: &[S], cwd: &Path, options: GitOptions<'_>) -> AppResult<GitResult> {
    let _turn = lock(cwd).await;
    exec(args, cwd, options).await
}

/// A read-only command: skips the queue and never takes the index lock.
pub async fn read<S: AsRef<str>>(args: &[S], cwd: &Path) -> AppResult<GitResult> {
    read_with(args, cwd, GitOptions::default()).await
}

pub async fn read_with<S: AsRef<str>>(args: &[S], cwd: &Path, mut options: GitOptions<'_>) -> AppResult<GitResult> {
    options.env.entry("GIT_OPTIONAL_LOCKS".into()).or_insert_with(|| "0".into());
    with_parseable_output(&mut options.env);
    exec(args, cwd, options).await
}

/// The user's display settings that change the output the app parses (colors,
/// `a/` and `b/` missing from a patch, signatures in the log), switched off for
/// this one call. diff.external has no "off" value: patches pass --no-ext-diff.
fn with_parseable_output(env: &mut HashMap<String, String>) {
    const PLAIN: [(&str, &str); 10] = [
        ("color.ui", "false"),
        ("color.diff", "false"),
        ("diff.noprefix", "false"),
        ("diff.mnemonicPrefix", "false"),
        ("diff.srcPrefix", "a/"),
        ("diff.dstPrefix", "b/"),
        ("log.showSignature", "false"),
        ("log.showRoot", "true"),
        // The app reads UTF-8, and names as they are, not as "a\303\247.txt".
        ("i18n.logOutputEncoding", "UTF-8"),
        ("core.quotePath", "false"),
    ];
    // After any the app itself was started with.
    let inherited = std::env::var("GIT_CONFIG_COUNT").ok();
    let first: usize = env.get("GIT_CONFIG_COUNT").or(inherited.as_ref()).and_then(|count| count.parse().ok()).unwrap_or(0);
    for (index, (key, value)) in PLAIN.iter().enumerate() {
        env.insert(format!("GIT_CONFIG_KEY_{}", first + index), key.to_string());
        env.insert(format!("GIT_CONFIG_VALUE_{}", first + index), value.to_string());
    }
    env.insert("GIT_CONFIG_COUNT".into(), (first + PLAIN.len()).to_string());
}

/// Runs `args` on `pathspecs`, given on stdin: a long list ("stage all") does
/// not fit in a Windows command line (32K characters). The caller holds the
/// repository's queue.
pub async fn exec_on_paths(args: &[&str], pathspecs: &[String], cwd: &Path, env: HashMap<String, String>) -> AppResult<GitResult> {
    let args = [args, &["--pathspec-from-file=-", "--pathspec-file-nul"]].concat();
    exec(&args, cwd, GitOptions { env, ..GitOptions::stdin(pathspecs.join("\0")) }).await
}

/// Runs git now, outside the queue: for reads, and for a caller that already
/// holds the repository's `lock`.
pub async fn exec<S: AsRef<str>>(args: &[S], cwd: &Path, options: GitOptions<'_>) -> AppResult<GitResult> {
    let args: Vec<String> = args.iter().map(|arg| arg.as_ref().to_string()).collect();
    let network = args.first().is_some_and(|first| NETWORK_COMMANDS.contains(&first.as_str()));
    let timeout = if network { NETWORK_TIMEOUT } else { DEFAULT_TIMEOUT };
    let mut env = HashMap::from([("GIT_TERMINAL_PROMPT".to_string(), "0".to_string())]);
    env.extend(options.env);
    let run_options = RunOptions {
        cwd: Some(cwd),
        env,
        stdin: options.stdin.map(String::into_bytes),
        timeout: Some(timeout),
        on_stderr: options.on_stderr,
        on_stdout: None,
        on_spawn: options.on_spawn,
    };
    match proc::run("git", &args, run_options).await {
        Ok(output) => Ok(GitResult { stdout: output.stdout, stderr: output.stderr, exit_code: output.exit_code }),
        Err(RunError::TimedOut) => Err(msg!("paths.gitTimedOut", args.join(" "), timeout.as_secs()).into()),
        // The OS says "not found" both when git is not installed and when the
        // folder is gone; tell the two apart.
        Err(RunError::Spawn(err)) if err.kind() == std::io::ErrorKind::NotFound => {
            Err(if cwd.is_dir() { msg!("git.gitNotFound") } else { msg!("git.folderMissing", cwd.to_string_lossy()) }.into())
        }
        Err(RunError::Spawn(err)) => Err(err.into()),
    }
}

/// An error with git's own words when the command failed.
pub fn check<S: AsRef<str>>(result: GitResult, args: &[S]) -> AppResult<GitResult> {
    if result.ok() {
        return Ok(result);
    }
    // A conflict (stash pop) or "nothing to commit" is told on stdout only.
    let said = [result.stderr.trim(), result.stdout.trim()].into_iter().find(|text| !text.is_empty());
    Err(AppError::raw(said.map(str::to_string).unwrap_or_else(|| {
        let args: Vec<&str> = args.iter().map(AsRef::as_ref).collect();
        let code = result.exit_code.map_or("null".to_string(), |code| code.to_string());
        format!("git {} exited with code {code}", args.join(" "))
    })))
}

/// Rejects a value git would parse as an option instead of a name.
/// `label` names the field, e.g. `msg!("git.optionLabel.branchName")`.
pub fn assert_not_option(value: &str, label: Msg) -> AppResult<()> {
    if value.starts_with('-') {
        return Err(msg!("git.optionLikeValue", label).into());
    }
    Ok(())
}

/// The saved GitHub token for an HTTPS GitHub remote, handed to this one
/// invocation as an env-only extraHeader: never written to .git/config or to
/// the argv the OS process list shows. The credential helper is switched off
/// for that host, so a helper holding another token cannot override this one.
/// Other remotes (SSH, other hosts) are left to the user's own setup.
pub async fn auth_env(ctx: &Ctx, remote_url: Option<&str>) -> AppResult<HashMap<String, String>> {
    let Some(remote) = remote_url.filter(|url| url.starts_with("https://")).and_then(crate::remote::parse_github_remote) else {
        return Ok(HashMap::new());
    };
    let Some(token) = crate::credentials::secret(ctx, &crate::remote::credential_key(&remote.host)?).await? else {
        return Ok(HashMap::new());
    };
    let header = format!("Authorization: Basic {}", B64.encode(format!("x-access-token:{token}")));
    Ok(HashMap::from([
        ("GIT_CONFIG_COUNT".into(), "2".into()),
        ("GIT_CONFIG_KEY_0".into(), format!("credential.https://{}.helper", remote.host)),
        ("GIT_CONFIG_VALUE_0".into(), String::new()),
        ("GIT_CONFIG_KEY_1".into(), format!("http.https://{}/.extraHeader", remote.host)),
        ("GIT_CONFIG_VALUE_1".into(), header),
    ]))
}

/// A pathspec that matches this one path: `[ab].txt` or `*.png` are file
/// names here, not globs.
pub fn literal_path(relative_path: &str) -> String {
    format!(":(literal){relative_path}")
}

pub async fn ref_exists(cwd: &Path, reference: &str) -> AppResult<bool> {
    Ok(read(&["rev-parse", "--verify", "--quiet", reference], cwd).await?.ok())
}

/// A branch as an argument for git: in full when a tag has the same name,
/// because git reads the short one as the tag.
pub async fn branch_revision(cwd: &Path, name: &str) -> AppResult<String> {
    let branch = format!("refs/heads/{name}");
    let ambiguous = ref_exists(cwd, &format!("refs/tags/{name}")).await? && ref_exists(cwd, &branch).await?;
    Ok(if ambiguous { branch } else { name.to_string() })
}

/// The repository folder the UI names, as a path.
pub fn cwd_arg(args: &Args<'_>, index: usize) -> AppResult<PathBuf> {
    Ok(PathBuf::from(args.get::<String>(index)?))
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    for answer in [repo::route(ctx, channel, args).await?, history::route(ctx, channel, args).await?] {
        if answer.is_some() {
            return Ok(answer);
        }
    }
    if let Some(answer) = sync::route(ctx, channel, args).await? {
        return Ok(Some(answer));
    }
    ops::route(ctx, channel, args).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[tokio::test]
    async fn says_the_folder_is_gone() {
        let gone = std::env::temp_dir().join(format!("ogd-missing-{}", std::process::id()));
        let err = read(&["status"], &gone).await.unwrap_err();
        assert_eq!(err, msg!("git.folderMissing", gone.to_string_lossy()).into());
    }

    #[tokio::test]
    async fn reports_git_s_own_words_on_failure() {
        let dir = TempDir::new("git-check");
        let result = read(&["rev-parse", "HEAD"], &dir.0).await.unwrap();
        assert!(!result.ok());
        let AppError::Raw(text) = check(result, &["rev-parse", "HEAD"]).unwrap_err() else { panic!() };
        assert!(text.contains("not a git repository"), "{text}");
    }

    #[tokio::test]
    async fn a_conflicted_stash_pop_says_so() {
        let dir = crate::testing::repo("git-stash-conflict");
        crate::testing::commit_file(&dir.0, "a.txt", "a\n", "base");
        std::fs::write(dir.0.join("a.txt"), "b\n").unwrap();
        crate::testing::git(&dir.0, &["stash", "-q"]);
        crate::testing::commit_file(&dir.0, "a.txt", "c\n", "other");
        let result = run(&["stash", "pop"], &dir.0, GitOptions::default()).await.unwrap();
        let AppError::Raw(text) = check(result, &["stash", "pop"]).unwrap_err() else { panic!() };
        assert!(text.contains("CONFLICT"), "{text}");
    }

    #[test]
    fn path_variants_share_a_queue() {
        let base = std::env::temp_dir().join("ogd-queue");
        let variant = format!("{}{}", base.to_string_lossy(), std::path::MAIN_SEPARATOR);
        assert_eq!(queue_key(&base), queue_key(Path::new(&variant)));
        if cfg!(windows) {
            assert_eq!(queue_key(&base), queue_key(Path::new(&base.to_string_lossy().to_uppercase())));
        }
    }

    #[tokio::test]
    async fn writes_to_one_repository_wait_their_turn() {
        let dir = TempDir::new("git-queue");
        let held = lock(&dir.0).await;
        let queued = tokio::spawn({
            let path = dir.0.clone();
            async move { run(&["--version"], &path, GitOptions::default()).await }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!queued.is_finished());
        // A read does not wait.
        assert!(read(&["--version"], &dir.0).await.unwrap().ok());
        drop(held);
        assert!(queued.await.unwrap().unwrap().ok());
    }

    #[tokio::test]
    async fn a_repository_reached_through_a_link_has_the_same_queue() {
        let dir = TempDir::new("git-queue-link");
        let real = PathBuf::from(dir.dir("real"));
        let link = dir.0.join("link");
        crate::testing::link_dir(&real, &link);

        let held = lock(&real).await;
        assert!(tokio::time::timeout(Duration::from_millis(200), lock(&link)).await.is_err());
        drop(held);
        lock(&link).await;
    }

    #[tokio::test]
    async fn only_github_https_remotes_get_a_token() {
        let dir = TempDir::new("git-auth");
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        for url in [None, Some("git@github.com:o/r.git"), Some("https://gitlab.com/o/r.git")] {
            assert!(auth_env(&ctx, url).await.unwrap().is_empty());
        }
    }
}
