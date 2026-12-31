//! Status, staging, diffs, commits, case collisions, init, and the
//! sensitive-file guard every commit path goes through.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use futures_util::future::try_join_all;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{literal_path, assert_not_option, check, cwd_arg, exec, exec_on_paths, lock, queue_key, read, read_with, run, GitOptions, GitResult};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::ipc::{blocking, json, Args};
use crate::{bail, msg};
use super::history::{is_new_file, parse_name_status, renamed_from, renamed_part};
use super::ops::assert_worktree_paths_within_repo;
use crate::paths;
use crate::sensitive::{finding_paths, scan_for_sensitive, ExtraFile, SensitiveFinding};

/// The project's co-author identity: the GitHub no-reply address of
/// CariSoftwareBRDev, the CariSoftwareBR project account (an organization
/// can't be a co-author). GitHub links the credit to that profile without
/// exposing any real e-mail address. The UI shows it in the settings.
pub const PROJECT_CO_AUTHOR_TRAILER: &str =
    "Co-authored-by: OpenGitDesktop <347057149+CariSoftwareBRDev@users.noreply.github.com>";

/// `source` for resolve_case_collision: keep what is on disk now.
pub const CASE_COLLISION_DISK_SOURCE: &str = ":disk";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StatusEntry {
    pub path: String,
    pub index: String,
    pub worktree: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub renamed_from: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepoStatus {
    pub entries: Vec<StatusEntry>,
    pub branch: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    pub upstream: Option<String>,
    /// A merge was started and not yet committed or aborted (MERGE_HEAD exists).
    /// Once every conflict is resolved this can be the only thing left — even with
    /// nothing to stage, when the resolution kept the current branch's version.
    pub merge_in_progress: bool,
    /// The merge, rebase, cherry-pick or revert that stopped midway, if any.
    #[cfg_attr(test, ts(type = "'merge' | 'rebase' | 'cherry-pick' | 'revert' | null"))]
    pub operation: Option<&'static str>,
    /// Tracked paths that differ only in letter case (agents.md and AGENTS.md),
    /// listed when one of them shows up as changed. Only on a case-insensitive
    /// disk (core.ignorecase), where they share one file.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub case_collisions: Option<Vec<CaseCollision>>,
}

/// One of the paths in a case collision, as the index holds it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CaseCollisionVersion {
    pub path: String,
    /// Index blob id.
    pub blob: String,
    pub mode: String,
    /// Line count of this version; null for a binary file.
    pub lines: Option<u64>,
    /// The one file on disk holds exactly this version right now.
    pub on_disk: bool,
}

/// Two or more tracked paths that differ only in letter case. On a
/// case-insensitive disk they are one file, so git always sees it as a change
/// to one of them, and restoring that path only moves the change to the other.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CaseCollision {
    pub versions: Vec<CaseCollisionVersion>,
    /// The name the shared file has on disk; null when it is missing.
    pub disk_path: Option<String>,
    /// The disk file matches none of the versions: it holds uncommitted edits.
    pub disk_edited: bool,
    /// Line count of the disk file when it is edited and not binary.
    pub disk_lines: Option<u64>,
}

/// The commit an approval card stands for: the branch ('' when detached),
/// HEAD ('' before the first commit) and tree it was built on, and the paths
/// the commit stages itself (none: exactly what was already staged).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitTarget {
    pub branch: String,
    pub head: String,
    pub tree: String,
    pub paths: Vec<String>,
}

/// Lines added/removed in one file of the working tree or the index.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FileLineStat {
    pub path: String,
    pub additions: u64,
    pub deletions: u64,
    pub binary: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorkingTreeStats {
    pub staged: Vec<FileLineStat>,
    pub unstaged: Vec<FileLineStat>,
}

/// `truncated`: a scan cap was hit, so some content went unread (names still count).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SensitiveScanResult {
    pub findings: Vec<SensitiveFinding>,
    pub truncated: bool,
}

/// `staged`: what the next commit would contain. `all`: everything the AI's
/// auto-stage would add (tracked changes and new files), scanned before it
/// stages, so the approval card can already show it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SensitiveScanScope {
    Staged,
    All,
}

/// One record of `git ls-files -s -z`.
#[derive(Debug, Clone, PartialEq)]
pub struct IndexEntry {
    pub mode: String,
    pub blob: String,
    pub stage: u8,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BranchHeader {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u64,
    pub behind: u64,
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid pattern")
}

fn literal_paths(paths: &[String]) -> Vec<String> {
    paths.iter().map(|path| literal_path(path)).collect()
}

/// `head` followed by `rest`, as git's argv.
fn argv(head: &[&str], rest: &[String]) -> Vec<String> {
    head.iter().map(|arg| arg.to_string()).chain(rest.iter().cloned()).collect()
}

fn with_env(env: Option<&HashMap<String, String>>) -> GitOptions<'static> {
    GitOptions::env(env.cloned().unwrap_or_default())
}

pub async fn is_git_repository(cwd: &Path) -> AppResult<bool> {
    let result = read(&["rev-parse", "--is-inside-work-tree"], cwd).await?;
    Ok(result.ok() && result.stdout.trim() == "true")
}

/// The top folder of the repository `cwd` is in: git names files from there,
/// so a subfolder cannot stand for the repository. `cwd` as given when it is
/// already the top one; None outside a repository.
pub async fn repository_root(cwd: &Path) -> AppResult<Option<String>> {
    if !is_git_repository(cwd).await? {
        return Ok(None);
    }
    let prefix = check(read(&["rev-parse", "--show-prefix"], cwd).await?, &["rev-parse"])?;
    if prefix.stdout.trim_end_matches(['\r', '\n']).is_empty() {
        return Ok(Some(paths::text(cwd)));
    }
    let top = check(read(&["rev-parse", "--show-toplevel"], cwd).await?, &["rev-parse"])?;
    Ok(Some(paths::normalize(top.stdout.trim_end_matches(['\r', '\n']))))
}

pub async fn init_repository(cwd: &Path) -> AppResult<()> {
    check(run(&["init"], cwd, GitOptions::default()).await?, &["init"])?;
    Ok(())
}

// Parses `git status --porcelain=v1 -z` (NUL-delimited, no quoting/escaping
// surprises).
pub fn parse_status_entries(raw: &str) -> Vec<StatusEntry> {
    let parts: Vec<&str> = raw.split('\0').filter(|part| !part.is_empty()).collect();
    let mut entries = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        let record = parts[i];
        let mut chars = record.chars();
        let index = chars.next().map(String::from).unwrap_or_default();
        let worktree = chars.next().map(String::from).unwrap_or_default();
        let path = record.char_indices().nth(3).map_or("", |(at, _)| &record[at..]).to_string();
        // -z puts a rename's source in the next record, whichever column says
        // R/C (a worktree rename shows up after `git add -N`).
        let renamed = ["R", "C"].contains(&index.as_str()) || ["R", "C"].contains(&worktree.as_str());
        let renamed_from = if renamed {
            i += 1;
            parts.get(i).map(|part| part.to_string())
        } else {
            None
        };
        entries.push(StatusEntry { path, index, worktree, renamed_from });
        i += 1;
    }
    entries
}

/// The `## ` record from `git status -b`. Branch names may contain dots
/// (`fix/1.0.0`); the upstream separator is the literal `...`, not the first
/// dot. Detached HEAD is `## HEAD (no branch)`, and `HEAD` is not a branch:
/// publishing it would commit onto nothing and push a branch called HEAD.
pub fn parse_status_branch_header(header: &str) -> BranchHeader {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| regex(r"^## (?:No commits yet on )?(.+?)(?:\.\.\.(\S+))?(?:\s|$)"));
    static AHEAD: LazyLock<Regex> = LazyLock::new(|| regex(r"ahead ([0-9]+)"));
    static BEHIND: LazyLock<Regex> = LazyLock::new(|| regex(r"behind ([0-9]+)"));
    let mut branch = None;
    let mut upstream = None;
    if !header.starts_with("## HEAD (no branch)") {
        if let Some(found) = HEADER.captures(header) {
            branch = found.get(1).map(|m| m.as_str().trim().to_string()).filter(|name| !name.is_empty());
            // Deleted there: nothing to compare with, and a push publishes it again.
            upstream = found.get(2).map(|m| m.as_str().to_string()).filter(|_| !header.ends_with(" [gone]"));
        }
    }
    let count = |pattern: &Regex| pattern.captures(header).and_then(|found| found[1].parse().ok()).unwrap_or(0);
    BranchHeader { branch, upstream, ahead: count(&AHEAD), behind: count(&BEHIND) }
}

const SLOW_STATUS: Duration = Duration::from_secs(2);
/// Repositories (by queue key) whose index was already refreshed by this process.
static REFRESHED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// Saves what git learned by reading the files. In a repository copied from
/// another folder no file matches the times in the index, and a status that
/// never writes it would read every file again on each poll. Best effort.
async fn save_refreshed_index(cwd: &Path) {
    let _ = run(&["status", "--porcelain", "--untracked-files=no"], cwd, GitOptions::default()).await;
}

pub async fn get_status(cwd: &Path) -> AppResult<RepoStatus> {
    // A read (GIT_OPTIONAL_LOCKS=0): status is polled in the background, and
    // the index refresh it would otherwise write takes .git/index.lock, racing
    // whatever git command runs in a terminal, an IDE, or our own queue.
    // --untracked-files=all lists every new file instead of collapsing a new
    // folder into one "src/" entry, which could be neither viewed nor staged
    // file by file.
    let started = Instant::now();
    let result = read(&["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"], cwd).await?;
    let result = check(result, &["status"])?;
    if started.elapsed() > SLOW_STATUS && REFRESHED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).insert(queue_key(cwd)) {
        let cwd = cwd.to_path_buf();
        // In its own task: a caller may be holding the repository's turn.
        tokio::spawn(async move { save_refreshed_index(&cwd).await });
    }

    // -b puts the branch header first, as its own NUL-terminated record.
    let raw = result.stdout.as_str();
    let (header, rest) = raw.split_once('\0').unwrap_or((raw, ""));
    let BranchHeader { branch, upstream, ahead, behind } = parse_status_branch_header(header);

    let operation = super::ops::get_operation_in_progress(cwd).await?;
    let entries = parse_status_entries(rest);
    // Best effort: a failed lookup must never cost the user the status itself.
    let case_collisions = find_case_collisions(cwd, &entries).await.unwrap_or_default();
    Ok(RepoStatus {
        entries,
        branch,
        ahead,
        behind,
        upstream,
        merge_in_progress: operation == Some("merge"),
        operation,
        case_collisions: (!case_collisions.is_empty()).then_some(case_collisions),
    })
}

// --- Paths that differ only in letter case ----------------------------------
//
// agents.md and AGENTS.md can both be tracked (committed on Linux, or added by
// a tool). On Windows and macOS they are one file on disk, so git always shows
// one of them as changed, and `git restore` only moves the change to the other.

/// Parses `git ls-files -s -z`: "<mode> <blob> <stage>\t<path>\0" per entry.
pub fn parse_ls_files_stage(raw: &str) -> Vec<IndexEntry> {
    static RECORD: LazyLock<Regex> = LazyLock::new(|| regex(r"(?s)^([0-9]+) ([0-9a-f]+) ([0-9])\t(.+)$"));
    raw.split('\0')
        .filter_map(|record| RECORD.captures(record))
        .map(|found| IndexEntry {
            mode: found[1].to_string(),
            blob: found[2].to_string(),
            stage: found[3].parse().unwrap_or(0),
            path: found[4].to_string(),
        })
        .collect()
}

/// Groups the index paths that differ only in letter case: on a
/// case-insensitive disk each group is a single file. Conflicted entries
/// (stage 1-3) are left out: a merge in progress owns those paths.
pub fn group_case_collisions(entries: &[IndexEntry]) -> Vec<Vec<IndexEntry>> {
    let mut groups: Vec<Vec<IndexEntry>> = Vec::new();
    let mut by_folded: HashMap<String, usize> = HashMap::new();
    for entry in entries.iter().filter(|entry| entry.stage == 0) {
        match by_folded.get(&entry.path.to_lowercase()) {
            Some(&at) => groups[at].push(entry.clone()),
            None => {
                by_folded.insert(entry.path.to_lowercase(), groups.len());
                groups.push(vec![entry.clone()]);
            }
        }
    }
    groups.retain(|group| group.len() > 1);
    groups
}

async fn index_path(cwd: &Path) -> AppResult<PathBuf> {
    let asked = ["rev-parse", "--git-path", "index"];
    Ok(cwd.join(read_checked(&asked, cwd, &asked[..2]).await?.trim()))
}

type CaseGroups = Vec<Vec<IndexEntry>>;

/// The colliding groups in the index. Status is polled every few seconds, so
/// the listing is cached until the index file changes.
async fn case_collision_groups(cwd: &Path) -> AppResult<CaseGroups> {
    static CACHE: LazyLock<Mutex<HashMap<String, (String, CaseGroups)>>> = LazyLock::new(Default::default);
    let key = queue_key(cwd);
    let index = match tokio::fs::metadata(cwd.join(".git").join("index")).await {
        Ok(info) => Ok(info),
        // A linked worktree keeps its index elsewhere, and its .git is a file.
        Err(_) => tokio::fs::metadata(index_path(cwd).await?).await,
    };
    let stamp = index.ok().map(|info| {
        let modified = info.modified().ok().and_then(|at| at.duration_since(UNIX_EPOCH).ok()).map_or(0, |at| at.as_nanos());
        format!("{modified}:{}", info.len())
    });
    if let Some(stamp) = &stamp {
        let cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((_, groups)) = cache.get(&key).filter(|(cached, _)| cached == stamp) {
            return Ok(groups.clone());
        }
    }

    let mut groups = Vec::new();
    // Only where the disk folds case: elsewhere the paths are separate files.
    let ignore_case = read(&["config", "--bool", "core.ignorecase"], cwd).await?;
    if ignore_case.stdout.trim() == "true" {
        let listed = read(&["ls-files", "-s", "-z"], cwd).await?;
        if listed.ok() {
            groups = group_case_collisions(&parse_ls_files_stage(&listed.stdout));
        }
    }
    if let Some(stamp) = stamp {
        CACHE.lock().unwrap_or_else(|p| p.into_inner()).insert(key, (stamp, groups.clone()));
    }
    Ok(groups)
}

/// Collisions that touch a changed path: the ones the user is seeing right now.
async fn find_case_collisions(cwd: &Path, entries: &[StatusEntry]) -> AppResult<Vec<CaseCollision>> {
    let changed: HashSet<String> = entries.iter().filter(|e| e.index != "?").map(|e| e.path.to_lowercase()).collect();
    if changed.is_empty() {
        return Ok(Vec::new());
    }
    let groups = case_collision_groups(cwd).await?;
    let touched = groups.iter().filter(|group| changed.contains(&group[0].path.to_lowercase()));
    try_join_all(touched.map(|group| describe_case_collision(cwd, group))).await
}

fn count_lines(text: &str) -> Option<u64> {
    if text.contains('\0') {
        return None;
    }
    if text.is_empty() {
        return Some(0);
    }
    let breaks = text.matches('\n').count() as u64;
    Some(if text.ends_with('\n') { breaks } else { breaks + 1 })
}

/// posix.dirname and posix.basename of a repo-relative path.
fn posix_split(path: &str) -> (String, String) {
    let trimmed = path.trim_end_matches('/');
    let trimmed = if trimmed.is_empty() && path.starts_with('/') { "/" } else { trimmed };
    match trimmed.rfind('/') {
        None => (".".to_string(), trimmed.to_string()),
        Some(0) => ("/".to_string(), trimmed[1..].to_string()),
        Some(at) => (trimmed[..at].trim_end_matches('/').to_string(), trimmed[at + 1..].to_string()),
    }
}

/// The name the file really has on disk (any case), as a repo-relative path.
async fn find_disk_name(cwd: &Path, relative_path: &str) -> AppResult<Option<String>> {
    let (folder, name) = posix_split(relative_path);
    let wanted = name.to_lowercase();
    let mut names = Vec::new();
    if let Ok(mut listing) = tokio::fs::read_dir(PathBuf::from(paths::resolve_within_repo(&paths::text(cwd), &folder)?)).await {
        while let Ok(Some(entry)) = listing.next_entry().await {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    let Some(found) = names.into_iter().find(|name| name.to_lowercase() == wanted) else {
        return Ok(None);
    };
    Ok(Some(if folder == "." { found } else { format!("{folder}/{found}") }))
}

async fn disk_blob_of(cwd: &Path, disk_path: &str) -> AppResult<Option<String>> {
    let hashed = read(&["hash-object", "--", disk_path], cwd).await?;
    Ok(hashed.ok().then(|| hashed.stdout.trim().to_string()))
}

async fn describe_case_collision(cwd: &Path, group: &[IndexEntry]) -> AppResult<CaseCollision> {
    let disk_path = find_disk_name(cwd, &group[0].path).await?;
    let disk_blob = match &disk_path {
        Some(path) => disk_blob_of(cwd, path).await?,
        None => None,
    };
    let versions = try_join_all(group.iter().map(|entry| {
        let disk_blob = disk_blob.as_deref();
        async move {
            let content = read(&["cat-file", "blob", &entry.blob], cwd).await?;
            AppResult::Ok(CaseCollisionVersion {
                path: entry.path.clone(),
                blob: entry.blob.clone(),
                mode: entry.mode.clone(),
                lines: if content.ok() { count_lines(&content.stdout) } else { None },
                on_disk: disk_blob == Some(entry.blob.as_str()),
            })
        }
    }))
    .await?;
    let disk_edited = disk_path.is_some() && !versions.iter().any(|v| v.on_disk);
    let disk_lines = match (&disk_path, disk_edited) {
        (Some(path), true) => {
            let file = PathBuf::from(paths::resolve_within_repo(&paths::text(cwd), path)?);
            let text = tokio::fs::read(file).await.map_or_else(|_| "\0".to_string(), |bytes| String::from_utf8_lossy(&bytes).into_owned());
            count_lines(&text)
        }
        _ => None,
    };
    Ok(CaseCollision { versions, disk_path, disk_edited, disk_lines })
}

/// A rename that only changes case needs a stop in between on a
/// case-insensitive disk.
async fn rename_case_only(cwd: &Path, from: &str, to: &str) -> AppResult<()> {
    let source = PathBuf::from(paths::resolve_within_repo(&paths::text(cwd), from)?);
    let target = PathBuf::from(paths::resolve_within_repo(&paths::text(cwd), to)?);
    let temp = PathBuf::from(format!("{}.{}.case-rename", target.to_string_lossy(), std::process::id()));
    tokio::fs::rename(&source, &temp).await?;
    tokio::fs::rename(&temp, &target).await?;
    Ok(())
}

/// Electron's shell.trashItem (the fs_trash command): the OS recycle bin.
async fn trash_item(path: PathBuf) -> Result<(), String> {
    #[cfg(test)]
    if let Some(result) = tests::fake_trash(&path) {
        return result;
    }
    blocking(move || crate::fsops::fs_trash(path.to_string_lossy().into_owned())).await
}

/// Leaves a single path of a case collision in the index, with the chosen
/// content: one of the versions in the index (`source` is its path) or the
/// file on disk as it is (CASE_COLLISION_DISK_SOURCE). The result is staged,
/// for the user to commit. Every other version is still in the last commit,
/// and disk edits that are in no version go to the OS trash: nothing is lost.
pub async fn resolve_case_collision(cwd: &Path, keep_path: &str, source: &str) -> AppResult<()> {
    // One turn for all of it: another write in between would find the index half changed.
    let _turn = lock(cwd).await;
    // Re-read from the index: the screen or the approval card may be stale.
    let pathspec = format!(":(icase,literal){keep_path}");
    let listed = check(read(&["ls-files", "-s", "-z", "--", &pathspec], cwd).await?, &["ls-files"])?;
    assert_worktree_paths_within_repo(&paths::text(cwd), &[keep_path.to_string()])?;
    let folded = keep_path.to_lowercase();
    let group: Vec<IndexEntry> = parse_ls_files_stage(&listed.stdout).into_iter().filter(|e| e.path.to_lowercase() == folded).collect();
    if group.iter().any(|e| e.stage != 0) {
        return Err(msg!("git.caseCollisionConflicted", keep_path).into());
    }
    let keep = group.iter().position(|e| e.path == keep_path);
    let Some(keep) = keep.filter(|_| group.len() >= 2) else {
        return Err(msg!("git.caseCollisionGone", keep_path).into());
    };
    let others: Vec<String> = group.iter().enumerate().filter(|(at, _)| *at != keep).map(|(_, e)| literal_path(&e.path)).collect();
    let disk_path = find_disk_name(cwd, keep_path).await?;
    let remove_others = argv(&["rm", "--cached", "-q", "--"], &others);

    if source == CASE_COLLISION_DISK_SOURCE {
        let Some(disk_path) = disk_path else {
            return Err(msg!("git.caseCollisionNoDiskFile", keep_path).into());
        };
        if disk_path != keep_path {
            rename_case_only(cwd, &disk_path, keep_path).await?;
        }
        check(exec(&remove_others, cwd, GitOptions::default()).await?, &["rm", "--cached"])?;
        check(exec(&["add", "--", &literal_path(keep_path)], cwd, GitOptions::default()).await?, &["add"])?;
        return Ok(());
    }

    let Some(chosen) = group.iter().find(|e| e.path == source) else {
        return Err(msg!("git.caseCollisionGone", source).into());
    };
    // Index first: if it fails, the file on disk is still untouched.
    check(exec(&remove_others, cwd, GitOptions::default()).await?, &["rm", "--cached"])?;
    let cacheinfo = format!("{},{},{keep_path}", chosen.mode, chosen.blob);
    check(exec(&["update-index", "--cacheinfo", &cacheinfo], cwd, GitOptions::default()).await?, &["update-index"])?;
    if let Some(disk_path) = disk_path {
        let target = PathBuf::from(paths::resolve_within_repo(&paths::text(cwd), &disk_path)?);
        let disk_blob = disk_blob_of(cwd, &disk_path).await?;
        if group.iter().any(|e| Some(&e.blob) == disk_blob.as_ref()) {
            match tokio::fs::remove_file(&target).await {
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.into()),
                _ => {}
            }
        } else if trash_item(target).await.is_err() {
            // Edits that are in no version exist nowhere else. Put every
            // version back in the index exactly as it was (not reset to HEAD,
            // which may lack them), so a retry still finds the collision.
            let entries: String = group.iter().map(|e| format!("{} {} {}\t{}\0", e.mode, e.blob, e.stage, e.path)).collect();
            exec(&["update-index", "-z", "--index-info"], cwd, GitOptions::stdin(entries)).await?;
            return Err(msg!("git.caseCollisionTrashFailed", disk_path).into());
        }
    }
    // Writes the chosen blob under the kept name (case included) with the
    // repository's line-ending filters and file mode.
    check(exec(&["checkout-index", "-f", "--", keep_path], cwd, GitOptions::default()).await?, &["checkout-index"])?;
    Ok(())
}

// File names go to git as :(literal) pathspecs: "file[1].txt" is a glob that
// also matches file1.txt, and discarding one would wipe the other.
pub async fn stage_files(paths: &[String], cwd: &Path) -> AppResult<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let (owned_cwd, owned_paths) = (paths::text(cwd), paths.to_vec());
    blocking(move || assert_worktree_paths_within_repo(&owned_cwd, &owned_paths)).await?;
    let _turn = lock(cwd).await;
    check(exec_on_paths(&["add"], &literal_paths(paths), cwd, HashMap::new()).await?, &["add"])?;
    Ok(())
}

pub async fn unstage_files(paths: &[String], cwd: &Path) -> AppResult<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let _turn = lock(cwd).await;
    // A staged rename is the new name plus the old one's deletion: unstaging
    // only the new name would leave the deletion staged for the next commit.
    // A copy (status.renames=copies) also names a source, which it left alone.
    let status = get_status(cwd).await?;
    let sources: HashMap<&str, &str> =
        status.entries.iter().filter(|e| e.index == "R").filter_map(|e| e.renamed_from.as_deref().map(|from| (e.path.as_str(), from))).collect();
    let mut seen = HashSet::new();
    let all: Vec<String> = paths
        .iter()
        .flat_map(|path| std::iter::once(path.as_str()).chain(sources.get(path.as_str()).copied()))
        .filter(|path| seen.insert(*path))
        .map(literal_path)
        .collect();
    // Before the first commit there is no HEAD to restore from: everything staged is new.
    let has_head = read(&["rev-parse", "--verify", "--quiet", "HEAD"], cwd).await?.ok();
    // Not `restore --staged`, which finds no `a/b` once the file `a` became a folder.
    let args = if has_head { &["reset", "-q"][..] } else { &["rm", "--cached", "-f", "-q"][..] };
    check(exec_on_paths(args, &all, cwd, HashMap::new()).await?, &args[..2])?;
    Ok(())
}

pub async fn discard_files(paths: &[String], cwd: &Path, status_by_path: &HashMap<String, StatusEntry>) -> AppResult<()> {
    let (owned_cwd, owned_paths) = (paths::text(cwd), paths.to_vec());
    blocking(move || assert_worktree_paths_within_repo(&owned_cwd, &owned_paths)).await?;
    let marked = |path: &String, index: &str, worktree: &[&str]| {
        status_by_path.get(path).is_some_and(|entry| entry.index == index && worktree.contains(&entry.worktree.as_str()))
    };
    // `git add -N`: only the name is in the index, and restoring it would
    // empty the file. Its content is as unsaved as an untracked file's. Git
    // calls it a rename or a copy when it looks like another file.
    let intent_to_add: Vec<String> = paths.iter().filter(|path| marked(path, " ", &["A", "R", "C"])).cloned().collect();
    let (untracked, tracked): (Vec<String>, Vec<String>) =
        paths.iter().cloned().partition(|path| marked(path, "?", &["?"]) || intent_to_add.contains(path));

    {
        let _turn = lock(cwd).await;
        if !tracked.is_empty() {
            check(exec_on_paths(&["restore", "--worktree"], &literal_paths(&tracked), cwd, HashMap::new()).await?, &["restore"])?;
        }
        if !intent_to_add.is_empty() {
            let args = ["rm", "--cached", "-f", "-q"];
            check(exec_on_paths(&args, &literal_paths(&intent_to_add), cwd, HashMap::new()).await?, &args[..2])?;
        }
    }
    for relative_path in untracked {
        let target = PathBuf::from(paths::resolve_within_repo(&paths::text(cwd), &relative_path)?);
        if tokio::fs::symlink_metadata(&target).await.is_err() {
            continue;
        }
        // A never-committed file has no copy anywhere in git, so a mistaken
        // discard would be unrecoverable: it goes to the OS trash, as the
        // dialog says, or stays (in use, too big for it, a network drive).
        if trash_item(target).await.is_err() {
            return Err(msg!("git.discardTrashFailed", relative_path).into());
        }
    }
    Ok(())
}

async fn read_checked(args: &[&str], cwd: &Path, label: &[&str]) -> AppResult<String> {
    Ok(check(read(args, cwd).await?, label)?.stdout)
}

pub async fn get_diff(path: &str, cwd: &Path, staged: bool) -> AppResult<String> {
    let literal = literal_path(path);
    let mut args = vec!["diff", "--no-ext-diff", "-U3"];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", &literal]);
    let diff = read_checked(&args, cwd, &args).await?;
    if !staged || !is_new_file(&diff) {
        return Ok(diff);
    }
    let renames = read_checked(&["diff", "--cached", "--name-status", "-z", "--diff-filter=R"], cwd, &["diff", "--cached"]).await?;
    let Some(old) = renamed_from(parse_name_status(&renames), path) else { return Ok(diff) };
    let old = literal_path(&old);
    args.push(&old);
    let both = read_checked(&args, cwd, &args).await?;
    Ok(renamed_part(&both).unwrap_or(diff))
}

pub async fn get_staged_diff_all(cwd: &Path) -> AppResult<String> {
    read_checked(&["diff", "--cached", "--no-ext-diff", "-U3"], cwd, &["diff", "--cached"]).await
}

pub async fn get_unstaged_diff_all(cwd: &Path) -> AppResult<String> {
    read_checked(&["diff", "--no-ext-diff", "-U3"], cwd, &["diff"]).await
}

pub async fn get_branch_diff(cwd: &Path, base: &str, head: &str) -> AppResult<String> {
    assert_not_option(base, msg!("git.optionLabel.baseBranch"))?;
    assert_not_option(head, msg!("git.optionLabel.sourceBranch"))?;
    let range = format!("{}...{}", super::branch_revision(cwd, base).await?, super::branch_revision(cwd, head).await?);
    read_checked(&["diff", "--no-ext-diff", &range, "-U3"], cwd, &["diff", &range]).await
}

/// The commit `paths` would make, built in a private copy of the index: the
/// real one is only read. `env` points git at the copy until `dispose`.
struct CommitIndex {
    target: CommitTarget,
    env: HashMap<String, String>,
    dir: PathBuf,
}

impl CommitIndex {
    async fn build(cwd: &Path, paths: &[String]) -> AppResult<CommitIndex> {
        let prefix = std::env::temp_dir().join("opengitdesktop-commit-").to_string_lossy().into_owned();
        let dir = PathBuf::from(crate::fsops::fs_mkdtemp(prefix).map_err(|err| {
            AppError::raw(serde_json::to_value(err).ok().and_then(|v| v["message"].as_str().map(String::from)).unwrap_or_default())
        })?);
        let index_file = dir.join("index");
        let env = HashMap::from([("GIT_INDEX_FILE".to_string(), index_file.to_string_lossy().into_owned())]);
        let built = async {
            // No index file yet (nothing was ever staged): the copy starts empty too.
            match tokio::fs::copy(index_path(cwd).await?, &index_file).await {
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.into()),
                _ => {}
            }
            if !paths.is_empty() {
                check(exec_on_paths(&["add"], &literal_paths(paths), cwd, env.clone()).await?, &["add"])?;
            }
            let tree = check(exec(&["write-tree"], cwd, GitOptions::env(env.clone())).await?, &["write-tree"])?;
            let (branch, head) = super::history::read_branch_and_head(cwd).await?;
            AppResult::Ok(CommitTarget {
                branch: branch.unwrap_or_default(),
                head: head.unwrap_or_default(),
                tree: tree.stdout.trim().to_string(),
                paths: paths.to_vec(),
            })
        }
        .await;
        match built {
            Ok(target) => Ok(CommitIndex { target, env, dir }),
            Err(err) => {
                let _ = tokio::fs::remove_dir_all(&dir).await;
                Err(err)
            }
        }
    }

    async fn dispose(self) -> AppResult<CommitTarget> {
        match tokio::fs::remove_dir_all(&self.dir).await {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.into()),
            _ => Ok(self.target),
        }
    }
}

/// For an approval card: what committing now would record, `paths` staged
/// first. Changes nothing in the repository.
pub async fn read_commit_target(cwd: &Path, paths: &[String]) -> AppResult<CommitTarget> {
    CommitIndex::build(cwd, paths).await?.dispose().await
}

/// `expected` (an approved card): rebuilt in a private index and refused
/// unless branch, HEAD and the whole tree are exactly the approved ones (a
/// checkout, pull, file edited or staged while the card waited). Only then
/// are its paths staged and the commit made, so a refusal leaves the index
/// untouched. `guard` runs on the content about to be committed (the env
/// pointing git at it), before anything is staged.
pub async fn commit<G, F>(summary: &str, description: &str, cwd: &Path, expected: Option<&CommitTarget>, guard: G) -> AppResult<()>
where
    G: FnOnce(HashMap<String, String>) -> F,
    F: Future<Output = AppResult<()>>,
{
    let _turn = lock(cwd).await;
    if let Some(expected) = expected {
        let built = CommitIndex::build(cwd, &expected.paths).await?;
        let target = &built.target;
        let outcome = if target.branch != expected.branch || target.head != expected.head || target.tree != expected.tree {
            Err(msg!("git.commitTargetChanged").into())
        } else {
            guard(built.env.clone()).await
        };
        built.dispose().await?;
        outcome?;
        if !expected.paths.is_empty() {
            check(exec_on_paths(&["add"], &literal_paths(&expected.paths), cwd, HashMap::new()).await?, &["add"])?;
        }
    } else {
        guard(HashMap::new()).await?;
    }
    // An empty summary is only accepted by the UI to conclude a merge, where
    // git already prepared the message ("Merge remote-tracking branch ...").
    if summary.trim().is_empty() {
        // --cleanup=strip: without an editor git keeps the prepared message's
        // "# Conflicts:" comment lines verbatim in the commit.
        check(exec(&["commit", "--no-edit", "--cleanup=strip"], cwd, GitOptions::default()).await?, &["commit", "--no-edit"])?;
        return Ok(());
    }
    let mut args = vec!["commit", "-m", summary];
    if !description.trim().is_empty() {
        args.extend(["-m", description]);
    }
    check(exec(&args, cwd, GitOptions::default()).await?, &["commit"])?;
    Ok(())
}

pub async fn apply_patch(cwd: &Path, patch: &str, cached: bool, reverse: bool) -> AppResult<()> {
    // No --ignore-whitespace: it matches context loosely but writes the
    // patch's own whitespace into the result, leaving a phantom whitespace
    // change right after staging/discarding a hunk. Every caller changes the
    // index or the worktree, so the apply must be byte-exact.
    // In a file that is not UTF-8, accents became U+FFFD when git's output was
    // read. Git itself refuses them in the lines it compares, not in the ones
    // it writes.
    let written = if reverse { '-' } else { '+' };
    if patch.lines().any(|line| line.starts_with(written) && line.contains(char::REPLACEMENT_CHARACTER)) {
        bail!(msg!("git.patchNotUtf8"));
    }
    let mut args = vec!["apply", "--whitespace=nowarn"];
    if cached {
        args.push("--cached");
    }
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    let stdin = if patch.ends_with('\n') { patch.to_string() } else { format!("{patch}\n") };
    let result = run(&args, cwd, GitOptions::stdin(stdin)).await?;
    if !result.ok() && patch.contains(char::REPLACEMENT_CHARACTER) {
        bail!(msg!("git.patchNotUtf8"));
    }
    check(result, &args)?;
    Ok(())
}

pub async fn reset_soft_head(cwd: &Path) -> AppResult<()> {
    let _turn = lock(cwd).await;
    reset_soft_head_in_queue(cwd).await
}

/// The caller holds the repository's queue; nothing here queues behind it.
async fn reset_soft_head_in_queue(cwd: &Path) -> AppResult<()> {
    super::ops::assert_may_rewrite_last_commit(cwd).await?;
    let parent = read(&["rev-parse", "--verify", "HEAD~1"], cwd).await?;
    if !parent.ok() {
        // HEAD~1 also fails on a shallow/grafted clone, where deleting the ref
        // would throw away the whole branch instead of one commit. Only the
        // genuine root commit (HEAD itself having no parents) may take the
        // update-ref path.
        if !is_root_commit(cwd).await? {
            return Err(msg!("git.undoParentUnavailable").into());
        }
        check(exec(&["update-ref", "-d", "HEAD"], cwd, GitOptions::default()).await?, &["update-ref", "-d", "HEAD"])?;
        return Ok(());
    }
    check(exec(&["reset", "--soft", "HEAD~1"], cwd, GitOptions::default()).await?, &["reset", "--soft"])?;
    Ok(())
}

async fn is_root_commit(cwd: &Path) -> AppResult<bool> {
    // In a shallow clone the grafted boundary commit looks parentless to
    // rev-list, so rule that out before trusting the parent count.
    let shallow = read(&["rev-parse", "--is-shallow-repository"], cwd).await?;
    if !shallow.ok() || shallow.stdout.trim() != "false" {
        return Ok(false);
    }
    let head = read(&["rev-parse", "--verify", "HEAD^{commit}"], cwd).await?;
    if !head.ok() {
        return Ok(false);
    }
    let roots = read(&["rev-list", "--max-parents=0", "HEAD", "--"], cwd).await?;
    if !roots.ok() {
        return Ok(false);
    }
    Ok(roots.stdout.trim().split('\n').any(|root| root == head.stdout.trim()))
}

/// The caller holds the repository's queue.
async fn commit_amend_in_queue(cwd: &Path, summary: Option<&str>, description: Option<&str>) -> AppResult<()> {
    super::ops::assert_may_rewrite_last_commit(cwd).await?;
    let summary = summary.map(str::trim).filter(|s| !s.is_empty());
    let description = description.map(str::trim).filter(|d| !d.is_empty());
    let Some(summary) = summary else {
        // Keeping the existing subject must not silently drop a body the user
        // typed: reuse the current subject and rewrite the message with the
        // new description.
        if let Some(description) = description {
            let subject = check(exec(&["log", "-1", "--no-show-signature", "--pretty=%s"], cwd, GitOptions::default()).await?, &["log", "-1"])?;
            let args = ["commit", "--amend", "-m", subject.stdout.trim(), "-m", description];
            check(exec(&args, cwd, GitOptions::default()).await?, &["commit", "--amend"])?;
            return Ok(());
        }
        check(exec(&["commit", "--amend", "--no-edit"], cwd, GitOptions::default()).await?, &["commit", "--amend"])?;
        return Ok(());
    };
    let mut args = vec!["commit", "--amend", "-m", summary];
    if let Some(description) = description {
        args.extend(["-m", description]);
    }
    check(exec(&args, cwd, GitOptions::default()).await?, &["commit", "--amend"])?;
    Ok(())
}

// "Published" means some remote-tracking ref already has the commit, not "is
// behind the upstream": a branch pushed without -u has no upstream, yet its
// commits are on the remote (push updates refs/remotes/<remote>/<branch>).
pub async fn is_commit_published(cwd: &Path, reference: &str) -> AppResult<bool> {
    assert_not_option(reference, msg!("git.labels.ref"))?;
    let result = read(&["rev-list", "-n", "1", reference, "--not", "--remotes", "--"], cwd).await?;
    let result = check(result, &["rev-list", reference, "--not", "--remotes"])?;
    Ok(result.stdout.trim().is_empty())
}

/// The chat's undo holds the repository's queue across every check and the
/// reset. A queued push or HEAD move must finish before validation, or wait
/// until undo finishes; it cannot invalidate the checks while the reset waits
/// its turn.
pub async fn undo_unpublished_commit(cwd: &Path, expected_hash: &str) -> AppResult<()> {
    let _turn = lock(cwd).await;
    let head = read(&["rev-parse", "--verify", "HEAD"], cwd).await?;
    if !head.ok() {
        return Err(msg!("git.noCommitsYet").into());
    }
    let hash = head.stdout.trim();
    if hash != expected_hash {
        return Err(msg!("git.lastCommitChanged").into());
    }
    if read(&["rev-parse", "-q", "--verify", "MERGE_HEAD"], cwd).await?.ok() {
        return Err(msg!("git.mergeInProgress").into());
    }
    if is_commit_published(cwd, hash).await? {
        return Err(msg!("git.lastCommitPublished").into());
    }
    reset_soft_head_in_queue(cwd).await
}

/// Parses `git diff --numstat -z`: "<added>\t<deleted>\t<path>\0" per file; a
/// rename leaves the path empty and follows with "<old>\0<new>\0". Binary
/// files count "-" for both.
pub fn parse_numstat_z(out: &str) -> Vec<FileLineStat> {
    static ROW: LazyLock<Regex> = LazyLock::new(|| regex(r"(?s)^([0-9]+|-)\t([0-9]+|-)\t(.*)$"));
    let parts: Vec<&str> = out.split('\0').collect();
    let mut rows = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        if let Some(found) = ROW.captures(parts[i]) {
            let mut path = found[3].to_string();
            if path.is_empty() {
                path = parts.get(i + 2).unwrap_or(&"").to_string();
                i += 2;
            }
            let binary = &found[1] == "-";
            let number = |text: &str| if binary { 0 } else { text.parse().unwrap_or(0) };
            rows.push(FileLineStat { path, additions: number(&found[1]), deletions: number(&found[2]), binary });
        }
        i += 1;
    }
    rows
}

/// +/- per file, for the index and for the working tree.
pub async fn get_working_tree_stats(cwd: &Path) -> AppResult<WorkingTreeStats> {
    let (unstaged, staged) = tokio::join!(read(&["diff", "--numstat", "-z"], cwd), read(&["diff", "--cached", "--numstat", "-z"], cwd));
    let rows = |result: GitResult| if result.ok() { parse_numstat_z(&result.stdout) } else { Vec::new() };
    Ok(WorkingTreeStats { staged: rows(staged?), unstaged: rows(unstaged?) })
}

/// Appends the project's Co-authored-by trailer to a commit description. Git
/// reads trailers from the message's last paragraph, so it goes after a
/// blank line, or joins an existing trailer block (other co-authors,
/// Signed-off-by) when the description already ends in one. Never added twice.
/// The UI has the same rule in src/shared/settings.ts.
pub fn with_project_co_author(description: &str) -> String {
    static PARAGRAPH_BREAK: LazyLock<Regex> = LazyLock::new(|| regex(r"\n\s*\n"));
    static TRAILER: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z][A-Za-z0-9-]*: \S"));
    let body = description.trim_end();
    if body.to_lowercase().contains(&PROJECT_CO_AUTHOR_TRAILER.to_lowercase()) {
        return body.to_string();
    }
    if body.is_empty() {
        return PROJECT_CO_AUTHOR_TRAILER.to_string();
    }
    let last_paragraph = PARAGRAPH_BREAK.split(body).last().unwrap_or("");
    let ends_in_trailers = last_paragraph.split('\n').all(|line| TRAILER.is_match(line));
    format!("{body}{}{PROJECT_CO_AUTHOR_TRAILER}", if ends_in_trailers { "\n" } else { "\n\n" })
}

async fn co_author_project(ctx: &Ctx) -> bool {
    let dir = ctx.user_data.clone();
    blocking(move || crate::settings::get_settings(&dir)).await.get("coAuthorProject") == Some(&Value::Bool(true))
}

/// The first commit of a repository just created, so it has something to
/// publish: the folder's files, or a README.md when the folder is empty (what
/// GitHub's "Add a README" does). Skipped when HEAD already exists. Goes
/// through the same sensitive-file guard as every other commit. `message` is
/// the catalog's publish.initialCommitMessage in the user's language.
/// Before git takes every change at once (`add -A`, `stash -u`): none of the
/// changed paths may lead outside the repository (see assert_worktree_paths_within_repo).
pub async fn assert_changes_within_repo(cwd: &Path) -> AppResult<()> {
    let changed: Vec<String> = get_status(cwd).await?.entries.into_iter().map(|entry| entry.path).collect();
    let owned_cwd = paths::text(cwd);
    blocking(move || assert_worktree_paths_within_repo(&owned_cwd, &changed)).await
}

pub async fn create_initial_commit(ctx: &Ctx, cwd: &Path, message: &str) -> AppResult<()> {
    // One turn, so what the sensitive-file guard checks is what gets committed.
    let _turn = lock(cwd).await;
    if read(&["rev-parse", "-q", "--verify", "HEAD"], cwd).await?.ok() {
        return Ok(());
    }
    let mut listing = tokio::fs::read_dir(cwd).await?;
    let mut empty = true;
    while let Some(entry) = listing.next_entry().await? {
        if entry.file_name() != ".git" {
            empty = false;
            break;
        }
    }
    if empty {
        let name = cwd.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        tokio::fs::write(cwd.join("README.md"), format!("# {name}\n")).await?;
    }
    assert_changes_within_repo(cwd).await?;
    check(exec(&["add", "-A"], cwd, GitOptions::default()).await?, &["add", "-A"])?;
    assert_no_blocked_sensitive(ctx, cwd, None).await?;
    // Same project credit as every other commit path (see git:commit).
    let credit = if co_author_project(ctx).await { vec!["-m".to_string(), with_project_co_author("")] } else { Vec::new() };
    check(exec(&argv(&["commit", "-m", message], &credit), cwd, GitOptions::default()).await?, &["commit"])?;
    Ok(())
}

// --- Sensitive files in a commit ----------------------------------------------

// Untracked files are read from disk: bigger ones are almost never config.
const MAX_UNTRACKED_BYTES: u64 = 512 * 1024;
// A folder of thousands of new files (a build output not yet ignored) must
// not stall the AI's approval card: past this many, only their names count.
const MAX_UNTRACKED_READS: usize = 500;
// Publishing pushes the whole history, so the check looks at the commits
// reachable from HEAD, capped: git's output is held in memory, and a long
// history is rarely the fresh project this is meant for.
const MAX_HISTORY_COMMITS: u64 = 500;

// -c core.quotePath=false keeps non-ASCII paths readable in the diff headers.
// --diff-filter=d: a deletion only removes content, it never adds a secret.
const DIFF_ARGS: [&str; 7] = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-U0", "--diff-filter=d"];

fn split_z(output: &str) -> Vec<String> {
    output.split('\0').filter(|part| !part.is_empty()).map(String::from).collect()
}

enum TextFile {
    /// Unreadable or binary.
    Skipped,
    /// Over MAX_UNTRACKED_BYTES, content unread.
    TooBig,
    Text(String),
}

async fn read_text_file(path: &Path) -> AppResult<TextFile> {
    use tokio::io::AsyncReadExt;
    let Ok(mut file) = tokio::fs::File::open(path).await else { return Ok(TextFile::Skipped) };
    let metadata = file.metadata().await?;
    // A repository inside this one is listed as a folder, which Unix opens.
    if !metadata.is_file() {
        return Ok(TextFile::Skipped);
    }
    let size = metadata.len();
    if size > MAX_UNTRACKED_BYTES {
        return Ok(TextFile::TooBig);
    }
    let mut buffer = Vec::with_capacity(size as usize);
    file.read_to_end(&mut buffer).await?;
    // A NUL byte early on means binary: nothing to read line by line.
    if buffer.iter().take(8192).any(|byte| *byte == 0) {
        return Ok(TextFile::Skipped);
    }
    Ok(TextFile::Text(String::from_utf8_lossy(&buffer).into_owned()))
}

/// `index_env` points git at another index file, such as the private copy an
/// approved commit is checked in.
pub async fn scan_sensitive(cwd: &Path, scope: SensitiveScanScope, index_env: Option<&HashMap<String, String>>) -> AppResult<SensitiveScanResult> {
    let staged_args = [&DIFF_ARGS[..], &["--cached"]].concat();
    let staged = check(read_with(&staged_args, cwd, with_env(index_env)).await?, &["diff", "--cached"])?;
    let names_args = ["diff", "--cached", "--name-only", "-z", "--diff-filter=d"];
    let staged_names = check(read_with(&names_args, cwd, with_env(index_env)).await?, &["diff", "--cached", "--name-only"])?;
    if scope == SensitiveScanScope::Staged {
        return Ok(SensitiveScanResult { findings: scan_for_sensitive(&split_z(&staged_names.stdout), &staged.stdout, &[]), truncated: false });
    }

    let unstaged = check(read_with(&DIFF_ARGS, cwd, with_env(index_env)).await?, &["diff"])?;
    let names_args = ["diff", "--name-only", "-z", "--diff-filter=d"];
    let unstaged_names = check(read_with(&names_args, cwd, with_env(index_env)).await?, &["diff", "--name-only"])?;
    let untracked_args = ["ls-files", "--others", "--exclude-standard", "-z"];
    let untracked = check(read_with(&untracked_args, cwd, with_env(index_env)).await?, &["ls-files", "--others"])?;

    let untracked_paths = split_z(&untracked.stdout);
    let mut extra_files = Vec::new();
    let mut truncated = untracked_paths.len() > MAX_UNTRACKED_READS;
    let cwd_text = paths::text(cwd);
    for path in untracked_paths.iter().take(MAX_UNTRACKED_READS) {
        // Its name still counts; what lies outside the repository is not read.
        if assert_worktree_paths_within_repo(&cwd_text, std::slice::from_ref(path)).is_err() {
            continue;
        }
        match read_text_file(&cwd.join(path)).await? {
            TextFile::TooBig => truncated = true,
            TextFile::Text(content) => extra_files.push(ExtraFile { path: path.clone(), content }),
            TextFile::Skipped => {}
        }
    }
    let mut seen = HashSet::new();
    let paths: Vec<String> = [split_z(&staged_names.stdout), split_z(&unstaged_names.stdout), untracked_paths]
        .into_iter()
        .flatten()
        .filter(|path| seen.insert(path.clone()))
        .collect();
    let diff = format!("{}\n{}", staged.stdout, unstaged.stdout);
    Ok(SensitiveScanResult { findings: scan_for_sensitive(&paths, &diff, &extra_files), truncated })
}

/// The backend's guard behind every commit path: with the check on and set
/// to block, a commit carrying a finding is refused here, whatever the UI
/// did. In warn mode the UI asks first; the commit itself goes through.
pub async fn assert_no_blocked_sensitive(ctx: &Ctx, cwd: &Path, index_env: Option<&HashMap<String, String>>) -> AppResult<()> {
    let dir = ctx.user_data.clone();
    let settings = blocking(move || crate::settings::get_settings(&dir)).await;
    if settings.get("sensitiveCheck") != Some(&Value::Bool(true)) || settings.get("sensitiveCheckMode").and_then(Value::as_str) != Some("block") {
        return Ok(());
    }
    // Concluding a merge records what both histories already hold: a secret
    // the other branch committed is not this commit's to block (the UI skips
    // it too).
    if read(&["rev-parse", "-q", "--verify", "MERGE_HEAD"], cwd).await?.ok() {
        return Ok(());
    }
    let SensitiveScanResult { findings, .. } = scan_sensitive(cwd, SensitiveScanScope::Staged, index_env).await?;
    if !findings.is_empty() {
        return Err(msg!("git.sensitiveBlocked", finding_paths(&findings).join(", ")).into());
    }
    Ok(())
}

/// Sensitive files anywhere in the history about to be pushed for the first time.
pub async fn scan_history(cwd: &Path) -> AppResult<SensitiveScanResult> {
    let max = MAX_HISTORY_COMMITS.to_string();
    let range = ["--max-count", max.as_str(), "HEAD", "--"];
    let names_args = [&["log", "--name-only", "--format=", "--diff-filter=d", "-z"][..], &range[..]].concat();
    let names = check(read(&names_args, cwd).await?, &["log", "--name-only"])?;
    let patch_args =
        [&["-c", "core.quotePath=false", "log", "-p", "--no-color", "--no-ext-diff", "-U0", "--diff-filter=d", "--format="][..], &range[..]].concat();
    let patch = check(read(&patch_args, cwd).await?, &["log", "-p"])?;
    let mut seen = HashSet::new();
    let paths: Vec<String> =
        names.stdout.split(['\0', '\n']).filter(|path| !path.is_empty() && seen.insert(*path)).map(String::from).collect();
    let count = check(read(&["rev-list", "--count", "HEAD", "--"], cwd).await?, &["rev-list", "--count"])?;
    let total: u64 = count.stdout.trim().parse().unwrap_or(0);
    Ok(SensitiveScanResult { findings: scan_for_sensitive(&paths, &patch.stdout, &[]), truncated: total > MAX_HISTORY_COMMITS })
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let value = match channel {
        "git:repositoryRoot" => json(repository_root(&cwd_arg(args, 0)?).await?)?,
        "git:init" => json(init_repository(&cwd_arg(args, 0)?).await?)?,
        "git:initialCommit" => {
            // The commit message is catalog text the Rust side cannot render:
            // the caller passes publish.initialCommitMessage, already rendered.
            let message: Option<String> = args.get(1)?;
            let message = message.ok_or_else(|| AppError::raw("git:initialCommit needs the initial commit message as its second argument"))?;
            json(create_initial_commit(ctx, &cwd_arg(args, 0)?, &message).await?)?
        }
        "git:status" => json(get_status(&cwd_arg(args, 0)?).await?)?,
        "git:stage" => json(stage_files(&args.get::<Vec<String>>(0)?, &cwd_arg(args, 1)?).await?)?,
        "git:unstage" => json(unstage_files(&args.get::<Vec<String>>(0)?, &cwd_arg(args, 1)?).await?)?,
        "git:discard" => {
            let (paths, cwd) = (args.get::<Vec<String>>(0)?, cwd_arg(args, 1)?);
            let status = get_status(&cwd).await?;
            let status_by_path: HashMap<String, StatusEntry> = status.entries.into_iter().map(|e| (e.path.clone(), e)).collect();
            json(discard_files(&paths, &cwd, &status_by_path).await?)?
        }
        "git:diff" => {
            let staged = args.get::<Option<bool>>(2)?.unwrap_or(false);
            json(get_diff(&args.get::<String>(0)?, &cwd_arg(args, 1)?, staged).await?)?
        }
        "git:diffStagedAll" => json(get_staged_diff_all(&cwd_arg(args, 0)?).await?)?,
        "git:diffUnstagedAll" => json(get_unstaged_diff_all(&cwd_arg(args, 0)?).await?)?,
        "git:branchDiff" => json(get_branch_diff(&cwd_arg(args, 0)?, &args.get::<String>(1)?, &args.get::<String>(2)?).await?)?,
        // The co-author credit is applied here rather than in the UI so every
        // commit path (the Changes view and the AI agent alike) honors the
        // setting. A merge being concluded (empty summary) keeps git's
        // prepared message untouched.
        "git:commit" => {
            let (summary, description, cwd) = (args.get::<String>(0)?, args.get::<String>(1)?, cwd_arg(args, 2)?);
            let expected: Option<CommitTarget> = args.get(3)?;
            let credit = !summary.trim().is_empty() && co_author_project(ctx).await;
            let description = if credit { with_project_co_author(&description) } else { description };
            // Run by commit on exactly what it is about to record (an
            // approved card's private index, before its files are staged).
            let cwd_ref = &cwd;
            let guard = |env: HashMap<String, String>| async move { assert_no_blocked_sensitive(ctx, cwd_ref, Some(&env)).await };
            json(commit(&summary, &description, &cwd, expected.as_ref(), guard).await?)?
        }
        "git:commitTarget" => json(read_commit_target(&cwd_arg(args, 0)?, &args.get::<Vec<String>>(1)?).await?)?,
        "git:applyPatch" => {
            let (cached, reverse) = (args.get::<Option<bool>>(2)?.unwrap_or(false), args.get::<Option<bool>>(3)?.unwrap_or(false));
            json(apply_patch(&cwd_arg(args, 0)?, &args.get::<String>(1)?, cached, reverse).await?)?
        }
        "git:resetSoftHead" => json(reset_soft_head(&cwd_arg(args, 0)?).await?)?,
        // Amending rewrites the message whenever a summary or a description is
        // given (see commit_amend_in_queue), which would drop the project credit;
        // --no-edit keeps the message, trailer included, so it needs nothing.
        "git:commitAmend" => {
            let cwd = cwd_arg(args, 0)?;
            let (summary, description): (Option<String>, Option<String>) = (args.get(1)?, args.get(2)?);
            // One turn, so what the guard checks is what gets committed.
            let _turn = lock(&cwd).await;
            assert_no_blocked_sensitive(ctx, &cwd, None).await?;
            let filled = |text: &Option<String>| text.as_deref().is_some_and(|t| !t.trim().is_empty());
            let rewrites = filled(&summary) || filled(&description);
            let description =
                if rewrites && co_author_project(ctx).await { Some(with_project_co_author(description.as_deref().unwrap_or(""))) } else { description };
            json(commit_amend_in_queue(&cwd, summary.as_deref(), description.as_deref()).await?)?
        }
        "git:scanSensitiveHistory" => json(scan_history(&cwd_arg(args, 0)?).await?)?,
        "git:scanSensitive" => {
            let scope = if args.get::<Value>(1)?.as_str() == Some("all") { SensitiveScanScope::All } else { SensitiveScanScope::Staged };
            json(scan_sensitive(&cwd_arg(args, 0)?, scope, None).await?)?
        }
        "git:workingTreeStats" => json(get_working_tree_stats(&cwd_arg(args, 0)?).await?)?,
        "git:resolveCaseCollision" => {
            json(resolve_case_collision(&cwd_arg(args, 0)?, &args.get::<String>(1)?, &args.get::<String>(2)?).await?)?
        }
        "git:isCommitPublished" => {
            let reference = args.get::<Option<String>>(1)?.unwrap_or_else(|| "HEAD".to_string());
            json(is_commit_published(&cwd_arg(args, 0)?, &reference).await?)?
        }
        "git:undoUnpublishedCommit" => json(undo_unpublished_commit(&cwd_arg(args, 0)?, &args.get::<String>(1)?).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{commit_file, git, repo, TempDir};
    use std::fs;

    // --- A stand-in for the OS trash, as the TS tests mocked shell.trashItem ---

    struct FakeTrash {
        root: PathBuf,
        fail_next: bool,
        calls: usize,
    }

    static FAKES: Mutex<Vec<FakeTrash>> = Mutex::new(Vec::new());

    /// Paths under a registered root are "trashed" by deleting them, or fail.
    pub(super) fn fake_trash(path: &Path) -> Option<Result<(), String>> {
        let mut fakes = FAKES.lock().unwrap_or_else(|p| p.into_inner());
        let fake = fakes.iter_mut().find(|fake| path.starts_with(&fake.root))?;
        fake.calls += 1;
        if std::mem::take(&mut fake.fail_next) {
            return Some(Err("locked".to_string()));
        }
        Some(fs::remove_file(path).map_err(|err| err.to_string()))
    }

    fn fake_trash_for(root: &Path) {
        FAKES.lock().unwrap().push(FakeTrash { root: root.to_path_buf(), fail_next: false, calls: 0 });
    }

    fn with_fake<T>(root: &Path, edit: impl FnOnce(&mut FakeTrash) -> T) -> T {
        let mut fakes = FAKES.lock().unwrap();
        edit(fakes.iter_mut().find(|fake| fake.root == root).expect("registered"))
    }

    fn no_guard(_: HashMap<String, String>) -> std::future::Ready<AppResult<()>> {
        std::future::ready(Ok(()))
    }

    fn raw(err: AppError) -> String {
        match err {
            AppError::Raw(text) => text,
            other => panic!("expected git's words, got {other:?}"),
        }
    }

    fn write(dir: &Path, name: &str, content: &str) {
        let path = name.split('/').fold(dir.to_path_buf(), |path, part| path.join(part));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn read_file(dir: &Path, name: &str) -> String {
        fs::read_to_string(name.split('/').fold(dir.to_path_buf(), |path, part| path.join(part))).unwrap()
    }

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    // --- parsing ---

    #[test]
    fn parses_plain_and_renamed_status_entries() {
        let raw = " M a.txt\0R  new.txt\0old.txt\0?? n.txt\0";
        let entry = |path: &str, index: &str, worktree: &str, from: Option<&str>| StatusEntry {
            path: path.into(),
            index: index.into(),
            worktree: worktree.into(),
            renamed_from: from.map(String::from),
        };
        assert_eq!(
            parse_status_entries(raw),
            vec![entry("a.txt", " ", "M", None), entry("new.txt", "R", " ", Some("old.txt")), entry("n.txt", "?", "?", None)]
        );
        assert_eq!(
            serde_json::to_value(parse_status_entries(raw)).unwrap(),
            serde_json::json!([
                { "path": "a.txt", "index": " ", "worktree": "M" },
                { "path": "new.txt", "index": "R", "worktree": " ", "renamedFrom": "old.txt" },
                { "path": "n.txt", "index": "?", "worktree": "?" }
            ])
        );
    }

    #[test]
    fn keeps_dotted_branch_names_and_the_upstream_after_the_dots() {
        assert_eq!(
            parse_status_branch_header("## feature/1.2.3...origin/feature/1.2.3 [ahead 1, behind 2]"),
            BranchHeader { branch: Some("feature/1.2.3".into()), upstream: Some("origin/feature/1.2.3".into()), ahead: 1, behind: 2 }
        );
        // The remote branch was deleted: there is nothing to compare with.
        assert_eq!(parse_status_branch_header("## feat...origin/feat [gone]").upstream, None);
        let unborn = parse_status_branch_header("## No commits yet on main");
        assert_eq!((unborn.branch.as_deref(), unborn.upstream), (Some("main"), None));
    }

    #[test]
    fn a_detached_head_is_not_a_branch_named_head() {
        assert_eq!(parse_status_branch_header("## HEAD (no branch)"), BranchHeader { branch: None, upstream: None, ahead: 0, behind: 0 });
    }

    #[test]
    fn groups_paths_that_differ_only_in_case_and_leaves_conflicts_out() {
        let raw = [
            "100644 aaa 0\tfront/AGENTS.md",
            "100644 bbb 0\tfront/agents.md",
            "100644 ccc 0\tsrc/index.ts",
            "100644 ddd 1\tREADME.md",
            "100644 eee 2\treadme.md",
        ]
        .join("\0");
        let groups = group_case_collisions(&parse_ls_files_stage(&format!("{raw}\0")));
        let paths: Vec<Vec<&str>> = groups.iter().map(|g| g.iter().map(|e| e.path.as_str()).collect()).collect();
        assert_eq!(paths, vec![vec!["front/AGENTS.md", "front/agents.md"]]);
    }

    #[test]
    fn reads_numstat_rows_renames_and_binaries() {
        let out = concat!("1\t2\ta.txt\0", "-\t-\timg.png\0", "3\t0\t\0old.txt\0new.txt\0");
        assert_eq!(
            parse_numstat_z(out),
            vec![
                FileLineStat { path: "a.txt".into(), additions: 1, deletions: 2, binary: false },
                FileLineStat { path: "img.png".into(), additions: 0, deletions: 0, binary: true },
                FileLineStat { path: "new.txt".into(), additions: 3, deletions: 0, binary: false },
            ]
        );
    }

    // --- co-author ---

    #[test]
    fn co_author_becomes_the_whole_description_when_there_is_none() {
        assert_eq!(with_project_co_author(""), PROJECT_CO_AUTHOR_TRAILER);
        assert_eq!(with_project_co_author("  \n"), PROJECT_CO_AUTHOR_TRAILER);
    }

    #[test]
    fn co_author_goes_after_a_blank_line() {
        assert_eq!(with_project_co_author("Explains the change.\n"), format!("Explains the change.\n\n{PROJECT_CO_AUTHOR_TRAILER}"));
    }

    #[test]
    fn co_author_joins_an_existing_trailer_block() {
        let description = "Body.\n\nCo-authored-by: Someone <someone@example.com>";
        assert_eq!(with_project_co_author(description), format!("{description}\n{PROJECT_CO_AUTHOR_TRAILER}"));
    }

    #[test]
    fn co_author_is_never_added_twice() {
        let once = with_project_co_author("Body.");
        assert_eq!(with_project_co_author(&once), once);
        assert_eq!(with_project_co_author(&once.to_uppercase()), once.to_uppercase());
    }

    #[test]
    fn co_author_credits_only_the_project() {
        assert!(PROJECT_CO_AUTHOR_TRAILER.starts_with("Co-authored-by: OpenGitDesktop <"));
        assert!(!PROJECT_CO_AUTHOR_TRAILER.to_lowercase().contains("paulocarinhena"));
    }

    #[tokio::test]
    async fn saving_the_index_ends_the_reading_of_unchanged_files() {
        let dir = repo("refresh-index");
        commit_file(&dir.0, "a.txt", "a\n", "a");
        let file = std::fs::File::options().write(true).open(dir.path("a.txt")).unwrap();
        file.set_modified(std::time::SystemTime::now() - Duration::from_secs(3600)).unwrap();
        drop(file);
        // diff-files trusts only the index: it lists what git has to read.
        get_status(&dir.0).await.unwrap();
        assert_ne!(git(&dir.0, &["diff-files", "--name-only"]), "");
        save_refreshed_index(&dir.0).await;
        assert_eq!(git(&dir.0, &["diff-files", "--name-only"]), "");
    }

    #[tokio::test]
    async fn git_reads_the_co_author_as_a_trailer() {
        let dir = repo("repo-coauthor");
        write(&dir.0, "a.txt", "a\n");
        git(&dir.0, &["add", "a.txt"]);
        commit("Add a", &with_project_co_author("Why a exists."), &dir.0, None, no_guard).await.unwrap();
        assert_eq!(git(&dir.0, &["log", "-1", "--format=%(trailers:key=Co-authored-by,valueonly)"]), PROJECT_CO_AUTHOR_TRAILER.trim_start_matches("Co-authored-by: "));
    }

    // --- with real repositories: a bare remote, and two clones of it ---

    struct Remote {
        _root: TempDir,
        local: PathBuf,
        other: PathBuf,
    }

    fn remote_fixture(label: &str) -> Remote {
        let root = TempDir::new(label);
        let (remote, local, other) = (root.path("remote.git"), root.0.join("local"), root.0.join("other"));
        git(&root.0, &["init", "-q", "--bare", "-b", "main", &remote]);
        for dir in [&local, &other] {
            git(&root.0, &["clone", "-q", &remote, &dir.to_string_lossy()]);
            git(dir, &["config", "user.name", "Test"]);
            git(dir, &["config", "user.email", "test@example.com"]);
            git(dir, &["config", "commit.gpgsign", "false"]);
            git(dir, &["checkout", "-q", "-B", "main"]);
        }
        commit_file(&local, "base.txt", "base\n", "base");
        git(&local, &["push", "-q", "-u", "origin", "main"]);
        git(&other, &["pull", "-q", "origin", "main"]);
        git(&other, &["branch", "-q", "--set-upstream-to=origin/main"]);
        Remote { _root: root, local, other }
    }

    fn subject(cwd: &Path) -> String {
        git(cwd, &["log", "-1", "--format=%s"])
    }

    fn staged(cwd: &Path) -> String {
        git(cwd, &["diff", "--cached", "--name-only"])
    }

    #[tokio::test]
    async fn a_branch_pushed_without_upstream_counts_as_published() {
        let r = remote_fixture("repo-published");
        git(&r.local, &["checkout", "-q", "-b", "topic"]);
        commit_file(&r.local, "big.sql", "dump\n", "add dump");
        assert!(!is_commit_published(&r.local, "HEAD").await.unwrap());
        git(&r.local, &["push", "-q", "origin", "topic"]);
        assert!(is_commit_published(&r.local, "HEAD").await.unwrap());
        assert_eq!(is_commit_published(&r.local, "--all").await.unwrap_err(), msg!("git.optionLikeValue", msg!("git.labels.ref")).into());
    }

    #[tokio::test]
    async fn undo_takes_back_a_local_commit_keeping_its_changes_staged() {
        let r = remote_fixture("repo-undo");
        commit_file(&r.local, "big.sql", "dump\n", "add dump");
        undo_unpublished_commit(&r.local, &git(&r.local, &["rev-parse", "HEAD"])).await.unwrap();
        assert_eq!(subject(&r.local), "base");
        assert_eq!(staged(&r.local), "big.sql");
    }

    #[tokio::test]
    async fn undo_takes_back_an_unpublished_root_without_deadlocking_the_queue() {
        let r = remote_fixture("repo-undo-root");
        git(&r.local, &["checkout", "-q", "--orphan", "new-root"]);
        git(&r.local, &["rm", "-q", "-r", "-f", "."]);
        commit_file(&r.local, "first.txt", "first\n", "first commit");

        undo_unpublished_commit(&r.local, &git(&r.local, &["rev-parse", "HEAD"])).await.unwrap();

        assert!(!read(&["rev-parse", "--verify", "HEAD"], &r.local).await.unwrap().ok());
        assert_eq!(staged(&r.local), "first.txt");
        // A following queued command must still be able to run.
        let status = run(&["status", "--porcelain"], &r.local, GitOptions::default()).await.unwrap();
        assert_eq!(status.stdout.trim(), "A  first.txt");
    }

    #[tokio::test]
    async fn undo_refuses_once_the_commit_was_pushed_after_approval() {
        let r = remote_fixture("repo-undo-pushed");
        git(&r.local, &["checkout", "-q", "-b", "topic"]);
        commit_file(&r.local, "big.sql", "dump\n", "add dump");
        let approved = git(&r.local, &["rev-parse", "HEAD"]);
        git(&r.local, &["push", "-q", "origin", "topic"]);

        assert_eq!(undo_unpublished_commit(&r.local, &approved).await.unwrap_err(), msg!("git.lastCommitPublished").into());
        assert_eq!(git(&r.local, &["rev-parse", "HEAD"]), approved);
    }

    #[tokio::test]
    async fn undo_refuses_when_head_moved_since_approval() {
        let r = remote_fixture("repo-undo-moved");
        commit_file(&r.local, "a.txt", "a\n", "a");
        let approved = git(&r.local, &["rev-parse", "HEAD"]);
        commit_file(&r.local, "b.txt", "b\n", "b");

        assert_eq!(undo_unpublished_commit(&r.local, &approved).await.unwrap_err(), msg!("git.lastCommitChanged").into());
        assert_eq!(subject(&r.local), "b");
    }

    // gitProcessConcurrency.test.ts, on a real repository: the queue is held
    // as an in-flight push would hold it, and the push lands meanwhile.
    #[tokio::test]
    async fn undo_waits_behind_an_in_flight_write_then_refuses_the_published_commit() {
        let r = remote_fixture("repo-undo-queue");
        git(&r.local, &["checkout", "-q", "-b", "topic"]);
        commit_file(&r.local, "big.sql", "dump\n", "add dump");
        let approved = git(&r.local, &["rev-parse", "HEAD"]);

        let pushing = lock(&r.local).await;
        let undoing = tokio::spawn({
            let (cwd, approved) = (r.local.clone(), approved.clone());
            async move { undo_unpublished_commit(&cwd, &approved).await }
        });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!undoing.is_finished(), "undo checked the refs while a write held the queue");
        git(&r.local, &["push", "-q", "origin", "topic"]);
        drop(pushing);

        assert_eq!(undoing.await.unwrap().unwrap_err(), msg!("git.lastCommitPublished").into());
        assert_eq!(git(&r.local, &["rev-parse", "HEAD"]), approved);
        // The refusal released the queue.
        assert!(run(&["rev-parse", "HEAD"], &r.local, GitOptions::default()).await.unwrap().ok());
    }

    fn refused(err: AppError) {
        assert_eq!(err, msg!("git.commitTargetChanged").into());
    }

    #[tokio::test]
    async fn commit_target_names_the_exact_commit_without_touching_the_index() {
        let r = remote_fixture("repo-target");
        write(&r.local, "a.txt", "a\n");
        let target = read_commit_target(&r.local, &s(&["a.txt"])).await.unwrap();
        assert_eq!((target.branch.as_str(), target.head.clone(), target.paths.clone()), ("main", git(&r.local, &["rev-parse", "HEAD"]), s(&["a.txt"])));
        assert!(regex(r"^[0-9a-f]{40,64}$").is_match(&target.tree), "{}", target.tree);
        assert_eq!(staged(&r.local), "");
    }

    #[tokio::test]
    async fn commit_stages_the_approved_paths_and_lands_when_nothing_moved() {
        let r = remote_fixture("repo-commit");
        write(&r.local, "a.txt", "a\n");
        write(&r.local, "not-listed.txt", "x\n");
        let target = read_commit_target(&r.local, &s(&["a.txt"])).await.unwrap();
        commit("add a", "", &r.local, Some(&target), no_guard).await.unwrap();
        assert_eq!(subject(&r.local), "add a");
        assert_eq!(git(&r.local, &["rev-parse", "HEAD^{tree}"]), target.tree);
        assert_eq!(git(&r.local, &["status", "--porcelain"]), "?? not-listed.txt");
    }

    #[tokio::test]
    async fn commit_takes_what_was_staged_when_the_card_lists_no_paths() {
        let r = remote_fixture("repo-commit-staged");
        write(&r.local, "a.txt", "a\n");
        git(&r.local, &["add", "a.txt"]);
        let target = read_commit_target(&r.local, &[]).await.unwrap();
        commit("add a", "", &r.local, Some(&target), no_guard).await.unwrap();
        assert_eq!(git(&r.local, &["rev-parse", "HEAD^{tree}"]), target.tree);
    }

    #[tokio::test]
    async fn commit_lands_on_an_unborn_branch_approved_with_no_head() {
        let r = remote_fixture("repo-commit-unborn");
        git(&r.local, &["checkout", "-q", "--orphan", "new-root"]);
        git(&r.local, &["rm", "-q", "-r", "-f", "."]);
        write(&r.local, "first.txt", "first\n");
        let target = read_commit_target(&r.local, &s(&["first.txt"])).await.unwrap();
        assert_eq!((target.branch.as_str(), target.head.as_str()), ("new-root", ""));
        commit("first", "", &r.local, Some(&target), no_guard).await.unwrap();
        assert_eq!(subject(&r.local), "first");
    }

    #[tokio::test]
    async fn commit_concludes_an_approved_merge_with_the_prepared_message() {
        let r = remote_fixture("repo-commit-merge");
        git(&r.local, &["checkout", "-q", "-b", "topic"]);
        commit_file(&r.local, "t.txt", "t\n", "topic work");
        git(&r.local, &["checkout", "-q", "main"]);
        git(&r.local, &["merge", "-q", "--no-ff", "--no-commit", "topic"]);
        let target = read_commit_target(&r.local, &[]).await.unwrap();
        commit("", "", &r.local, Some(&target), no_guard).await.unwrap();
        assert_eq!(git(&r.local, &["log", "-1", "--format=%p"]).split(' ').count(), 2);
    }

    #[tokio::test]
    async fn commit_refuses_after_a_branch_switch_staging_nothing() {
        let r = remote_fixture("repo-commit-switch");
        write(&r.local, "a.txt", "a\n");
        let target = read_commit_target(&r.local, &s(&["a.txt"])).await.unwrap();
        git(&r.local, &["checkout", "-q", "-b", "other-branch"]);
        refused(commit("add a", "", &r.local, Some(&target), no_guard).await.unwrap_err());
        assert_eq!(subject(&r.local), "base");
        assert_eq!(staged(&r.local), "");
    }

    #[tokio::test]
    async fn commit_refuses_after_a_pull_moved_head() {
        let r = remote_fixture("repo-commit-pull");
        commit_file(&r.other, "remote.txt", "r\n", "from other");
        git(&r.other, &["push", "-q", "origin", "main"]);
        write(&r.local, "a.txt", "a\n");
        let target = read_commit_target(&r.local, &s(&["a.txt"])).await.unwrap();
        git(&r.local, &["pull", "-q", "--ff-only", "origin", "main"]);
        refused(commit("add a", "", &r.local, Some(&target), no_guard).await.unwrap_err());
        assert_eq!(subject(&r.local), "from other");
        assert_eq!(staged(&r.local), "");
    }

    #[tokio::test]
    async fn commit_refuses_when_a_listed_file_was_edited_after_the_card() {
        let r = remote_fixture("repo-commit-edited");
        write(&r.local, "a.txt", "a\n");
        let target = read_commit_target(&r.local, &s(&["a.txt"])).await.unwrap();
        write(&r.local, "a.txt", "a\nTOKEN=secret\n");
        refused(commit("add a", "", &r.local, Some(&target), no_guard).await.unwrap_err());
        assert_eq!(subject(&r.local), "base");
        assert_eq!(staged(&r.local), "");
    }

    #[tokio::test]
    async fn commit_refuses_when_something_else_was_staged_after_the_card() {
        let r = remote_fixture("repo-commit-more");
        write(&r.local, "a.txt", "a\n");
        git(&r.local, &["add", "a.txt"]);
        let target = read_commit_target(&r.local, &[]).await.unwrap();
        write(&r.local, ".env", "TOKEN=secret\n");
        git(&r.local, &["add", ".env"]);
        refused(commit("add a", "", &r.local, Some(&target), no_guard).await.unwrap_err());
        assert_eq!(subject(&r.local), "base");
    }

    #[tokio::test]
    async fn commit_guard_sees_the_approved_content_and_its_refusal_stages_nothing() {
        let r = remote_fixture("repo-commit-guard");
        write(&r.local, "a.txt", "a\n");
        let target = read_commit_target(&r.local, &s(&["a.txt"])).await.unwrap();
        let seen = Mutex::new(String::new());
        let cwd = r.local.clone();
        let guard = |env: HashMap<String, String>| {
            let (seen, cwd) = (&seen, &cwd);
            async move {
                let names = read_with(&["diff", "--cached", "--name-only"], cwd, GitOptions::env(env)).await?;
                *seen.lock().unwrap() = names.stdout.trim().to_string();
                Err(AppError::raw("blocked by guard"))
            }
        };
        let err = commit("add a", "", &r.local, Some(&target), guard).await.unwrap_err();
        assert_eq!(raw(err), "blocked by guard");
        assert_eq!(*seen.lock().unwrap(), "a.txt");
        assert_eq!(staged(&r.local), "");
    }

    #[tokio::test]
    async fn reports_no_branch_when_head_is_detached() {
        let dir = repo("repo-detached");
        commit_file(&dir.0, "a.txt", "a\n", "initial");
        git(&dir.0, &["checkout", "-q", "--detach"]);
        let status = get_status(&dir.0).await.unwrap();
        assert_eq!(status.branch, None);
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["operation"], Value::Null);
        assert_eq!(value["mergeInProgress"], Value::Bool(false));
        assert!(value.get("caseCollisions").is_none());
    }

    // --- file names that look like globs (gitPathsAndRefs.test.ts) ---

    fn paths_repo(label: &str) -> TempDir {
        let dir = repo(label);
        git(&dir.0, &["config", "core.autocrlf", "false"]);
        dir
    }

    fn commit_all(dir: &Path, message: &str) {
        git(dir, &["add", "-A"]);
        git(dir, &["commit", "-q", "-m", message]);
    }

    fn glob_names(label: &str) -> TempDir {
        let dir = paths_repo(label);
        write(&dir.0, "file[1].txt", "a\n");
        write(&dir.0, "file1.txt", "a\n");
        commit_all(&dir.0, "initial");
        write(&dir.0, "file[1].txt", "b\n");
        write(&dir.0, "file1.txt", "b\n");
        dir
    }

    #[tokio::test]
    async fn discards_only_the_named_file() {
        let dir = glob_names("repo-discard");
        let status = get_status(&dir.0).await.unwrap();
        let by_path = status.entries.into_iter().map(|e| (e.path.clone(), e)).collect();
        discard_files(&s(&["file[1].txt"]), &dir.0, &by_path).await.unwrap();
        assert_eq!(read_file(&dir.0, "file[1].txt"), "a\n");
        assert_eq!(read_file(&dir.0, "file1.txt"), "b\n");
    }

    #[tokio::test]
    async fn a_new_file_the_trash_refuses_stays_in_the_folder() {
        let dir = paths_repo("repo-discard-no-trash");
        write(&dir.0, "notes.txt", "only copy\n");
        fake_trash_for(&dir.0);
        with_fake(&dir.0, |fake| fake.fail_next = true);
        let status = get_status(&dir.0).await.unwrap();
        let by_path: HashMap<_, _> = status.entries.into_iter().map(|e| (e.path.clone(), e)).collect();

        let err = discard_files(&s(&["notes.txt"]), &dir.0, &by_path).await.unwrap_err();
        assert_eq!(err, msg!("git.discardTrashFailed", "notes.txt").into());
        assert_eq!(read_file(&dir.0, "notes.txt"), "only copy\n");
        discard_files(&s(&["notes.txt"]), &dir.0, &by_path).await.unwrap();
        assert!(!dir.0.join("notes.txt").exists());
    }

    #[tokio::test]
    async fn unstaging_a_copy_leaves_its_source_staged() {
        let dir = paths_repo("repo-unstage-copy");
        write(&dir.0, "src.txt", "one\ntwo\nthree\nfour\nfive\n");
        commit_all(&dir.0, "initial");
        git(&dir.0, &["config", "status.renames", "copies"]);
        write(&dir.0, "copy.txt", "one\ntwo\nthree\nfour\nfive\n");
        write(&dir.0, "src.txt", "one\ntwo\nthree\nfour\nfive\nsix\n");
        git(&dir.0, &["add", "."]);
        assert!(git(&dir.0, &["status", "--porcelain"]).contains("C  src.txt -> copy.txt"));
        unstage_files(&s(&["copy.txt"]), &dir.0).await.unwrap();
        assert_eq!(staged(&dir.0), "src.txt");
    }

    #[tokio::test]
    async fn stages_and_unstages_only_the_named_file() {
        let dir = glob_names("repo-stage");
        stage_files(&s(&["file[1].txt"]), &dir.0).await.unwrap();
        assert_eq!(staged(&dir.0), "file[1].txt");
        stage_files(&s(&["file1.txt"]), &dir.0).await.unwrap();
        unstage_files(&s(&["file[1].txt"]), &dir.0).await.unwrap();
        assert_eq!(staged(&dir.0), "file1.txt");
    }

    #[tokio::test]
    async fn unstages_before_the_first_commit() {
        let dir = paths_repo("repo-unstage-unborn");
        write(&dir.0, "new.txt", "x\n");
        git(&dir.0, &["add", "new.txt"]);
        unstage_files(&s(&["new.txt"]), &dir.0).await.unwrap();
        assert_eq!(git(&dir.0, &["status", "--porcelain"]), "?? new.txt");
    }

    #[tokio::test]
    async fn unstages_a_staged_rename_whole() {
        let dir = paths_repo("repo-unstage-rename");
        write(&dir.0, "old.txt", "x\n");
        commit_all(&dir.0, "initial");
        git(&dir.0, &["mv", "old.txt", "new.txt"]);
        unstage_files(&s(&["new.txt"]), &dir.0).await.unwrap();
        assert_eq!(staged(&dir.0), "");
    }

    #[tokio::test]
    async fn reads_a_rename_in_the_worktree_column_without_inventing_an_entry() {
        let dir = paths_repo("repo-status-rename");
        write(&dir.0, "old.txt", "same content\n");
        commit_all(&dir.0, "initial");
        git(&dir.0, &["mv", "old.txt", "tmp.txt"]);
        git(&dir.0, &["commit", "-q", "-m", "move"]);
        // An intent-to-add file whose content matches a deleted one shows as " R".
        git(&dir.0, &["reset", "-q", "--soft", "HEAD~1"]);
        git(&dir.0, &["reset", "-q"]);
        git(&dir.0, &["add", "-N", "tmp.txt"]);
        let mut paths: Vec<String> = get_status(&dir.0).await.unwrap().entries.into_iter().map(|e| e.path).collect();
        paths.sort();
        assert_eq!(paths, s(&["tmp.txt"]));
    }

    #[tokio::test]
    async fn diffs_only_the_named_file_not_what_the_glob_matches() {
        let dir = paths_repo("repo-diff-glob");
        write(&dir.0, "file[1].txt", "a\n");
        write(&dir.0, "file1.txt", "a\n");
        commit_all(&dir.0, "initial");
        write(&dir.0, "file1.txt", "b\n");
        commit_all(&dir.0, "only file1");
        write(&dir.0, "file1.txt", "c\n");
        assert_eq!(get_diff("file[1].txt", &dir.0, false).await.unwrap(), "");
    }

    #[tokio::test]
    async fn a_failed_diff_reports_git_s_words() {
        let dir = TempDir::new("repo-diff-fail");
        assert!(raw(get_staged_diff_all(&dir.0).await.unwrap_err()).to_lowercase().contains("git"));
        assert_eq!(get_branch_diff(&dir.0, "-x", "main").await.unwrap_err(), msg!("git.optionLikeValue", msg!("git.optionLabel.baseBranch")).into());
    }

    // --- case collisions (caseCollision.test.ts) ---

    const FULL: &str = "# AGENTS\n\nregras do projeto\n\n<!-- BEGIN:nextjs-agent-rules -->\nnext\n";
    const NEXT_ONLY: &str = "<!-- BEGIN:nextjs-agent-rules -->\nnext\n";

    // The collision only exists on a disk that folds case (Windows, macOS).
    fn case_insensitive_disk() -> bool {
        let probe = TempDir::new("case-probe");
        fs::write(probe.0.join("a"), "").unwrap();
        probe.0.join("A").exists()
    }

    fn collision_repo(label: &str) -> TempDir {
        let dir = paths_repo(label);
        write(&dir.0, "front/agents.md", FULL);
        commit_all(&dir.0, "lower");
        // The second name only enters through the index, as it would from a Linux commit.
        write(&dir.0, "blob.tmp", NEXT_ONLY);
        let blob = git(&dir.0, &["hash-object", "-w", "blob.tmp"]);
        fs::remove_file(dir.0.join("blob.tmp")).unwrap();
        git(&dir.0, &["update-index", "--add", "--cacheinfo", &format!("100644,{blob},front/AGENTS.md")]);
        git(&dir.0, &["commit", "-q", "-m", "upper"]);
        // What the checkout that found this had: one file, named AGENTS.md, with the short version.
        fs::remove_file(dir.0.join("front").join("agents.md")).unwrap();
        write(&dir.0, "front/AGENTS.md", NEXT_ONLY);
        fake_trash_for(&dir.0);
        dir
    }

    fn index_paths(dir: &Path) -> Vec<String> {
        git(dir, &["ls-files", "front"]).lines().map(String::from).collect()
    }

    fn disk_names(dir: &Path) -> Vec<String> {
        fs::read_dir(dir.join("front")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect()
    }

    fn trash_calls(dir: &Path) -> usize {
        with_fake(dir, |fake| fake.calls)
    }

    #[tokio::test]
    async fn a_case_collision_shows_up_in_the_status_with_each_version() {
        if !case_insensitive_disk() {
            return;
        }
        let dir = collision_repo("case-status");
        let collisions = get_status(&dir.0).await.unwrap().case_collisions.expect("collisions");
        assert_eq!(collisions.len(), 1);
        let collision = &collisions[0];
        assert_eq!(collision.disk_path.as_deref(), Some("front/AGENTS.md"));
        assert!(!collision.disk_edited);
        let version = |path: &str| collision.versions.iter().find(|v| v.path == path).unwrap();
        assert_eq!((version("front/agents.md").lines, version("front/agents.md").on_disk), (Some(6), false));
        assert_eq!((version("front/AGENTS.md").lines, version("front/AGENTS.md").on_disk), (Some(2), true));
    }

    #[tokio::test]
    async fn keeps_one_name_with_the_other_version_s_content_staged() {
        if !case_insensitive_disk() {
            return;
        }
        let dir = collision_repo("case-keep");
        resolve_case_collision(&dir.0, "front/AGENTS.md", "front/agents.md").await.unwrap();
        assert_eq!(index_paths(&dir.0), s(&["front/AGENTS.md"]));
        assert_eq!(disk_names(&dir.0), s(&["AGENTS.md"]));
        assert_eq!(read_file(&dir.0, "front/AGENTS.md"), FULL);
        assert_eq!(git(&dir.0, &["status", "--porcelain"]), "M  front/AGENTS.md\nD  front/agents.md");
        assert_eq!(trash_calls(&dir.0), 0);
        assert_eq!(get_status(&dir.0).await.unwrap().case_collisions, None);
    }

    #[tokio::test]
    async fn renames_the_disk_file_when_the_kept_name_has_another_case() {
        if !case_insensitive_disk() {
            return;
        }
        let dir = collision_repo("case-rename");
        resolve_case_collision(&dir.0, "front/agents.md", "front/agents.md").await.unwrap();
        assert_eq!(index_paths(&dir.0), s(&["front/agents.md"]));
        assert_eq!(disk_names(&dir.0), s(&["agents.md"]));
        assert_eq!(read_file(&dir.0, "front/agents.md"), FULL);
    }

    #[tokio::test]
    async fn keeps_disk_edits_when_asked_under_the_chosen_name() {
        if !case_insensitive_disk() {
            return;
        }
        let dir = collision_repo("case-disk");
        write(&dir.0, "front/AGENTS.md", "editado\n");
        let collision = get_status(&dir.0).await.unwrap().case_collisions.unwrap().remove(0);
        assert!(collision.disk_edited);
        assert_eq!(collision.disk_lines, Some(1));

        resolve_case_collision(&dir.0, "front/agents.md", CASE_COLLISION_DISK_SOURCE).await.unwrap();
        assert_eq!(index_paths(&dir.0), s(&["front/agents.md"]));
        assert_eq!(disk_names(&dir.0), s(&["agents.md"]));
        assert_eq!(git(&dir.0, &["show", ":front/agents.md"]), "editado");
    }

    #[tokio::test]
    async fn sends_disk_edits_in_no_version_to_the_trash_first() {
        if !case_insensitive_disk() {
            return;
        }
        let dir = collision_repo("case-trash");
        write(&dir.0, "front/AGENTS.md", "editado\n");
        resolve_case_collision(&dir.0, "front/AGENTS.md", "front/agents.md").await.unwrap();
        assert_eq!(trash_calls(&dir.0), 1);
        assert_eq!(read_file(&dir.0, "front/AGENTS.md"), FULL);
    }

    #[tokio::test]
    async fn puts_the_index_back_when_disk_edits_cannot_go_to_the_trash() {
        if !case_insensitive_disk() {
            return;
        }
        let dir = collision_repo("case-trash-fails");
        write(&dir.0, "front/AGENTS.md", "editado\n");
        let before = git(&dir.0, &["ls-files", "-s", "front"]);
        with_fake(&dir.0, |fake| fake.fail_next = true);

        let err = resolve_case_collision(&dir.0, "front/AGENTS.md", "front/agents.md").await.unwrap_err();
        assert_eq!(err, msg!("git.caseCollisionTrashFailed", "front/AGENTS.md").into());
        assert_eq!(git(&dir.0, &["ls-files", "-s", "front"]), before);
        assert_eq!(read_file(&dir.0, "front/AGENTS.md"), "editado\n");
    }

    #[tokio::test]
    async fn refuses_a_path_that_is_not_part_of_a_collision() {
        if !case_insensitive_disk() {
            return;
        }
        let dir = collision_repo("case-gone");
        resolve_case_collision(&dir.0, "front/AGENTS.md", "front/agents.md").await.unwrap();
        let err = resolve_case_collision(&dir.0, "front/AGENTS.md", "front/agents.md").await.unwrap_err();
        assert_eq!(err, msg!("git.caseCollisionGone", "front/AGENTS.md").into());
    }

    #[test]
    fn counts_lines_like_an_editor() {
        assert_eq!(count_lines(""), Some(0));
        assert_eq!(count_lines("a"), Some(1));
        assert_eq!(count_lines("a\nb\n"), Some(2));
        assert_eq!(count_lines("a\0"), None);
        assert_eq!(posix_split("front/AGENTS.md"), ("front".to_string(), "AGENTS.md".to_string()));
        assert_eq!(posix_split("a.md"), (".".to_string(), "a.md".to_string()));
    }

    // --- the first commit before publishing (publishRepository.test.ts) ---

    /// A ctx whose settings are block mode plus `co_author`.
    fn publish_ctx(data: &TempDir, co_author: bool) -> Ctx {
        let settings = serde_json::json!({ "sensitiveCheck": true, "sensitiveCheckMode": "block", "coAuthorProject": co_author });
        crate::settings::set_app_settings(&data.0, settings.as_object().unwrap().clone()).unwrap();
        Ctx::for_test(data.0.clone()).0
    }

    #[tokio::test]
    async fn an_amend_checks_what_is_staged_once_its_turn_comes() {
        let (data, dir) = (TempDir::new("amend-data"), repo("amend-queue"));
        let ctx = publish_ctx(&data, false);
        commit_file(&dir.0, "a.txt", "a\n", "one");

        let turn = lock(&dir.0).await;
        let amending = tokio::spawn({
            let cwd = paths::text(&dir.0);
            async move { route(&ctx, "git:commitAmend", &Args(&[Value::from(cwd)])).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
        assert!(!amending.is_finished());
        // Staged by the write that had the turn.
        std::fs::write(dir.0.join(".env"), "DB=postgres://u:p@localhost/db\n").unwrap();
        git(&dir.0, &["add", ".env"]);
        drop(turn);

        assert_eq!(amending.await.unwrap().unwrap_err(), msg!("git.sensitiveBlocked", ".env").into());
        assert_eq!(git(&dir.0, &["ls-tree", "--name-only", "HEAD"]), "a.txt");
    }

    #[tokio::test]
    async fn initial_commit_credits_the_project_like_every_other_commit_when_the_setting_is_on() {
        let data = TempDir::new("initial-data");
        for credit in [false, true] {
            let dir = repo("initial-credit");
            create_initial_commit(&publish_ctx(&data, credit), &dir.0, "Commit inicial").await.unwrap();
            assert_eq!(git(&dir.0, &["log", "-1", "--format=%s"]), "Commit inicial");
            assert_eq!(git(&dir.0, &["log", "-1", "--format=%B"]).contains(PROJECT_CO_AUTHOR_TRAILER), credit);
        }
    }

    #[tokio::test]
    async fn initial_commit_adds_a_readme_to_an_empty_folder_commits_the_files_of_another_and_leaves_a_history_alone() {
        let data = TempDir::new("initial-data");
        let ctx = publish_ctx(&data, false);
        let (empty, with_files) = (repo("initial-empty"), repo("initial-files"));
        create_initial_commit(&ctx, &empty.0, "Commit inicial").await.unwrap();
        assert_eq!(git(&empty.0, &["log", "--format=%s"]), "Commit inicial");
        assert_eq!(git(&empty.0, &["ls-files"]), "README.md");

        fs::write(with_files.0.join("index.ts"), "export {}\n").unwrap();
        create_initial_commit(&ctx, &with_files.0, "Commit inicial").await.unwrap();
        assert_eq!(git(&with_files.0, &["ls-files"]), "index.ts");
        fs::write(with_files.0.join("other.ts"), "export {}\n").unwrap();
        create_initial_commit(&ctx, &with_files.0, "Commit inicial").await.unwrap();
        assert_eq!(git(&with_files.0, &["rev-list", "--count", "HEAD"]), "1");
    }

    #[tokio::test]
    async fn initial_commit_refuses_a_folder_with_a_env_in_block_mode_leaving_no_commit() {
        let data = TempDir::new("initial-data");
        let dir = repo("initial-env");
        fs::write(dir.0.join(".env"), "TOKEN=x\n").unwrap();
        let err = create_initial_commit(&publish_ctx(&data, false), &dir.0, "Commit inicial").await.unwrap_err();
        assert!(serde_json::to_string(&err.to_value()).unwrap().contains(".env"), "{err:?}");
        assert!(!read(&["rev-parse", "-q", "--verify", "HEAD"], &dir.0).await.unwrap().ok());
    }

    // --- sensitive files (sensitiveFiles.test.ts) ---

    #[tokio::test]
    async fn scan_sensitive_sees_staged_files_and_new_files_only_in_the_all_scope() {
        let dir = TempDir::new("repo-sensitive");
        git(&dir.0, &["init", "-q"]);
        let data = TempDir::new("repo-sensitive-data");
        let (ctx, _) = Ctx::for_test(data.0.clone());
        // Assembled at run time, so no literal here looks like a real key.
        let openai = format!("s{}{}", "k-proj-", "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe");
        write(&dir.0, ".env", "DB_URL=postgres://localhost\n");
        write(&dir.0, "src/client.ts", &format!("export const key = \"{openai}\"\n"));
        git(&dir.0, &["add", ".env"]);

        let env_file = SensitiveFinding { path: ".env".into(), kind: "envFile", line: None };
        let staged = scan_sensitive(&dir.0, SensitiveScanScope::Staged, None).await.unwrap();
        assert_eq!(staged, SensitiveScanResult { findings: vec![env_file.clone()], truncated: false });
        let all = scan_sensitive(&dir.0, SensitiveScanScope::All, None).await.unwrap();
        let key = SensitiveFinding { path: "src/client.ts".into(), kind: "openaiKey", line: Some(1) };
        assert_eq!(all, SensitiveScanResult { findings: vec![env_file, key], truncated: false });
        // A new file over the read cap: its name still counts, its content is
        // unread, and the result says the scan was partial.
        write(&dir.0, "src/big.txt", &"x".repeat(600 * 1024));
        assert!(scan_sensitive(&dir.0, SensitiveScanScope::All, None).await.unwrap().truncated);
        fs::remove_file(dir.0.join("src").join("big.txt")).unwrap();
        let err = assert_no_blocked_sensitive(&ctx, &dir.0, None).await.unwrap_err();
        assert_eq!(err, msg!("git.sensitiveBlocked", ".env").into());

        git(&dir.0, &["reset", "-q"]);
        assert_no_blocked_sensitive(&ctx, &dir.0, None).await.unwrap();

        // Concluding a merge is never blocked: what it records is already in both histories.
        git(&dir.0, &["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "base"]);
        git(&dir.0, &["add", ".env"]);
        fs::write(dir.0.join(".git").join("MERGE_HEAD"), format!("{}\n", git(&dir.0, &["rev-parse", "HEAD"]))).unwrap();
        assert_no_blocked_sensitive(&ctx, &dir.0, None).await.unwrap();
    }

    #[tokio::test]
    async fn stages_unstages_and_discards_more_files_than_a_command_line_holds() {
        let dir = repo("repo-many");
        commit_file(&dir.0, "base.txt", "a\n", "base");
        let names: Vec<String> = (0..700).map(|i| format!("a-rather-long-name-so-the-list-is-past-32k-characters-{i:04}.txt")).collect();
        for name in &names {
            fs::write(dir.0.join(name), "x\n").unwrap();
        }
        let staged = || git(&dir.0, &["diff", "--cached", "--name-only"]).lines().count();
        stage_files(&names, &dir.0).await.unwrap();
        assert_eq!(staged(), 700);
        unstage_files(&names, &dir.0).await.unwrap();
        assert_eq!(staged(), 0);
        assert_eq!(read_commit_target(&dir.0, &names).await.unwrap().paths.len(), 700);
        assert_eq!(staged(), 0);
    }

    #[tokio::test]
    async fn refuses_a_patch_whose_accents_were_lost() {
        let dir = repo("repo-latin1");
        commit_file(&dir.0, "a.txt", "um\n", "base");
        fs::write(dir.0.join("a.txt"), b"um\nrelat\xf3rio\n").unwrap();
        let patch = get_diff("a.txt", &dir.0, false).await.unwrap();
        assert_eq!(apply_patch(&dir.0, &patch, true, false).await.unwrap_err(), msg!("git.patchNotUtf8").into());
        // The accent only near the change: git compares it and refuses.
        fs::write(dir.0.join("b.txt"), b"relat\xf3rio\num\n").unwrap();
        git(&dir.0, &["add", "b.txt"]);
        fs::write(dir.0.join("b.txt"), b"relat\xf3rio\ndois\n").unwrap();
        let patch = get_diff("b.txt", &dir.0, false).await.unwrap();
        assert_eq!(apply_patch(&dir.0, &patch, true, false).await.unwrap_err(), msg!("git.patchNotUtf8").into());
        assert_eq!(git(&dir.0, &["show", ":b.txt"]).lines().last(), Some("um"));

        // A file that really holds that character is fine.
        commit_file(&dir.0, "c.txt", "a \u{FFFD}\num\n", "c");
        fs::write(dir.0.join("c.txt"), "a \u{FFFD}\ndois\n").unwrap();
        let patch = get_diff("c.txt", &dir.0, false).await.unwrap();
        apply_patch(&dir.0, &patch, true, false).await.unwrap();
        assert_eq!(git(&dir.0, &["show", ":c.txt"]), "a \u{FFFD}\ndois");
    }

    #[tokio::test]
    async fn discarding_an_intent_to_add_file_never_leaves_it_empty() {
        let dir = repo("repo-ita");
        commit_file(&dir.0, "base.txt", "a\n", "base");
        fs::write(dir.0.join("ogd-ita.txt"), "precious\n").unwrap();
        git(&dir.0, &["add", "-N", "ogd-ita.txt"]);
        let status = get_status(&dir.0).await.unwrap();
        let by_path: HashMap<String, StatusEntry> = status.entries.into_iter().map(|e| (e.path.clone(), e)).collect();
        discard_files(&["ogd-ita.txt".to_string()], &dir.0, &by_path).await.unwrap();
        // In the trash, like any file git never had, not emptied in place.
        assert!(!dir.0.join("ogd-ita.txt").exists());
        assert_eq!(git(&dir.0, &["status", "--porcelain"]), "");
    }

    #[tokio::test]
    async fn discarding_an_intent_to_add_file_git_takes_for_a_rename_never_empties_it() {
        let dir = repo("repo-ita-rename");
        commit_file(&dir.0, "ogd-old.txt", "1\n2\n3\n4\n", "base");
        fs::rename(dir.0.join("ogd-old.txt"), dir.0.join("ogd-new.txt")).unwrap();
        git(&dir.0, &["add", "-N", "ogd-new.txt"]);
        let status = get_status(&dir.0).await.unwrap();
        let by_path: HashMap<String, StatusEntry> = status.entries.into_iter().map(|e| (e.path.clone(), e)).collect();
        assert_eq!(by_path["ogd-new.txt"].worktree, "R");
        discard_files(&["ogd-new.txt".to_string()], &dir.0, &by_path).await.unwrap();
        // In the trash, not emptied in place.
        assert!(!dir.0.join("ogd-new.txt").exists());
    }

    #[tokio::test]
    async fn unstages_a_file_that_became_a_folder_of_its_own_name() {
        let dir = repo("repo-unstage-folder");
        commit_file(&dir.0, "a", "1\n2\n3\n", "base");
        fs::remove_file(dir.0.join("a")).unwrap();
        fs::create_dir(dir.0.join("a")).unwrap();
        fs::write(dir.0.join("a/b"), "1\n2\n3\n").unwrap();
        git(&dir.0, &["add", "-A"]);
        unstage_files(&["a/b".to_string()], &dir.0).await.unwrap();
        assert_eq!(git(&dir.0, &["diff", "--cached", "--name-only"]), "");
    }

    #[tokio::test]
    async fn a_folder_named_head_hides_no_history() {
        let dir = repo("repo-head-folder");
        commit_file(&dir.0, "head/a.txt", "a\n", "base");
        let scan = scan_history(&dir.0).await.unwrap();
        assert!(!scan.truncated && scan.findings.is_empty());
        assert!(is_root_commit(&dir.0).await.unwrap());
        assert!(!is_commit_published(&dir.0, "HEAD").await.unwrap());
        assert_eq!(super::super::history::get_graph_log(&dir.0, 10, None, false).await.unwrap().len(), 1);
        assert_eq!(super::super::history::get_graph_log(&dir.0, 10, None, true).await.unwrap().len(), 1);
        assert_eq!(super::super::history::get_commit_range(&dir.0, "HEAD", None, 10).await.unwrap().total, 1);
    }

    #[tokio::test]
    async fn an_accented_env_file_is_masked_for_the_ai_and_a_first_commit_always_scanned() {
        let dir = repo("repo-accented-env");
        git(&dir.0, &["config", "log.showRoot", "false"]);
        fs::write(dir.0.join(".env.produção"), "HOST=interno\n").unwrap();
        git(&dir.0, &["add", "."]);
        let (masked, _) = crate::sensitive::redact_sensitive_text(&get_staged_diff_all(&dir.0).await.unwrap(), "#");
        assert!(!masked.contains("interno"), "{masked}");
        git(&dir.0, &["mv", ".env.produção", "a.txt"]);
        fs::write(dir.0.join("a.txt"), ["AKIA", "Q3ZK7W2M9X4B6N1P\n"].concat()).unwrap();
        git(&dir.0, &["commit", "-qam", "first"]);
        assert_eq!(scan_history(&dir.0).await.unwrap().findings.len(), 1);
    }

    #[tokio::test]
    async fn a_diff_applies_whatever_the_user_set_for_showing_diffs() {
        let dir = repo("repo-diff-config");
        commit_file(&dir.0, "a.txt", "a\n", "base");
        fs::write(dir.0.join("a.txt"), "b\n").unwrap();
        for (key, value) in [("diff.noprefix", "true"), ("color.ui", "always"), ("color.diff", "always"), ("diff.external", "echo")] {
            git(&dir.0, &["config", key, value]);
        }
        let patch = get_diff("a.txt", &dir.0, false).await.unwrap();
        assert!(patch.starts_with("diff --git a/a.txt b/a.txt\n"), "{patch}");
        apply_patch(&dir.0, &patch, true, false).await.unwrap();
        assert_eq!(git(&dir.0, &["show", ":a.txt"]), "b");
    }

    #[tokio::test]
    async fn a_subfolder_stands_for_its_repository() {
        let dir = repo("repo-root");
        let sub = PathBuf::from(dir.dir("sub/inner"));
        assert_eq!(repository_root(&sub).await.unwrap(), Some(paths::text(&dir.0)));
        assert_eq!(repository_root(&dir.0).await.unwrap(), Some(paths::text(&dir.0)));
        assert_eq!(repository_root(&TempDir::new("repo-root-none").0).await.unwrap(), None);
    }

    #[tokio::test]
    async fn finds_the_index_of_a_linked_worktree() {
        let dir = repo("worktree-index");
        commit_file(&dir.0, "a.txt", "a\n", "a");
        assert!(index_path(&dir.0).await.unwrap().is_file());
        let side = dir.0.join("side");
        git(&dir.0, &["worktree", "add", "-q", side.to_str().unwrap()]);
        assert!(side.join(".git").is_file());
        assert!(index_path(&side).await.unwrap().is_file());
    }
}
