//! Organizing a folder of repositories by account: <root>/<account>/<repo>.
//! The plan is a preview; applying it works the plan out again rather than
//! trusting the UI, moves with atomic renames (each repository is fully in
//! the old place or fully in the new one) and checks every repository in its
//! new folder.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::Path;
use std::time::Duration;

use futures_util::future::join_all;
use serde::Serialize;
use serde_json::Value;

use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::fsops::{self, NodeError};
use crate::git::ops::{path_exists, scan_for_repositories};
use crate::git::sync::{first_line, get_remote_url};
use crate::git::{read, GitResult};
use crate::ipc::{blocking, json, Args};
use crate::js;
use crate::paths::{self, basename, dirname, is_same_or_inside, resolve, same_path};
use crate::recent_repos::{self, RecentReposData, RepoMove};
use crate::remote::{owner_folders, parse_remote_url};

const RENAME_ATTEMPTS: u32 = 5;
const RENAME_RETRY: Duration = Duration::from_millis(300);
// Deeper than the "open a folder" scan: a GitLab repository in a subgroup lands
// at root/group/subgroup/repo, and has to be recognized as organized afterwards.
const SCAN_DEPTH: usize = 4;

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Skipped {
    pub path: String,
    #[cfg_attr(test, ts(type = "'noRemote' | 'unknownOwner' | 'targetExists' | 'ownerFolderIsRepo' | 'hasWorktrees' | 'sharedObjects'"))]
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub target: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ReorganizePlan {
    pub root: String,
    /// Scanning inside a repository would move its nested folders around.
    pub root_is_repository: bool,
    /// In the order they have to run.
    pub moves: Vec<RepoMove>,
    pub already_organized: usize,
    #[cfg_attr(test, ts(inline))]
    pub skipped: Vec<Skipped>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Failed {
    pub from: String,
    pub to: String,
    /// `stranded`: couldn't finish or undo the move; `detail` says where the repository is now.
    /// `ownerFolderIsRepo`: `detail` is the repository occupying the account folder.
    #[cfg_attr(test, ts(type = "'inUse' | 'targetExists' | 'ownerFolderIsRepo' | 'planChanged' | 'stranded' | 'other'"))]
    pub reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub detail: Option<String>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Suspect {
    pub from: String,
    pub to: String,
    /// What the check after the move found wrong in the new folder.
    #[cfg_attr(test, ts(type = "'leftBehind' | 'notRepository' | 'headChanged' | 'remoteChanged' | 'statusFails'"))]
    pub problem: &'static str,
    /// Text, or a catalog message the UI renders.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, as = "Option<String>"))]
    pub detail: Option<Value>,
}

#[derive(Debug, Default, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Applied {
    pub moved: Vec<RepoMove>,
    #[cfg_attr(test, ts(inline))]
    pub failed: Vec<Failed>,
    #[cfg_attr(test, ts(inline))]
    pub suspect: Vec<Suspect>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ReorganizeResult {
    #[serde(flatten)]
    pub applied: Applied,
    pub recent: RecentReposData,
    /// The folders moved, but the list of recents couldn't be updated.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub recent_error: Option<String>,
}

/// Sent while the moves run, so the dialog can show each folder as it goes.
#[derive(Debug, Serialize)]
struct Progress<'a> {
    from: &'a str,
    state: &'static str,
}

fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_string()
    }
}

/// `child` is below `parent`, not `parent` itself.
fn is_inside(parent: &str, child: &str) -> bool {
    is_same_or_inside(parent, child) && !same_path(parent, child)
}

fn has_git_dir(path: &str) -> bool {
    fs::metadata(paths::join(&[path, ".git"])).is_ok_and(|meta| meta.is_dir())
}

/// An unreadable registration folder must not be taken for safe to move.
fn has_worktree_registrations(git_dir: &str) -> io::Result<bool> {
    match fs::read_dir(paths::join(&[git_dir, "worktrees"])) {
        Ok(mut entries) => Ok(entries.next().is_some()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

/// Deinitialized submodules keep their Git directories (and worktrees) under .git/modules.
fn has_module_worktrees(git_dir: &str) -> io::Result<bool> {
    let mut pending = vec![paths::join(&[git_dir, "modules"])];
    while let Some(dir) = pending.pop() {
        let entries: Vec<fs::DirEntry> = match fs::read_dir(&dir) {
            Ok(entries) => entries.collect::<io::Result<_>>()?,
            Err(err) if err.kind() == io::ErrorKind::NotFound => continue,
            Err(err) => return Err(err),
        };
        let is_file = |entry: &fs::DirEntry| entry.file_type().is_ok_and(|kind| kind.is_file());
        let is_dir = |entry: &fs::DirEntry| entry.file_type().is_ok_and(|kind| kind.is_dir());
        if entries.iter().any(|entry| entry.file_name() == "HEAD" && is_file(entry)) {
            if has_worktree_registrations(&dir)? {
                return Ok(true);
            }
            // Only nested modules matter here, not the object database or refs.
            pending.push(paths::join(&[&dir, "modules"]));
        } else {
            // Submodule names can contain multiple path segments.
            for entry in entries.iter().filter(|entry| is_dir(entry)) {
                pending.push(paths::join(&[&dir, &entry.file_name().to_string_lossy()]));
            }
        }
    }
    Ok(false)
}

/// Only the repository's own .git is read (submodules included, under
/// .git/modules): walking the whole working tree took minutes on folders with
/// large dependency trees.
fn has_linked_worktrees(path: &str) -> io::Result<bool> {
    let Some(git_dir) = git_dir_of(path)? else { return Ok(false) };
    // The folder itself may be a linked checkout, with an absolute backlink.
    Ok(path_exists(&paths::join(&[&git_dir, "commondir"])) || has_worktree_registrations(&git_dir)? || has_module_worktrees(&git_dir)?)
}

fn git_dir_of(path: &str) -> io::Result<Option<String>> {
    let git_dir = paths::join(&[path, ".git"]);
    // Gone since the scan, or a broken link: nothing there to link to, and one
    // folder must not sink the whole plan.
    let Ok(meta) = fs::metadata(&git_dir) else { return Ok(None) };
    if meta.is_dir() {
        return Ok(Some(git_dir));
    }
    let content = fs::read_to_string(&git_dir)?;
    Ok(content.lines().find_map(|line| line.strip_prefix("gitdir:")).map(|target| resolve(path, js::trim(target))))
}

/// The object folders `path` reads from besides its own (`git clone --shared`
/// or `--reference`), and whether each is written relative to its own.
fn borrowed_objects(path: &str) -> io::Result<Vec<(String, bool)>> {
    let Some(git_dir) = git_dir_of(path)? else { return Ok(Vec::new()) };
    let objects = paths::join(&[&git_dir, "objects"]);
    let content = match fs::read(paths::join(&[&objects, "info", "alternates"])) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        content => content?,
    };
    let content = String::from_utf8_lossy(&content);
    let lines = content.lines().filter(|line| !line.is_empty() && !line.starts_with('#'));
    Ok(lines.map(|line| (resolve(&objects, line), !Path::new(line).is_absolute())).collect())
}

/// Folders above the target that are themselves repositories (the repository's own folder aside).
fn repositories_above_target(root: &str, plan: &RepoMove) -> Vec<String> {
    let mut found = Vec::new();
    let mut dir = dirname(&plan.to);
    while is_inside(root, &dir) {
        if path_exists(&paths::join(&[&dir, ".git"])) && !same_path(&dir, &plan.from) {
            found.push(dir.clone());
        }
        dir = dirname(&dir);
    }
    found
}

/// The base folder may already be that account's folder: no root/acme/acme/site then.
fn target_for(root: &str, repo_path: &str, folders: &[String]) -> String {
    let parent = if folders.last().is_some_and(|last| same_path(&basename(root), last)) {
        root.to_string()
    } else {
        let parts: Vec<&str> = std::iter::once(root).chain(folders.iter().map(String::as_str)).collect();
        paths::join(&parts)
    };
    paths::join(&[&parent, &basename(repo_path)])
}

/// Orders the moves so each one runs after the repositories in its way have
/// left (say root/acme, whose account is also acme). Returns what could be
/// scheduled: a repository in the way that stays put, or two waiting on each
/// other, leaves the remaining moves out, so the preview never promises what
/// can't happen.
fn schedule_moves(root: &str, moves: Vec<RepoMove>) -> (Vec<RepoMove>, Vec<RepoMove>) {
    let mut pending: Vec<(RepoMove, Vec<String>)> = moves
        .into_iter()
        .map(|plan| {
            let in_the_way = repositories_above_target(root, &plan);
            (plan, in_the_way)
        })
        .collect();
    let (mut scheduled, mut gone) = (Vec::new(), HashSet::new());
    loop {
        let (ready, waiting): (Vec<_>, Vec<_>) =
            pending.into_iter().partition(|(_, in_the_way)| in_the_way.iter().all(|dir| gone.contains(&path_key(dir))));
        if ready.is_empty() {
            return (scheduled, waiting.into_iter().map(|(plan, _)| plan).collect());
        }
        for (plan, _) in ready {
            gone.insert(path_key(&plan.from));
            scheduled.push(plan);
        }
        pending = waiting;
    }
}

pub async fn plan_reorganization(root_path: &str) -> AppResult<ReorganizePlan> {
    let root = resolve(root_path, "");
    let mut plan = ReorganizePlan { root: root.clone(), root_is_repository: false, moves: Vec::new(), already_organized: 0, skipped: Vec::new() };
    if has_git_dir(&root) {
        plan.root_is_repository = true;
        return Ok(plan);
    }

    // Every repository, not the first 200 of the open-folder list: the plan
    // must cover the whole folder.
    let scan_root = root.clone();
    let found = blocking(move || scan_for_repositories(&scan_root, SCAN_DEPTH, usize::MAX)).await;
    let remotes = join_all(found.iter().map(|path| async move { get_remote_url(Path::new(path), "origin", false).await.ok().flatten() })).await;

    let mut candidates = Vec::new();
    let everyone = found.clone();
    for (path, remote) in found.into_iter().zip(remotes) {
        let Some(remote) = remote else {
            plan.skipped.push(Skipped { path, reason: "noRemote", target: None });
            continue;
        };
        let owner = parse_remote_url(&remote).map(|parsed| parsed.owner).unwrap_or_default();
        let Some(folders) = owner_folders(&owner) else {
            plan.skipped.push(Skipped { path, reason: "unknownOwner", target: None });
            continue;
        };
        let to = target_for(&root, &path, &folders);
        if same_path(&path, &to) {
            plan.already_organized += 1;
        } else {
            candidates.push(RepoMove { from: path, to });
        }
    }

    candidates.sort_by(|a, b| js::locale_compare_variant(&a.to, &b.to));
    let (skipped, scheduled, blocked) = blocking(move || -> AppResult<_> {
        let (mut claimed, mut possible, mut skipped) = (HashSet::new(), Vec::new(), Vec::new());
        let mut borrowed = Vec::new();
        // Git writes the real address, whatever link the folder was reached through.
        let real = |path: &str| fsops::fs_realpath(path.to_string()).unwrap_or_else(|_| path.to_string());
        for path in &everyone {
            // One that can't be read is broken for git too, and must not sink the whole plan.
            let objects = borrowed_objects(path).unwrap_or_default();
            borrowed.extend(objects.into_iter().map(|(objects, relative)| (path, real(&objects), relative)));
        }
        for candidate in candidates {
            // Another repository reads its objects by this path, or it reads another's by a path relative to here.
            let from = real(&candidate.from);
            let shared = borrowed.iter().any(|(by, objects, relative)| {
                let inside = is_same_or_inside(&from, objects);
                if same_path(by, &candidate.from) { *relative && !inside } else { inside }
            });
            if has_linked_worktrees(&candidate.from)? {
                skipped.push(Skipped { path: candidate.from, reason: "hasWorktrees", target: Some(candidate.to) });
            } else if shared {
                skipped.push(Skipped { path: candidate.from, reason: "sharedObjects", target: Some(candidate.to) });
            } else if claimed.contains(&path_key(&candidate.to)) || path_exists(&candidate.to) {
                skipped.push(Skipped { path: candidate.from, reason: "targetExists", target: Some(candidate.to) });
            } else {
                claimed.insert(path_key(&candidate.to));
                possible.push(candidate);
            }
        }
        let (scheduled, blocked) = schedule_moves(&root, possible);
        Ok((skipped, scheduled, blocked))
    })
    .await?;
    plan.skipped.extend(skipped);
    plan.moves = scheduled;
    plan.skipped.extend(blocked.into_iter().map(|blocked| Skipped { path: blocked.from, reason: "ownerFolderIsRepo", target: Some(blocked.to) }));
    Ok(plan)
}

enum MoveError {
    /// Couldn't finish or undo the move: the repository is safe, at this path.
    Stranded(String),
    Fs(NodeError),
}

fn fs_error(err: io::Error, syscall: &str, path: &str) -> MoveError {
    MoveError::Fs(NodeError::from_io(&err, syscall, path))
}

fn is_lock_error(err: &NodeError) -> bool {
    matches!(err.code(), "EBUSY" | "EPERM" | "EACCES")
}

#[cfg(not(test))]
fn rename(from: &str, to: &str) -> io::Result<()> {
    fs::rename(from, to)
}

/// A lock on the folder that stepped aside, which a real disk only produces
/// with bad timing: see tests::LOCK.
#[cfg(test)]
fn rename(from: &str, to: &str) -> io::Result<()> {
    let locked = tests::LOCK.with(|lock| {
        lock.borrow().as_ref().is_some_and(|(original, also_back)| from.contains(".ogd-move-") && (to != original || *also_back))
    });
    if locked {
        return Err(io::Error::from(io::ErrorKind::ResourceBusy));
    }
    fs::rename(from, to)
}

/// Antivirus, the indexer or a background `git` can hold a folder for a moment.
async fn rename_with_retry(from: &str, to: &str) -> Result<(), MoveError> {
    let mut attempt = 1;
    loop {
        match rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                let err = NodeError::from_io(&err, "rename", from);
                if attempt >= RENAME_ATTEMPTS || !is_lock_error(&err) {
                    return Err(MoveError::Fs(err));
                }
            }
        }
        attempt += 1;
        tokio::time::sleep(RENAME_RETRY).await;
    }
}

/// Walks up from `from`, stopping below `stop`. remove_dir only takes empty
/// folders, so anything with content stays.
fn remove_empty_folders(from: &str, stop: &str) {
    let mut dir = from.to_string();
    // Not empty, or held open: nothing to tidy up.
    while is_inside(stop, &dir) && fs::remove_dir(&dir).is_ok() {
        dir = dirname(&dir);
    }
}

fn create_parent(path: &str) -> Result<(), MoveError> {
    let parent = dirname(path);
    fs::create_dir_all(&parent).map_err(|err| fs_error(err, "mkdir", &parent))
}

async fn move_repository(plan: &RepoMove, root: &str) -> Result<(), MoveError> {
    // root/acme → root/acme/acme: a folder can't be renamed into itself, so it
    // steps aside first and the account's folder is created where it was.
    if is_inside(&plan.from, &plan.to) {
        let aside = paths::join(&[root, &format!(".ogd-move-{}", recent_repos::new_id())]);
        rename_with_retry(&plan.from, &aside).await?;
        let placed = match create_parent(&plan.to) {
            Ok(()) => rename_with_retry(&aside, &plan.to).await,
            Err(err) => Err(err),
        };
        if let Err(err) = placed {
            // Only what this move created goes: the folder above the original
            // stays, or the repository would have nowhere to come back to.
            remove_empty_folders(&dirname(&plan.to), &dirname(&plan.from));
            if rename_with_retry(&aside, &plan.from).await.is_err() {
                return Err(MoveError::Stranded(aside));
            }
            return Err(err);
        }
        return Ok(());
    }

    create_parent(&plan.to)?;
    if let Err(err) = rename_with_retry(&plan.from, &plan.to).await {
        remove_empty_folders(&dirname(&plan.to), root);
        return Err(err);
    }
    remove_empty_folders(&dirname(&plan.from), root);
    Ok(())
}

/// What Git sees in a repository, taken before the move and compared after it.
struct Snapshot {
    head: Option<String>,
    origin: Option<String>,
    /// None when `git status` works; otherwise its first line of error.
    status_error: Option<String>,
}

fn exit_text(result: &GitResult) -> String {
    format!("exit {}", result.exit_code.map_or("null".to_string(), |code| code.to_string()))
}

async fn snapshot(path: &str) -> AppResult<Snapshot> {
    let cwd = Path::new(path);
    let (head, origin, status) = tokio::join!(
        read(&["rev-parse", "--verify", "--quiet", "HEAD"], cwd),
        get_remote_url(cwd, "origin", false),
        read(&["status", "--porcelain", "--untracked-files=no"], cwd)
    );
    let (head, status) = (head?, status?);
    Ok(Snapshot {
        head: head.ok().then(|| head.stdout.trim().to_string()),
        origin: origin.ok().flatten(),
        status_error: (!status.ok()).then(|| first_line(&status.stderr).map_or_else(|| exit_text(&status), str::to_string)),
    })
}

/// Looks at the repository in its new folder: the first thing that isn't as
/// it was, or None when it all checks out.
async fn check_moved(plan: &RepoMove, before: Option<&Snapshot>) -> Option<(&'static str, Option<Value>)> {
    // After root/acme → root/acme/acme the old path is the account folder, so
    // only a repository there counts.
    if path_exists(&paths::join(&[&plan.from, ".git"])) {
        return Some(("leftBehind", None));
    }
    // An AppError goes as its value: a catalog message is rendered by the UI.
    let not_repository = |detail: Value| Some(("notRepository", Some(detail)));
    let top = match read(&["rev-parse", "--show-toplevel"], Path::new(&plan.to)).await {
        Ok(top) => top,
        Err(err) => return not_repository(err.to_value()),
    };
    if !top.ok() {
        return Some(("notRepository", first_line(&top.stderr).map(Value::from)));
    }
    // Git reports the physical path: under a symlinked root (macOS /var →
    // /private/var) only the real one matches.
    let reported = top.stdout.trim();
    let found = resolve(reported, "");
    if !same_path(&found, &plan.to) {
        match fsops::fs_realpath(plan.to.clone()) {
            Ok(real) if same_path(&found, &real) => {}
            Ok(_) => return not_repository(Value::from(reported)),
            Err(err) => return not_repository(Value::from(err.message())),
        }
    }
    let before = before?;
    let after = match snapshot(&plan.to).await {
        Ok(after) => after,
        Err(err) => return not_repository(err.to_value()),
    };
    if after.head != before.head {
        return Some(("headChanged", None));
    }
    if after.origin != before.origin {
        return Some(("remoteChanged", None));
    }
    // A status that already failed before the move isn't the move's doing.
    if after.status_error.is_some() && before.status_error.is_none() {
        return Some(("statusFails", after.status_error.map(Value::from)));
    }
    None
}

/// Moves what the user confirmed. One failure never stops the rest; a moved
/// repository that doesn't check out in its new folder is reported, not moved back.
pub async fn apply_reorganization(ctx: &Ctx, root_path: &str, confirmed_moves: &[RepoMove]) -> AppResult<Applied> {
    let plan = plan_reorganization(root_path).await?;
    let planned: HashMap<String, &RepoMove> = plan.moves.iter().map(|planned| (path_key(&planned.from), planned)).collect();
    let mut result = Applied::default();
    let fail = |result: &mut Applied, failed: &RepoMove, reason: &'static str, detail: Option<String>| {
        ctx.emit("repoOrganize:progress", Progress { from: &failed.from, state: "failed" });
        result.failed.push(Failed { from: failed.from.clone(), to: failed.to.clone(), reason, detail });
    };

    let mut confirmed = HashSet::new();
    for asked in confirmed_moves {
        let key = path_key(&resolve(&asked.from, ""));
        match planned.get(&key) {
            Some(current) if same_path(&current.to, &resolve(&asked.to, "")) => {
                confirmed.insert(key);
            }
            _ => fail(&mut result, asked, "planChanged", None),
        }
    }

    let moves: Vec<&RepoMove> = plan.moves.iter().filter(|planned| confirmed.contains(&path_key(&planned.from))).collect();
    // All pictures before the first move: one that breaks another repository
    // would otherwise make "broken" that one's picture of before. Without a
    // picture, the check still confirms Git finds the repository where it went.
    let mut pictures = Vec::new();
    for planned in &moves {
        pictures.push(snapshot(&planned.from).await.ok());
    }
    for (planned, before) in moves.into_iter().zip(pictures) {
        // Earlier moves may have failed: what looked clear in the plan may not be.
        let in_the_way = repositories_above_target(&plan.root, planned);
        if path_exists(&planned.to) {
            fail(&mut result, planned, "targetExists", None);
            continue;
        }
        // Names the repository holding the account folder: it couldn't be moved out of the way.
        if let Some(blocker) = in_the_way.into_iter().next() {
            fail(&mut result, planned, "ownerFolderIsRepo", Some(blocker));
            continue;
        }
        ctx.emit("repoOrganize:progress", Progress { from: &planned.from, state: "moving" });
        match move_repository(planned, &plan.root).await {
            Err(MoveError::Stranded(location)) => fail(&mut result, planned, "stranded", Some(location)),
            Err(MoveError::Fs(err)) if is_lock_error(&err) => fail(&mut result, planned, "inUse", None),
            Err(MoveError::Fs(err)) => fail(&mut result, planned, "other", Some(err.message().to_string())),
            Ok(()) => {
                result.moved.push(planned.clone());
                ctx.emit("repoOrganize:progress", Progress { from: &planned.from, state: "checking" });
                let issue = check_moved(planned, before.as_ref()).await;
                let state = if issue.is_some() { "suspect" } else { "moved" };
                if let Some((problem, detail)) = issue {
                    result.suspect.push(Suspect { from: planned.from.clone(), to: planned.to.clone(), problem, detail });
                }
                ctx.emit("repoOrganize:progress", Progress { from: &planned.from, state });
            }
        }
    }
    Ok(result)
}

/// The folders have already changed when the recents are written, so that
/// failing can't hide what moved.
pub async fn reorganize_repositories(ctx: &Ctx, root_path: &str, confirmed_moves: &[RepoMove]) -> AppResult<ReorganizeResult> {
    let applied = apply_reorganization(ctx, root_path, confirmed_moves).await?;
    let (dir, moved) = (ctx.user_data.clone(), applied.moved.clone());
    let (recent, recent_error) = match blocking(move || recent_repos::move_repos(&dir, &moved)).await {
        Ok(recent) => (recent, None),
        Err(err) => {
            let dir = ctx.user_data.clone();
            (blocking(move || recent_repos::list(&dir)).await, Some(err.to_string()))
        }
    };
    Ok(ReorganizeResult { applied, recent, recent_error })
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let value = match channel {
        "repoOrganize:plan" => json(plan_reorganization(&args.get::<String>(0)?).await?)?,
        "repoOrganize:apply" => json(reorganize_repositories(ctx, &args.get::<String>(0)?, &args.get::<Vec<RepoMove>>(1)?).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{git, init_repo, TempDir};
    use std::cell::RefCell;
    use std::process::{Command, Stdio};

    thread_local! {
        /// (the repository's original path, whether going back is refused too).
        pub static LOCK: RefCell<Option<(String, bool)>> = const { RefCell::new(None) };
    }

    struct Root {
        path: String,
        _dir: TempDir,
    }

    impl Root {
        /// The spelling git reports: the temp folder can be an 8.3 name
        /// (Windows) or go through a symlink (/var → /private/var on macOS).
        fn new() -> Root {
            let dir = TempDir::new("organize");
            Root { path: fsops::fs_realpath(paths::text(&dir.0)).unwrap(), _dir: dir }
        }

        fn join(&self, parts: &[&str]) -> String {
            let all: Vec<&str> = std::iter::once(self.path.as_str()).chain(parts.iter().copied()).collect();
            paths::join(&all)
        }

        /// A real repository with a commit, an uncommitted file and (optionally) an origin.
        fn repo(&self, relative: &str, origin: Option<&str>) -> String {
            let path = self.join(&[relative]);
            fs::create_dir_all(&path).unwrap();
            let cwd = Path::new(&path);
            init_repo(cwd);
            fs::write(cwd.join("tracked.txt"), "tracked\n").unwrap();
            git(cwd, &["add", "."]);
            git(cwd, &["commit", "-q", "-m", "first"]);
            fs::write(cwd.join("uncommitted.txt"), "work in progress\n").unwrap();
            if let Some(origin) = origin {
                git(cwd, &["remote", "add", "origin", origin]);
            }
            path
        }
    }

    fn mv(from: &str, to: &str) -> RepoMove {
        RepoMove { from: from.into(), to: to.into() }
    }

    fn exists(path: &str) -> bool {
        Path::new(path).exists()
    }

    fn reasons(plan: &ReorganizePlan) -> Vec<(&str, &str)> {
        plan.skipped.iter().map(|skip| (skip.path.as_str(), skip.reason)).collect()
    }

    async fn apply(root: &Root, moves: &[RepoMove]) -> (Applied, Vec<Value>) {
        let user_data = TempDir::new("organize-data");
        let (ctx, events) = Ctx::for_test(user_data.0.clone());
        let applied = apply_reorganization(&ctx, &root.path, moves).await.unwrap();
        let events = events.lock().unwrap().iter().filter(|(channel, _)| channel == "repoOrganize:progress").map(|(_, payload)| payload.clone()).collect();
        (applied, events)
    }

    fn progress(from: &str, state: &str) -> Value {
        serde_json::json!({ "from": from, "state": state })
    }

    /// A process whose working folder is `cwd`: Windows refuses to rename it meanwhile.
    struct Holder(std::process::Child);

    impl Holder {
        fn new(cwd: &str) -> Holder {
            let child = Command::new("ping").args(["-n", "30", "127.0.0.1"]).current_dir(cwd).stdout(Stdio::null()).spawn().unwrap();
            Holder(child)
        }
    }

    impl Drop for Holder {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[tokio::test]
    async fn plans_without_touching_anything() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert_eq!(plan.moves, [mv(&site, &root.join(&["acme", "site"]))]);
        assert!(exists(&site) && !exists(&root.join(&["acme"])));
    }

    #[tokio::test]
    async fn moves_each_repository_to_its_account_with_history_and_uncommitted_work_intact() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let api = root.repo("nested/api", Some("git@github.com:other/api-renamed.git"));
        let sha = git(Path::new(&site), &["rev-parse", "HEAD"]);
        let (moved_site, moved_api) = (root.join(&["acme", "site"]), root.join(&["other", "api"]));

        let (result, _) = apply(&root, &[mv(&site, &moved_site), mv(&api, &moved_api)]).await;

        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(result.moved.len(), 2);
        assert_eq!(git(Path::new(&moved_site), &["rev-parse", "HEAD"]), sha);
        assert!(git(Path::new(&moved_site), &["status", "--porcelain"]).contains("uncommitted.txt"));
        // The folder keeps its own name, even when the remote's differs.
        assert!(exists(&moved_api));
        assert!(!exists(&site));
        // The folder that only held `api` went away with it.
        assert!(!exists(&root.join(&["nested"])));
    }

    #[tokio::test]
    async fn keeps_a_source_folder_that_still_has_other_content() {
        let root = Root::new();
        let api = root.repo("nested/api", Some("https://github.com/acme/api.git"));
        fs::write(root.join(&["nested", "notes.txt"]), "keep me\n").unwrap();
        apply(&root, &[mv(&api, &root.join(&["acme", "api"]))]).await;
        assert!(exists(&root.join(&["nested", "notes.txt"])));
    }

    #[tokio::test]
    async fn moves_only_what_was_confirmed() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let api = root.repo("api", Some("https://github.com/acme/api.git"));
        let (result, _) = apply(&root, &[mv(&site, &root.join(&["acme", "site"]))]).await;
        assert_eq!(result.moved.iter().map(|m| m.from.as_str()).collect::<Vec<_>>(), [site.as_str()]);
        assert!(exists(&api));
    }

    #[tokio::test]
    async fn leaves_alone_what_is_already_organized_and_running_twice_changes_nothing() {
        let root = Root::new();
        root.repo("acme/site", Some("https://github.com/acme/site.git"));
        let api = root.repo("api", Some("https://github.com/acme/api.git"));
        apply(&root, &[mv(&api, &root.join(&["acme", "api"]))]).await;
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert!(plan.moves.is_empty());
        assert_eq!(plan.already_organized, 2);
    }

    #[tokio::test]
    async fn moves_a_repository_named_after_its_own_account_into_itself() {
        let root = Root::new();
        let profile = root.repo("acme", Some("https://github.com/acme/acme.git"));
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let (result, _) = apply(&root, &[mv(&site, &root.join(&["acme", "site"])), mv(&profile, &root.join(&["acme", "acme"]))]).await;
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(git(Path::new(&root.join(&["acme", "acme"])), &["log", "--format=%s"]), "first");
        assert!(exists(&root.join(&["acme", "site", "tracked.txt"])));
        assert!(!exists(&root.join(&["acme", ".git"])));
    }

    #[tokio::test]
    async fn does_not_nest_the_account_when_the_chosen_folder_already_is_its_folder() {
        let parent = Root::new();
        parent.repo("acme/site", Some("https://github.com/acme/site.git"));
        let plan = plan_reorganization(&parent.join(&["acme"])).await.unwrap();
        assert!(plan.moves.is_empty());
        assert_eq!(plan.already_organized, 1);
    }

    #[tokio::test]
    async fn skips_a_repository_without_a_usable_owner() {
        for (origin, reason) in [(None, "noRemote"), (Some(r"C:\repos\site.git"), "unknownOwner"), (Some("git@evil.com:../../fora/site.git"), "unknownOwner")] {
            let root = Root::new();
            let site = root.repo("site", origin);
            let plan = plan_reorganization(&root.path).await.unwrap();
            assert!(plan.moves.is_empty());
            assert_eq!(reasons(&plan), [(site.as_str(), reason)]);
        }
    }

    #[tokio::test]
    async fn skips_a_target_that_already_exists_without_overwriting_it() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let target = root.join(&["acme", "site"]);
        fs::create_dir_all(&target).unwrap();
        fs::write(root.join(&["acme", "site", "existing.txt"]), "mine\n").unwrap();

        assert_eq!(plan_reorganization(&root.path).await.unwrap().skipped[0].reason, "targetExists");
        let (result, _) = apply(&root, &[mv(&site, &target)]).await;
        assert!(result.moved.is_empty());
        assert_eq!(result.failed[0].reason, "planChanged");
        assert!(exists(&root.join(&["site", "tracked.txt"])));
        assert!(exists(&root.join(&["acme", "site", "existing.txt"])));
    }

    #[tokio::test]
    async fn moves_only_one_of_two_folders_that_would_land_on_the_same_target() {
        let root = Root::new();
        root.repo("a/site", Some("https://github.com/acme/site.git"));
        root.repo("b/site", Some("https://github.com/acme/site.git"));
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert_eq!(plan.moves.len(), 1);
        assert_eq!(plan.skipped.iter().map(|skip| skip.reason).collect::<Vec<_>>(), ["targetExists"]);
    }

    #[tokio::test]
    async fn skips_when_the_account_folder_is_another_repository_that_stays() {
        let root = Root::new();
        root.repo("acme", Some(r"C:\repos\no-owner.git"));
        root.repo("site", Some("https://github.com/acme/site.git"));
        let mut found: Vec<&str> = plan_reorganization(&root.path).await.unwrap().skipped.iter().map(|skip| skip.reason).collect();
        found.sort();
        assert_eq!(found, ["ownerFolderIsRepo", "unknownOwner"]);
    }

    #[tokio::test]
    async fn does_not_promise_a_move_blocked_by_a_repository_that_was_itself_skipped() {
        let root = Root::new();
        let acme = root.repo("acme", Some("https://github.com/other/acme.git"));
        git(Path::new(&acme), &["worktree", "add", "-q", "-b", "side", &root.join(&[".worktrees", "side"])]);
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert!(plan.moves.is_empty());
        let found = reasons(&plan);
        assert!(found.contains(&(acme.as_str(), "hasWorktrees")) && found.contains(&(site.as_str(), "ownerFolderIsRepo")), "{found:?}");
    }

    #[tokio::test]
    async fn runs_a_chain_of_moves_in_the_order_that_clears_the_way() {
        let root = Root::new();
        let a = root.repo("a", Some("https://github.com/b/a.git"));
        let b = root.repo("b", Some("https://github.com/c/b.git"));
        let c = root.repo("c", Some("https://github.com/d/c.git"));
        let targets = [root.join(&["b", "a"]), root.join(&["c", "b"]), root.join(&["d", "c"])];
        let (result, _) = apply(&root, &[mv(&a, &targets[0]), mv(&b, &targets[1]), mv(&c, &targets[2])]).await;
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        for moved in &targets {
            assert!(exists(&paths::join(&[moved, "tracked.txt"])));
        }
    }

    #[tokio::test]
    async fn leaves_two_repositories_that_wait_on_each_other_where_they_are() {
        let root = Root::new();
        let a = root.repo("a", Some("https://github.com/b/a.git"));
        let b = root.repo("b", Some("https://github.com/a/b.git"));
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert!(plan.moves.is_empty());
        let found = reasons(&plan);
        assert!(found.contains(&(a.as_str(), "ownerFolderIsRepo")) && found.contains(&(b.as_str(), "ownerFolderIsRepo")));
    }

    #[tokio::test]
    async fn finds_a_repository_again_inside_a_subgroup() {
        let root = Root::new();
        let site = root.repo("site", Some("git@gitlab.com:grupo/time/site.git"));
        apply(&root, &[mv(&site, &root.join(&["grupo", "time", "site"]))]).await;
        assert!(exists(&root.join(&["grupo", "time", "site", "tracked.txt"])));
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert!(plan.moves.is_empty());
        assert_eq!(plan.already_organized, 1);
    }

    #[tokio::test]
    async fn skips_a_repository_with_linked_worktrees() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        git(Path::new(&site), &["worktree", "add", "-q", "-b", "side", &root.join(&[".worktrees", "side"])]);
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert!(plan.moves.is_empty());
        assert_eq!(plan.skipped[0].reason, "hasWorktrees");
    }

    fn add_submodule(root: &Root, site: &str) -> String {
        let source = root.repo(".external/library", None);
        git(Path::new(site), &["-c", "protocol.file.allow=always", "submodule", "add", "-q", &source, "vendor/library"]);
        source
    }

    #[tokio::test]
    async fn checks_nested_submodules_without_blocking_a_normal_submodule_move() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        add_submodule(&root, &site);
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert_eq!(plan.moves.len(), 1);
        let (result, _) = apply(&root, &plan.moves).await;
        assert!(result.failed.is_empty(), "{:?}", result.failed);
        assert_eq!(git(Path::new(&root.join(&["acme", "site", "vendor", "library"])), &["log", "--format=%s"]), "first");
    }

    #[tokio::test]
    async fn detects_worktrees_registered_by_a_nested_submodule_even_once_deinitialized() {
        for deinit in [false, true] {
            let root = Root::new();
            let site = root.repo("site", Some("https://github.com/acme/site.git"));
            add_submodule(&root, &site);
            let worktree = root.join(&[".worktrees", "library"]);
            git(Path::new(&paths::join(&[&site, "vendor", "library"])), &["worktree", "add", "-q", "-b", "side", &worktree]);
            if deinit {
                git(Path::new(&site), &["submodule", "deinit", "-f", "--", "vendor/library"]);
            }
            let plan = plan_reorganization(&root.path).await.unwrap();
            assert!(plan.moves.is_empty());
            assert!(reasons(&plan).contains(&(site.as_str(), "hasWorktrees")));
            assert_eq!(git(Path::new(&worktree), &["status", "--porcelain"]), "");
        }
    }

    #[tokio::test]
    async fn refuses_a_chosen_folder_that_is_itself_a_repository() {
        let root = Root::new();
        let parent = root.repo("parent", Some("https://github.com/acme/parent.git"));
        root.repo("parent/inner", Some("https://github.com/acme/inner.git"));
        let plan = plan_reorganization(&parent).await.unwrap();
        assert!(plan.root_is_repository);
        assert!(plan.moves.is_empty());
    }

    #[tokio::test]
    async fn reports_each_folder_as_it_starts_moving_and_when_it_is_done() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let gone = root.join(&["gone"]);
        let (result, events) = apply(&root, &[mv(&site, &root.join(&["acme", "site"])), mv(&gone, &root.join(&["acme", "gone"]))]).await;
        assert_eq!(events, [progress(&gone, "failed"), progress(&site, "moving"), progress(&site, "checking"), progress(&site, "moved")]);
        assert_eq!(result.moved.len(), 1);
        assert!(result.suspect.is_empty());
        assert_eq!(result.failed.iter().map(|f| (f.from.as_str(), f.reason)).collect::<Vec<_>>(), [(gone.as_str(), "planChanged")]);
    }

    #[tokio::test]
    async fn reports_a_moved_repository_that_git_no_longer_finds_where_it_went() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        // An absolute core.worktree keeps pointing at the old folder after the rename.
        git(Path::new(&site), &["config", "core.worktree", &site]);
        let to = root.join(&["acme", "site"]);
        let (result, events) = apply(&root, &[mv(&site, &to)]).await;
        assert_eq!(result.moved, [mv(&site, &to)]);
        assert_eq!(result.suspect.iter().map(|s| (s.from.as_str(), s.to.as_str(), s.problem)).collect::<Vec<_>>(), [(site.as_str(), to.as_str(), "notRepository")]);
        assert_eq!(events.last(), Some(&progress(&site, "suspect")));
        assert!(exists(&paths::join(&[&to, "tracked.txt"])));
    }

    #[tokio::test]
    async fn reports_a_moved_repository_whose_status_broke() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        add_submodule(&root, &site);
        git(Path::new(&site), &["commit", "-q", "-m", "library"]);
        // A submodule linked by absolute path breaks once its parent moves.
        // Windows marks the link hidden, and a hidden file can't be overwritten in place.
        let link = paths::join(&[&site, "vendor", "library", ".git"]);
        fs::remove_file(&link).unwrap();
        fs::write(&link, format!("gitdir: {}\n", paths::join(&[&site, ".git", "modules", "vendor", "library"]).replace('\\', "/"))).unwrap();
        let (result, _) = apply(&root, &[mv(&site, &root.join(&["acme", "site"]))]).await;
        assert_eq!(result.moved.len(), 1);
        assert_eq!(result.suspect.iter().map(|s| (s.from.as_str(), s.problem)).collect::<Vec<_>>(), [(site.as_str(), "statusFails")]);
    }

    #[tokio::test]
    async fn rejects_a_destination_that_changed_after_the_preview_while_still_moving_unchanged_repositories() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let api = root.repo("api", Some("https://github.com/acme/api.git"));
        let preview = plan_reorganization(&root.path).await.unwrap();
        git(Path::new(&site), &["remote", "set-url", "origin", "https://github.com/other/site.git"]);

        let (result, _) = apply(&root, &preview.moves).await;

        assert_eq!(result.moved, [mv(&api, &root.join(&["acme", "api"]))]);
        assert_eq!(result.failed.iter().map(|f| (f.from.as_str(), f.to.clone(), f.reason)).collect::<Vec<_>>(), [(site.as_str(), root.join(&["acme", "site"]), "planChanged")]);
        assert!(exists(&paths::join(&[&site, "uncommitted.txt"])));
        assert!(!exists(&root.join(&["other", "site"])));
    }

    #[tokio::test]
    async fn does_not_trust_a_destination_supplied_by_the_ui() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let (result, _) = apply(&root, &[mv(&site, &root.join(&["..", "unapproved"]))]).await;
        assert!(result.moved.is_empty());
        assert_eq!(result.failed[0].reason, "planChanged");
        assert!(exists(&site));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn reports_a_folder_in_use_keeps_going_and_leaves_nothing_half_done() {
        let root = Root::new();
        let busy = root.repo("busy", Some("https://github.com/acme/busy.git"));
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let _holder = Holder::new(&busy);
        let (result, _) = apply(&root, &[mv(&busy, &root.join(&["acme", "busy"])), mv(&site, &root.join(&["acme", "site"]))]).await;
        assert_eq!(result.failed.iter().map(|f| (f.from.as_str(), f.reason)).collect::<Vec<_>>(), [(busy.as_str(), "inUse")]);
        assert_eq!(result.moved.iter().map(|m| m.from.as_str()).collect::<Vec<_>>(), [site.as_str()]);
        assert!(exists(&paths::join(&[&busy, "tracked.txt"])));
        assert!(!exists(&root.join(&["acme", "busy"])));
    }

    // A profile repository (acme/acme) at root/acme holds every acme repository's destination.
    #[cfg(windows)]
    #[tokio::test]
    async fn names_the_repository_in_the_way_when_the_account_folder_could_not_move() {
        let root = Root::new();
        let profile = root.repo("acme", Some("https://github.com/acme/acme.git"));
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let preview = plan_reorganization(&root.path).await.unwrap();
        assert_eq!(preview.moves.iter().map(|m| m.from.as_str()).collect::<Vec<_>>(), [profile.as_str(), site.as_str()]);
        let _holder = Holder::new(&profile);
        let (result, _) = apply(&root, &preview.moves).await;
        let failed: Vec<_> = result.failed.iter().map(|f| (f.from.as_str(), f.reason, f.detail.as_deref())).collect();
        assert_eq!(failed, [(profile.as_str(), "inUse", None), (site.as_str(), "ownerFolderIsRepo", Some(profile.as_str()))]);
        assert!(exists(&paths::join(&[&site, "tracked.txt"])));
    }

    #[tokio::test]
    async fn puts_a_repository_moving_into_itself_back_even_as_the_only_thing_in_its_parent_folder() {
        let root = Root::new();
        let from = root.repo("a/b", Some("https://gitlab.com/a/b/b.git"));
        LOCK.with(|lock| *lock.borrow_mut() = Some((from.clone(), false)));
        let (result, _) = apply(&root, &[mv(&from, &root.join(&["a", "b", "b"]))]).await;
        LOCK.with(|lock| *lock.borrow_mut() = None);
        assert!(result.moved.is_empty());
        assert_eq!(result.failed.iter().map(|f| (f.from.as_str(), f.reason)).collect::<Vec<_>>(), [(from.as_str(), "inUse")]);
        assert!(exists(&paths::join(&[&from, "uncommitted.txt"])));
        let left: Vec<String> = fs::read_dir(&root.path).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, ["a"]);
    }

    #[tokio::test]
    async fn says_where_the_repository_is_when_it_can_not_even_be_put_back() {
        let root = Root::new();
        let from = root.repo("acme", Some("https://github.com/acme/acme.git"));
        LOCK.with(|lock| *lock.borrow_mut() = Some((from.clone(), true)));
        let (result, _) = apply(&root, &[mv(&from, &root.join(&["acme", "acme"]))]).await;
        LOCK.with(|lock| *lock.borrow_mut() = None);
        let failure = &result.failed[0];
        assert_eq!(failure.reason, "stranded");
        let location = failure.detail.clone().unwrap();
        assert!(location.contains(".ogd-move-"));
        assert!(exists(&paths::join(&[&location, "uncommitted.txt"])));
    }

    #[tokio::test]
    async fn hands_the_moves_to_the_recents_and_still_reports_them_when_the_recents_can_not_be_saved() {
        let root = Root::new();
        let site = root.repo("site", Some("https://github.com/acme/site.git"));
        let api = root.repo("api", Some("https://github.com/acme/api.git"));
        let user_data = TempDir::new("organize-recents");
        let (ctx, _) = Ctx::for_test(user_data.0.clone());
        recent_repos::add(&user_data.0, std::slice::from_ref(&site)).unwrap();

        let result = reorganize_repositories(&ctx, &root.path, &[mv(&site, &root.join(&["acme", "site"]))]).await.unwrap();
        assert_eq!(result.applied.moved, [mv(&site, &root.join(&["acme", "site"]))]);
        assert_eq!(result.recent.repos.iter().map(|r| r.path.clone()).collect::<Vec<_>>(), [root.join(&["acme", "site"])]);
        assert!(result.recent_error.is_none());

        // A folder where the recents file goes: it can be neither read nor replaced.
        fs::remove_file(user_data.0.join("recent-repos.json")).unwrap();
        fs::create_dir(user_data.0.join("recent-repos.json")).unwrap();
        let result = reorganize_repositories(&ctx, &root.path, &[mv(&api, &root.join(&["acme", "api"]))]).await.unwrap();
        assert_eq!(result.applied.moved, [mv(&api, &root.join(&["acme", "api"]))]);
        assert!(result.recent_error.is_some());
        assert!(result.recent.repos.is_empty());
    }

    #[tokio::test]
    async fn leaves_a_repository_whose_objects_another_one_reads() {
        let root = Root::new();
        let lender = root.repo("lender", Some("https://github.com/acme/lender.git"));
        let borrower = root.join(&["borrower"]);
        git(Path::new(&root.path), &["clone", "-q", "--shared", &lender, &borrower]);
        git(Path::new(&borrower), &["remote", "set-url", "origin", "https://github.com/acme/borrower.git"]);
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert_eq!(reasons(&plan), [(lender.as_str(), "sharedObjects")]);
        let (applied, _) = apply(&root, &plan.moves).await;
        assert_eq!((applied.moved.len(), applied.suspect.len()), (1, 0));
        git(Path::new(&applied.moved[0].to), &["log", "-1"]);
    }

    #[tokio::test]
    async fn finds_borrowed_objects_through_a_link_and_past_a_broken_repository() {
        let root = Root::new();
        let (real, link) = (root.join(&["real"]), root.join(&["link"]));
        fs::create_dir(&real).unwrap();
        crate::testing::link_dir(Path::new(&real), Path::new(&link));
        root.repo("real/lender", Some("https://github.com/acme/lender.git"));
        git(Path::new(&link), &["clone", "-q", "--shared", "lender", "borrower"]);
        let broken = root.repo("real/broken", None);
        fs::write(paths::join(&[&broken, ".git", "objects", "info", "alternates"]), b"/caf\xe9/objects\n").unwrap();
        let plan = plan_reorganization(&link).await.unwrap();
        assert!(reasons(&plan).contains(&(paths::join(&[&link, "lender"]).as_str(), "sharedObjects")), "{:?}", reasons(&plan));
    }

    #[tokio::test]
    async fn never_moves_into_a_worktree_that_has_the_name_of_the_account() {
        let root = Root::new();
        let main = root.repo("main", None);
        git(Path::new(&main), &["worktree", "add", "-q", "-b", "side", &root.join(&["acme"])]);
        root.repo("site", Some("https://github.com/acme/site.git"));
        let plan = plan_reorganization(&root.path).await.unwrap();
        assert!(plan.moves.is_empty());
        assert!(reasons(&plan).iter().any(|(_, reason)| *reason == "ownerFolderIsRepo"));
    }
}
