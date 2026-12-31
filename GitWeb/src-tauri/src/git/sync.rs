//! Remotes: clone, fetch, pull, push, a fork's upstream, how far each
//! repository sits from its remote (the Start screen), which branches are
//! already integrated, and the identity commits carry.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::join_all;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::{ref_exists, assert_not_option, auth_env, check, cwd_arg, exec, lock, queue_key, read, read_with, run, GitOptions, GitResult, FS};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult, Msg};
use crate::identity::{is_valid_email, is_valid_name, sanitize_profiles, IdentityProfile};
use crate::ipc::{blocking, json, Args};
use crate::proc::{kill_tree, ChunkFn};
use crate::{bail, msg};

/// Answers kept per repository (by queue key) for the life of the process.
type Cache<T> = LazyLock<Mutex<HashMap<String, T>>>;

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid pattern")
}

fn assert_safe_clone_url(url: &str) -> AppResult<()> {
    if url.starts_with('-') {
        bail!(msg!("git.cloneUrlStartsWithDash"));
    }
    if !crate::remote::is_allowed_clone_url(url) {
        bail!(msg!("git.cloneUrlNotAllowed"));
    }
    Ok(())
}

// --- Clone --------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CloneProgress {
    pub destination: String,
    #[cfg_attr(test, ts(type = "'counting' | 'compressing' | 'receiving' | 'resolving' | 'checkingOut'"))]
    pub phase: &'static str,
    pub percent: u64,
    pub objects: u64,
    pub total_objects: u64,
    /// Already formatted by git ("5.43 MiB"); null outside the download phase.
    pub transferred: Option<String>,
    /// Already formatted by git ("1.20 MiB/s"); null outside the download phase.
    pub rate: Option<String>,
}

/// Cancelling is a normal outcome, not an error — real failures still throw.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CloneOutcome {
    pub status: &'static str,
}

// `git clone --progress` writes lines like
//   remote: Counting objects:  45% (556/1234)
//   Receiving objects:  62% (7412/11903), 5.43 MiB | 1.20 MiB/s
// to stderr, separated by \r rather than \n.
static CLONE_PROGRESS: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"^(?:remote:\s*)?(Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Filtering content):\s+([0-9]+)%\s+\(([0-9]+)/([0-9]+)\)(?:,\s+([0-9.]+\s+[KMGT]?i?B))?(?:\s+\|\s+([0-9.]+\s+[KMGT]?i?B/s))?",
    )
});

fn clone_phase(label: &str) -> Option<&'static str> {
    Some(match label {
        "Counting objects" => "counting",
        "Compressing objects" => "compressing",
        "Receiving objects" => "receiving",
        "Resolving deltas" => "resolving",
        // Filtering content: the files Git LFS downloads during the checkout.
        "Updating files" | "Filtering content" => "checkingOut",
        _ => return None,
    })
}

fn parse_progress_record(record: &str, destination: &str) -> Option<CloneProgress> {
    let captures = CLONE_PROGRESS.captures(record)?;
    let number = |i: usize| captures[i].parse::<u64>().ok();
    Some(CloneProgress {
        destination: destination.to_string(),
        phase: clone_phase(&captures[1])?,
        percent: number(2)?,
        objects: number(3)?,
        total_objects: number(4)?,
        transferred: captures.get(5).map(|m| m.as_str().to_string()),
        rate: captures.get(6).map(|m| m.as_str().to_string()),
    })
}

/// What git said besides the progress, so a failed clone shows its reason and
/// not hundreds of percentages.
fn without_progress(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.split(['\r', '\n']).map(str::trim).filter(|line| !line.is_empty() && !CLONE_PROGRESS.is_match(line)).collect();
    lines.join("\n")
}

/// An organization can refuse the app's OAuth token even for its public
/// repositories. Git itself still downloads those, but Git LFS does not.
fn oauth_app_refused(stderr: &str) -> bool {
    stderr.contains("OAuth App access restrictions")
}

/// Splits git's stderr into complete progress records. Chunks arrive on
/// arbitrary boundaries, so the unterminated tail is carried over to the next
/// call.
fn clone_progress_parser(destination: String, on_progress: impl Fn(CloneProgress) + Send + Sync + 'static) -> ChunkFn {
    let pending = Mutex::new(String::new());
    Arc::new(move |chunk: &str| {
        let newest = {
            let mut pending = locked(&pending);
            pending.push_str(chunk);
            let mut records: Vec<&str> = pending.split(['\r', '\n']).collect();
            let tail = records.pop().unwrap_or_default().to_string();
            // Only the newest record matters: the earlier ones in this chunk
            // are already stale by the time the UI would paint them.
            let newest = records.iter().rev().find_map(|record| parse_progress_record(record.trim(), &destination));
            *pending = tail;
            newest
        };
        if let Some(progress) = newest {
            on_progress(progress);
        }
    })
}

/// Clones in flight, so cancel_clone can reach the git process. Keyed by the
/// destination's queue key; `cancelled` is separate because a cancel can land
/// before the process is even spawned (git runs queued per parent folder).
#[derive(Default)]
struct Clones {
    active: HashMap<String, u32>,
    cancelled: HashSet<String>,
}

static CLONES: LazyLock<Mutex<Clones>> = LazyLock::new(Default::default);

/// mkdir -p that says which folder it created first (None when the whole path
/// was there), so a clone that does not happen can take them away again.
fn create_dir_reporting_first(dir: &Path) -> std::io::Result<Option<PathBuf>> {
    let dir = std::path::absolute(dir)?;
    let first = dir.ancestors().take_while(|ancestor| !ancestor.exists()).last().map(Path::to_path_buf);
    std::fs::create_dir_all(&dir)?;
    Ok(first)
}

/// Undoes the mkdir of a clone that did not happen. remove_dir only takes
/// empty folders, so anything else that landed in there meanwhile stays.
fn remove_created_folders(deepest: &Path, first_created: Option<&Path>) {
    let Some(first) = first_created else { return };
    let Ok(mut dir) = std::path::absolute(deepest) else { return };
    while dir.as_os_str().len() >= first.as_os_str().len() {
        // Not empty or still held open: leaving an empty folder behind is harmless.
        if std::fs::remove_dir(&dir).is_err() {
            return;
        }
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => return,
        }
    }
}

/// What was at a clone's destination before it.
#[derive(Clone, Copy)]
enum Destination {
    Missing,
    EmptyFolder,
    InUse,
}

async fn remove_partial_clone(destination: &Path) {
    // The retries cover file handles Windows may not have released yet
    // (git's transport helper dies a moment after git itself).
    for attempt in 1..=6u64 {
        let path = destination.to_string_lossy().into_owned();
        if blocking(move || crate::fsops::fs_rm(path, true, true)).await.is_ok() || attempt == 6 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(200 * attempt)).await;
    }
}

async fn undo_clone(destination: &Path, before: Destination, parent: &Path, first_created: Option<PathBuf>) {
    // Anything already on disk is the user's, not ours to delete.
    match before {
        Destination::Missing => remove_partial_clone(destination).await,
        // The folder stays; what is in it came from the clone.
        Destination::EmptyFolder => {
            for entry in std::fs::read_dir(destination).into_iter().flatten().flatten() {
                remove_partial_clone(&entry.path()).await;
            }
        }
        Destination::InUse => {}
    }
    let parent = parent.to_path_buf();
    blocking(move || remove_created_folders(&parent, first_created.as_deref())).await;
}

/// Clones `url` into `destination`, sending `git:clone-progress` events as git
/// reports them.
pub async fn clone_repository(ctx: &Ctx, url: &str, destination: &str) -> AppResult<CloneOutcome> {
    let trimmed = url.trim();
    assert_safe_clone_url(trimmed)?;

    let target = PathBuf::from(destination);
    let key = queue_key(&target);
    locked(&CLONES).cancelled.remove(&key);
    let before = match std::fs::read_dir(&target).map(|mut entries| entries.next().is_none()) {
        Ok(true) => Destination::EmptyFolder,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Destination::Missing,
        _ => Destination::InUse,
    };

    // Runs from the destination's parent since the target folder may not exist yet.
    let parent = match target.parent() {
        Some(parent) if parent.as_os_str().is_empty() => PathBuf::from("."),
        Some(parent) => parent.to_path_buf(),
        None => target.clone(),
    };
    let folder_name = target.components().next_back().map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
    let env = auth_env(ctx, Some(trimmed)).await?;
    let emitter = ctx.clone();
    let on_stderr = clone_progress_parser(destination.to_string(), move |progress| emitter.emit("git:clone-progress", progress));
    // Git runs from the parent, so it has to exist (e.g. a new account's folder).
    let first_created = {
        let parent = parent.clone();
        blocking(move || create_dir_reporting_first(&parent)).await?
    };

    let on_spawn = || {
        let spawn_key = key.clone();
        Box::new(move |pid: u32| {
            let mut clones = locked(&CLONES);
            // A cancel that arrived while this clone waited in the per-folder
            // queue has no process to kill yet: honour it as soon as one exists.
            if clones.cancelled.contains(&spawn_key) {
                drop(clones);
                kill_tree(pid);
            } else {
                clones.active.insert(spawn_key, pid);
            }
        })
    };
    let has_token = !env.is_empty();
    // `--progress` is required: git stays silent when stderr is a pipe rather
    // than a TTY. `--` keeps the URL and folder name from being read as options.
    let options = GitOptions { env, stdin: None, on_stderr: Some(on_stderr.clone()), on_spawn: Some(on_spawn()) };
    let mut result = run(&["clone", "--progress", "--", trimmed, &folder_name], &parent, options).await;
    // The history is already here when only LFS was refused (a clone that
    // fails earlier leaves no folder): finish the checkout without the token.
    if has_token && target.join(".git").exists() && matches!(&result, Ok(r) if !r.ok() && oauth_app_refused(&r.stderr)) {
        let options = GitOptions { on_stderr: Some(on_stderr), on_spawn: Some(on_spawn()), ..Default::default() };
        result = run(&["checkout", "--progress", "--force", "HEAD"], &target, options).await;
    }
    locked(&CLONES).active.remove(&key);
    let result = match result {
        Ok(result) => result,
        Err(err) => {
            // Timed out (git was killed mid-clone) or never spawned: same cleanup as a cancel.
            undo_clone(&target, before, &parent, first_created).await;
            return Err(err);
        }
    };

    if locked(&CLONES).cancelled.remove(&key) {
        undo_clone(&target, before, &parent, first_created).await;
        return Ok(CloneOutcome { status: "cancelled" });
    }

    let result = GitResult { stderr: without_progress(&result.stderr), ..result };
    if let Err(err) = check(result, &["clone", trimmed]) {
        blocking(move || remove_created_folders(&parent, first_created.as_deref())).await;
        return Err(err);
    }
    Ok(CloneOutcome { status: "ok" })
}

pub async fn cancel_clone(destination: &str) {
    let key = queue_key(Path::new(destination));
    let pid = {
        let mut clones = locked(&CLONES);
        clones.cancelled.insert(key.clone());
        clones.active.get(&key).copied()
    };
    if let Some(pid) = pid {
        blocking(move || kill_tree(pid)).await;
    }
}

// --- A fork's upstream ----------------------------------------------------------

/// Where a fork's clone stands against its original (the `upstream` remote).
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct UpstreamStatus {
    pub url: String,
    /// "owner/repo" when the URL is a GitHub one.
    pub full_name: Option<String>,
    /// The original's main branch, and the local branch kept in step with it.
    pub branch: String,
    /// Commits on the original's branch that the local one does not have yet.
    pub behind: u64,
    /// Commits on the local branch that the original does not have.
    pub ahead: u64,
    /// The local branch exists (a fork's clone has it; a stray remote may not).
    pub has_local_branch: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct UpstreamSyncResult {
    pub branch: String,
    /// How many of the original's commits came in.
    pub brought: u64,
    /// The fork on GitHub (origin) got them too.
    pub pushed: bool,
    /// Why sending them to origin failed; the local branch is updated anyway.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub push_error: Option<String>,
}

/// Links a fork's clone to the repository it came from: `upstream`, the name
/// GitHub's own docs and most tools expect, then fetches it so its branches
/// show up. An `upstream` the clone already has is the user's and is kept.
pub async fn add_upstream_remote(ctx: &Ctx, cwd: &Path, url: &str, branch: Option<&str>) -> AppResult<()> {
    let trimmed = url.trim();
    assert_safe_clone_url(trimmed)?;
    let branch = branch.filter(|b| !b.is_empty());
    if let Some(branch) = branch {
        assert_not_option(branch, msg!("git.labels.branchName"))?;
    }
    if get_remote_url(cwd, "upstream", false).await?.is_some() {
        return Ok(());
    }
    // Only the original's main branch: that is what a fork keeps in step with,
    // and a busy project's hundreds of branches would flood the branch menu.
    let add = match branch {
        Some(branch) => vec!["remote", "add", "-t", branch, "upstream", trimmed],
        None => vec!["remote", "add", "upstream", trimmed],
    };
    check(run(&add, cwd, GitOptions::default()).await?, &["remote", "add", "upstream"])?;
    fetch_upstream(ctx, cwd).await?;
    // Records which branch is the original's main one (needs the fetched ref).
    if let Some(branch) = branch {
        check(run(&["remote", "set-head", "upstream", branch], cwd, GitOptions::default()).await?, &["remote", "set-head"])?;
    }
    Ok(())
}

/// Fetches the `upstream` remote, with the stored GitHub token when it is a GitHub HTTPS URL.
pub async fn fetch_upstream(ctx: &Ctx, cwd: &Path) -> AppResult<()> {
    let Some(url) = get_remote_url(cwd, "upstream", false).await? else { return Ok(()) };
    let env = auth_env(ctx, Some(&url)).await?;
    check(run(&["fetch", "--prune", "upstream"], cwd, GitOptions::env(env)).await?, &["fetch", "upstream"])?;
    Ok(())
}

/// The original's main branch: what `upstream/HEAD` points at, else the first
/// of main/master the remote has. None when upstream was never fetched.
async fn upstream_branch(cwd: &Path) -> AppResult<Option<String>> {
    let head = read(&["symbolic-ref", "--short", "refs/remotes/upstream/HEAD"], cwd).await?;
    let named = if head.ok() {
        let trimmed = head.stdout.trim();
        trimmed.strip_prefix("upstream/").unwrap_or(trimmed).to_string()
    } else {
        String::new()
    };
    if !named.is_empty() && ref_exists(cwd, &format!("refs/remotes/upstream/{named}")).await? {
        return Ok(Some(named));
    }
    for candidate in ["main", "master"] {
        if ref_exists(cwd, &format!("refs/remotes/upstream/{candidate}")).await? {
            return Ok(Some(candidate.to_string()));
        }
    }
    Ok(None)
}

/// How the local copy of the original's main branch compares with it, from
/// what was last fetched (no network). None when there is no `upstream`
/// remote or it was never fetched.
pub async fn get_upstream_status(cwd: &Path) -> AppResult<Option<UpstreamStatus>> {
    let Some(url) = get_remote_url(cwd, "upstream", false).await? else { return Ok(None) };
    let Some(branch) = upstream_branch(cwd).await? else { return Ok(None) };
    let full_name = crate::remote::parse_github_remote(&url).map(|github| format!("{}/{}", github.owner, github.repo));

    let has_local_branch = ref_exists(cwd, &format!("refs/heads/{branch}")).await?;
    if !has_local_branch {
        return Ok(Some(UpstreamStatus { url, full_name, branch, behind: 0, ahead: 0, has_local_branch }));
    }
    let range = format!("refs/heads/{branch}...refs/remotes/upstream/{branch}");
    let counts = check(read(&["rev-list", "--left-right", "--count", &range], cwd).await?, &["rev-list"])?;
    let mut numbers = counts.stdout.split_whitespace().map(|n| n.parse::<u64>().unwrap_or(0));
    let (ahead, behind) = (numbers.next().unwrap_or(0), numbers.next().unwrap_or(0));
    Ok(Some(UpstreamStatus { url, full_name, branch, behind, ahead, has_local_branch }))
}

/// GitHub's "Sync fork", done locally: fetches the original, moves the local
/// main branch forward to it, then sends it to the fork (origin). Only a fast-
/// forward: when the local branch has commits of its own, nothing is merged
/// and the user decides. A failed send keeps the local update.
pub async fn sync_with_upstream(ctx: &Ctx, cwd: &Path) -> AppResult<UpstreamSyncResult> {
    fetch_upstream(ctx, cwd).await?;
    // From here on in one turn: a checkout in between would bring the
    // original's commits into another branch.
    let _turn = lock(cwd).await;
    let Some(status) = get_upstream_status(cwd).await? else { bail!(msg!("git.upstreamMissing")) };
    let UpstreamStatus { branch, behind, ahead, has_local_branch, .. } = status;
    if !has_local_branch {
        bail!(msg!("git.upstreamNoLocalBranch", branch));
    }
    if behind == 0 {
        return Ok(UpstreamSyncResult { branch, brought: 0, pushed: false, push_error: None });
    }
    if ahead > 0 {
        bail!(msg!("git.upstreamDiverged", branch, ahead, behind));
    }

    let remote_ref = format!("refs/remotes/upstream/{branch}");
    if super::history::current_branch(cwd).await?.as_ref() == Some(&branch) {
        // Checked out: a fast-forward merge also updates the files, and git
        // refuses it if that would overwrite local changes.
        super::ops::assert_keeps_ignored_files(cwd, &format!("HEAD..{remote_ref}")).await?;
        check(exec(&["merge", "--ff-only", &remote_ref], cwd, GitOptions::default()).await?, &["merge", "--ff-only"])?;
    } else {
        // Not checked out: move the branch without touching the working tree.
        // A fetch into a branch refuses anything but a fast-forward.
        let refspec = format!("{remote_ref}:refs/heads/{branch}");
        check(exec(&["fetch", ".", &refspec], cwd, GitOptions::default()).await?, &["fetch", "."])?;
    }

    let Some(origin) = get_remote_url(cwd, "origin", false).await? else {
        return Ok(UpstreamSyncResult { branch, brought: behind, pushed: false, push_error: None });
    };
    let env = auth_env(ctx, Some(&origin)).await?;
    let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
    let push = exec(&["push", "origin", &refspec], cwd, GitOptions::env(env)).await?;
    if push.ok() {
        return Ok(UpstreamSyncResult { branch, brought: behind, pushed: true, push_error: None });
    }
    let output = if push.stderr.is_empty() { &push.stdout } else { &push.stderr };
    Ok(UpstreamSyncResult { branch, brought: behind, pushed: false, push_error: Some(output.trim().to_string()) })
}

// --- Remote URL, fetch, pull -------------------------------------------------------

/// The remote's URL, or None. `strict` keeps None for a repository without
/// that remote (git exits 2) and fails when the folder could not be read at
/// all (128: not there, not a repository, refused), which a caller that
/// remembers the answer must not take for "no remote".
pub async fn get_remote_url(cwd: &Path, remote_name: &str, strict: bool) -> AppResult<Option<String>> {
    assert_not_option(remote_name, msg!("git.optionLabel.remoteName"))?;
    let result = read(&["remote", "get-url", remote_name], cwd).await?;
    if strict && !result.ok() && result.exit_code != Some(2) {
        let stderr = result.stderr.trim();
        let code = result.exit_code.map_or("null".to_string(), |code| code.to_string());
        bail!(if stderr.is_empty() { format!("git remote get-url: {code}") } else { stderr.to_string() });
    }
    if !result.ok() {
        return Ok(None);
    }
    Ok(Some(result.stdout.trim().to_string()).filter(|url| !url.is_empty()))
}

pub async fn origin_auth_env(ctx: &Ctx, cwd: &Path) -> AppResult<HashMap<String, String>> {
    auth_env(ctx, get_remote_url(cwd, "origin", false).await?.as_deref()).await
}

pub async fn fetch_remote(ctx: &Ctx, cwd: &Path) -> AppResult<()> {
    let env = origin_auth_env(ctx, cwd).await?;
    // --prune drops origin/* refs of branches deleted on the remote (by a
    // merged PR, a teammate), which otherwise linger in the branch menu forever.
    check(run(&["fetch", "--prune"], cwd, GitOptions::env(env.clone())).await?, &["fetch"])?;
    // That was the current branch's own remote. What the app compares with is
    // origin/<default>, so origin is fetched too when it is another one.
    if let (Some(branch), _) = super::history::read_branch_and_head(cwd).await? {
        let remote = read(&["config", "--get", &format!("branch.{branch}.remote")], cwd).await?;
        let remote = remote.stdout.trim();
        if !remote.is_empty() && remote != "origin" && get_remote_url(cwd, "origin", false).await?.is_some() {
            // Best effort: an origin that is gone (a deleted fork) must not
            // turn the fetch that just worked into a failure.
            run(&["fetch", "--prune", "origin"], cwd, GitOptions::env(env)).await?;
        }
    }
    Ok(())
}

/// A check for incoming commits that updates no local state, unlike fetch_remote.
pub async fn fetch_dry_run(ctx: &Ctx, cwd: &Path) -> AppResult<GitResult> {
    let env = origin_auth_env(ctx, cwd).await?;
    run(&["fetch", "--dry-run"], cwd, GitOptions::env(env)).await
}

/// Whether writing files downloads LFS ones with the app's login: without a
/// token there is nothing to refuse; without the filter (or with
/// `git lfs install --skip-smudge`) nothing is downloaded.
async fn downloads_lfs(cwd: &Path, env: &HashMap<String, String>) -> AppResult<bool> {
    let filter = read(&["config", "--get", "filter.lfs.process"], cwd).await?;
    Ok(!env.is_empty() && filter.ok() && !filter.stdout.contains("--skip"))
}

/// Brings in the LFS files a pull is about to write. A pull whose LFS download
/// is refused stops with the working tree half updated and cannot be repeated,
/// so the refusal has to be found, and worked around, before it starts.
/// Some(result) when they were refused without the token too.
async fn fetch_lfs_before_pull(cwd: &Path, env: &HashMap<String, String>) -> AppResult<Option<GitResult>> {
    if !downloads_lfs(cwd, env).await? {
        return Ok(None);
    }
    // Any other failure here is left for the pull itself to report.
    if !exec(&["fetch"], cwd, GitOptions::env(env.clone())).await?.ok() {
        return Ok(None);
    }
    download_lfs(cwd, env, "@{upstream}").await
}

/// Before a switch to `target`. A saved login that cannot be read counts as
/// none: the switch itself needs no login.
pub async fn prepare_checkout(ctx: &Ctx, cwd: &Path, target: &str) -> AppResult<()> {
    fetch_lfs_before_checkout(cwd, &origin_auth_env(ctx, cwd).await.unwrap_or_default(), target).await
}

/// The same for a switch to `target`, which has no login of its own either.
async fn fetch_lfs_before_checkout(cwd: &Path, env: &HashMap<String, String>, target: &str) -> AppResult<()> {
    assert_not_option(target, msg!("git.optionLabel.branchName"))?;
    // Most repositories have no LFS files, and this is far quicker than asking git-lfs.
    if !downloads_lfs(cwd, env).await? || !read(&["grep", "-q", "-e", "filter=lfs", target, "--", "*.gitattributes"], cwd).await?.ok() {
        return Ok(());
    }
    if let Some(refused) = download_lfs(cwd, env, target).await? {
        check(refused, &["lfs", "fetch"])?;
    }
    Ok(())
}

/// Downloads the LFS files that differ between HEAD and `target`, without the
/// token when the organization refuses it. Some(result) when refused both ways.
async fn download_lfs(cwd: &Path, env: &HashMap<String, String>, target: &str) -> AppResult<Option<GitResult>> {
    let changed = read(&["lfs", "ls-files", "--name-only", "HEAD", target], cwd).await?;
    if !changed.ok() || changed.stdout.trim().is_empty() {
        return Ok(None);
    }
    let download = ["lfs", "fetch", "origin", target];
    let with_token = exec(&download, cwd, GitOptions::env(env.clone())).await?;
    if with_token.ok() || !oauth_app_refused(&with_token.stderr) {
        return Ok(None);
    }
    let without_token = exec(&download, cwd, GitOptions::default()).await?;
    Ok((!without_token.ok()).then_some(without_token))
}

/// Every pull goes through here, with the remote's `auth_env`. The caller
/// holds the repository's queue.
async fn run_pull(args: &[&str], cwd: &Path, env: &HashMap<String, String>) -> AppResult<GitResult> {
    if let Some(refused) = fetch_lfs_before_pull(cwd, env).await? {
        return Ok(refused);
    }
    exec(args, cwd, GitOptions::env(env.clone())).await
}

/// A pull can legitimately "fail" with exit code 1 on conflicts: that is a
/// state the UI reads from status afterwards, so the result is returned.
pub async fn pull(ctx: &Ctx, cwd: &Path) -> AppResult<GitResult> {
    let env = origin_auth_env(ctx, cwd).await?;
    let _turn = lock(cwd).await;
    super::ops::assert_keeps_ignored_files(cwd, "HEAD...@{upstream}").await?;
    run_pull(&["pull"], cwd, &env).await
}

// --- The remote's default branch -------------------------------------------------

// The remote's default branch practically never changes for a given clone, and
// resolving it can cost a network round-trip, so successful answers are kept
// for the life of the process (failures are not, so a repository checked while
// offline can still resolve later).
static DEFAULT_BRANCHES: Cache<String> = LazyLock::new(Default::default);
/// The remote branches known when the remote answered without naming a default
/// one (an empty repository, a --single-branch clone): asked again once they
/// change, not on every check.
static NO_DEFAULT_BRANCH: Cache<String> = LazyLock::new(Default::default);

async fn read_origin_head(cwd: &Path) -> AppResult<Option<String>> {
    let result = read(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd).await?;
    if !result.ok() {
        return Ok(None);
    }
    let value = result.stdout.trim(); // "origin/main"
    // The remote renamed its default branch: after a --prune this still names
    // the old one, which is gone.
    if !ref_exists(cwd, &format!("refs/remotes/{value}")).await? {
        return Ok(None);
    }
    Ok(Some(value.strip_prefix("origin/").unwrap_or(value).to_string()).filter(|name| !name.is_empty()))
}

/// The remote's default branch ('main', 'master'...) without `origin/`.
/// Nothing guarantees refs/remotes/origin/HEAD exists (`--single-branch`
/// clones and clones made by older git often lack it), so this falls back to
/// asking the remote, then to probing the conventional names.
pub async fn resolve_default_branch(ctx: &Ctx, cwd: &Path) -> AppResult<Option<String>> {
    let key = queue_key(cwd);
    let cached = locked(&DEFAULT_BRANCHES).get(&key).cloned();
    if let Some(cached) = cached {
        if ref_exists(cwd, &format!("refs/remotes/origin/{cached}")).await? {
            return Ok(Some(cached));
        }
    }

    let mut name = read_origin_head(cwd).await?;
    if name.is_none() {
        let known = read(&["for-each-ref", "--format=%(refname)", "refs/remotes/origin"], cwd).await?.stdout;
        let asked = locked(&NO_DEFAULT_BRANCH).get(&key) == Some(&known);
        if !asked {
            // Asks the remote and writes refs/remotes/origin/HEAD, so at most one
            // network round-trip per repository per process.
            let env = origin_auth_env(ctx, cwd).await?;
            let answer = run(&["remote", "set-head", "origin", "--auto"], cwd, GitOptions::env(env)).await?;
            name = read_origin_head(cwd).await?;
            // 128 is a remote that could not be reached: worth asking again.
            if name.is_none() && answer.exit_code == Some(1) {
                locked(&NO_DEFAULT_BRANCH).insert(key.clone(), known);
            }
        }
    }
    if name.is_none() {
        for candidate in ["main", "master"] {
            if ref_exists(cwd, &format!("refs/remotes/origin/{candidate}")).await? {
                name = Some(candidate.to_string());
                break;
            }
        }
    }
    if let Some(name) = &name {
        locked(&DEFAULT_BRANCHES).insert(key, name.clone());
    }
    Ok(name)
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Counts {
    ahead: u64,
    behind: u64,
}

// `rev-list --left-right --count A...B` prints "<ahead>\t<behind>": both
// counts from a single invocation.
async fn count_ahead_behind(cwd: &Path, left: &str, right: &str) -> AppResult<Option<Counts>> {
    let result = read(&["rev-list", "--left-right", "--count", &format!("{left}...{right}")], cwd).await?;
    if !result.ok() {
        return Ok(None);
    }
    let mut numbers = result.stdout.split_whitespace().map(|n| n.parse::<u64>().ok());
    Ok(match (numbers.next().flatten(), numbers.next().flatten()) {
        (Some(ahead), Some(behind)) => Some(Counts { ahead, behind }),
        _ => None,
    })
}

/// The first non-blank line of git's output.
pub fn first_line(value: &str) -> Option<&str> {
    value.split('\n').map(str::trim).find(|line| !line.is_empty())
}

/// The first non-blank line of git's output, else `fallback`.
pub fn first_error_line(value: &str, fallback: Msg) -> Value {
    match first_line(value) {
        Some(line) => json!(line),
        None => json!(fallback),
    }
}

// --- Update status (the Start screen) -----------------------------------------------

// The Start screen re-checks every recent repository every few seconds. Two of
// its git calls rarely change between ticks, so they are kept briefly:
// - the origin URL, until .git/config changes (adding, removing or re-pointing
//   a remote always rewrites it; a worktree, whose .git is a file, is simply
//   not cached);
// - the last commit and the ahead/behind counts, keyed by the exact commits
//   compared and computed from those same object ids: one for-each-ref replaces
//   four log/rev-list/rev-parse calls until any of those refs moves.
// git status itself is never cached: it is what sees files edited elsewhere.
/// Remote URL and the .git/config stamp it was read at.
static REMOTE_URLS: Cache<(Option<String>, String)> = LazyLock::new(Default::default);
/// Comparison and the ref fingerprint it was counted at.
static COMPARISONS: Cache<(String, DefaultComparison)> = LazyLock::new(Default::default);

#[derive(Clone, Debug)]
struct DefaultComparison {
    last_commit: Option<LastCommit>,
    vs_head: Option<Counts>,
    has_local_default: bool,
    vs_local_default: Option<Counts>,
}

pub async fn get_remote_url_for_polling(cwd: &Path) -> AppResult<Option<String>> {
    let key = queue_key(cwd);
    let stamp = std::fs::metadata(cwd.join(".git").join("config")).ok().map(|meta| {
        let modified = meta.modified().ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).unwrap_or_default();
        format!("{}:{}", modified.as_nanos(), meta.len())
    });
    if let Some(stamp) = &stamp {
        if let Some((url, cached)) = locked(&REMOTE_URLS).get(&key) {
            if cached == stamp {
                return Ok(url.clone());
            }
        }
    }
    let url = get_remote_url(cwd, "origin", false).await?;
    match stamp {
        Some(stamp) => locked(&REMOTE_URLS).insert(key, (url.clone(), stamp)),
        None => locked(&REMOTE_URLS).remove(&key),
    };
    Ok(url)
}

async fn compare_with_default(cwd: &Path, current_branch: Option<&str>, local_ref: &str, remote_ref: &str) -> AppResult<DefaultComparison> {
    let cache_key = queue_key(cwd);
    let head_ref = current_branch.filter(|b| !b.is_empty() && *b != "HEAD").map(|b| format!("refs/heads/{b}"));
    let mut snapshot: Option<(HashMap<String, String>, String)> = None;
    if let Some(head_ref) = &head_ref {
        let mut refs: Vec<&str> = Vec::new();
        for r in [head_ref.as_str(), local_ref, remote_ref] {
            if !refs.contains(&r) {
                refs.push(r);
            }
        }
        let mut args = vec!["for-each-ref", "--format=%(refname) %(objectname)"];
        args.extend(&refs);
        let listed = read(&args, cwd).await?;
        if listed.ok() {
            // for-each-ref matches by prefix, so keep exact names only.
            let mut found = HashMap::new();
            for line in listed.stdout.split('\n') {
                let mut fields = line.trim().split(' ');
                if let (Some(name), Some(id)) = (fields.next(), fields.next()) {
                    if !name.is_empty() && !id.is_empty() && refs.contains(&name) {
                        found.insert(name.to_string(), id.to_string());
                    }
                }
            }
            // Unborn current branch: nothing stable to key on.
            if found.contains_key(head_ref) {
                let fingerprint = [head_ref.as_str(), local_ref, remote_ref]
                    .iter()
                    .map(|r| format!("{r}={}", found.get(*r).map_or("-", String::as_str)))
                    .collect::<Vec<_>>()
                    .join(" ");
                snapshot = Some((found, fingerprint));
            }
        }
    }

    if let (Some(head_ref), Some((ids, fingerprint))) = (&head_ref, &snapshot) {
        if let Some((key, result)) = locked(&COMPARISONS).get(&cache_key) {
            if key == fingerprint {
                return Ok(result.clone());
            }
        }
        // Count against the very ids the key was built from, so a ref moving
        // mid-check can never file new counts under the old key.
        let head = &ids[head_ref];
        let remote = ids.get(remote_ref).map_or(remote_ref, String::as_str);
        let local = ids.get(local_ref);
        let (last_commit, vs_head, vs_local_default) =
            tokio::try_join!(read_last_commit(cwd, head), count_ahead_behind(cwd, head, remote), async {
                match local {
                    Some(local) => count_ahead_behind(cwd, local, remote).await,
                    None => Ok(None),
                }
            })?;
        let result = DefaultComparison { last_commit, vs_head, has_local_default: local.is_some(), vs_local_default };
        locked(&COMPARISONS).insert(cache_key, (fingerprint.clone(), result.clone()));
        return Ok(result);
    }

    // Detached or unborn HEAD: the uncached path. A missing local default just
    // makes its rev-list fail (None), so all of them can run at once.
    let (last_commit, vs_head, has_local_default, vs_local_raw) = tokio::try_join!(
        read_last_commit(cwd, "HEAD"),
        count_ahead_behind(cwd, "HEAD", remote_ref),
        ref_exists(cwd, local_ref),
        count_ahead_behind(cwd, local_ref, remote_ref)
    )?;
    locked(&COMPARISONS).remove(&cache_key);
    Ok(DefaultComparison { last_commit, vs_head, has_local_default, vs_local_default: if has_local_default { vs_local_raw } else { None } })
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LastCommit {
    pub date: String,
    pub subject: String,
}

/// `rev`'s subject and committer date, or None on an unborn branch.
async fn read_last_commit(cwd: &Path, rev: &str) -> AppResult<Option<LastCommit>> {
    let result = read(&["log", "-1", "--format=%cI%x00%s", rev, "--"], cwd).await?;
    if !result.ok() {
        return Ok(None);
    }
    let mut fields = result.stdout.trim().split('\0');
    let date = fields.next().unwrap_or_default();
    let subject = fields.next().unwrap_or_default();
    Ok((!date.is_empty()).then(|| LastCommit { date: date.to_string(), subject: subject.to_string() }))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepoUpdateStatus {
    /// HEAD's subject and committer date (ISO) — the row's "last activity".
    #[cfg_attr(test, ts(inline))]
    pub last_commit: Option<LastCommit>,
    /// Branch currently checked out, or null when detached / no commits yet.
    pub branch: Option<String>,
    /// Remote default branch name without the `origin/` prefix ('main', 'master', …).
    pub default_branch: Option<String>,
    /// HEAD..origin/<default> — the headline "N commits behind main" number.
    pub behind_default: u64,
    /// origin/<default>..HEAD
    pub ahead_of_default: u64,
    pub has_local_default: bool,
    /// <default>..origin/<default> — what a fast-forward would actually bring in.
    pub local_default_behind: u64,
    /// origin/<default>..<default> — non-zero means the local default diverged.
    pub local_default_ahead: u64,
    /// Current branch vs its own upstream (kept from the previous behaviour).
    pub ahead: u64,
    pub behind: u64,
    pub local_changes: usize,
    /// True when the local default branch can be advanced by a pure fast-forward.
    pub can_fast_forward: bool,
    #[cfg_attr(test, ts(type = "'upToDate' | 'behind' | 'diverged' | 'noRemote' | 'noDefaultBranch' | 'failed'"))]
    pub state: &'static str,
    #[cfg_attr(test, ts(as = "String"))]
    pub message: Value,
}

/// How far this repository sits from `origin/<default branch>`. With `fetch`
/// it refreshes the remote-tracking refs first (working tree untouched),
/// which is what makes the counts trustworthy.
pub async fn get_repo_update_status(ctx: &Ctx, cwd: &Path, fetch: bool) -> AppResult<RepoUpdateStatus> {
    // All read-only and outside the repository's queue, so they can overlap.
    let (status, remote_url) = tokio::try_join!(super::repo::get_status(cwd), get_remote_url_for_polling(cwd))?;
    let mut answer = RepoUpdateStatus {
        last_commit: None,
        branch: status.branch,
        default_branch: None,
        behind_default: 0,
        ahead_of_default: 0,
        has_local_default: false,
        local_default_behind: 0,
        local_default_ahead: 0,
        ahead: status.ahead,
        behind: status.behind,
        local_changes: status.entries.len(),
        can_fast_forward: false,
        state: "noRemote",
        message: json!(msg!("git.noRemote")),
    };
    if remote_url.is_none() {
        answer.last_commit = read_last_commit(cwd, "HEAD").await?;
        return Ok(answer);
    }

    if fetch {
        if let Err(err) = fetch_remote(ctx, cwd).await {
            answer.last_commit = read_last_commit(cwd, "HEAD").await?;
            answer.state = "failed";
            answer.message = match err {
                AppError::Raw(text) => first_error_line(&text, msg!("git.fetchFailed")),
                other => other.to_value(),
            };
            return Ok(answer);
        }
    }

    let Some(default_branch) = resolve_default_branch(ctx, cwd).await? else {
        answer.last_commit = read_last_commit(cwd, "HEAD").await?;
        answer.state = "noDefaultBranch";
        answer.message = json!(msg!("git.noDefaultBranchDetected"));
        return Ok(answer);
    };

    let remote_ref = format!("refs/remotes/origin/{default_branch}");
    let local_ref = format!("refs/heads/{default_branch}");
    let comparison = compare_with_default(cwd, answer.branch.as_deref(), &local_ref, &remote_ref).await?;

    let behind_default = comparison.vs_head.map_or(0, |c| c.behind);
    let local_default_behind = comparison.vs_local_default.map_or(0, |c| c.behind);
    let local_default_ahead = comparison.vs_local_default.map_or(0, |c| c.ahead);
    let diverged = local_default_behind > 0 && local_default_ahead > 0;
    answer.state = if diverged {
        "diverged"
    } else if behind_default > 0 {
        "behind"
    } else {
        "upToDate"
    };
    answer.message = if diverged {
        json!(msg!("git.localDefaultDivergedDetail", default_branch, local_default_ahead, local_default_behind))
    } else if behind_default > 0 {
        let behind = msg!("git.behindDefault", behind_default, default_branch);
        if comparison.has_local_default {
            json!(behind)
        } else {
            json!(msg!("sentences", behind, msg!("git.noLocalDefaultToAdvance", default_branch)))
        }
    } else {
        json!(msg!("git.upToDateWith", default_branch))
    };
    answer.last_commit = comparison.last_commit;
    answer.default_branch = Some(default_branch);
    answer.behind_default = behind_default;
    answer.ahead_of_default = comparison.vs_head.map_or(0, |c| c.ahead);
    answer.has_local_default = comparison.has_local_default;
    answer.local_default_behind = local_default_behind;
    answer.local_default_ahead = local_default_ahead;
    answer.can_fast_forward = local_default_behind > 0 && local_default_ahead == 0;
    Ok(answer)
}

// --- Branch integration ------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BranchIntegration {
    /// "feature/x" for a local branch, "origin/feature/x" for a remote one.
    pub name: String,
    /// A remote-tracking branch with no local branch of the same name.
    pub remote_only: bool,
    pub is_current: bool,
    /// Upstream of a local branch ("origin/feature/x"), or null when it was never published.
    pub upstream: Option<String>,
    /// The upstream is configured but no longer exists on the remote.
    pub upstream_gone: bool,
    /// Commits on the branch that are not reachable from the base.
    pub ahead: u64,
    /// Commits on the base that the branch does not have.
    pub behind: u64,
    /// Short hash of the branch tip — enough to recreate it after a delete.
    pub tip: String,
    pub last_commit_date: String,
    pub last_commit_summary: String,
    #[cfg_attr(test, ts(type = "'merged' | 'equivalent' | 'unmerged'"))]
    pub state: &'static str,
    /// For 'equivalent': the base commit that carries the same changes.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub equivalent_commit: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BranchIntegrationReport {
    /// The ref everything was compared against, e.g. "origin/main" or "main".
    pub base: String,
    /// Branch names that can never be deleted through the agent (lowercase).
    pub protected_names: Vec<String>,
    pub branches: Vec<BranchIntegration>,
}

struct Base {
    reference: String,
    label: String,
}

// Explicit base first as typed, then the remote's view of it (what PRs merge
// into), then the local branch. Without a remote, falls back to main/master.
async fn resolve_integration_base(ctx: &Ctx, cwd: &Path, requested: Option<&str>) -> AppResult<Base> {
    let wanted = requested.map(str::trim).filter(|w| !w.is_empty());
    if let Some(wanted) = wanted {
        assert_not_option(wanted, msg!("git.optionLabel.baseBranch"))?;
    }
    let names = match wanted {
        Some(wanted) => vec![wanted.to_string()],
        None => vec![resolve_default_branch(ctx, cwd).await?.unwrap_or_else(|| "main".into()), "master".into()],
    };
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| regex(r"^refs/(heads|remotes)/"));
    for name in &names {
        for reference in [format!("refs/remotes/origin/{name}"), format!("refs/heads/{name}"), format!("refs/remotes/{name}")] {
            if ref_exists(cwd, &reference).await? {
                let label = PREFIX.replace(&reference, "").into_owned();
                return Ok(Base { reference, label });
            }
        }
    }
    bail!(msg!("git.baseBranchNotFound", names[0]))
}

/// patch-id → commit, in the order the ids first appeared.
#[derive(Clone, Default)]
struct PatchIds {
    order: Vec<String>,
    commits: HashMap<String, String>,
}

impl PatchIds {
    fn insert(&mut self, id: &str, commit: &str) {
        if self.commits.insert(id.to_string(), commit.to_string()).is_none() {
            self.order.push(id.to_string());
        }
    }
}

// `git patch-id` hashes a diff independently of the commit carrying it, so the
// same changes hash the same after a squash or rebase merge. --verbatim, not
// --stable: --stable ignores whitespace, which would call a branch whose
// remaining changes are whitespace-only "integrated" and let it be deleted.
// The commit is all zeros when fed a plain diff.
// The diffs it is fed show every change: a textconv (Git for Windows sets one
// for .docx and .pdf) or diff.submodule=log would leave out a commit that only
// changes formatting or a submodule, and the branch would pass without it.
const PATCH_ID_DIFF: [&str; 4] = ["--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short"];

async fn patch_ids(cwd: &Path, patch: &str) -> AppResult<PatchIds> {
    let mut ids = PatchIds::default();
    if patch.trim().is_empty() {
        return Ok(ids);
    }
    let result = exec(&["patch-id", "--verbatim"], cwd, GitOptions::stdin(patch)).await?;
    if !result.ok() {
        return Ok(ids);
    }
    for line in result.stdout.split('\n') {
        let mut fields = line.split_whitespace();
        if let (Some(id), Some(commit)) = (fields.next(), fields.next()) {
            ids.insert(id, commit);
        }
    }
    Ok(ids)
}

// How far back on the base to look for a squash/rebase of a branch. A branch
// forked thousands of commits ago would otherwise pull a huge `log -p`.
const EQUIVALENCE_SCAN_LIMIT: u64 = 500;

struct RefRow {
    reference: String,
    name: String,
    head: String,
    symref: String,
    upstream: String,
    tip: String,
    date: String,
    subject: String,
}

/// Several branches usually fork from the same base commit: each base range
/// is scanned once.
type BaseScans = Mutex<HashMap<String, Arc<tokio::sync::OnceCell<PatchIds>>>>;

async fn find_equivalent(cwd: &Path, base_ref: &str, scans: &BaseScans, reference: &str, ahead: u64) -> AppResult<Option<String>> {
    let merge_base = read(&["merge-base", base_ref, reference], cwd).await?;
    if !merge_base.ok() {
        return Ok(None); // unrelated histories
    }
    let merge_base = merge_base.stdout.trim().to_string();
    let cell = locked(scans).entry(merge_base.clone()).or_default().clone();
    let on_base = cell
        .get_or_try_init(|| async {
            let range = format!("{merge_base}..{base_ref}");
            let limit = format!("--max-count={EQUIVALENCE_SCAN_LIMIT}");
            let log = read(&[&["log", "-p", "--no-merges"], &PATCH_ID_DIFF[..], &[&limit, &range]].concat(), cwd).await?;
            if log.ok() {
                patch_ids(cwd, &log.stdout).await
            } else {
                Ok(PatchIds::default())
            }
        })
        .await?;
    if on_base.order.is_empty() {
        return Ok(None);
    }

    // Squash merge: the branch's whole diff matches one base commit.
    let whole = read(&[&["diff"], &PATCH_ID_DIFF[..], &[&merge_base, reference]].concat(), cwd).await?;
    for id in patch_ids(cwd, &whole.stdout).await?.order {
        if let Some(commit) = on_base.commits.get(&id) {
            return Ok(Some(commit.clone()));
        }
    }

    // Rebase merge / cherry-pick: each commit has its own twin on the base.
    // Needs every commit of the branch (a capped log could miss the one
    // without a twin), so very long branches just stay 'unmerged'.
    if ahead > EQUIVALENCE_SCAN_LIMIT {
        return Ok(None);
    }
    // A merge can carry work of its own (a conflict resolution) that the
    // comparison below, commit by commit, would not see.
    let merges = read(&["rev-list", "--merges", "-n", "1", &format!("{base_ref}..{reference}")], cwd).await?;
    if !merges.ok() || !merges.stdout.trim().is_empty() {
        return Ok(None);
    }
    let own = read(&[&["log", "-p", "--no-merges"], &PATCH_ID_DIFF[..], &[&format!("{base_ref}..{reference}")]].concat(), cwd).await?;
    let own_ids = patch_ids(cwd, &own.stdout).await?.order;
    if !own_ids.is_empty() && own_ids.iter().all(|id| on_base.commits.contains_key(id)) {
        return Ok(own_ids.last().and_then(|id| on_base.commits.get(id)).cloned());
    }
    Ok(None)
}

/// How far every branch is from the commit `base`, by ref, in one git call:
/// asking branch by branch takes over a minute with thousands of them. Empty
/// before git 2.41, which does not know the field.
async fn distances_from(cwd: &Path, base: &str) -> AppResult<HashMap<String, Counts>> {
    let format = format!("--format=%(refname) %(ahead-behind:{base})");
    let listed = read(&["for-each-ref", &format, "refs/heads", "refs/remotes"], cwd).await?;
    if !listed.ok() {
        return Ok(HashMap::new());
    }
    let parse = |line: &str| {
        let mut fields = line.split(' ');
        let name = fields.next()?.to_string();
        Some((name, Counts { ahead: fields.next()?.parse().ok()?, behind: fields.next()?.parse().ok()? }))
    };
    Ok(listed.stdout.lines().filter_map(parse).collect())
}

async fn inspect_branch(cwd: &Path, base_ref: &str, scans: &BaseScans, row: &RefRow, upstream_gone: bool, known: Option<Counts>) -> AppResult<BranchIntegration> {
    let counts = match known {
        Some(counts) => Some(counts),
        None => count_ahead_behind(cwd, &row.reference, base_ref).await?,
    };
    let ahead = counts.map_or(0, |c| c.ahead);
    let equivalent = if ahead > 0 { find_equivalent(cwd, base_ref, scans, &row.reference, ahead).await? } else { None };
    Ok(BranchIntegration {
        name: row.name.clone(),
        remote_only: row.reference.starts_with("refs/remotes/"),
        is_current: row.head == "*",
        upstream: Some(row.upstream.clone()).filter(|u| !u.is_empty()),
        upstream_gone,
        ahead,
        behind: counts.map_or(0, |c| c.behind),
        tip: row.tip.clone(),
        last_commit_date: row.date.clone(),
        last_commit_summary: row.subject.clone(),
        // A comparison git could not make proves nothing: never "merged",
        // which would let the branch be deleted.
        state: if counts.is_some() && ahead == 0 {
            "merged"
        } else if equivalent.is_some() {
            "equivalent"
        } else {
            "unmerged"
        },
        equivalent_commit: equivalent.map(|commit| commit.chars().take(7).collect()),
    })
}

/// Which branches (local, plus remote ones never checked out here) still carry
/// work the base branch lacks. Pure reads against the refs as of the last
/// fetch. A branch whose commits git does not find on the base is still
/// reported as 'equivalent' when its changes landed there by squash or rebase.
/// `only_local` inspects just that local branch (what the delete check needs).
pub async fn get_branch_integration(ctx: &Ctx, cwd: &Path, base: Option<&str>, only_local: Option<&str>) -> AppResult<BranchIntegrationReport> {
    let base = resolve_integration_base(ctx, cwd, base).await?;
    let base_short = base.label.strip_prefix("origin/").unwrap_or(&base.label).to_string();

    let format = ["%(refname)", "%(refname:lstrip=2)", "%(HEAD)", "%(symref)", "%(upstream:lstrip=2)", "%(objectname:short)", "%(committerdate:short)", "%(subject)"]
        .join(&FS.to_string());
    let args = ["for-each-ref".to_string(), format!("--format={format}"), "refs/heads".into(), "refs/remotes".into()];
    let result = check(read(&args, cwd).await?, &["for-each-ref"])?;

    let refs: Vec<RefRow> = result
        .stdout
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            let fields: Vec<&str> = line.split(FS).collect();
            let at = |i: usize| fields.get(i).copied().unwrap_or_default().to_string();
            RefRow { reference: at(0), name: at(1), head: at(2), symref: at(3), upstream: at(4), tip: at(5), date: at(6), subject: at(7) }
        })
        .collect();
    let is_local = |r: &RefRow| r.reference.starts_with("refs/heads/");
    let local_names: HashSet<&str> = refs.iter().filter(|r| is_local(r)).map(|r| r.name.as_str()).collect();
    let local_tip_by_name: HashMap<&str, &str> = refs.iter().filter(|r| is_local(r)).map(|r| (r.name.as_str(), r.tip.as_str())).collect();
    let candidates: Vec<&RefRow> = refs
        .iter()
        .filter(|r| {
            if let Some(only) = only_local {
                return r.reference == format!("refs/heads/{only}");
            }
            if !r.symref.is_empty() || r.reference == base.reference {
                return false;
            }
            if is_local(r) {
                return r.name != base_short;
            }
            // Remote: `origin/feature` is the local `feature` looked at from
            // the other side, so it is not a second branch. `upstream/feature`
            // is, unless it points at the same commit: a fork's main can be
            // ahead of origin/main while sharing the short name.
            let (remote_name, branch_name) = match r.name.split_once('/') {
                Some((remote, branch)) => (remote, branch),
                None => ("", r.name.as_str()),
            };
            if local_names.contains(r.name.as_str()) {
                return false;
            }
            if refs.iter().any(|local| is_local(local) && local.upstream == r.name) {
                return false;
            }
            if remote_name == "origin" && (branch_name == base_short || local_names.contains(branch_name)) {
                return false;
            }
            !local_tip_by_name.get(branch_name).is_some_and(|tip| !tip.is_empty() && *tip == r.tip)
        })
        .collect();

    let known = match refs.iter().find(|r| r.reference == base.reference) {
        Some(row) if only_local.is_none() => distances_from(cwd, &row.tip).await?,
        _ => HashMap::new(),
    };
    // Not %(upstream:track), which also counts commits for every branch.
    let names: HashSet<&str> = refs.iter().map(|r| r.name.as_str()).collect();

    // A few at a time: a repository with dozens of branches would otherwise
    // spawn several git processes per branch all at once.
    let scans: BaseScans = Mutex::new(HashMap::new());
    let next = AtomicUsize::new(0);
    let worker = || async {
        let mut done = Vec::new();
        loop {
            let index = next.fetch_add(1, Ordering::Relaxed);
            let Some(row) = candidates.get(index) else { return done };
            done.push((index, inspect_branch(
                cwd,
                &base.reference,
                &scans,
                row,
                !row.upstream.is_empty() && !names.contains(row.upstream.as_str()),
                known.get(&row.reference).copied(),
            )
            .await));
        }
    };
    let mut inspected: Vec<_> = join_all((0..candidates.len().min(6)).map(|_| worker())).await.into_iter().flatten().collect();
    inspected.sort_by_key(|(index, _)| *index);
    let branches = inspected.into_iter().map(|(_, branch)| branch).collect::<AppResult<Vec<_>>>()?;

    let default_branch = resolve_default_branch(ctx, cwd).await?;
    let mut protected_names: Vec<String> = Vec::new();
    for name in ALWAYS_PROTECTED_BRANCHES.iter().map(|n| n.to_string()).chain([base_short]).chain(default_branch) {
        let lower = name.to_lowercase();
        if !name.is_empty() && !protected_names.contains(&lower) {
            protected_names.push(lower);
        }
    }
    Ok(BranchIntegrationReport { base: base.label, protected_names, branches })
}

// Never deletable through the agent, whatever it was asked: on top of the
// base and the remote's default branch, which are added per repository.
const ALWAYS_PROTECTED_BRANCHES: [&str; 2] = ["main", "master"];

const DELETE_CHECK_COMMIT_LIMIT: u32 = 10;

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct MissingCommit {
    pub hash: String,
    pub date: String,
    pub summary: String,
}

/// What deleting one local branch would lose, checked against the base before asking.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BranchDeleteCheck {
    /// The ref the branch was compared against, e.g. "origin/main".
    pub base: String,
    pub branch: BranchIntegration,
    /// For 'unmerged': the commits missing from the base, newest first (capped).
    #[cfg_attr(test, ts(inline))]
    pub missing_commits: Vec<MissingCommit>,
    /// Commits on neither the base nor the branch's upstream: what a delete
    /// would actually lose. Null when there is no upstream (never published, or
    /// deleted on the remote): then every missing commit lives only here.
    pub local_only: Option<i64>,
    /// Commits on origin/<name> that are on neither the base nor the local
    /// branch: what deleting the remote branch too would lose. Null when the
    /// branch does not track origin/<same name> (or it is gone there).
    pub remote_only: Option<i64>,
    /// The origin/<name> commit remoteOnly was counted at: the remote delete
    /// only goes ahead while origin still has it.
    pub remote_tip: Option<String>,
}

/// What deleting a local branch would lose, measured against the same base the
/// integration report uses: whether its work is already there (merged, or
/// squash/rebase-equivalent) and, when it is not, which commits are missing
/// and whether they exist anywhere but this machine.
pub async fn get_branch_delete_check(ctx: &Ctx, cwd: &Path, name: &str) -> AppResult<BranchDeleteCheck> {
    assert_not_option(name, msg!("git.optionLabel.branchName"))?;
    let report = get_branch_integration(ctx, cwd, None, Some(name)).await?;
    let Some(branch) = report.branches.into_iter().next() else { bail!(msg!("git.notALocalBranch", name)) };
    let reference = format!("refs/heads/{name}");

    let mut missing_commits = Vec::new();
    if branch.state == "unmerged" {
        let limit = format!("--max-count={DELETE_CHECK_COMMIT_LIMIT}");
        let format = format!("--format=%h{FS}%cs{FS}%s");
        let range = format!("{}..{reference}", report.base);
        let log = read(&["log", &limit, &format, &range, "--"], cwd).await?;
        if log.ok() {
            missing_commits = log
                .stdout
                .split('\n')
                .filter(|line| !line.is_empty())
                .map(|line| {
                    let fields: Vec<&str> = line.split(FS).collect();
                    let at = |i: usize| fields.get(i).copied().unwrap_or_default().to_string();
                    MissingCommit { hash: at(0), date: at(1), summary: at(2) }
                })
                .collect();
        }
    }

    let count = |result: &GitResult| result.stdout.trim().parse::<i64>().ok();
    let mut local_only = None;
    if let (Some(upstream), false) = (&branch.upstream, branch.upstream_gone) {
        let tracking = format!("refs/remotes/{upstream}");
        let result = read(&["rev-list", "--count", &reference, "--not", &report.base, &tracking, "--"], cwd).await?;
        if result.ok() {
            local_only = count(&result);
        }
    }

    // Only origin/<same name>: that is the branch deleteRemoteBranch removes.
    let (mut remote_only, mut remote_tip) = (None, None);
    if branch.upstream.as_deref() == Some(&format!("origin/{name}")) && !branch.upstream_gone {
        let tracking = format!("refs/remotes/origin/{name}");
        let count_args = ["rev-list", "--count", &tracking, "--not", &report.base, &reference, "--"];
        let tip_args = ["rev-parse", "--verify", "--quiet", &tracking];
        let (counted, tip) = tokio::try_join!(read(&count_args, cwd), read(&tip_args, cwd))?;
        if counted.ok() && tip.ok() {
            remote_only = count(&counted);
            remote_tip = Some(tip.stdout.trim().to_string());
        }
    }

    Ok(BranchDeleteCheck { base: report.base, branch, missing_commits, local_only, remote_only, remote_tip })
}

/// Deletes a local branch the user confirmed after seeing its delete check.
/// -D, because the check (not git's HEAD-relative -d) is what decided; the
/// tip guard makes sure what gets deleted is what the dialog described.
/// `merged`: `expected_tip` is the commit a pull request merged, and a branch
/// that is only behind it holds nothing else.
pub async fn delete_checked_branch(ctx: &Ctx, cwd: &Path, name: &str, expected_tip: &str, merged: bool) -> AppResult<()> {
    assert_not_option(name, msg!("git.optionLabel.branchName"))?;
    let behind = if merged { tip_behind(ctx, cwd, name, expected_tip).await? } else { None };
    check(delete_branch_at_tip(cwd, name, behind.as_deref().unwrap_or(expected_tip)).await?, &["branch", "-D", name])?;
    Ok(())
}

/// The branch's tip when `commit` already has all of it. A commit made on
/// GitHub ("Update branch") may not be here yet: it is fetched.
async fn tip_behind(ctx: &Ctx, cwd: &Path, name: &str, commit: &str) -> AppResult<Option<String>> {
    assert_not_option(commit, msg!("git.labels.commitRef"))?;
    if !read(&["rev-parse", "--verify", "--quiet", &format!("{commit}^{{commit}}")], cwd).await?.ok() {
        let env = origin_auth_env(ctx, cwd).await?;
        let _turn = lock(cwd).await;
        let args = ["fetch", "--no-tags", "origin", commit];
        check(exec(&args, cwd, GitOptions::env(env)).await?, &args)?;
    }
    let reference = format!("refs/heads/{name}");
    let tip = read(&["rev-parse", "--verify", "--quiet", &reference], cwd).await?;
    let behind = tip.ok() && read(&["merge-base", "--is-ancestor", tip.stdout.trim(), commit], cwd).await?.ok();
    Ok(behind.then(|| tip.stdout.trim().to_string()))
}

/// `branch -D` only while the branch still points at `expected_tip` (a full or
/// abbreviated hash). The check and the delete hold the repository's queue
/// together, so no queued operation can move the branch in between. Both
/// sides are resolved to full hashes: a short prefix alone could match a new
/// commit.
async fn delete_branch_at_tip(cwd: &Path, name: &str, expected_tip: &str) -> AppResult<GitResult> {
    static HEX: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^[0-9a-f]{4,64}$"));
    let _turn = lock(cwd).await;
    let tip = read(&["rev-parse", "--verify", "--quiet", &format!("refs/heads/{name}")], cwd).await?;
    if !tip.ok() {
        bail!(msg!("git.notALocalBranch", name));
    }
    let expected = if HEX.is_match(expected_tip) {
        Some(read(&["rev-parse", "--verify", "--quiet", &format!("{expected_tip}^{{commit}}")], cwd).await?)
    } else {
        None
    };
    if !expected.is_some_and(|expected| expected.ok() && expected.stdout.trim() == tip.stdout.trim()) {
        bail!(msg!("git.branchMovedSinceCheck", name));
    }
    exec(&["branch", "-D", name], cwd, GitOptions::default()).await
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BranchDeletionResult {
    pub name: String,
    pub deleted: bool,
    /// Tip before the delete, for `git branch <name> <tip>` if it was a mistake.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub tip: Option<String>,
    /// Why it was refused or failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, as = "Option<String>"))]
    pub reason: Option<Value>,
}

/// The agent's only way to delete branches. Re-checks everything here, right
/// before deleting, instead of trusting what the approval card showed: only
/// local branches, never a protected one or the current one, and only when
/// their work is already on the base (merged, or squash/rebase-equivalent).
/// Anything else is refused per branch, never deleted.
pub async fn delete_integrated_branches(ctx: &Ctx, cwd: &Path, names: &[String], base: Option<&str>) -> AppResult<Vec<BranchDeletionResult>> {
    let report = get_branch_integration(ctx, cwd, base, None).await?;
    let local: HashMap<&str, &BranchIntegration> = report.branches.iter().filter(|b| !b.remote_only).map(|b| (b.name.as_str(), b)).collect();

    let mut wanted: Vec<&str> = Vec::new();
    for name in names.iter().map(|n| n.trim()).filter(|n| !n.is_empty()) {
        if !wanted.contains(&name) {
            wanted.push(name);
        }
    }
    let mut results = Vec::new();
    for name in wanted {
        let refuse = |reason: Msg| BranchDeletionResult { name: name.to_string(), deleted: false, tip: None, reason: Some(json!(reason)) };
        let info = match local.get(name) {
            _ if report.protected_names.contains(&name.to_lowercase()) => {
                results.push(refuse(msg!("git.protectedBranch", name)));
                continue;
            }
            None => {
                results.push(refuse(msg!("git.notALocalBranch", name)));
                continue;
            }
            Some(info) if info.is_current => {
                results.push(refuse(msg!("git.cannotDeleteCurrent", name)));
                continue;
            }
            Some(info) if info.state == "unmerged" => {
                results.push(refuse(msg!("git.branchNotIntegrated", name, info.ahead, report.base)));
                continue;
            }
            Some(info) => info,
        };

        // -D, not -d: -d checks against HEAD/upstream rather than the base,
        // and rejects squash-merged branches outright. Integration was
        // verified above, for the tip it had then: a branch that moved since
        // is refused.
        let result = match delete_branch_at_tip(cwd, name, &info.tip).await {
            Ok(result) => result,
            Err(err) => {
                results.push(BranchDeletionResult { name: name.to_string(), deleted: false, tip: None, reason: Some(err.to_value()) });
                continue;
            }
        };
        results.push(if result.ok() {
            BranchDeletionResult { name: name.to_string(), deleted: true, tip: Some(info.tip.clone()), reason: None }
        } else {
            let reason = first_error_line(&result.stderr, msg!("git.deleteBranchFailed", name));
            BranchDeletionResult { name: name.to_string(), deleted: false, tip: None, reason: Some(reason) }
        });
    }
    Ok(results)
}

// --- Bringing the default branch up to date, push ----------------------------------

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepoUpdateResult {
    #[cfg_attr(test, ts(type = "'updated' | 'alreadyUpToDate' | 'skippedDirty' | 'skippedDiverged' | 'skippedNoDefault' | 'failed'"))]
    pub outcome: &'static str,
    #[cfg_attr(test, ts(as = "String"))]
    pub message: Value,
    pub commits_pulled: u64,
}

fn update_result(outcome: &'static str, message: Value, commits_pulled: u64) -> RepoUpdateResult {
    RepoUpdateResult { outcome, message, commits_pulled }
}

/// Brings the local default branch up to `origin/<default>` by fast-forward
/// only, never creating a merge and never leaving the repository conflicted.
/// Returns the outcome instead of failing so a batch run can report per repo.
pub async fn update_to_default_branch(ctx: &Ctx, cwd: &Path) -> AppResult<RepoUpdateResult> {
    let Some(default_branch) = resolve_default_branch(ctx, cwd).await? else {
        return Ok(update_result("skippedNoDefault", json!(msg!("git.noDefaultBranch")), 0));
    };
    assert_not_option(&default_branch, msg!("git.labels.defaultBranch"))?;

    // One turn from the checks to the update: a checkout in between would
    // pull into another branch.
    let _turn = lock(cwd).await;
    let local_ref = format!("refs/heads/{default_branch}");
    if !ref_exists(cwd, &local_ref).await? {
        return Ok(update_result("skippedNoDefault", json!(msg!("git.noLocalBranch", default_branch)), 0));
    }

    let Some(counts) = count_ahead_behind(cwd, &local_ref, &format!("refs/remotes/origin/{default_branch}")).await? else {
        return Ok(update_result("failed", json!(msg!("git.compareFailed", default_branch)), 0));
    };
    if counts.behind == 0 {
        return Ok(update_result("alreadyUpToDate", json!(msg!("git.alreadyUpToDate", default_branch)), 0));
    }
    if counts.ahead > 0 {
        return Ok(update_result("skippedDiverged", json!(msg!("git.localDefaultDiverged", default_branch, counts.ahead)), 0));
    }

    let status = super::repo::get_status(cwd).await?;
    let env = origin_auth_env(ctx, cwd).await?;

    if status.branch.as_deref() == Some(default_branch.as_str()) {
        if !status.entries.is_empty() {
            return Ok(update_result("skippedDirty", json!(msg!("git.uncommittedChanges", status.entries.len())), 0));
        }
        super::ops::assert_keeps_ignored_files(cwd, &format!("HEAD..refs/remotes/origin/{default_branch}")).await?;
        // Named: a bare pull brings what the branch tracks, which may be another
        // remote or nothing, not what was counted above.
        let result = run_pull(&["pull", "--ff-only", "origin", &local_ref], cwd, &env).await?;
        if !result.ok() {
            return Ok(update_result("failed", first_error_line(&result.stderr, msg!("git.pullFfOnlyFailed")), 0));
        }
        return Ok(update_result("updated", json!(msg!("git.commitsPulled", counts.behind, default_branch)), counts.behind));
    }

    // Not on the default branch: advance the local ref without a checkout, so
    // the working tree and the current branch stay exactly as they are.
    // Without a leading '+' the refspec refuses non-fast-forward updates, and
    // git itself refuses to write a branch that is checked out (here or in a
    // worktree).
    // In full: a tag of the same name there would be what comes.
    let refspec = format!("{local_ref}:{local_ref}");
    let result = exec(&["fetch", "origin", &refspec], cwd, GitOptions::env(env)).await?;
    if !result.ok() {
        return Ok(update_result("failed", first_error_line(&result.stderr, msg!("git.advanceFailed", default_branch)), 0));
    }
    let current = status.branch.map_or_else(|| json!(msg!("git.detachedHead")), |branch| json!(branch));
    Ok(update_result("updated", json!(msg!("git.advancedWhileOnOther", default_branch, counts.behind, current)), counts.behind))
}

/// True when the upstream's tip was, at some point, this branch's own tip: the
/// only reason the remote is "ahead" is that the user rewrote those commits
/// locally (undo last commit / amend after a push), not that someone else
/// pushed. Rebasing onto the upstream there resurrects exactly what the user
/// removed. The branch reflog is what remembers it.
async fn upstream_was_local_tip(cwd: &Path) -> AppResult<bool> {
    let upstream = exec(&["rev-parse", "--verify", "--quiet", "@{upstream}"], cwd, GitOptions::default()).await?;
    let head = exec(&["symbolic-ref", "--quiet", "HEAD"], cwd, GitOptions::default()).await?;
    if !upstream.ok() || !head.ok() {
        return Ok(false);
    }
    was_tip_of(cwd, head.stdout.trim(), upstream.stdout.trim()).await
}

/// Whether the reflog of `branch_ref` (a full ref) has `commit` as one of its tips.
async fn was_tip_of(cwd: &Path, branch_ref: &str, commit: &str) -> AppResult<bool> {
    let reflog = exec(&["reflog", "show", "--format=%H", "-n", "200", branch_ref, "--"], cwd, GitOptions::default()).await?;
    Ok(reflog.ok() && reflog.stdout.split('\n').any(|line| line == commit))
}

/// The caller holds the repository's queue.
async fn integrate_upstream_if_behind(cwd: &Path, env: &HashMap<String, String>) -> AppResult<()> {
    let behind = exec(&["rev-list", "--count", "HEAD..@{upstream}"], cwd, GitOptions::default()).await?;
    if !behind.ok() {
        return Ok(());
    }
    if !behind.stdout.trim().parse::<f64>().is_ok_and(|count| count.is_finite() && count > 0.0) {
        return Ok(());
    }

    // The pull below is undone with --abort when it fails, which would throw
    // away a merge the user is in the middle of, resolved conflicts included.
    if super::ops::get_operation_in_progress(cwd).await?.is_some() {
        bail!(msg!("git.operationBlocksSync"));
    }

    if upstream_was_local_tip(cwd).await? {
        bail!(msg!("git.historyRewritten"));
    }

    // Two dots: a rebase starts from everything the upstream has, also what was
    // untracked in a local commit.
    super::ops::assert_keeps_ignored_files(cwd, "HEAD..@{upstream}").await?;

    // A plain rebase linearizes: a merge the user made locally (e.g. main into
    // their feature branch, conflicts already resolved) would be flattened
    // into its commits and the resolution replayed, or lost. When the
    // unpublished commits contain a merge, integrate with a merge instead.
    let local_merges = exec(&["rev-list", "--merges", "--count", "@{upstream}..HEAD"], cwd, GitOptions::default()).await?;
    if local_merges.ok() && local_merges.stdout.trim().parse::<f64>().is_ok_and(|count| count > 0.0) {
        // --ff overrides a user's pull.ff=only, which older git (< 2.34)
        // applies even with an explicit --no-rebase and would refuse the
        // divergent merge.
        let merge = run_pull(&["pull", "--no-rebase", "--ff", "--no-edit", "--autostash"], cwd, env).await?;
        if merge.ok() {
            return Ok(());
        }
        let _ = exec(&["merge", "--abort"], cwd, GitOptions::default()).await;
        let stderr = merge.stderr.trim();
        bail!(if stderr.is_empty() { AppError::from(msg!("git.divergedMergeFailed")) } else { AppError::raw(stderr) });
    }

    let rebase = run_pull(&["pull", "--rebase", "--autostash"], cwd, env).await?;
    if rebase.ok() {
        return Ok(());
    }
    let _ = exec(&["rebase", "--abort"], cwd, GitOptions::default()).await;
    let stderr = rebase.stderr.trim();
    bail!(if stderr.is_empty() { AppError::from(msg!("git.divergedRebaseFailed")) } else { AppError::raw(stderr) })
}

pub async fn push_branch(ctx: &Ctx, cwd: &Path, branch: &str, set_upstream: bool) -> AppResult<()> {
    if set_upstream {
        assert_not_option(branch, msg!("git.labels.branchName"))?;
    }
    let env = origin_auth_env(ctx, cwd).await?;
    // One turn: a checkout between the integration and the push would send another branch.
    let _turn = lock(cwd).await;

    // The first publish has no upstream yet: nothing to integrate.
    if !set_upstream {
        // A plain `git push` sends what is checked out, which may no longer be
        // the branch asked for (switched in a terminal meanwhile).
        let current = super::history::current_branch(cwd).await?;
        if !branch.is_empty() && current.as_deref() != Some(branch) {
            bail!(msg!("git.pushBranchChanged", branch, current));
        }
        // The branch's own remote, which is not always origin.
        check(exec(&["fetch"], cwd, GitOptions::env(env.clone())).await?, &["fetch"])?;
        integrate_upstream_if_behind(cwd, &env).await?;
    }

    // In full: a tag with the branch's name would make the short one ambiguous.
    let local_ref = format!("refs/heads/{branch}");
    // Named, because a bare push also sends what remote.<name>.push or
    // push.default=matching add. Without a target, git explains why itself; a
    // mirror takes no names, sending everything is what it is for.
    let target = if set_upstream || branch.is_empty() { None } else { push_target(cwd, branch).await? };
    let target = match target {
        Some(target) if is_mirror(cwd, &target.remote).await? => None,
        target => target,
    };
    let refspec = target.as_ref().map(|target| target.refspec(branch));
    let args = match (&target, &refspec) {
        _ if set_upstream => vec!["push", "-u", "origin", &local_ref],
        (Some(target), Some(refspec)) => vec!["push", target.remote.as_str(), refspec],
        _ => vec!["push"],
    };
    let result = exec(&args, cwd, GitOptions::env(env.clone())).await?;
    if result.ok() {
        return Ok(());
    }

    // Race: the remote moved between fetch and push, one more integrate attempt.
    static REJECTED: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)non-fast-forward|fetch first|behind"));
    if REJECTED.is_match(&format!("{}\n{}", result.stderr, result.stdout)) {
        check(exec(&["fetch"], cwd, GitOptions::env(env.clone())).await?, &["fetch"])?;
        integrate_upstream_if_behind(cwd, &env).await?;
        check(exec(&args, cwd, GitOptions::env(env)).await?, &args)?;
        return Ok(());
    }
    check(result, &args)?;
    Ok(())
}

async fn is_mirror(cwd: &Path, remote: &str) -> AppResult<bool> {
    let mirror = read(&["config", "--type=bool", "--get", &format!("remote.{remote}.mirror")], cwd).await?;
    Ok(mirror.stdout.trim() == "true")
}

/// Where a push sends a branch.
struct PushTarget {
    remote: String,
    /// The branch's name there.
    name: String,
    tracking: String,
}

impl PushTarget {
    fn refspec(&self, branch: &str) -> String {
        format!("refs/heads/{branch}:refs/heads/{}", self.name)
    }
}

/// None when git has no place to push `branch` to.
async fn push_target(cwd: &Path, branch: &str) -> AppResult<Option<PushTarget>> {
    let format = "--format=%(push)%00%(push:remotename)%00%(upstream:remotename)";
    let target = exec(&["for-each-ref", format, &format!("refs/heads/{branch}")], cwd, GitOptions::default()).await?;
    let target: Vec<&str> = target.stdout.trim_end().split('\0').collect();
    let [tracking, remote, upstream_remote] = target[..] else { bail!(msg!("git.notALocalBranch", branch)) };
    let folder = format!("refs/remotes/{remote}/");
    // Pushing to another remote than the one it pulls from (remote.pushDefault),
    // git uses the branch's own name, but leaves %(push) empty.
    let elsewhere = tracking.is_empty() && ![remote, upstream_remote].contains(&"") && remote != upstream_remote;
    let tracking = if elsewhere { format!("{folder}{branch}") } else { tracking.to_string() };
    Ok(tracking.strip_prefix(&folder).map(str::to_string).map(|name| PushTarget { remote: remote.to_string(), name, tracking }))
}

/// Publishes a locally rewritten `branch`, whichever one is checked out now.
/// It can only overwrite the commits the user themselves replaced, never
/// someone else's new work: what the remote has must have been this branch's
/// own tip once, which a teammate's commit never was (not even one that an
/// editor fetched meanwhile), and the lease names that very commit.
pub async fn force_push_branch(ctx: &Ctx, cwd: &Path, branch: &str) -> AppResult<()> {
    let env = origin_auth_env(ctx, cwd).await?;
    let _turn = lock(cwd).await;
    let local_ref = format!("refs/heads/{branch}");
    let Some(target) = push_target(cwd, branch).await? else { bail!(msg!("git.noPushTarget", branch)) };
    let tip = exec(&["rev-parse", "--verify", "--quiet", &target.tracking], cwd, GitOptions::default()).await?;
    if !tip.ok() || !was_tip_of(cwd, &local_ref, tip.stdout.trim()).await? {
        bail!(msg!("git.leaseRejected"));
    }
    let lease = format!("--force-with-lease=refs/heads/{}:{}", target.name, tip.stdout.trim());
    let refspec = target.refspec(branch);
    let args = ["push", lease.as_str(), target.remote.as_str(), refspec.as_str()];
    let result = exec(&args, cwd, GitOptions::env(env)).await?;
    if !result.ok() && result.stderr.contains("(stale info)") {
        bail!(msg!("git.leaseRejected"));
    }
    check(result, &args)?;
    Ok(())
}

// --- Identity ---------------------------------------------------------------------

/// The environment git config commands run with. Empty in the app; the tests
/// point git at a throwaway global config, so they never touch the
/// developer's own.
#[cfg(not(test))]
fn config_env() -> HashMap<String, String> {
    HashMap::new()
}

#[cfg(test)]
fn config_env() -> HashMap<String, String> {
    tests::CONFIG_ENV.with(|env| env.borrow().clone())
}

#[derive(Debug, Default, PartialEq, Deserialize, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GitIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct GitIdentities {
    pub local: GitIdentity,
    pub global: GitIdentity,
}

async fn read_config_value(cwd: &Path, key: &str, scope: &str) -> AppResult<Option<String>> {
    let result = read_with(&["config", &format!("--{scope}"), "--get", key], cwd, GitOptions::env(config_env())).await?;
    // git config exits 1 when the key is not set in that scope: not a failure.
    if !result.ok() {
        return Ok(None);
    }
    Ok(Some(result.stdout.trim().to_string()).filter(|value| !value.is_empty()))
}

pub async fn get_git_identity(cwd: &Path) -> AppResult<GitIdentities> {
    let (local_name, local_email, global_name, global_email) = tokio::try_join!(
        read_config_value(cwd, "user.name", "local"),
        read_config_value(cwd, "user.email", "local"),
        read_config_value(cwd, "user.name", "global"),
        read_config_value(cwd, "user.email", "global")
    )?;
    Ok(GitIdentities {
        local: GitIdentity { name: local_name, email: local_email },
        global: GitIdentity { name: global_name, email: global_email },
    })
}

pub async fn set_git_identity(cwd: &Path, scope: &str, values: &GitIdentity) -> AppResult<()> {
    // Interpolated into the option: "file=<path>" would write any config file.
    if scope != "local" && scope != "global" {
        bail!(msg!("git.invalidValue", scope));
    }
    let name = values.name.as_deref().filter(|v| !v.is_empty());
    let email = values.email.as_deref().filter(|v| !v.is_empty());
    // Both before either is written.
    if let Some(name) = name {
        assert_identity_name(name)?;
    }
    if let Some(email) = email {
        assert_identity_email(email)?;
    }
    let scope = format!("--{scope}");
    for (key, value) in [("user.name", name), ("user.email", email)] {
        if let Some(value) = value {
            check(run(&["config", &scope, key, value], cwd, GitOptions::env(config_env())).await?, &["config"])?;
        }
    }
    Ok(())
}

// Each profile lives in its own small git config file in the app-data folder,
// pulled in by an includeIf entry in the user's global config. Keeping the
// values out of ~/.gitconfig means the app only ever adds or removes its own
// include lines there, and recognizes them by where they point.
const PROFILE_DIR: &str = "git-identities";
const PROFILE_EXT: &str = ".gitconfig";

fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

fn profiles_dir(ctx: &Ctx) -> PathBuf {
    ctx.user_data.join(PROFILE_DIR)
}

fn profile_file(ctx: &Ctx, id: &str) -> PathBuf {
    profiles_dir(ctx).join(format!("{id}{PROFILE_EXT}"))
}

/// Git prints paths with forward slashes; compare the same way, case-insensitively.
fn comparable_path(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

fn is_managed_path(ctx: &Ctx, path: &str) -> bool {
    comparable_path(path).starts_with(&format!("{}/", comparable_path(&profiles_dir(ctx).to_string_lossy())))
}

fn profile_id_from_path(ctx: &Ctx, path: &str) -> Option<String> {
    if !is_managed_path(ctx, path) {
        return None;
    }
    let forward = path.replace('\\', "/");
    let name = forward.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
    name.strip_suffix(PROFILE_EXT).map(str::to_string)
}

/// The folder as includeIf wants it: forward slashes and a trailing slash,
/// which makes the match cover every repository below it. Brackets are part of
/// the name, not a glob.
fn gitdir_pattern(folder: &str) -> String {
    format!("{}/", folder.trim().replace('\\', "/").replace('[', "\\[").replace(']', "\\]").trim_end_matches('/'))
}

/// The global-config key for a profile's folder. Case-insensitive on Windows
/// and macOS, whose file systems are, so `c:\github\acme` still matches a
/// profile saved as `C:\Github\Acme`. `os` is `std::env::consts::OS`.
fn include_if_key(folder: &str, os: &str) -> String {
    let condition = if os == "windows" || os == "macos" { "gitdir/i" } else { "gitdir" };
    format!("includeIf.{condition}:{}.path", gitdir_pattern(folder))
}

async fn read_global_value(key: &str) -> AppResult<Option<String>> {
    let result = read_with(&["config", "--global", "--get", key], &home(), GitOptions::env(config_env())).await?;
    Ok(if result.ok() { Some(result.stdout.trim().to_string()).filter(|v| !v.is_empty()) } else { None })
}

pub async fn get_global_identity() -> AppResult<GitIdentity> {
    let (name, email) = tokio::try_join!(read_global_value("user.name"), read_global_value("user.email"))?;
    Ok(GitIdentity { name, email })
}

#[derive(Debug, PartialEq)]
struct OriginRecord {
    scope: String,
    origin: String,
    value: String,
}

/// Parses `git config [--show-scope] --show-origin -z --get <key>`:
/// `global\0file:C:/Users/x/.gitconfig\0value\0` (no scope field without
/// --show-scope). -z keeps paths verbatim: without it git C-quotes any path
/// with non-ASCII bytes (C:\Users\João), and the origin no longer matches.
fn parse_origin_record(stdout: &str, with_scope: bool) -> Option<OriginRecord> {
    let mut fields = stdout.split('\0');
    let scope = if with_scope { fields.next()? } else { "" };
    let origin = fields.next()?;
    let value = fields.next()?;
    Some(OriginRecord { scope: scope.to_string(), origin: origin.strip_prefix("file:").unwrap_or(origin).to_string(), value: value.trim().to_string() })
}

fn source_of(ctx: &Ctx, scope: &str, origin: &str) -> (&'static str, Option<String>) {
    static REPO_CONFIG: LazyLock<Regex> = LazyLock::new(|| regex(r"(^|/)\.git/config(\.worktree)?$"));
    if let Some(profile_id) = profile_id_from_path(ctx, origin) {
        return ("profile", Some(profile_id));
    }
    match scope {
        "local" | "worktree" => ("local", None),
        "global" => ("global", None),
        // Git before 2.26 has no --show-scope: tell the repository's own file by its path.
        "" if REPO_CONFIG.is_match(&origin.replace('\\', "/")) => ("local", None),
        _ => ("other", None),
    }
}

/// user.email with where it came from; falls back step by step on older Git.
async fn read_email_with_origin(cwd: &Path) -> AppResult<Option<OriginRecord>> {
    let env = || GitOptions::env(config_env());
    let scoped = read_with(&["config", "--show-scope", "--show-origin", "-z", "--get", "user.email"], cwd, env()).await?;
    if scoped.ok() {
        return Ok(parse_origin_record(&scoped.stdout, true));
    }
    // 1 = not set anywhere. Anything else is an option this Git does not know.
    if scoped.exit_code == Some(1) {
        return Ok(None);
    }
    let origin = read_with(&["config", "--show-origin", "-z", "--get", "user.email"], cwd, env()).await?;
    if origin.ok() {
        return Ok(parse_origin_record(&origin.stdout, false));
    }
    if origin.exit_code == Some(1) {
        return Ok(None);
    }
    let plain = read_with(&["config", "--get", "user.email"], cwd, env()).await?;
    Ok(plain.ok().then(|| OriginRecord { scope: String::new(), origin: String::new(), value: plain.stdout.trim().to_string() }))
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepoIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
    /// 'local' | 'profile' | 'global' | 'other' | 'none'
    #[cfg_attr(test, ts(type = "'local' | 'profile' | 'global' | 'other' | 'none'"))]
    pub source: &'static str,
    /// The profile whose include file supplied the e-mail, when source is 'profile'.
    pub profile_id: Option<String>,
    /// Owner in the origin remote, if it has one the app can read.
    pub remote_owner: Option<String>,
}

/// The identity a commit in this repository would carry, and where it comes from.
pub async fn get_repo_identity(ctx: &Ctx, cwd: &Path) -> AppResult<RepoIdentity> {
    let (parsed, name, remote_url) = tokio::try_join!(
        read_email_with_origin(cwd),
        read_with(&["config", "--get", "user.name"], cwd, GitOptions::env(config_env())),
        async { Ok(get_remote_url(cwd, "origin", false).await.unwrap_or(None)) }
    )?;
    let email = parsed.as_ref().map(|p| p.value.clone()).filter(|value| !value.is_empty());
    let (source, profile_id) = match (&parsed, &email) {
        (Some(parsed), Some(_)) => source_of(ctx, &parsed.scope, &parsed.origin),
        _ => ("none", None),
    };
    Ok(RepoIdentity {
        name: if name.ok() { Some(name.stdout.trim().to_string()).filter(|n| !n.is_empty()) } else { None },
        email,
        source,
        profile_id,
        remote_owner: remote_url.and_then(|url| crate::remote::parse_remote_url(&url)).map(|remote| remote.owner),
    })
}

#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct IdentityOverview {
    pub global: GitIdentity,
    #[cfg_attr(test, ts(as = "Vec<crate::identity::IdentityProfile>"))]
    pub profiles: Value,
    /// Only when a repository path was given.
    pub repo: Option<RepoIdentity>,
}

async fn stored_profiles(ctx: &Ctx) -> Value {
    let dir = ctx.user_data.clone();
    blocking(move || crate::settings::get_settings(&dir).remove("identityProfiles").unwrap_or_else(|| json!([]))).await
}

pub async fn get_identity_overview(ctx: &Ctx, cwd: Option<&Path>) -> AppResult<IdentityOverview> {
    let (global, profiles, repo) = tokio::try_join!(get_global_identity(), async { Ok(stored_profiles(ctx).await) }, async {
        Ok(match cwd {
            Some(cwd) => get_repo_identity(ctx, cwd).await.ok(),
            None => None,
        })
    })?;
    Ok(IdentityOverview { global, profiles, repo })
}

fn assert_identity_name(name: &str) -> AppResult<()> {
    if !is_valid_name(name) {
        bail!(msg!("identity.invalidName"));
    }
    Ok(())
}

fn assert_identity_email(email: &str) -> AppResult<()> {
    if !is_valid_email(email) {
        bail!(msg!("identity.invalidEmail", email));
    }
    Ok(())
}

/// Any write of the global identity goes through here (Settings, the AI's
/// set_git_identity, git:setIdentity). When ~/.gitconfig had no [user]
/// section, git appends one at the end, after the app's includeIf lines, and
/// the last value read wins, so the global e-mail would silently override
/// every folder profile. Rewriting the app's include lines afterwards puts
/// them back after [user].
pub async fn set_identity_keeping_profiles(ctx: &Ctx, cwd: &Path, scope: &str, values: &GitIdentity) -> AppResult<()> {
    set_git_identity(cwd, scope, values).await?;
    if scope != "global" {
        return Ok(());
    }
    let profiles = stored_profiles(ctx).await;
    if sanitize_profiles(&profiles).iter().any(|profile| profile.folder.is_some()) {
        save_identity_profiles(ctx, &profiles).await?;
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct NewIdentity {
    pub name: String,
    pub email: String,
}

pub async fn set_global_identity(ctx: &Ctx, values: &NewIdentity) -> AppResult<IdentityOverview> {
    let (name, email) = (values.name.trim().to_string(), values.email.trim().to_string());
    // Here too: set_git_identity leaves an empty one as it was.
    assert_identity_name(&name)?;
    assert_identity_email(&email)?;
    set_identity_keeping_profiles(ctx, &home(), "global", &GitIdentity { name: Some(name), email: Some(email) }).await?;
    get_identity_overview(ctx, None).await
}

/// Writes the profile's values into this one repository (`git config --local`).
pub async fn apply_profile_to_repo(ctx: &Ctx, cwd: &Path, profile_id: &str) -> AppResult<RepoIdentity> {
    let profiles = sanitize_profiles(&stored_profiles(ctx).await);
    let Some(profile) = profiles.into_iter().find(|p| p.id == profile_id) else { bail!(msg!("identity.profileNotFound")) };
    set_git_identity(cwd, "local", &GitIdentity { name: Some(profile.name), email: Some(profile.email) }).await?;
    get_repo_identity(ctx, cwd).await
}

/// includeIf values in the global config that point at one of the app's profile files.
async fn managed_includes(ctx: &Ctx) -> AppResult<Vec<(String, String)>> {
    let result = read_with(&["config", "--global", "-z", "--get-regexp", r"^includeif\."], &home(), GitOptions::env(config_env())).await?;
    // Exit 1 just means there is no includeIf entry at all.
    if !result.ok() {
        return Ok(Vec::new());
    }
    Ok(result
        .stdout
        .split('\0')
        .filter_map(|record| record.split_once('\n'))
        .filter(|(key, value)| key.to_lowercase().ends_with(".path") && is_managed_path(ctx, value))
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect())
}

/// Removes only the app's own value under a key. The user may have their own
/// include for the same folder under that very key, and `--unset-all <key>`
/// alone would take it too.
async fn unset_managed_include(key: &str, value: &str) -> AppResult<()> {
    let mut result = run(&["config", "--global", "--fixed-value", "--unset-all", key, value], &home(), GitOptions::env(config_env())).await?;
    // --fixed-value is Git 2.30+; before that the value is a regex.
    if result.exit_code == Some(129) {
        let pattern = format!("^{}$", regex::escape(value));
        result = run(&["config", "--global", "--unset-all", key, &pattern], &home(), GitOptions::env(config_env())).await?;
    }
    // 5 = nothing matched (already gone); anything else is a real failure.
    if !result.ok() && result.exit_code != Some(5) {
        check(result, &["config"])?;
    }
    Ok(())
}

async fn write_profile_file(ctx: &Ctx, profile: &IdentityProfile) -> AppResult<()> {
    let file = profile_file(ctx, &profile.id);
    let removed = file.clone();
    blocking(move || match std::fs::remove_file(&removed) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err),
        _ => Ok(()),
    })
    .await?;
    let file = file.to_string_lossy();
    for (key, value) in [("user.name", &profile.name), ("user.email", &profile.email)] {
        check(run(&["config", "--file", &file, key, value], &home(), GitOptions::env(config_env())).await?, &["config"])?;
    }
    Ok(())
}

/// Serializes saves, so two quick ones cannot interleave their git config writes.
static SAVING: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

/// Saves the profiles and brings the global config in line with them: one
/// includeIf per profile with a folder, none left behind for removed ones.
pub async fn save_identity_profiles(ctx: &Ctx, input: &Value) -> AppResult<IdentityOverview> {
    let _turn = SAVING.lock().await;
    let profiles = sanitize_profiles(input);
    if input.as_array().is_none_or(|items| items.len() != profiles.len()) {
        bail!(msg!("identity.invalidProfile"));
    }
    let dir = profiles_dir(ctx);
    {
        let dir = dir.clone();
        blocking(move || std::fs::create_dir_all(dir)).await?;
    }
    for profile in &profiles {
        write_profile_file(ctx, profile).await?;
    }

    // Removed and added again (rather than left alone when unchanged) so they
    // always sit at the end of the file, after [user]. Git drops a section
    // left empty, so the new ones open fresh sections at the end.
    for (key, value) in managed_includes(ctx).await? {
        unset_managed_include(&key, &value).await?;
    }
    // Git takes the last match: a folder inside another one's comes after it.
    let mut in_folders: Vec<(&String, &IdentityProfile)> = profiles.iter().filter_map(|p| Some((p.folder.as_ref()?, p))).collect();
    in_folders.sort_by_key(|(folder, _)| gitdir_pattern(folder).len());
    for (folder, profile) in in_folders {
        let key = include_if_key(folder, std::env::consts::OS);
        let file = profile_file(ctx, &profile.id).to_string_lossy().replace('\\', "/");
        check(run(&["config", "--global", "--add", &key, &file], &home(), GitOptions::env(config_env())).await?, &["config"])?;
    }

    let keep: HashSet<String> = profiles.iter().map(|p| format!("{}{PROFILE_EXT}", p.id)).collect();
    let user_data = ctx.user_data.clone();
    let stored = json!(profiles);
    blocking(move || {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(PROFILE_EXT) && !keep.contains(&name) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        crate::settings::set_app_settings(&user_data, Map::from_iter([("identityProfiles".to_string(), stored)]))
    })
    .await?;
    get_identity_overview(ctx, None).await
}

// --- Which repositories need a fetch (the Start screen) -----------------------------

// The Start screen used to `git fetch` every recent repository to learn whether
// anything changed: about 1.5 s of network round-trip each. Most of the time
// nothing did. One GraphQL request per GitHub host now says where each
// repository's default branch (and the current branch's upstream) points on
// the server; a repository whose remote-tracking refs already match has
// nothing to fetch, so its local check is the real answer. Whatever cannot be
// compared this way (another host, no sign-in, a failed request) is fetched as
// before.

const ORIGIN: &str = "refs/remotes/origin/";

#[derive(Debug, PartialEq)]
struct RefListing {
    /// origin/<branch> → commit, as fetched last time.
    tracking: HashMap<String, String>,
    /// The current branch's upstream on origin; None without one.
    upstream: Option<String>,
    /// The upstream lives on another remote, which only a fetch can check.
    foreign_upstream: bool,
}

/// `for-each-ref --format=%(refname)%00%(objectname)%00%(upstream)%00%(HEAD) refs/heads refs/remotes/origin`
fn parse_ref_listing(stdout: &str) -> RefListing {
    let mut listing = RefListing { tracking: HashMap::new(), upstream: None, foreign_upstream: false };
    for line in stdout.split('\n') {
        let fields: Vec<&str> = line.strip_suffix('\r').unwrap_or(line).split('\0').collect();
        let at = |i: usize| fields.get(i).copied().unwrap_or_default();
        let (name, id, upstream, head) = (at(0), at(1), at(2), at(3));
        if name.is_empty() || id.is_empty() {
            continue;
        }
        if let Some(branch) = name.strip_prefix(ORIGIN) {
            if branch != "HEAD" {
                listing.tracking.insert(branch.to_string(), id.to_string());
            }
        } else if head == "*" && !upstream.is_empty() {
            match upstream.strip_prefix(ORIGIN) {
                Some(branch) => listing.upstream = Some(branch.to_string()),
                None => listing.foreign_upstream = true,
            }
        }
    }
    listing
}

/// Branch name → the commit it points to on the server; None when that branch
/// does not exist there.
type BranchTips = HashMap<String, Option<String>>;

/// A branch missing on both sides is in sync too: there is nothing to bring.
fn tips_match(branches: &[String], tracking: &HashMap<String, String>, remote: &BranchTips) -> bool {
    branches.iter().all(|branch| tracking.get(branch) == remote.get(branch).and_then(Option::as_ref))
}

struct ComparePlan {
    host: String,
    owner: String,
    repo: String,
    branches: Vec<String>,
    tracking: HashMap<String, String>,
}

enum Plan {
    Skip,
    Fetch,
    Compare(ComparePlan),
}

async fn plan_repo(ctx: &Ctx, path: &str) -> Plan {
    let cwd = Path::new(path);
    let planned: AppResult<Plan> = async {
        // No remote: there is nothing to fetch.
        let Some(url) = get_remote_url_for_polling(cwd).await? else { return Ok(Plan::Skip) };
        let Some(remote) = crate::remote::parse_github_remote(&url) else { return Ok(Plan::Fetch) };
        let (default_branch, listed) = tokio::try_join!(
            resolve_default_branch(ctx, cwd),
            read(&["for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)%00%(HEAD)", "refs/heads", "refs/remotes/origin"], cwd)
        )?;
        let Some(default_branch) = default_branch.filter(|_| listed.ok()) else { return Ok(Plan::Fetch) };
        let RefListing { tracking, upstream, foreign_upstream } = parse_ref_listing(&listed.stdout);
        if foreign_upstream {
            return Ok(Plan::Fetch);
        }
        let mut branches = vec![default_branch];
        if let Some(upstream) = upstream.filter(|u| *u != branches[0]) {
            branches.push(upstream);
        }
        Ok(Plan::Compare(ComparePlan { host: remote.host, owner: remote.owner, repo: remote.repo, branches, tracking }))
    }
    .await;
    planned.unwrap_or(Plan::Fetch)
}

/// Where the listed branches point on the server (crate::github); None when
/// there is no working sign-in for the host or the request failed.
async fn remote_branch_tips(ctx: &Ctx, host: &str, repos: &[&ComparePlan]) -> Option<Vec<Option<BranchTips>>> {
    use crate::github::{client::GitHub, inbox};
    let queries: Vec<inbox::TipsQuery> =
        repos.iter().map(|plan| inbox::TipsQuery { owner: plan.owner.clone(), repo: plan.repo.clone(), branches: plan.branches.clone() }).collect();
    let answers = inbox::get_remote_branch_tips(&GitHub::new(ctx, host), &queries).await.ok()??;
    let tips = |answer: inbox::RemoteBranchTips| answer.into_iter().map(|(branch, oid)| (branch, oid.as_str().map(str::to_string))).collect();
    Some(answers.into_iter().map(|answer| answer.map(tips)).collect())
}

/// The repositories, of those given, that a `git fetch` could still change.
pub async fn repos_needing_fetch(ctx: &Ctx, paths: &[String]) -> Vec<String> {
    let plans = join_all(paths.iter().map(|path| plan_repo(ctx, path))).await;
    let mut needed: HashSet<&str> = HashSet::new();
    let mut by_host: Vec<(&str, Vec<(&str, &ComparePlan)>)> = Vec::new();
    for (path, plan) in paths.iter().zip(&plans) {
        match plan {
            Plan::Skip => {}
            Plan::Fetch => {
                needed.insert(path);
            }
            Plan::Compare(compare) => match by_host.iter_mut().find(|(host, _)| *host == compare.host) {
                Some((_, group)) => group.push((path, compare)),
                None => by_host.push((&compare.host, vec![(path, compare)])),
            },
        }
    }
    let answers = join_all(by_host.iter().map(|(host, group)| async move {
        let plans: Vec<&ComparePlan> = group.iter().map(|(_, plan)| *plan).collect();
        remote_branch_tips(ctx, host, &plans).await
    }))
    .await;
    for ((_, group), tips) in by_host.iter().zip(answers) {
        for (i, (path, plan)) in group.iter().enumerate() {
            let remote = tips.as_ref().and_then(|tips| tips.get(i)).and_then(Option::as_ref);
            if !remote.is_some_and(|remote| tips_match(&plan.branches, &plan.tracking, remote)) {
                needed.insert(path);
            }
        }
    }
    paths.iter().filter(|path| needed.contains(path.as_str())).cloned().collect()
}

// --- Channels ---------------------------------------------------------------------

#[derive(Default, Deserialize)]
struct UpdateStatusOptions {
    fetch: Option<bool>,
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let value = match channel {
        "git:clone" => json(clone_repository(ctx, &args.get::<String>(0)?, &args.get::<String>(1)?).await?)?,
        "git:cancelClone" => json(cancel_clone(&args.get::<String>(0)?).await)?,
        "git:addUpstreamRemote" => {
            let branch: Option<String> = args.get(2)?;
            json(add_upstream_remote(ctx, &cwd_arg(args, 0)?, &args.get::<String>(1)?, branch.as_deref()).await?)?
        }
        "git:upstreamStatus" => json(get_upstream_status(&cwd_arg(args, 0)?).await?)?,
        "git:fetchUpstream" => json(fetch_upstream(ctx, &cwd_arg(args, 0)?).await?)?,
        "git:syncWithUpstream" => json(sync_with_upstream(ctx, &cwd_arg(args, 0)?).await?)?,
        "git:remoteUrl" => {
            let name: Option<String> = args.get(1)?;
            let strict: Option<bool> = args.get(2)?;
            json(get_remote_url(&cwd_arg(args, 0)?, name.as_deref().unwrap_or("origin"), strict.unwrap_or(false)).await?)?
        }
        "git:getIdentity" => json(get_git_identity(&cwd_arg(args, 0)?).await?)?,
        "git:setIdentity" => {
            let scope: Value = args.get(1)?;
            let scope = scope.as_str().map_or_else(|| scope.to_string(), str::to_string);
            let values: GitIdentity = args.get(2)?;
            json(set_identity_keeping_profiles(ctx, &cwd_arg(args, 0)?, &scope, &values).await?)?
        }
        "git:fetch" => json(fetch_remote(ctx, &cwd_arg(args, 0)?).await?)?,
        "git:fetchDryRun" => json(fetch_dry_run(ctx, &cwd_arg(args, 0)?).await?)?,
        "git:pull" => json(pull(ctx, &cwd_arg(args, 0)?).await?)?,
        "git:push" => {
            let branch: Option<String> = args.get(1)?;
            let set_upstream: Option<bool> = args.get(2)?;
            json(push_branch(ctx, &cwd_arg(args, 0)?, &branch.unwrap_or_default(), set_upstream.unwrap_or(false)).await?)?
        }
        "git:forcePush" => json(force_push_branch(ctx, &cwd_arg(args, 0)?, &args.get::<String>(1)?).await?)?,
        "git:repoUpdateStatus" => {
            let options: Option<UpdateStatusOptions> = args.get(1)?;
            let fetch = options.unwrap_or_default().fetch.unwrap_or(false);
            json(get_repo_update_status(ctx, &cwd_arg(args, 0)?, fetch).await?)?
        }
        "git:reposNeedingFetch" => json(repos_needing_fetch(ctx, &args.get::<Vec<String>>(0)?).await)?,
        "git:updateToDefaultBranch" => json(update_to_default_branch(ctx, &cwd_arg(args, 0)?).await?)?,
        "git:branchIntegration" => {
            let base: Option<String> = args.get(1)?;
            json(get_branch_integration(ctx, &cwd_arg(args, 0)?, base.as_deref(), None).await?)?
        }
        "git:deleteIntegratedBranches" => {
            let base: Option<String> = args.get(2)?;
            json(delete_integrated_branches(ctx, &cwd_arg(args, 0)?, &args.get::<Vec<String>>(1)?, base.as_deref()).await?)?
        }
        "git:branchDeleteCheck" => json(get_branch_delete_check(ctx, &cwd_arg(args, 0)?, &args.get::<String>(1)?).await?)?,
        "git:deleteCheckedBranch" => json(delete_checked_branch(ctx, &cwd_arg(args, 0)?, &args.get::<String>(1)?, &args.get::<String>(2)?, args.get(3)?).await?)?,
        "identity:getOverview" => {
            let cwd: Option<String> = args.get(0)?;
            json(get_identity_overview(ctx, cwd.as_deref().filter(|c| !c.is_empty()).map(Path::new)).await?)?
        }
        "identity:setGlobal" => json(set_global_identity(ctx, &args.get::<NewIdentity>(0)?).await?)?,
        "identity:saveProfiles" => json(save_identity_profiles(ctx, &args.get::<Value>(0)?).await?)?,
        "identity:applyProfile" => json(apply_profile_to_repo(ctx, &cwd_arg(args, 0)?, &args.get::<String>(1)?).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::fs;

    use super::*;
    use crate::testing::{commit_file, git, init_repo, repo, TempDir};

    thread_local! {
        /// See config_env: tests run on one thread each (tokio's test runtime
        /// is single-threaded), so each gets its own global git config.
        pub static CONFIG_ENV: RefCell<HashMap<String, String>> = RefCell::new(HashMap::new());
    }

    fn s(path: &Path) -> &str {
        path.to_str().unwrap()
    }

    fn test_ctx(dir: &TempDir) -> Ctx {
        Ctx::for_test(dir.0.join("appdata")).0
    }

    /// Whether git fails there (testing::git panics instead).
    fn git_fails(cwd: &Path, args: &[&str]) -> bool {
        !std::process::Command::new("git").args(args).current_dir(cwd).output().unwrap().status.success()
    }

    /// A commit by a throwaway identity, for repositories that have none.
    fn commit_as_test(cwd: &Path, file: &str, message: &str) {
        fs::write(cwd.join(file), format!("{message}\n")).unwrap();
        git(cwd, &["add", file]);
        git(cwd, &["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", message]);
    }

    fn configure(cwd: &Path) {
        git(cwd, &["config", "user.name", "Test"]);
        git(cwd, &["config", "user.email", "test@example.com"]);
        git(cwd, &["config", "commit.gpgsign", "false"]);
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|n| n.to_string()).collect()
    }

    // --- Clone and push (test/gitProcess.test.ts) ---

    /// A bare remote with one commit on main, and two clones of it.
    struct Remotes {
        root: TempDir,
        remote: PathBuf,
        local: PathBuf,
        other: PathBuf,
    }

    fn remotes() -> Remotes {
        let root = TempDir::new("sync-remotes");
        let (remote, local, other) = (root.0.join("remote.git"), root.0.join("local"), root.0.join("other"));
        git(&root.0, &["init", "-q", "--bare", "-b", "main", s(&remote)]);
        for dir in [&local, &other] {
            git(&root.0, &["clone", "-q", s(&remote), s(dir)]);
            configure(dir);
            git(dir, &["checkout", "-q", "-B", "main"]);
        }
        commit_file(&local, "base.txt", "base\n", "base");
        git(&local, &["push", "-q", "-u", "origin", "main"]);
        git(&other, &["pull", "-q", "origin", "main"]);
        git(&other, &["branch", "-q", "--set-upstream-to=origin/main"]);
        Remotes { root, remote, local, other }
    }

    /// `local` on `feat`, whose published commit was amended.
    fn rewritten_feat(r: &Remotes) {
        git(&r.local, &["switch", "-q", "-c", "feat"]);
        commit_file(&r.local, "x.txt", "x\n", "mine");
        git(&r.local, &["push", "-q", "-u", "origin", "feat"]);
        git(&r.local, &["commit", "-q", "--amend", "-m", "mine v2"]);
    }

    fn subjects(cwd: &Path, branch: &str) -> String {
        git(cwd, &["log", "--format=%s", branch]).replace('\n', ",")
    }

    #[tokio::test]
    async fn a_force_push_replaces_only_the_named_branch_even_with_another_checked_out() {
        let r = remotes();
        rewritten_feat(&r);
        commit_file(&r.other, "m.txt", "m\n", "MAIN WORK");
        git(&r.other, &["push", "-q", "origin", "main"]);
        git(&r.local, &["fetch", "-q"]);
        git(&r.local, &["switch", "-q", "main"]);

        force_push_branch(&test_ctx(&r.root), &r.local, "feat").await.unwrap();
        assert_eq!(subjects(&r.remote, "feat"), "mine v2,base");
        assert_eq!(subjects(&r.remote, "main"), "MAIN WORK,base");
    }

    #[tokio::test]
    async fn a_force_push_goes_to_the_push_remote_when_the_branch_pulls_from_another() {
        let r = remotes();
        let fork = r.root.0.join("fork.git");
        git(&r.root.0, &["clone", "-q", "--bare", s(&r.remote), s(&fork)]);
        git(&r.local, &["remote", "add", "fork", s(&fork)]);
        git(&r.local, &["config", "remote.pushDefault", "fork"]);
        git(&r.local, &["switch", "-q", "-c", "feat"]);
        commit_file(&r.local, "x.txt", "x\n", "mine");
        git(&r.local, &["push", "-q", "fork", "feat"]);
        git(&r.local, &["push", "-q", "-u", "origin", "feat"]);
        git(&r.local, &["commit", "-q", "--amend", "-m", "mine v2"]);
        force_push_branch(&test_ctx(&r.root), &r.local, "feat").await.unwrap();
        assert_eq!((subjects(&fork, "feat"), subjects(&r.remote, "feat")), ("mine v2,base".into(), "mine,base".into()));
    }

    #[tokio::test]
    async fn a_merged_branch_that_is_only_behind_the_merged_commit_is_deleted() {
        let r = remotes();
        rewritten_feat(&r);
        git(&r.local, &["push", "-q", "--force", "origin", "feat"]);
        git(&r.local, &["switch", "-q", "main"]);
        // "Update branch" on GitHub: a commit this clone never fetched.
        git(&r.other, &["fetch", "-q"]);
        git(&r.other, &["switch", "-q", "feat"]);
        commit_file(&r.other, "y.txt", "y\n", "theirs");
        git(&r.other, &["push", "-q", "origin", "feat"]);
        let merged = git(&r.other, &["rev-parse", "HEAD"]);
        let ctx = test_ctx(&r.root);

        git(&r.local, &["branch", "-q", "ahead", "feat"]);
        git(&r.local, &["switch", "-q", "ahead"]);
        commit_file(&r.local, "z.txt", "z\n", "only here");
        git(&r.local, &["switch", "-q", "main"]);
        assert!(delete_checked_branch(&ctx, &r.local, "ahead", &merged, true).await.is_err());
        assert!(delete_checked_branch(&ctx, &r.local, "feat", &merged, false).await.is_err());
        delete_checked_branch(&ctx, &r.local, "feat", &merged, true).await.unwrap();
        assert_eq!(git(&r.local, &["branch", "--list", "feat"]), "");
    }

    #[tokio::test]
    async fn a_force_push_never_replaces_a_teammates_commit_fetched_or_not() {
        for fetched in [false, true] {
            let r = remotes();
            rewritten_feat(&r);
            git(&r.other, &["fetch", "-q"]);
            git(&r.other, &["switch", "-q", "feat"]);
            commit_file(&r.other, "t.txt", "t\n", "TEAMMATE");
            git(&r.other, &["push", "-q", "origin", "feat"]);
            if fetched {
                git(&r.local, &["fetch", "-q"]);
            }
            let refused = force_push_branch(&test_ctx(&r.root), &r.local, "feat").await.unwrap_err();
            assert_eq!(refused, AppError::from(msg!("git.leaseRejected")), "fetched: {fetched}");
            assert_eq!(subjects(&r.remote, "feat"), "TEAMMATE,mine,base");
        }
    }

    #[tokio::test]
    async fn clone_creates_the_folders_leading_to_the_destination() {
        let r = remotes();
        let destination = r.root.0.join("acme").join("team").join("site");
        let outcome = clone_repository(&test_ctx(&r.root), s(&r.remote), s(&destination)).await.unwrap();
        assert_eq!(outcome, CloneOutcome { status: "ok" });
        assert!(destination.join("base.txt").exists());
    }

    #[tokio::test]
    async fn a_failed_clone_leaves_no_empty_folders_behind_only_what_it_created() {
        let r = remotes();
        let ctx = test_ctx(&r.root);
        let missing = r.root.0.join("missing.git");
        assert!(clone_repository(&ctx, s(&missing), s(&r.root.0.join("acme").join("team").join("site"))).await.is_err());
        assert!(!r.root.0.join("acme").exists());
        assert!(r.root.0.exists());

        fs::create_dir(r.root.0.join("kept")).unwrap();
        assert!(clone_repository(&ctx, s(&missing), s(&r.root.0.join("kept").join("site"))).await.is_err());
        assert!(r.root.0.join("kept").exists());
    }

    #[tokio::test]
    async fn clone_sends_progress_events_for_its_destination() {
        let r = remotes();
        // A bundle goes through git's transport (a plain folder is copied
        // without any progress), so git reports receiving objects.
        let bundle = r.root.0.join("repo.bundle");
        git(&r.local, &["bundle", "create", "-q", s(&bundle), "--all"]);
        let destination = r.root.0.join("from-bundle");
        let (ctx, events) = Ctx::for_test(r.root.0.join("appdata"));
        clone_repository(&ctx, s(&bundle), s(&destination)).await.unwrap();

        let events = events.lock().unwrap().clone();
        assert!(!events.is_empty());
        for (channel, payload) in &events {
            assert_eq!(channel, "git:clone-progress");
            assert_eq!(payload["destination"], json!(s(&destination)));
        }
        let received = events.iter().map(|(_, p)| p).find(|p| p["phase"] == "receiving").expect("a receiving event");
        assert!(received["totalObjects"].as_u64().unwrap() > 0);
        assert!(received["percent"].as_u64().unwrap() <= 100);
    }

    #[test]
    fn progress_records_split_across_chunks_are_put_back_together() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = seen.clone();
        let parse = clone_progress_parser("C:\\x".into(), move |progress| sink.lock().unwrap().push(progress));
        parse("remote: Counting objects:  45% (5");
        assert!(seen.lock().unwrap().is_empty());
        parse("56/1234)\rremote: Counting objects:  46% (568/1234)\rReceiving objects:  62% (7412/11903), 5.43 MiB | 1.20 MiB/s\r");
        parse("Resolving deltas:  10% (1/10)\nnot progress\n");
        let seen = seen.lock().unwrap();
        // Only the newest record of each chunk.
        assert_eq!(
            *seen,
            vec![
                CloneProgress {
                    destination: "C:\\x".into(),
                    phase: "receiving",
                    percent: 62,
                    objects: 7412,
                    total_objects: 11903,
                    transferred: Some("5.43 MiB".into()),
                    rate: Some("1.20 MiB/s".into()),
                },
                CloneProgress { destination: "C:\\x".into(), phase: "resolving", percent: 10, objects: 1, total_objects: 10, transferred: None, rate: None },
            ]
        );
    }

    #[test]
    fn a_failed_clone_says_why_without_the_progress() {
        let stderr = "Cloning into 'x'...\nremote: Counting objects:   0% (1/878)\rremote: Counting objects: 100% (878/878), done.\n\
            Receiving objects:  99% (9/10), 98.04 MiB | 15.98 MiB/s\rFiltering content:  52% (20/38)\r\
            batch response: the `acme` organization has enabled OAuth App access restrictions\nfatal: a.png: smudge filter lfs failed\n";
        assert_eq!(
            without_progress(stderr),
            "Cloning into 'x'...\nbatch response: the `acme` organization has enabled OAuth App access restrictions\nfatal: a.png: smudge filter lfs failed"
        );
        assert!(oauth_app_refused(stderr));
        assert!(!oauth_app_refused("fatal: repository not found"));
        assert_eq!(parse_progress_record("Filtering content:  52% (20/38)", "x").unwrap().phase, "checkingOut");
    }

    #[tokio::test]
    async fn a_cancelled_clone_takes_away_what_it_created() {
        let r = remotes();
        let parent = r.root.0.join("acme");
        let destination = parent.join("site");
        // The clone waits in its folder's queue, as behind another git
        // command, so the cancel lands before git starts.
        let held = lock(&parent).await;
        let clone = tokio::spawn({
            let (ctx, remote, destination) = (test_ctx(&r.root), r.remote.clone(), destination.clone());
            async move { clone_repository(&ctx, s(&remote), s(&destination)).await }
        });
        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel_clone(s(&destination)).await;
        drop(held);
        assert_eq!(clone.await.unwrap().unwrap(), CloneOutcome { status: "cancelled" });
        assert!(!destination.exists());
        assert!(!parent.exists());
        assert!(r.root.0.exists());
    }

    #[tokio::test]
    async fn a_cancelled_clone_keeps_a_destination_that_was_already_there() {
        let r = remotes();
        let destination = r.root.0.join("mine");
        fs::create_dir(&destination).unwrap();
        let held = lock(&r.root.0).await;
        let clone = tokio::spawn({
            let (ctx, remote, destination) = (test_ctx(&r.root), r.remote.clone(), destination.clone());
            async move { clone_repository(&ctx, s(&remote), s(&destination)).await }
        });
        tokio::time::sleep(Duration::from_millis(500)).await;
        cancel_clone(s(&destination)).await;
        drop(held);
        assert_eq!(clone.await.unwrap().unwrap(), CloneOutcome { status: "cancelled" });
        assert!(destination.exists());
    }

    #[tokio::test]
    async fn clone_takes_only_allowed_urls() {
        let dir = TempDir::new("sync-clone-url");
        let ctx = test_ctx(&dir);
        let destination = dir.0.join("acme").join("site");
        for (url, expected) in [
            ("--upload-pack=touch pwned", msg!("git.cloneUrlStartsWithDash")),
            ("  -oProxyCommand=x", msg!("git.cloneUrlStartsWithDash")),
            ("ext::sh -c touch% pwned", msg!("git.cloneUrlNotAllowed")),
            ("fd::0", msg!("git.cloneUrlNotAllowed")),
            ("file:///etc", msg!("git.cloneUrlNotAllowed")),
            ("relative/path", msg!("git.cloneUrlNotAllowed")),
        ] {
            assert_eq!(clone_repository(&ctx, url, s(&destination)).await.unwrap_err(), expected.into(), "{url}");
        }
        assert!(!dir.0.join("acme").exists());
    }

    /// An LFS server with one object ("hi lfs\n"). It refuses requests carrying
    /// the token as GitHub does for a restricted organization, and all of them
    /// when not `public`.
    fn lfs_server(public: bool) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let base = url.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 4096];
                loop {
                    let text = String::from_utf8_lossy(&request).to_lowercase();
                    if let Some((head, body)) = text.split_once("\r\n\r\n") {
                        let length = head.lines().find_map(|line| line.strip_prefix("content-length: ")).map_or(0, |n| n.trim().parse().unwrap());
                        if body.len() >= length {
                            break;
                        }
                    }
                    match stream.read(&mut buffer) {
                        Ok(n) if n > 0 => request.extend_from_slice(&buffer[..n]),
                        _ => break,
                    }
                }
                let request = String::from_utf8_lossy(&request).to_lowercase();
                let (status, body) = if !public || request.contains("x-test-token") {
                    ("403 Forbidden", json!({ "message": "the `acme` organization has enabled OAuth App access restrictions" }).to_string())
                } else if request.starts_with("post") {
                    let object = json!({ "oid": LFS_OID, "size": 7, "actions": { "download": { "href": format!("{base}/object") } } });
                    ("200 OK", json!({ "transfer": "basic", "objects": [object] }).to_string())
                } else {
                    ("200 OK", "hi lfs\n".to_string())
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/vnd.git-lfs+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        url
    }

    const LFS_OID: &str = "a1392709791c5928246bcfb9d399ee193553ece0ed1e56a2d0948441cede47dc";

    /// `local` is one commit behind; that commit adds text files and an LFS one.
    fn remotes_with_incoming_lfs(server: &str) -> (Remotes, HashMap<String, String>) {
        let r = remotes();
        fs::write(r.other.join(".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n").unwrap();
        fs::write(r.other.join("a.txt"), "a\n").unwrap();
        fs::write(r.other.join("z.bin"), format!("version https://git-lfs.github.com/spec/v1\noid sha256:{LFS_OID}\nsize 7\n")).unwrap();
        let raw = ["-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=false"];
        git(&r.other, &[&raw[..], &["add", "."]].concat());
        git(&r.other, &[&raw[..], &["commit", "-q", "-m", "lfs"]].concat());
        git(&r.other, &["push", "-q", "origin", "HEAD:main"]);
        for (key, value) in [
            ("filter.lfs.process", "git-lfs filter-process"),
            ("filter.lfs.smudge", "git-lfs smudge -- %f"),
            ("filter.lfs.clean", "git-lfs clean -- %f"),
            ("filter.lfs.required", "true"),
            ("lfs.url", server),
        ] {
            git(&r.local, &["config", key, value]);
        }
        let env = [("GIT_CONFIG_COUNT", "1"), ("GIT_CONFIG_KEY_0", "http.extraHeader"), ("GIT_CONFIG_VALUE_0", "X-Test-Token: 1")];
        (r, env.map(|(key, value)| (key.to_string(), value.to_string())).into())
    }

    #[tokio::test]
    async fn a_pull_gets_the_lfs_files_an_organization_refuses_to_the_token() {
        let (r, env) = remotes_with_incoming_lfs(&lfs_server(true));
        let result = run_pull(&["pull", "--ff-only"], &r.local, &env).await.unwrap();
        assert!(result.ok(), "{}", result.stderr);
        assert_eq!(fs::read_to_string(r.local.join("z.bin")).unwrap(), "hi lfs\n");
        assert_eq!(git(&r.local, &["status", "--porcelain"]), "");
    }

    #[tokio::test]
    async fn a_pull_whose_lfs_files_are_refused_leaves_the_working_tree_alone() {
        let (r, env) = remotes_with_incoming_lfs(&lfs_server(false));
        let before = git(&r.local, &["rev-parse", "HEAD"]);
        let result = run_pull(&["pull", "--ff-only"], &r.local, &env).await.unwrap();
        assert!(!result.ok());
        assert!(oauth_app_refused(&result.stderr), "{}", result.stderr);
        assert_eq!(git(&r.local, &["rev-parse", "HEAD"]), before);
        assert_eq!(git(&r.local, &["status", "--porcelain"]), "");
        assert!(!r.local.join("a.txt").exists());
    }

    #[tokio::test]
    async fn a_switch_gets_its_lfs_files_or_leaves_the_working_tree_alone() {
        for public in [true, false] {
            let (r, env) = remotes_with_incoming_lfs(&lfs_server(public));
            git(&r.local, &["fetch", "-q"]);
            git(&r.local, &["branch", "-q", "media", "origin/main"]);
            let ready = fetch_lfs_before_checkout(&r.local, &env, "media").await;
            assert_eq!(ready.is_ok(), public);
            if public {
                assert!(super::super::history::switch_branch("media", &r.local).await.unwrap().switched);
                assert_eq!(fs::read_to_string(r.local.join("z.bin")).unwrap(), "hi lfs\n");
            }
            assert_eq!(git(&r.local, &["status", "--porcelain"]), "");
        }
    }

    #[tokio::test]
    async fn a_saved_login_that_cannot_be_read_does_not_stop_a_switch() {
        let r = remotes();
        let ctx = test_ctx(&r.root);
        crate::app_data::write_json(&ctx.user_data.join("secrets.json"), &json!({ "GitWeb/GitHub/github.com": "not a secret" })).unwrap();
        git(&r.local, &["remote", "set-url", "origin", "https://github.com/me/r.git"]);
        assert!(origin_auth_env(&ctx, &r.local).await.is_err());
        git(&r.local, &["branch", "-q", "topic"]);
        git(&r.local, &["branch", "-q", "-r", "-D", "origin/main"]);
        git(&r.local, &["update-ref", "refs/remotes/origin/feat", "HEAD"]);
        for (channel, name, expected) in [("git:switchBranch", "topic", "topic"), ("git:checkoutRemoteBranch", "origin/feat", "feat")] {
            super::super::history::route(&ctx, channel, &Args(&[json!(name), json!(s(&r.local))])).await.unwrap();
            assert_eq!(git(&r.local, &["branch", "--show-current"]), expected);
        }
    }

    #[tokio::test]
    async fn push_to_a_mirror_still_works() {
        let r = remotes();
        git(&r.local, &["config", "remote.origin.mirror", "true"]);
        commit_file(&r.local, "m.txt", "m\n", "mine");
        push_branch(&test_ctx(&r.root), &r.local, "main", false).await.unwrap();
        assert_eq!(subjects(&r.remote, "main"), "mine,base");
    }

    #[tokio::test]
    async fn push_sends_only_the_named_branch_whatever_the_remote_is_configured_to_push() {
        for (key, value) in [("remote.origin.push", "refs/heads/*:refs/heads/*"), ("push.default", "matching")] {
            let r = remotes();
            git(&r.local, &["config", key, value]);
            commit_file(&r.local, "m.txt", "m\n", "not to be sent");
            git(&r.local, &["switch", "-q", "-c", "feat", "origin/main"]);
            commit_file(&r.local, "x.txt", "x\n", "one");
            push_branch(&test_ctx(&r.root), &r.local, "feat", true).await.unwrap();
            commit_file(&r.local, "x.txt", "y\n", "two");
            push_branch(&test_ctx(&r.root), &r.local, "feat", false).await.unwrap();
            assert_eq!(subjects(&r.remote, "feat"), "two,one,base");
            assert_eq!(subjects(&r.remote, "main"), "base", "{key}");
        }
    }

    #[tokio::test]
    async fn push_brings_in_a_teammates_commit_from_the_remote_the_branch_tracks() {
        let r = remotes();
        git(&r.local, &["remote", "rename", "origin", "upstream"]);
        git(&r.local, &["remote", "add", "origin", s(&r.remote)]);
        let fork = r.root.0.join("fork.git");
        git(&r.root.0, &["clone", "-q", "--bare", s(&r.remote), s(&fork)]);
        git(&r.local, &["remote", "set-url", "origin", s(&fork)]);
        commit_file(&r.other, "t.txt", "t\n", "teammate");
        git(&r.other, &["push", "-q", "origin", "main"]);
        commit_file(&r.local, "m.txt", "m\n", "mine");
        push_branch(&test_ctx(&r.root), &r.local, "main", false).await.unwrap();
        assert_eq!(subjects(&r.remote, "main"), "mine,teammate,base");
        assert_eq!(subjects(&fork, "main"), "base");
    }

    #[tokio::test]
    async fn updating_the_default_branch_brings_what_origin_has_even_without_an_upstream() {
        let r = remotes();
        git(&r.local, &["branch", "--unset-upstream"]);
        commit_file(&r.other, "t.txt", "t\n", "teammate");
        git(&r.other, &["push", "-q", "origin", "main"]);
        git(&r.local, &["fetch", "-q", "origin"]);
        let result = update_to_default_branch(&test_ctx(&r.root), &r.local).await.unwrap();
        assert_eq!((result.outcome, result.commits_pulled), ("updated", 1), "{}", result.message);
        assert_eq!(subjects(&r.local, "main"), "teammate,base");
    }

    #[tokio::test]
    async fn push_refuses_when_another_branch_was_checked_out_meanwhile() {
        let r = remotes();
        git(&r.local, &["switch", "-q", "-c", "feat"]);
        git(&r.local, &["push", "-q", "-u", "origin", "feat"]);
        git(&r.local, &["switch", "-q", "main"]);
        commit_file(&r.local, "m.txt", "m\n", "not to be sent");

        let err = push_branch(&test_ctx(&r.root), &r.local, "feat", false).await.unwrap_err();
        assert_eq!(err, msg!("git.pushBranchChanged", "feat", "main").into());
        assert_eq!(subjects(&r.remote, "main"), "base");
    }

    #[tokio::test]
    async fn publishes_a_branch_that_shares_its_name_with_a_tag() {
        let r = remotes();
        git(&r.local, &["switch", "-q", "-c", "v1"]);
        git(&r.local, &["tag", "v1"]);
        commit_file(&r.local, "x.txt", "x\n", "on the branch");
        push_branch(&test_ctx(&r.root), &r.local, "v1", true).await.unwrap();
        assert_eq!(subjects(&r.remote, "refs/heads/v1"), "on the branch,base");
        commit_file(&r.local, "y.txt", "y\n", "more");
        push_branch(&test_ctx(&r.root), &r.local, "v1", false).await.unwrap();
        assert_eq!(subjects(&r.remote, "refs/heads/v1"), "more,on the branch,base");
    }

    #[tokio::test]
    async fn push_keeps_a_local_merge_commit_instead_of_flattening_it() {
        let r = remotes();
        // Local: a feature branch merged into main (a real merge commit).
        git(&r.local, &["checkout", "-q", "-b", "feature"]);
        commit_file(&r.local, "feature.txt", "f\n", "feature work");
        git(&r.local, &["checkout", "-q", "main"]);
        commit_file(&r.local, "main.txt", "m\n", "main work");
        git(&r.local, &["merge", "-q", "--no-ff", "--no-edit", "feature"]);
        // Meanwhile someone else pushed, so push has to integrate first.
        commit_file(&r.other, "other.txt", "o\n", "teammate work");
        git(&r.other, &["push", "-q"]);

        push_branch(&test_ctx(&r.root), &r.local, "main", false).await.unwrap();

        let subjects = git(&r.remote, &["log", "--format=%s", "main"]);
        assert!(subjects.contains("Merge branch 'feature'"));
        assert!(subjects.contains("teammate work"));
        assert!(subjects.contains("feature work"));
    }

    #[tokio::test]
    async fn push_keeps_a_local_merge_even_with_pull_ff_only_configured() {
        let r = remotes();
        git(&r.local, &["config", "pull.ff", "only"]);
        git(&r.local, &["checkout", "-q", "-b", "feature"]);
        commit_file(&r.local, "feature.txt", "f\n", "feature work");
        git(&r.local, &["checkout", "-q", "main"]);
        commit_file(&r.local, "main.txt", "m\n", "main work");
        git(&r.local, &["merge", "-q", "--no-ff", "--no-edit", "feature"]);
        commit_file(&r.other, "other.txt", "o\n", "teammate work");
        git(&r.other, &["push", "-q"]);

        push_branch(&test_ctx(&r.root), &r.local, "main", false).await.unwrap();

        let subjects = git(&r.remote, &["log", "--format=%s", "main"]);
        assert!(subjects.contains("Merge branch 'feature'"));
        assert!(subjects.contains("teammate work"));
    }

    #[tokio::test]
    async fn updating_the_default_branch_looks_at_the_branch_once_its_turn_comes() {
        let r = remotes();
        commit_file(&r.other, "other.txt", "o\n", "teammate work");
        git(&r.other, &["push", "-q"]);
        git(&r.local, &["fetch", "-q"]);
        // The refs it reads before queueing are cached by this first look.
        let ctx = test_ctx(&r.root);
        assert_eq!(resolve_default_branch(&ctx, &r.local).await.unwrap().as_deref(), Some("main"));

        let turn = lock(&r.local).await;
        let updating = tokio::spawn({
            let (ctx, local) = (ctx.clone(), r.local.clone());
            async move { update_to_default_branch(&ctx, &local).await }
        });
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!updating.is_finished());
        // The write that had the turn was a checkout.
        git(&r.local, &["checkout", "-q", "-b", "feature"]);
        let feature = git(&r.local, &["rev-parse", "feature"]);
        drop(turn);

        assert_eq!(updating.await.unwrap().unwrap().outcome, "updated");
        assert_eq!(git(&r.local, &["rev-parse", "feature"]), feature);
        assert_eq!(git(&r.local, &["log", "-1", "--format=%s", "main"]), "teammate work");
    }

    #[tokio::test]
    async fn pulling_and_syncing_leave_an_ignored_file_alone() {
        let expected: AppError = msg!("git.ignoredWouldOverwrite", ".env").into();
        for diverged in [false, true] {
            let r = remotes();
            commit_file(&r.other, ".env", "KEY=example\n", "env");
            git(&r.other, &["push", "-q"]);
            fs::write(r.local.join(".git/info/exclude"), ".env\n").unwrap();
            fs::write(r.local.join(".env"), "KEY=real\n").unwrap();
            git(&r.local, &["fetch", "-q"]);
            let ctx = test_ctx(&r.root);
            if diverged {
                commit_file(&r.local, "mine.txt", "x\n", "mine");
                assert_eq!(push_branch(&ctx, &r.local, "main", false).await.unwrap_err(), expected);
            } else {
                assert_eq!(pull(&ctx, &r.local).await.unwrap_err(), expected);
                assert_eq!(update_to_default_branch(&ctx, &r.local).await.unwrap_err(), expected);
            }
            assert_eq!(fs::read_to_string(r.local.join(".env")).unwrap(), "KEY=real\n");
        }
    }

    #[tokio::test]
    async fn a_sync_does_not_lose_a_file_untracked_in_a_local_commit() {
        let r = remotes();
        commit_file(&r.local, ".env", "KEY=real\n", "env");
        git(&r.local, &["push", "-q", "origin", "main"]);
        git(&r.local, &["rm", "-q", "--cached", ".env"]);
        commit_file(&r.local, ".gitignore", ".env\n", "stop tracking");
        git(&r.other, &["pull", "-q"]);
        commit_file(&r.other, "t.txt", "t\n", "teammate");
        git(&r.other, &["push", "-q"]);
        let err = push_branch(&test_ctx(&r.root), &r.local, "main", false).await.unwrap_err();
        assert_eq!(err, msg!("git.ignoredWouldOverwrite", ".env").into());
        assert_eq!(fs::read_to_string(r.local.join(".env")).unwrap(), "KEY=real\n");
    }

    #[tokio::test]
    async fn updating_the_default_branch_is_not_fooled_by_a_tag_of_its_name() {
        let r = remotes();
        git(&r.other, &["tag", "main"]);
        git(&r.other, &["push", "-q", "origin", "refs/tags/main"]);
        commit_file(&r.other, "t.txt", "t\n", "teammate");
        git(&r.other, &["push", "-q", "origin", "refs/heads/main"]);
        git(&r.local, &["checkout", "-q", "-b", "feature"]);
        git(&r.local, &["fetch", "-q", "--no-tags"]);
        let result = update_to_default_branch(&test_ctx(&r.root), &r.local).await.unwrap();
        assert_eq!(result.outcome, "updated");
        assert_eq!(subjects(&r.local, "refs/heads/main"), "teammate,base");
    }

    #[tokio::test]
    async fn undoing_a_clone_empties_a_folder_that_was_empty_and_keeps_it() {
        let dir = TempDir::new("undo-clone");
        let target = PathBuf::from(dir.dir("site"));
        fs::create_dir_all(target.join(".git/objects")).unwrap();
        undo_clone(&target, Destination::InUse, &dir.0, None).await;
        assert!(target.join(".git").exists());
        undo_clone(&target, Destination::EmptyFolder, &dir.0, None).await;
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn one_call_measures_every_branch_like_asking_one_by_one() {
        let r = remotes();
        let cwd = &r.local;
        for name in ["ahead", "odd(name)"] {
            git(cwd, &["checkout", "-q", "-b", name, "--track", "origin/main"]);
            commit_file(cwd, "a.txt", name, name);
        }
        git(cwd, &["checkout", "-q", "main"]);
        commit_file(cwd, "b.txt", "b\n", "on main");
        git(cwd, &["update-ref", "refs/remotes/origin/lost", "HEAD"]);
        git(cwd, &["branch", "-q", "orphaned", "--track", "origin/lost"]);
        git(cwd, &["update-ref", "-d", "refs/remotes/origin/lost"]);

        let known = distances_from(cwd, &git(cwd, &["rev-parse", "--short", "main"])).await.unwrap();
        for name in ["refs/heads/ahead", "refs/heads/odd(name)", "refs/heads/orphaned", "refs/remotes/origin/main"] {
            assert_eq!(known.get(name).copied(), count_ahead_behind(cwd, name, "main").await.unwrap(), "{name}");
        }
        assert!(distances_from(cwd, "nothing").await.unwrap().is_empty());

        let ctx = test_ctx(&r.root);
        for (name, gone, state) in [("ahead", false, "unmerged"), ("odd(name)", false, "unmerged"), ("orphaned", true, "unmerged")] {
            let report = get_branch_integration(&ctx, cwd, None, None).await.unwrap();
            let listed = report.branches.into_iter().find(|b| b.name == name).unwrap();
            assert_eq!((listed.upstream_gone, listed.state), (gone, state), "{name}");
            assert_eq!(get_branch_delete_check(&ctx, cwd, name).await.unwrap().branch, listed);
        }
    }

    #[tokio::test]
    async fn push_still_rebases_a_linear_branch() {
        let r = remotes();
        commit_file(&r.local, "mine.txt", "x\n", "my work");
        commit_file(&r.other, "other.txt", "o\n", "teammate work");
        git(&r.other, &["push", "-q"]);

        push_branch(&test_ctx(&r.root), &r.local, "main", false).await.unwrap();

        assert_eq!(git(&r.remote, &["rev-list", "--merges", "--count", "main"]), "0");
        assert_eq!(git(&r.remote, &["log", "-1", "--format=%s", "main"]), "my work");
    }

    #[tokio::test]
    async fn tells_a_repository_without_origin_from_a_folder_git_cannot_read_when_asked_to() {
        let repo = repo("sync-remote-url");
        commit_file(&repo.0, "a.txt", "a\n", "initial");
        assert_eq!(get_remote_url(&repo.0, "origin", true).await.unwrap(), None);
        // Outside any repository (the temp folder is not in one): exit 128, not "no such remote".
        let plain = TempDir::new("sync-plain");
        assert!(get_remote_url(&plain.0, "origin", true).await.is_err());
        assert_eq!(get_remote_url(&plain.0, "origin", false).await.unwrap(), None);
    }

    // --- test/gitPathsAndRefs.test.ts ---

    #[tokio::test]
    async fn refuses_an_unknown_identity_scope() {
        let repo = repo("sync-scope");
        commit_file(&repo.0, "a.txt", "a\n", "initial");
        let values = GitIdentity { name: Some("x".into()), email: None };
        assert_eq!(set_git_identity(&repo.0, "file=evil", &values).await.unwrap_err(), msg!("git.invalidValue", "file=evil").into());
        assert!(!repo.0.join("evil").exists());
    }

    #[tokio::test]
    async fn refuses_an_identity_git_could_not_use_and_writes_none_of_it() {
        let repo = repo("sync-identity");
        let set = |name: &str, email: &str| GitIdentity { name: Some(name.into()), email: Some(email.into()) };
        assert_eq!(set_git_identity(&repo.0, "local", &set("Ana", "ana")).await.unwrap_err(), msg!("identity.invalidEmail", "ana").into());
        assert_eq!(set_git_identity(&repo.0, "local", &set("<>", "ana@x.com")).await.unwrap_err(), msg!("identity.invalidName").into());
        assert_eq!(git(&repo.0, &["config", "--local", "user.name"]), "Test");
        // One of the two alone is still fine.
        set_git_identity(&repo.0, "local", &GitIdentity { name: Some("Ana".into()), email: None }).await.unwrap();
        assert_eq!(git(&repo.0, &["config", "--local", "user.name"]), "Ana");
        assert_eq!(git(&repo.0, &["config", "--local", "user.email"]), "test@example.com");
    }

    // --- A fork's upstream (test/fork.test.ts) ---

    /// An original with main and feature, and a clone of it standing in for the fork.
    fn fork_setup() -> (TempDir, PathBuf, PathBuf) {
        let dir = TempDir::new("sync-fork");
        let original = dir.0.join("original");
        fs::create_dir(&original).unwrap();
        init_repo(&original);
        commit_file(&original, "a.txt", "a\n", "a");
        git(&original, &["branch", "feature"]);
        let fork = dir.0.join("fork");
        git(&dir.0, &["clone", "-q", s(&original), s(&fork)]);
        (dir, original, fork)
    }

    fn remote_branches(cwd: &Path) -> Vec<String> {
        git(cwd, &["branch", "-r"]).lines().map(|b| b.trim().to_string()).collect()
    }

    #[tokio::test]
    async fn adds_the_original_as_upstream_and_fetches_its_branches() {
        let (dir, original, fork) = fork_setup();
        add_upstream_remote(&test_ctx(&dir), &fork, s(&original), None).await.unwrap();
        assert_eq!(git(&fork, &["remote", "get-url", "upstream"]), s(&original));
        let branches = remote_branches(&fork);
        assert!(branches.contains(&"upstream/main".to_string()) && branches.contains(&"upstream/feature".to_string()), "{branches:?}");
    }

    #[tokio::test]
    async fn keeps_an_upstream_the_clone_already_has() {
        let (dir, original, fork) = fork_setup();
        git(&fork, &["remote", "add", "upstream", "https://example.com/other.git"]);
        add_upstream_remote(&test_ctx(&dir), &fork, s(&original), None).await.unwrap();
        assert_eq!(git(&fork, &["remote", "get-url", "upstream"]), "https://example.com/other.git");
    }

    #[tokio::test]
    async fn refuses_an_upstream_url_git_would_read_as_an_option() {
        let (dir, _, fork) = fork_setup();
        assert!(add_upstream_remote(&test_ctx(&dir), &fork, "--upload-pack=evil", None).await.is_err());
        assert!(git_fails(&fork, &["remote", "get-url", "upstream"]));
    }

    #[tokio::test]
    async fn follows_only_the_given_branch_so_the_branch_menu_is_not_flooded() {
        let (dir, original, fork) = fork_setup();
        add_upstream_remote(&test_ctx(&dir), &fork, s(&original), Some("main")).await.unwrap();
        let branches = remote_branches(&fork);
        assert!(branches.contains(&"upstream/main".to_string()));
        assert!(!branches.iter().any(|b| b.starts_with("upstream/feature")));
        assert_eq!(git(&fork, &["symbolic-ref", "--short", "refs/remotes/upstream/HEAD"]), "upstream/main");
    }

    /// The original, the fork on GitHub (a bare repository) and the user's clone of the fork.
    struct ForkSync {
        dir: TempDir,
        ctx: Ctx,
        original: PathBuf,
        fork_on_github: PathBuf,
        local: PathBuf,
    }

    async fn fork_sync() -> ForkSync {
        let dir = TempDir::new("sync-upstream");
        let (original, fork_on_github, local) = (dir.0.join("original"), dir.0.join("fork.git"), dir.0.join("local"));
        git(&dir.0, &["init", "-q", "-b", "main", s(&original)]);
        commit_as_test(&original, "a.txt", "a");
        git(&dir.0, &["clone", "-q", "--bare", s(&original), s(&fork_on_github)]);
        git(&dir.0, &["clone", "-q", s(&fork_on_github), s(&local)]);
        let ctx = test_ctx(&dir);
        add_upstream_remote(&ctx, &local, s(&original), Some("main")).await.unwrap();
        ForkSync { dir, ctx, original, fork_on_github, local }
    }

    #[tokio::test]
    async fn has_no_status_without_an_upstream_remote() {
        let f = fork_sync().await;
        git(&f.local, &["remote", "remove", "upstream"]);
        assert_eq!(get_upstream_status(&f.local).await.unwrap(), None);
    }

    #[tokio::test]
    async fn counts_the_original_commits_the_local_main_does_not_have_after_a_fetch() {
        let f = fork_sync().await;
        commit_as_test(&f.original, "b.txt", "b");
        commit_as_test(&f.original, "c.txt", "c");
        let before = get_upstream_status(&f.local).await.unwrap().unwrap();
        assert_eq!((before.branch.as_str(), before.behind, before.ahead, before.has_local_branch), ("main", 0, 0, true));
        fetch_upstream(&f.ctx, &f.local).await.unwrap();
        let after = get_upstream_status(&f.local).await.unwrap().unwrap();
        assert_eq!((after.branch.as_str(), after.behind, after.ahead), ("main", 2, 0));
    }

    #[tokio::test]
    async fn brings_them_into_the_checked_out_main_and_pushes_it_to_the_fork() {
        let f = fork_sync().await;
        commit_as_test(&f.original, "b.txt", "b");
        commit_as_test(&f.original, "c.txt", "c");
        let result = sync_with_upstream(&f.ctx, &f.local).await.unwrap();
        assert_eq!(serde_json::to_value(&result).unwrap(), json!({ "branch": "main", "brought": 2, "pushed": true }));
        let tip = git(&f.original, &["rev-parse", "main"]);
        assert_eq!(git(&f.local, &["rev-parse", "main"]), tip);
        assert_eq!(git(&f.fork_on_github, &["rev-parse", "main"]), tip);
        assert_eq!(git(&f.local, &["status", "--porcelain"]), "");
        let status = get_upstream_status(&f.local).await.unwrap().unwrap();
        assert_eq!((status.behind, status.ahead), (0, 0));
    }

    #[tokio::test]
    async fn moves_main_without_touching_the_working_tree_when_another_branch_is_checked_out() {
        let f = fork_sync().await;
        git(&f.local, &["switch", "-q", "-c", "work"]);
        fs::write(f.local.join("draft.txt"), "not committed\n").unwrap();
        commit_as_test(&f.original, "b.txt", "b");
        let result = sync_with_upstream(&f.ctx, &f.local).await.unwrap();
        assert_eq!((result.brought, result.pushed), (1, true));
        assert_eq!(git(&f.local, &["rev-parse", "main"]), git(&f.original, &["rev-parse", "main"]));
        assert_eq!(git(&f.local, &["symbolic-ref", "--short", "HEAD"]), "work");
        assert_eq!(git(&f.local, &["status", "--porcelain"]), "?? draft.txt");
    }

    #[tokio::test]
    async fn does_nothing_when_the_original_has_nothing_new() {
        let f = fork_sync().await;
        let result = sync_with_upstream(&f.ctx, &f.local).await.unwrap();
        assert_eq!(serde_json::to_value(&result).unwrap(), json!({ "branch": "main", "brought": 0, "pushed": false }));
    }

    #[tokio::test]
    async fn refuses_to_mix_when_the_local_main_has_commits_of_its_own() {
        let f = fork_sync().await;
        commit_as_test(&f.local, "mine.txt", "mine");
        commit_as_test(&f.original, "b.txt", "b");
        let before = git(&f.local, &["rev-parse", "main"]);
        assert_eq!(sync_with_upstream(&f.ctx, &f.local).await.unwrap_err(), msg!("git.upstreamDiverged", "main", 1, 1).into());
        assert_eq!(git(&f.local, &["rev-parse", "main"]), before);
    }

    #[tokio::test]
    async fn keeps_the_local_update_when_pushing_to_the_fork_fails() {
        let f = fork_sync().await;
        git(&f.local, &["remote", "set-url", "origin", s(&f.dir.0.join("gone.git"))]);
        commit_as_test(&f.original, "b.txt", "b");
        let result = sync_with_upstream(&f.ctx, &f.local).await.unwrap();
        assert_eq!((result.branch.as_str(), result.brought, result.pushed), ("main", 1, false));
        assert!(result.push_error.is_some_and(|error| !error.is_empty()));
        assert_eq!(git(&f.local, &["rev-parse", "main"]), git(&f.original, &["rev-parse", "main"]));
    }

    // --- Branch integration (test/branchIntegration.test.ts) ---

    /// main ← merged (true merge), squashed (squash merge), rebased
    /// (cherry-picked), plus pending (work main does not have). HEAD ends on main.
    fn integration_repo() -> (TempDir, Ctx) {
        let repo = repo("sync-integration");
        let cwd = &repo.0;
        commit_file(cwd, "a.txt", "a\n", "initial");
        git(cwd, &["checkout", "-q", "-b", "merged"]);
        commit_file(cwd, "merged.txt", "m\n", "merged work");
        git(cwd, &["checkout", "-q", "-b", "squashed", "main"]);
        commit_file(cwd, "s1.txt", "1\n", "squash part 1");
        commit_file(cwd, "s2.txt", "2\n", "squash part 2");
        git(cwd, &["checkout", "-q", "-b", "rebased", "main"]);
        commit_file(cwd, "r.txt", "r\n", "rebased work");
        git(cwd, &["checkout", "-q", "-b", "pending", "main"]);
        commit_file(cwd, "p.txt", "p\n", "pending work");
        git(cwd, &["checkout", "-q", "main"]);
        git(cwd, &["merge", "-q", "--no-ff", "-m", "merge merged", "merged"]);
        git(cwd, &["merge", "-q", "--squash", "squashed"]);
        git(cwd, &["commit", "-q", "-m", "squashed (#1)"]);
        git(cwd, &["cherry-pick", "rebased"]);
        let ctx = test_ctx(&repo);
        (repo, ctx)
    }

    fn local_branches(cwd: &Path) -> Vec<String> {
        let mut names: Vec<String> = git(cwd, &["branch", "--format=%(refname:short)"]).lines().map(str::to_string).collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn tells_merged_squash_rebase_equivalent_and_pending_branches_apart() {
        let (repo, ctx) = integration_repo();
        let report = get_branch_integration(&ctx, &repo.0, Some("main"), None).await.unwrap();
        let states: HashMap<&str, &str> = report.branches.iter().map(|b| (b.name.as_str(), b.state)).collect();
        assert_eq!(report.base, "main");
        assert_eq!(states, HashMap::from([("merged", "merged"), ("squashed", "equivalent"), ("rebased", "equivalent"), ("pending", "unmerged")]));
        assert!(report.protected_names.contains(&"main".to_string()) && report.protected_names.contains(&"master".to_string()));
    }

    #[tokio::test]
    async fn a_change_the_user_s_diff_hides_still_counts_as_pending() {
        let (repo, ctx) = integration_repo();
        git(&repo.0, &["checkout", "-q", "main"]);
        fs::write(repo.0.join(".gitattributes"), "*.doc diff=hidden\n").unwrap();
        git(&repo.0, &["add", ".gitattributes"]);
        commit_file(&repo.0, "r.doc", "plain\n", "document");
        // What Git for Windows does to a .docx whose text did not change.
        git(&repo.0, &["config", "diff.hidden.textconv", "true"]);
        git(&repo.0, &["checkout", "-q", "-b", "formatting"]);
        commit_file(&repo.0, "t.txt", "text\n", "text");
        git(&repo.0, &["tag", "text"]);
        commit_file(&repo.0, "r.doc", "bold\n", "only formatting");
        git(&repo.0, &["checkout", "-q", "main"]);
        git(&repo.0, &["cherry-pick", "text"]);

        let results = delete_integrated_branches(&ctx, &repo.0, &names(&["formatting"]), Some("main")).await.unwrap();
        assert!(!results[0].deleted, "{results:?}");
        assert!(local_branches(&repo.0).contains(&"formatting".to_string()));
    }

    #[tokio::test]
    async fn a_comparison_git_could_not_make_is_not_merged() {
        let (repo, _) = integration_repo();
        let row = RefRow {
            reference: "refs/heads/pending".into(),
            name: "pending".into(),
            head: String::new(),
            symref: String::new(),
            upstream: String::new(),
            tip: String::new(),
            date: String::new(),
            subject: String::new(),
        };
        let state = |base: &'static str| inspect_branch(&repo.0, base, Box::leak(Box::default()), &row, false, None);
        assert_eq!(state("refs/heads/unreadable").await.unwrap().state, "unmerged");
        assert_eq!(state("refs/heads/pending").await.unwrap().state, "merged");
    }

    #[tokio::test]
    async fn does_not_treat_a_whitespace_only_difference_as_integrated() {
        let (repo, ctx) = integration_repo();
        // Same change as a commit on main, except for one trailing space.
        git(&repo.0, &["checkout", "-q", "-b", "spaces", "main~3"]);
        commit_file(&repo.0, "merged.txt", "m \n", "merged work, with a trailing space");
        git(&repo.0, &["checkout", "-q", "main"]);
        let report = get_branch_integration(&ctx, &repo.0, Some("main"), None).await.unwrap();
        assert_eq!(report.branches.iter().find(|b| b.name == "spaces").map(|b| b.state), Some("unmerged"));
    }

    #[tokio::test]
    async fn deletes_integrated_branches_and_refuses_main_pending_work_and_the_current_branch() {
        let (repo, ctx) = integration_repo();
        git(&repo.0, &["checkout", "-q", "merged"]);
        let wanted = names(&["squashed", "rebased", "pending", "main", "Main", "merged", "ghost"]);
        let results = delete_integrated_branches(&ctx, &repo.0, &wanted, Some("main")).await.unwrap();
        let by_name: HashMap<&str, bool> = results.iter().map(|r| (r.name.as_str(), r.deleted)).collect();
        assert_eq!(
            by_name,
            HashMap::from([("squashed", true), ("rebased", true), ("pending", false), ("main", false), ("Main", false), ("merged", false), ("ghost", false)])
        );
        assert_eq!(local_branches(&repo.0), ["main", "merged", "pending"]);
    }

    #[tokio::test]
    async fn refuses_a_branch_that_moved_after_the_integration_check() {
        let (repo, ctx) = integration_repo();
        git(&repo.0, &["checkout", "-q", "--detach", "merged"]);
        commit_file(&repo.0, "new.txt", "n\n", "new work");
        let moved = git(&repo.0, &["rev-parse", "HEAD"]);
        git(&repo.0, &["checkout", "-q", "main"]);
        // A queued command moves "merged" onto new work once the integration
        // snapshot has been taken: the delete must not follow it blindly.
        let mover = tokio::spawn({
            let (cwd, alias) = (repo.0.clone(), format!("alias.move=!sleep 5 && git branch -f merged {moved}"));
            async move { run(&["-c", alias.as_str(), "move"], &cwd, GitOptions::default()).await }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        let results = delete_integrated_branches(&ctx, &repo.0, &names(&["merged"]), Some("main")).await.unwrap();
        assert_eq!(mover.await.unwrap().unwrap().exit_code, Some(0));

        assert_eq!(
            serde_json::to_value(&results).unwrap(),
            json!([{ "name": "merged", "deleted": false, "reason": msg!("git.branchMovedSinceCheck", "merged") }])
        );
        assert_eq!(git(&repo.0, &["rev-parse", "merged"]), moved);
    }

    #[tokio::test]
    async fn never_deletes_anything_it_was_not_asked_for() {
        let (repo, ctx) = integration_repo();
        delete_integrated_branches(&ctx, &repo.0, &names(&["merged"]), Some("main")).await.unwrap();
        assert_eq!(local_branches(&repo.0), ["main", "pending", "rebased", "squashed"]);
    }

    #[tokio::test]
    async fn calls_a_squash_merged_branch_safe_to_delete_with_nothing_missing() {
        let (repo, ctx) = integration_repo();
        let check = get_branch_delete_check(&ctx, &repo.0, "squashed").await.unwrap();
        assert_eq!(check.base, "main");
        assert_eq!(check.branch.state, "equivalent");
        assert_eq!(check.missing_commits, []);
    }

    #[tokio::test]
    async fn lists_the_commits_main_does_not_have_and_flags_them_local_only_without_an_upstream() {
        let (repo, ctx) = integration_repo();
        let check = get_branch_delete_check(&ctx, &repo.0, "pending").await.unwrap();
        assert_eq!(check.branch.state, "unmerged");
        assert_eq!(check.missing_commits.iter().map(|c| c.summary.as_str()).collect::<Vec<_>>(), ["pending work"]);
        assert_eq!(check.local_only, None);
    }

    #[tokio::test]
    async fn counts_only_the_commits_on_neither_main_nor_the_upstream() {
        let (repo, ctx) = integration_repo();
        let cwd = &repo.0;
        git(cwd, &["remote", "add", "origin", s(cwd)]);
        git(cwd, &["update-ref", "refs/remotes/origin/pending", "pending"]);
        git(cwd, &["branch", "-q", "--set-upstream-to", "origin/pending", "pending"]);
        assert_eq!(get_branch_delete_check(&ctx, cwd, "pending").await.unwrap().local_only, Some(0));

        git(cwd, &["checkout", "-q", "pending"]);
        commit_file(cwd, "p2.txt", "p2\n", "more pending work");
        git(cwd, &["checkout", "-q", "main"]);
        assert_eq!(get_branch_delete_check(&ctx, cwd, "pending").await.unwrap().local_only, Some(1));
    }

    #[tokio::test]
    async fn counts_what_only_origin_name_has_and_offers_nothing_for_another_upstream() {
        let (repo, ctx) = integration_repo();
        let cwd = &repo.0;
        assert_eq!(get_branch_delete_check(&ctx, cwd, "squashed").await.unwrap().remote_only, None);

        git(cwd, &["remote", "add", "origin", s(cwd)]);
        git(cwd, &["update-ref", "refs/remotes/origin/squashed", "squashed"]);
        git(cwd, &["branch", "-q", "--set-upstream-to", "origin/squashed", "squashed"]);
        let tracked = get_branch_delete_check(&ctx, cwd, "squashed").await.unwrap();
        assert_eq!(tracked.remote_only, Some(0));
        assert_eq!(tracked.remote_tip, Some(git(cwd, &["rev-parse", "squashed"])));

        git(cwd, &["checkout", "-q", "--detach", "squashed"]);
        commit_file(cwd, "pushed-by-someone.txt", "x\n", "only on origin");
        git(cwd, &["update-ref", "refs/remotes/origin/squashed", "HEAD"]);
        git(cwd, &["checkout", "-q", "main"]);
        assert_eq!(get_branch_delete_check(&ctx, cwd, "squashed").await.unwrap().remote_only, Some(1));

        git(cwd, &["update-ref", "refs/remotes/origin/other", "squashed"]);
        git(cwd, &["branch", "-q", "--set-upstream-to", "origin/other", "squashed"]);
        assert_eq!(get_branch_delete_check(&ctx, cwd, "squashed").await.unwrap().remote_only, None);
    }

    #[tokio::test]
    async fn refuses_when_the_branch_moved_after_the_check_and_deletes_once_the_tip_matches() {
        let (repo, ctx) = integration_repo();
        let cwd = &repo.0;
        let checked = get_branch_delete_check(&ctx, cwd, "pending").await.unwrap();
        git(cwd, &["checkout", "-q", "pending"]);
        commit_file(cwd, "late.txt", "late\n", "late work");
        git(cwd, &["checkout", "-q", "main"]);

        assert!(delete_checked_branch(&ctx, cwd, "pending", &checked.branch.tip, false).await.is_err());
        assert_ne!(git(cwd, &["branch", "--list", "pending"]), "");

        let fresh = get_branch_delete_check(&ctx, cwd, "pending").await.unwrap();
        delete_checked_branch(&ctx, cwd, "pending", &fresh.branch.tip, false).await.unwrap();
        assert_eq!(git(cwd, &["branch", "--list", "pending"]), "");
    }

    #[tokio::test]
    async fn omits_origin_pending_and_a_matching_upstream_tip_and_reports_one_that_diverged() {
        let (repo, ctx) = integration_repo();
        let cwd = &repo.0;
        git(cwd, &["remote", "add", "origin", s(cwd)]);
        git(cwd, &["remote", "add", "upstream", s(cwd)]);
        git(cwd, &["update-ref", "refs/remotes/origin/pending", "pending"]);
        git(cwd, &["branch", "-q", "--set-upstream-to", "origin/pending", "pending"]);
        git(cwd, &["update-ref", "refs/remotes/upstream/pending", "pending"]);

        let same: Vec<String> = get_branch_integration(&ctx, cwd, Some("main"), None).await.unwrap().branches.into_iter().map(|b| b.name).collect();
        assert!(!same.contains(&"origin/pending".to_string()));
        assert!(!same.contains(&"upstream/pending".to_string()));
        assert!(same.contains(&"pending".to_string()));

        git(cwd, &["checkout", "-q", "--detach", "pending"]);
        commit_file(cwd, "remote-only.txt", "remote\n", "only on upstream");
        let diverged = git(cwd, &["rev-parse", "HEAD"]);
        git(cwd, &["update-ref", "refs/remotes/upstream/pending", &diverged]);
        git(cwd, &["checkout", "-q", "main"]);

        let report = get_branch_integration(&ctx, cwd, Some("main"), None).await.unwrap();
        assert!(!report.branches.iter().any(|b| b.name == "origin/pending"));
        let upstream = report.branches.iter().find(|b| b.name == "upstream/pending").unwrap();
        assert_eq!((upstream.remote_only, upstream.state), (true, "unmerged"));
    }

    // --- Update status between polls (test/repoUpdateStatusCache.test.ts) ---
    //
    // The Start screen polls this every few seconds; the ahead/behind part is
    // cached by the commits it compares. These cases move each of those
    // commits and expect the very next call to see it.

    struct Poll {
        _root: TempDir,
        ctx: Ctx,
        remote: PathBuf,
        repo: PathBuf,
        other: PathBuf,
    }

    fn poll_setup() -> Poll {
        let root = TempDir::new("sync-poll");
        let (remote, repo, other) = (root.0.join("remote.git"), root.0.join("repo"), root.0.join("other"));
        git(&root.0, &["init", "-q", "--bare", "-b", "main", s(&remote)]);
        fs::create_dir(&repo).unwrap();
        init_repo(&repo);
        git(&repo, &["remote", "add", "origin", s(&remote)]);
        commit_as_test(&repo, "a.txt", "initial");
        git(&repo, &["push", "-q", "-u", "origin", "main"]);
        git(&repo, &["remote", "set-head", "origin", "main"]);
        git(&root.0, &["clone", "-q", s(&remote), s(&other)]);
        configure(&other);
        let ctx = test_ctx(&root);
        Poll { _root: root, ctx, remote, repo, other }
    }

    async fn poll(p: &Poll, fetch: bool) -> RepoUpdateStatus {
        get_repo_update_status(&p.ctx, &p.repo, fetch).await.unwrap()
    }

    #[tokio::test]
    async fn starts_up_to_date_and_stays_so_on_a_repeated_poll() {
        let p = poll_setup();
        for _ in 0..2 {
            let status = poll(&p, false).await;
            assert_eq!((status.state, status.behind_default, status.ahead_of_default), ("upToDate", 0, 0));
        }
    }

    #[tokio::test]
    async fn sees_a_local_commit_on_the_next_poll() {
        let p = poll_setup();
        poll(&p, false).await;
        commit_as_test(&p.repo, "b.txt", "local work");
        let status = poll(&p, false).await;
        assert_eq!((status.ahead_of_default, status.behind_default), (1, 0));
        assert_eq!(status.last_commit.unwrap().subject, "local work");
    }

    #[tokio::test]
    async fn sees_the_remote_move_after_a_fetch() {
        let p = poll_setup();
        poll(&p, false).await;
        commit_as_test(&p.other, "c.txt", "pushed elsewhere");
        git(&p.other, &["push", "-q", "origin", "main"]);
        let fetched = poll(&p, true).await;
        assert_eq!((fetched.state, fetched.behind_default, fetched.local_default_behind, fetched.can_fast_forward), ("behind", 1, 1, true));
        // Fetched refs stay put, so a local-only poll still reports it.
        let again = poll(&p, false).await;
        assert_eq!((again.state, again.behind_default), ("behind", 1));
        git(&p.repo, &["merge", "-q", "--ff-only", "origin/main"]);
        let merged = poll(&p, false).await;
        assert_eq!((merged.state, merged.behind_default, merged.local_default_behind), ("upToDate", 0, 0));
    }

    #[tokio::test]
    async fn follows_a_branch_switch_and_a_detached_head() {
        let p = poll_setup();
        commit_as_test(&p.other, "c.txt", "pushed elsewhere");
        git(&p.other, &["push", "-q", "origin", "main"]);
        poll(&p, true).await;
        git(&p.repo, &["checkout", "-q", "-b", "feature", "origin/main"]);
        commit_as_test(&p.repo, "f.txt", "feature work");
        let feature = poll(&p, false).await;
        assert_eq!((feature.branch.as_deref(), feature.ahead_of_default, feature.behind_default), (Some("feature"), 1, 0));
        git(&p.repo, &["checkout", "-q", "--detach", "main"]);
        let detached = poll(&p, false).await;
        assert_eq!((detached.ahead_of_default, detached.behind_default), (0, 1));
    }

    #[tokio::test]
    async fn notices_a_remote_removed_and_added_back_between_polls() {
        let p = poll_setup();
        assert_eq!(poll(&p, false).await.state, "upToDate");
        git(&p.repo, &["remote", "remove", "origin"]);
        assert_eq!(poll(&p, false).await.state, "noRemote");
        git(&p.repo, &["remote", "add", "origin", s(&p.remote)]);
        git(&p.repo, &["fetch", "-q", "origin"]);
        assert_ne!(poll(&p, false).await.state, "noRemote");
    }

    #[tokio::test]
    async fn counts_edited_files_on_every_poll() {
        let p = poll_setup();
        assert_eq!(poll(&p, false).await.local_changes, 0);
        fs::write(p.repo.join("a.txt"), "edited elsewhere\n").unwrap();
        assert_eq!(poll(&p, false).await.local_changes, 1);
    }

    // --- Identity (test/identityProfiles.test.ts) ---

    #[test]
    fn writes_the_include_if_condition_git_expects() {
        assert_eq!(gitdir_pattern("C:\\Github\\Acme\\"), "C:/Github/Acme/");
        // A folder's brackets are its name, not a glob.
        assert_eq!(gitdir_pattern("C:\\w[1]"), "C:/w\\[1\\]/");
        assert_eq!(include_if_key("C:\\Github\\Acme", "windows"), "includeIf.gitdir/i:C:/Github/Acme/.path");
        assert_eq!(include_if_key("/home/me/acme", "linux"), "includeIf.gitdir:/home/me/acme/.path");
    }

    #[test]
    fn parses_z_show_origin_output_with_and_without_the_scope_field() {
        assert_eq!(
            parse_origin_record("global\0file:C:/Users/João Silva/.gitconfig\0me@x.com\0", true),
            Some(OriginRecord { scope: "global".into(), origin: "C:/Users/João Silva/.gitconfig".into(), value: "me@x.com".into() })
        );
        // Git before 2.26 has no --show-scope.
        assert_eq!(
            parse_origin_record("file:.git/config\0me@x.com\0", false),
            Some(OriginRecord { scope: String::new(), origin: ".git/config".into(), value: "me@x.com".into() })
        );
        assert_eq!(parse_origin_record("nonsense", true), None);
    }

    /// A real git, but never the developer's own config: a throwaway global
    /// file, no system file, and app data in a temp folder.
    struct Identity {
        root: TempDir,
        ctx: Ctx,
        user_data: PathBuf,
        global: PathBuf,
    }

    impl Identity {
        fn new() -> Self {
            let root = TempDir::new("sync-identity");
            let user_data = root.0.join("appdata");
            fs::create_dir_all(&user_data).unwrap();
            let global = root.0.join("global.gitconfig");
            CONFIG_ENV.with(|env| {
                *env.borrow_mut() = HashMap::from([
                    ("GIT_CONFIG_GLOBAL".to_string(), s(&global).to_string()),
                    ("GIT_CONFIG_NOSYSTEM".to_string(), "1".to_string()),
                ])
            });
            let ctx = Ctx::for_test(user_data.clone()).0;
            let identity = Identity { root, ctx, user_data, global };
            identity.git(&identity.root.0, &["config", "--global", "user.name", "Global Person"]);
            identity.git(&identity.root.0, &["config", "--global", "user.email", "global@example.com"]);
            identity
        }

        /// git with this test's global config.
        fn git(&self, cwd: &Path, args: &[&str]) -> String {
            let output = std::process::Command::new("git").args(args).current_dir(cwd).envs(config_env()).output().unwrap();
            assert!(output.status.success(), "git {}: {}", args.join(" "), String::from_utf8_lossy(&output.stderr));
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }

        fn new_repo(&self, segments: &[&str]) -> PathBuf {
            let dir = segments.iter().fold(self.root.0.clone(), |path, segment| path.join(segment));
            fs::create_dir_all(&dir).unwrap();
            self.git(&dir, &["init", "-q"]);
            dir
        }

        fn folder(&self, name: &str) -> String {
            s(&self.root.0.join(name)).to_string()
        }

        fn stored_profiles(&self) -> Value {
            crate::settings::get_settings(&self.user_data)["identityProfiles"].clone()
        }

        fn global_file(&self) -> String {
            fs::read_to_string(&self.global).unwrap_or_default()
        }
    }

    fn profile(id: &str, account: Option<&str>, folder: Option<&str>, name: &str, email: &str) -> Value {
        json!({ "id": id, "account": account, "folder": folder, "name": name, "email": email })
    }

    #[tokio::test]
    async fn keeps_the_user_s_own_include_under_the_same_key_as_a_profile() {
        let t = Identity::new();
        let folder = t.folder("shared-key");
        let key = include_if_key(&folder, std::env::consts::OS);
        t.git(&t.root.0, &["config", "--global", "--add", &key, "/user/own-work.gitconfig"]);
        save_identity_profiles(&t.ctx, &json!([profile("sk", None, Some(&folder), "SK", "sk@x.com")])).await.unwrap();
        save_identity_profiles(&t.ctx, &json!([profile("sk", None, Some(&folder), "SK2", "sk2@x.com")])).await.unwrap();
        save_identity_profiles(&t.ctx, &json!([])).await.unwrap();
        assert_eq!(t.git(&t.root.0, &["config", "--global", "--get-all", &key]), "/user/own-work.gitconfig");
    }

    #[tokio::test]
    async fn the_innermost_folder_s_profile_wins_whichever_was_created_first() {
        let t = Identity::new();
        let (outer, inner) = (t.folder("base"), format!("{}/acme", t.folder("base")));
        let repo = t.new_repo(&["base", "acme", "site"]);
        let (outer, inner) = (profile("out", None, Some(&outer), "Out", "out@x.com"), profile("in", None, Some(&inner), "In", "in@x.com"));
        for profiles in [json!([inner, outer]), json!([outer, inner])] {
            save_identity_profiles(&t.ctx, &profiles).await.unwrap();
            assert_eq!(t.git(&repo, &["config", "user.email"]), "in@x.com");
        }
    }

    #[tokio::test]
    async fn keeps_folder_profiles_in_force_when_the_global_identity_is_written_after_them() {
        let t = Identity::new();
        // No [user] yet: the profile's includeIf is the last thing in the file.
        fs::remove_file(&t.global).unwrap();
        let folder = t.folder("ordem");
        let repo = t.new_repo(&["ordem", "app"]);
        let profiles = json!([profile("ord", None, Some(&folder), "Perfil", "perfil@x.com")]);
        save_identity_profiles(&t.ctx, &profiles).await.unwrap();

        // Settings › Identidade: git appends [user] at the end of the file.
        set_global_identity(&t.ctx, &NewIdentity { name: "Global".into(), email: "global@x.com".into() }).await.unwrap();
        assert_eq!(t.git(&repo, &["config", "user.email"]), "perfil@x.com");

        // The AI's set_git_identity goes through git:setIdentity: same rule.
        fs::remove_file(&t.global).unwrap();
        save_identity_profiles(&t.ctx, &profiles).await.unwrap();
        let values = GitIdentity { name: Some("IA".into()), email: Some("ia@x.com".into()) };
        set_identity_keeping_profiles(&t.ctx, &t.root.0, "global", &values).await.unwrap();
        assert_eq!(t.git(&repo, &["config", "user.email"]), "perfil@x.com");
        assert_eq!(t.git(&t.root.0, &["config", "--global", "user.email"]), "ia@x.com");
    }

    #[tokio::test]
    async fn recognizes_a_profile_whose_folder_has_accents() {
        let t = Identity::new();
        let folder = t.folder("Ação Ltda");
        let repo = t.new_repo(&["Ação Ltda", "site"]);
        save_identity_profiles(&t.ctx, &json!([profile("acento", Some("acao"), Some(&folder), "Ação", "a@acao.com")])).await.unwrap();
        let identity = get_repo_identity(&t.ctx, &repo).await.unwrap();
        assert_eq!((identity.email.as_deref(), identity.source, identity.profile_id.as_deref()), (Some("a@acao.com"), "profile", Some("acento")));
    }

    #[tokio::test]
    async fn reports_the_global_identity_for_a_plain_repository() {
        let t = Identity::new();
        let repo = t.new_repo(&["plain"]);
        t.git(&repo, &["remote", "add", "origin", "https://github.com/someone/plain.git"]);
        let identity = get_repo_identity(&t.ctx, &repo).await.unwrap();
        assert_eq!(
            (identity.name.as_deref(), identity.email.as_deref(), identity.source, identity.remote_owner.as_deref()),
            (Some("Global Person"), Some("global@example.com"), "global", Some("someone"))
        );
    }

    #[tokio::test]
    async fn applies_a_folder_profile_to_every_repository_under_the_folder_with_spaces_in_the_path() {
        let t = Identity::new();
        let folder = t.folder("Acme Corp");
        let inside = t.new_repo(&["Acme Corp", "site"]);
        let outside = t.new_repo(&["elsewhere"]);
        let acme = profile("acme", Some("acme"), Some(&folder), "Ana Acme", "ana@acme.com");

        let overview = save_identity_profiles(&t.ctx, &json!([acme])).await.unwrap();
        assert_eq!(overview.profiles, json!([acme]));
        assert_eq!(t.stored_profiles(), json!([acme]));

        assert_eq!(t.git(&inside, &["config", "user.email"]), "ana@acme.com");
        let identity = get_repo_identity(&t.ctx, &inside).await.unwrap();
        assert_eq!(
            (identity.email.as_deref(), identity.name.as_deref(), identity.source, identity.profile_id.as_deref()),
            (Some("ana@acme.com"), Some("Ana Acme"), "profile", Some("acme"))
        );
        let elsewhere = get_repo_identity(&t.ctx, &outside).await.unwrap();
        assert_eq!((elsewhere.email.as_deref(), elsewhere.source), (Some("global@example.com"), "global"));

        // The commit really carries it.
        t.git(&inside, &["commit", "--allow-empty", "-q", "-m", "x"]);
        assert_eq!(t.git(&inside, &["log", "-1", "--format=%ae"]), "ana@acme.com");
    }

    #[tokio::test]
    async fn replaces_its_own_include_if_lines_on_every_save_and_leaves_the_user_s_alone() {
        let t = Identity::new();
        t.git(&t.root.0, &["config", "--global", "includeIf.gitdir:/somewhere/else/.path", "/user/own.gitconfig"]);
        let (first, second) = (t.folder("first"), t.folder("second"));
        save_identity_profiles(&t.ctx, &json!([profile("one", None, Some(&first), "One", "one@x.com")])).await.unwrap();
        save_identity_profiles(&t.ctx, &json!([profile("two", None, Some(&second), "Two", "two@x.com")])).await.unwrap();

        let config = t.global_file();
        assert!(config.contains("/somewhere/else/"));
        assert!(config.contains("/second/"));
        assert!(!config.contains("/first/"));
        // The removed profile's file is gone too.
        assert!(!t.user_data.join("git-identities").join("one.gitconfig").exists());
        assert!(t.user_data.join("git-identities").join("two.gitconfig").exists());

        save_identity_profiles(&t.ctx, &json!([])).await.unwrap();
        assert!(!t.global_file().contains("git-identities"));
        assert!(t.global_file().contains("/somewhere/else/"));
    }

    #[tokio::test]
    async fn refuses_an_invalid_profile_instead_of_saving_part_of_the_list() {
        let t = Identity::new();
        let bad = json!([profile("bad", Some("x"), None, "X", "not-an-email")]);
        assert_eq!(save_identity_profiles(&t.ctx, &bad).await.unwrap_err(), msg!("identity.invalidProfile").into());
        assert_eq!(t.stored_profiles(), json!([]));
    }

    #[tokio::test]
    async fn writes_a_profile_into_one_repository_on_request() {
        let t = Identity::new();
        let repo = t.new_repo(&["apply"]);
        save_identity_profiles(&t.ctx, &json!([profile("p", Some("acme"), None, "Ana", "ana@acme.com")])).await.unwrap();
        let identity = apply_profile_to_repo(&t.ctx, &repo, "p").await.unwrap();
        assert_eq!((identity.email.as_deref(), identity.source), (Some("ana@acme.com"), "local"));
        assert_eq!(t.git(&repo, &["config", "--local", "user.email"]), "ana@acme.com");
        assert_eq!(apply_profile_to_repo(&t.ctx, &repo, "missing").await.unwrap_err(), msg!("identity.profileNotFound").into());
    }

    #[tokio::test]
    async fn sets_and_validates_the_global_identity() {
        let t = Identity::new();
        let overview = set_global_identity(&t.ctx, &NewIdentity { name: "  New Name ".into(), email: "new@example.com".into() }).await.unwrap();
        assert_eq!(overview.global, GitIdentity { name: Some("New Name".into()), email: Some("new@example.com".into()) });
        let broken = NewIdentity { name: "X".into(), email: "broken".into() };
        assert_eq!(set_global_identity(&t.ctx, &broken).await.unwrap_err(), msg!("identity.invalidEmail", "broken").into());
        assert_eq!(get_identity_overview(&t.ctx, None).await.unwrap().global.email.as_deref(), Some("new@example.com"));
    }

    // --- Which repositories need a fetch (test/remoteTips.test.ts) ---

    fn row(name: &str, id: &str, upstream: &str, head: &str) -> String {
        [name, id, upstream, head].join("\0")
    }

    #[test]
    fn reads_the_origin_refs_and_the_upstream_of_the_checked_out_branch() {
        let stdout = [
            row("refs/heads/feature", "f1", "refs/remotes/origin/feature", "*"),
            row("refs/heads/main", "m1", "refs/remotes/origin/main", " "),
            row("refs/remotes/origin/HEAD", "m2", "", " "),
            row("refs/remotes/origin/feature", "f0", "", " "),
            row("refs/remotes/origin/main", "m2", "", " "),
        ]
        .join("\r\n");
        let listing = parse_ref_listing(&stdout);
        assert_eq!(listing.upstream.as_deref(), Some("feature"));
        assert!(!listing.foreign_upstream);
        assert_eq!(listing.tracking, HashMap::from([("feature".to_string(), "f0".to_string()), ("main".to_string(), "m2".to_string())]));
    }

    #[test]
    fn flags_an_upstream_on_another_remote_which_only_a_fetch_can_check() {
        let listing = parse_ref_listing(&row("refs/heads/main", "m1", "refs/remotes/upstream/main", "*"));
        assert_eq!((listing.upstream, listing.foreign_upstream), (None, true));
    }

    #[test]
    fn has_no_upstream_for_a_branch_that_was_never_pushed() {
        assert_eq!(parse_ref_listing(&row("refs/heads/wip", "w1", "", "*")).upstream, None);
    }

    fn tips(pairs: &[(&str, Option<&str>)]) -> BranchTips {
        pairs.iter().map(|(branch, tip)| (branch.to_string(), tip.map(str::to_string))).collect()
    }

    fn tracking() -> HashMap<String, String> {
        HashMap::from([("main".to_string(), "m2".to_string()), ("feature".to_string(), "f0".to_string())])
    }

    #[test]
    fn tips_match_only_when_every_branch_points_where_the_server_says() {
        assert!(tips_match(&names(&["main", "feature"]), &tracking(), &tips(&[("main", Some("m2")), ("feature", Some("f0"))])));
        assert!(!tips_match(&names(&["main", "feature"]), &tracking(), &tips(&[("main", Some("m3")), ("feature", Some("f0"))])));
    }

    #[test]
    fn wants_a_fetch_for_a_branch_deleted_on_the_server_so_the_stale_ref_is_pruned() {
        assert!(!tips_match(&names(&["feature"]), &tracking(), &tips(&[("feature", None)])));
    }

    #[test]
    fn treats_a_branch_missing_on_both_sides_as_in_sync() {
        assert!(tips_match(&names(&["gone"]), &tracking(), &tips(&[("gone", None)])));
    }

    #[tokio::test]
    async fn fetches_what_cannot_be_compared_and_skips_what_has_no_remote() {
        let dir = TempDir::new("sync-needing-fetch");
        let ctx = test_ctx(&dir);
        let (plain, elsewhere, gone) = (dir.0.join("plain"), dir.0.join("elsewhere"), dir.0.join("gone"));
        for repo in [&plain, &elsewhere] {
            fs::create_dir(repo).unwrap();
            init_repo(repo);
        }
        git(&elsewhere, &["remote", "add", "origin", "https://gitlab.com/o/r.git"]);
        let paths = vec![s(&plain).to_string(), s(&elsewhere).to_string(), s(&gone).to_string()];
        assert_eq!(repos_needing_fetch(&ctx, &paths).await, [s(&elsewhere).to_string(), s(&gone).to_string()]);
    }

    #[tokio::test]
    async fn a_push_never_aborts_the_merge_the_user_is_resolving() {
        let r = remotes();
        git(&r.local, &["checkout", "-q", "-b", "feature"]);
        commit_file(&r.local, "f.txt", "theirs\n", "feature work");
        git(&r.local, &["checkout", "-q", "main"]);
        commit_file(&r.local, "main.txt", "m\n", "main work");
        git(&r.local, &["merge", "-q", "--no-ff", "--no-edit", "feature"]);
        git(&r.local, &["checkout", "-q", "feature"]);
        commit_file(&r.local, "f.txt", "changed\n", "change f");
        git(&r.local, &["checkout", "-q", "main"]);
        commit_file(&r.local, "f.txt", "mine\n", "mine");
        assert!(git_fails(&r.local, &["merge", "-q", "feature"]));
        fs::write(r.local.join("f.txt"), "HAND RESOLVED\n").unwrap();
        git(&r.local, &["add", "f.txt"]);
        commit_file(&r.other, "other.txt", "o\n", "teammate work");
        git(&r.other, &["push", "-q"]);

        let err = push_branch(&test_ctx(&r.root), &r.local, "main", false).await.unwrap_err();
        assert_eq!(err, msg!("git.operationBlocksSync").into());
        assert!(r.local.join(".git").join("MERGE_HEAD").exists());
        assert_eq!(fs::read_to_string(r.local.join("f.txt")).unwrap().trim(), "HAND RESOLVED");
    }

    #[tokio::test]
    async fn a_fetch_updates_origin_too_when_the_branch_tracks_another_remote() {
        let r = remotes();
        git(&r.local, &["remote", "add", "upstream", s(&r.remote)]);
        git(&r.local, &["fetch", "-q", "upstream"]);
        git(&r.local, &["branch", "-q", "--set-upstream-to=upstream/main"]);
        commit_file(&r.other, "other.txt", "o\n", "teammate work");
        git(&r.other, &["push", "-q"]);
        fetch_remote(&test_ctx(&r.root), &r.local).await.unwrap();
        let newest = git(&r.remote, &["rev-parse", "main"]);
        for remote in ["origin/main", "upstream/main"] {
            assert_eq!(git(&r.local, &["rev-parse", remote]), newest, "{remote}");
        }
        git(&r.local, &["remote", "set-url", "origin", s(&r.root.0.join("gone.git"))]);
        fetch_remote(&test_ctx(&r.root), &r.local).await.unwrap();
    }

    #[tokio::test]
    async fn follows_the_remote_when_it_renames_its_default_branch() {
        let r = remotes();
        let ctx = test_ctx(&r.root);
        git(&r.local, &["remote", "set-head", "origin", "main"]);
        assert_eq!(resolve_default_branch(&ctx, &r.local).await.unwrap().as_deref(), Some("main"));
        git(&r.remote, &["branch", "-m", "main", "trunk"]);
        git(&r.local, &["fetch", "-q", "--prune", "origin"]);
        assert_eq!(resolve_default_branch(&ctx, &r.local).await.unwrap().as_deref(), Some("trunk"));
    }

    #[tokio::test]
    async fn a_merge_with_work_of_its_own_keeps_a_branch_unmerged() {
        let dir = repo("sync-evil-merge");
        let cwd = &dir.0;
        commit_file(cwd, "a.txt", "a\n", "base");
        git(cwd, &["checkout", "-q", "-b", "feature"]);
        commit_file(cwd, "f.txt", "f\n", "feature work");
        let work = git(cwd, &["rev-parse", "HEAD"]);
        git(cwd, &["checkout", "-q", "main"]);
        commit_file(cwd, "z.txt", "z\n", "main work");
        git(cwd, &["checkout", "-q", "feature"]);
        git(cwd, &["merge", "-q", "--no-commit", "--no-ff", "main"]);
        commit_file(cwd, "extra.txt", "only in the merge\n", "merge main");
        git(cwd, &["checkout", "-q", "main"]);
        git(cwd, &["cherry-pick", &work]);
        assert_eq!(find_equivalent(cwd, "main", &BaseScans::default(), "feature", 2).await.unwrap(), None);
    }

    #[tokio::test]
    async fn a_remote_without_a_default_branch_is_asked_once_until_its_branches_change() {
        let root = TempDir::new("no-default");
        let (remote, local) = (root.0.join("r.git"), root.0.join("l"));
        git(&root.0, &["init", "-q", "--bare", "-b", "trunk", s(&remote)]);
        fs::create_dir(&local).unwrap();
        init_repo(&local);
        commit_file(&local, "a.txt", "a\n", "a");
        git(&local, &["remote", "add", "origin", s(&remote)]);
        let ctx = test_ctx(&root);
        assert_eq!(resolve_default_branch(&ctx, &local).await.unwrap(), None);
        assert!(locked(&NO_DEFAULT_BRANCH).contains_key(&queue_key(&local)));
        git(&local, &["push", "-q", "origin", "HEAD:trunk"]);
        assert_eq!(resolve_default_branch(&ctx, &local).await.unwrap().as_deref(), Some("trunk"));

        // Unreachable is not an answer: asked again next time.
        let gone = root.0.join("g");
        fs::create_dir(&gone).unwrap();
        init_repo(&gone);
        git(&gone, &["remote", "add", "origin", s(&root.0.join("nowhere.git"))]);
        assert_eq!(resolve_default_branch(&ctx, &gone).await.unwrap(), None);
        assert!(!locked(&NO_DEFAULT_BRANCH).contains_key(&queue_key(&gone)));
    }
}
