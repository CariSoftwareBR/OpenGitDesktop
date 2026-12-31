//! Merge and revert, operations stopped midway, conflicts, stashes, the
//! repository's own files (read, written, listed, ignored), and folders:
//! repository scans, the base folder for clones, the file manager.
//!
//! Every file read or written by a repo-relative path goes through the real
//! path check here (`resolve_real_within_repo`): links, junctions and Windows
//! short names are resolved before the path is judged, so none of them leads
//! outside the repository or into its `.git`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf, MAIN_SEPARATOR};
use std::sync::LazyLock;
use std::time::Duration;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use tauri_plugin_opener::OpenerExt;

use super::{literal_path, assert_not_option, check, exec, exec_on_paths, lock, read, read_with, run, GitOptions, GitResult, FS};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult, Msg};
use crate::fsops::{self, NodeError};
use crate::ipc::{blocking, json, Args};
use crate::js;
use crate::paths::{self, dirname, is_same_or_inside, resolve, resolve_within_repo, text};
use crate::{bail, msg};

// --- Node's paths and fs errors -------------------------------------------
//
// The TS backend ran over Node's `path` and the fsops commands; the strings it
// returned (resolveRepoPath, scan results) and the errors it branched on are
// kept as they were.

/// An fsops error's Node code (what the TS branched on) and its message.
fn node_parts(err: &NodeError) -> (String, String) {
    (err.code().to_string(), err.message().to_string())
}

fn fs_error(err: NodeError) -> AppError {
    AppError::raw(node_parts(&err).1)
}

fn io_error(err: &io::Error, syscall: &str, path: &str) -> AppError {
    fs_error(NodeError::from_io(err, syscall, path))
}

/// A missing file, as `err.code === 'ENOENT'` told it: fs errors read
/// "<code>: ...", as Node's do.
fn is_enoent(err: &AppError) -> bool {
    matches!(err, AppError::Raw(text) if text.starts_with("ENOENT:"))
}

/// readFile(path, 'utf-8'): a leading BOM is kept, bad bytes become U+FFFD.
/// The file as UTF-8 text; with `max_bytes`, only its first bytes (a
/// character cut at the end comes out as U+FFFD).
fn read_text(path: &str, max_bytes: Option<u64>) -> AppResult<String> {
    use std::io::Read;
    // Windows calls opening a folder "access denied"; a submodule in conflict is one.
    if Path::new(path).is_dir() {
        return Err(AppError::raw("EISDIR: illegal operation on a directory, read"));
    }
    let file = fs::File::open(path).map_err(|err| io_error(&err, "open", path))?;
    let mut bytes = Vec::new();
    file.take(max_bytes.unwrap_or(u64::MAX)).read_to_end(&mut bytes).map_err(|err| io_error(&err, "read", path))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Whether anything is at `path`, following links, as existsSync did.
pub fn path_exists(path: &str) -> bool {
    fsops::fs_access(path.to_string(), false).is_ok()
}

// --- Merge, revert, operations in progress ----------------------------------

/// Like merge/pull, a conflict is a normal outcome: the result is returned,
/// not thrown, and the UI reads the conflicted files from status.
pub async fn revert_commit(hash: &str, cwd: &Path) -> AppResult<GitResult> {
    assert_not_option(hash, msg!("git.labels.commitRef"))?;
    let parents = super::history::get_commit_details(cwd, hash).await?.map(|details| details.parents);
    let mut args = vec!["revert", "--no-edit"];
    if parents.is_some_and(|parents| parents.len() > 1) {
        args.extend(["-m", "1"]);
    }
    args.push(hash);
    run(&args, cwd, GitOptions::default()).await
}

pub async fn merge_branch(branch_name: &str, cwd: &Path) -> AppResult<GitResult> {
    assert_not_option(branch_name, msg!("git.optionLabel.branchName"))?;
    let revision = super::branch_revision(cwd, branch_name).await?;
    // Merging by the full name, git would write that name in the message.
    let message = format!("Merge branch '{branch_name}'");
    let mut args = vec!["merge", "--no-edit"];
    if revision != branch_name {
        args.extend(["-m", &message]);
    }
    args.push(&revision);
    let _turn = lock(cwd).await;
    assert_keeps_ignored_files(cwd, &format!("HEAD...{revision}")).await?;
    exec(&args, cwd, GitOptions::default()).await
}

/// The first of `paths` that git ignores and is on disk: a file git overwrites
/// without a word when a version of it comes in.
pub async fn first_ignored_file(cwd: &Path, paths: &[String]) -> AppResult<Option<String>> {
    let on_disk: Vec<&str> =
        paths.iter().map(String::as_str).filter(|path| fs::symlink_metadata(cwd.join(path)).is_ok_and(|meta| !meta.is_dir())).collect();
    if on_disk.is_empty() {
        return Ok(None);
    }
    // Tracked files are not listed, whatever .gitignore says.
    let ignored = read_with(&["check-ignore", "--stdin", "-z"], cwd, GitOptions::stdin(on_disk.join("\0"))).await?;
    Ok(ignored.stdout.split('\0').next().filter(|path| !path.is_empty()).map(str::to_string))
}

/// Refuses to bring in `range` ("HEAD..x", "HEAD...x") when one of its files is
/// here ignored ("ignore and stop tracking" leaves one, a .env usually): git
/// would replace what it holds, which no commit and no stash has.
pub async fn assert_keeps_ignored_files(cwd: &Path, range: &str) -> AppResult<()> {
    let incoming = read(&["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", range, "--"], cwd).await?;
    // No answer (no commits yet, unrelated histories): git says it better.
    let incoming: Vec<String> = if incoming.ok() { incoming.stdout.split('\0').map(str::to_string).filter(|path| !path.is_empty()).collect() } else { Vec::new() };
    if let Some(path) = first_ignored_file(cwd, &incoming).await? {
        bail!(msg!("git.ignoredWouldOverwrite", path));
    }
    Ok(())
}

/// The merge, rebase, cherry-pick or revert that stopped midway (on
/// conflicts, usually), or None. A rebase is told by its folder only: git
/// leaves REBASE_HEAD behind after the rebase is over.
pub async fn get_operation_in_progress(cwd: &Path) -> AppResult<Option<&'static str>> {
    // At most one git call, then plain file checks: the status poll runs this
    // every few seconds. The per-worktree git dir is where these files live.
    // A worktree's `.git` is a file: only then is git asked where it is.
    let mut git_dir = cwd.join(".git");
    if !git_dir.is_dir() {
        let asked = read(&["rev-parse", "--absolute-git-dir"], cwd).await?;
        if !asked.ok() {
            return Ok(None);
        }
        git_dir = PathBuf::from(js::trim(&asked.stdout));
    }
    Ok(blocking(move || {
        let exists = |parts: &[&str]| path_exists(&text(&parts.iter().fold(git_dir.clone(), |path, part| path.join(part))));
        if exists(&["rebase-merge"]) {
            return Some("rebase");
        }
        // rebase-apply is also `git am`'s folder; this app neither starts nor continues one.
        if exists(&["rebase-apply"]) && !exists(&["rebase-apply", "applying"]) {
            return Some("rebase");
        }
        [("MERGE_HEAD", "merge"), ("CHERRY_PICK_HEAD", "cherry-pick"), ("REVERT_HEAD", "revert")]
            .into_iter()
            .find(|(file, _)| exists(&[file]))
            .map(|(_, operation)| operation)
    })
    .await)
}

/// Refuses what would lose or tangle an operation stopped midway: moving HEAD
/// drops a merge's second parent, and a rebase goes on from wherever HEAD is.
pub async fn assert_no_operation(cwd: &Path) -> AppResult<()> {
    if get_operation_in_progress(cwd).await?.is_some() {
        bail!(msg!("git.operationBlocksThis"));
    }
    Ok(())
}

/// The same before amending or undoing the last commit, which midway is not the
/// user's last one but the commit the operation stopped on. A rebase that
/// stopped for that very edit (`edit` in its plan) allows it.
pub async fn assert_may_rewrite_last_commit(cwd: &Path) -> AppResult<()> {
    let edit = read(&["rev-parse", "--git-path", "rebase-merge/amend"], cwd).await?;
    if edit.ok() && path_exists(&text(&cwd.join(js::trim(&edit.stdout)))) {
        return Ok(());
    }
    assert_no_operation(cwd).await
}

/// Aborts the operation in progress, back to where it started (`git <operation> --abort`).
pub async fn abort_operation(cwd: &Path) -> AppResult<()> {
    let Some(operation) = get_operation_in_progress(cwd).await? else {
        bail!(msg!("git.noOperationInProgress"));
    };
    let args = [operation, "--abort"];
    check(run(&args, cwd, GitOptions::default()).await?, &args)?;
    Ok(())
}

/// Continues a rebase, cherry-pick or revert once its conflicts are resolved,
/// keeping each commit's own message (GIT_EDITOR=true skips the editor). A
/// merge is not continued here: it ends with a commit. The result comes back
/// as is: a rebase can stop again on the next commit's conflicts.
///
/// `skip` drops the commit it stopped on instead, for when the resolution left
/// it empty. Only then: with anything staged or changed against HEAD, a skip
/// would throw that work away, so it is refused.
pub async fn continue_operation(cwd: &Path, skip: bool) -> AppResult<GitResult> {
    // One turn: something staged after the check below would be lost to the skip.
    let _turn = lock(cwd).await;
    let operation = match get_operation_in_progress(cwd).await? {
        None | Some("merge") => bail!(msg!("git.nothingToContinue")),
        Some(operation) => operation,
    };
    if skip {
        let (staged, unstaged) = tokio::join!(read(&["diff", "--cached", "--quiet"], cwd), read(&["diff", "--quiet"], cwd));
        if !staged?.ok() || !unstaged?.ok() {
            bail!(msg!("git.skipNotEmpty"));
        }
    }
    let env = [("GIT_EDITOR".to_string(), "true".to_string())].into();
    let own_comments = !skip && keep_hash_lines(cwd).await?;
    let mut args = if own_comments { vec!["-c", COMMENT_CHAR_SETTING] } else { Vec::new() };
    args.extend([operation, if skip { "--skip" } else { "--continue" }]);
    exec(&args, cwd, GitOptions::env(env)).await
}

/// A character no message has, for git to take as the start of a comment.
const COMMENT_CHAR_SETTING: &str = "core.commentChar=\u{1}";

/// Continuing, git drops the message's lines that start with "#": "#123 fix
/// login" is gone, and a message with nothing else is refused every time. True
/// when the stopped commit has such lines, and git must then be given another
/// comment character; the list of conflicts it added at the end goes away here,
/// since it would no longer read as a comment.
async fn keep_hash_lines(cwd: &Path) -> AppResult<bool> {
    static CONFLICTS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n*(?:^|\n)[#\x01] Conflicts:\n(?:[#\x01]\t[^\n]*\n?)*\n*$").unwrap());
    let path = |name: &'static str| async move {
        let found = read(&["rev-parse", "--git-path", name], cwd).await?;
        Ok::<_, AppError>(cwd.join(js::trim(&found.stdout)))
    };
    // Someone's own comment character already keeps the "#"; a squash's message has git's comments in between.
    let own = read(&["config", "--get-regexp", r"^core\.comment(char|string)$"], cwd).await?;
    if own.ok() || path_exists(&text(&path("rebase-merge/message-squash").await?)) {
        return Ok(false);
    }
    let mut keep = false;
    for file in [path("MERGE_MSG").await?, path("rebase-merge/message").await?] {
        // Not UTF-8: left as it is.
        let Ok(message) = fs::read_to_string(&file) else { continue };
        let own_text = CONFLICTS.replace(&message, "\n");
        if own_text.lines().any(|line| line.starts_with('#')) || message.contains('\u{1}') {
            keep = true;
            fs::write(&file, own_text.as_bytes())?;
        }
    }
    Ok(keep)
}

// --- Conflicts --------------------------------------------------------------

/// Whether each side of a conflict still has the file; false means that side deleted it.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ConflictSides {
    pub ours: bool,
    pub theirs: bool,
}

/// Which sides of a conflicted path still have the file: index stage 2 (ours,
/// HEAD) and 3 (theirs, what is coming in). A missing side deleted it.
pub async fn get_conflict_sides(cwd: &Path, relative_path: &str) -> AppResult<ConflictSides> {
    let stages = conflict_stages(cwd, relative_path).await?;
    Ok(ConflictSides { ours: stages.contains_key("2"), theirs: stages.contains_key("3") })
}

/// Mode and object of each version of a conflicted path in the index, by stage.
async fn conflict_stages(cwd: &Path, relative_path: &str) -> AppResult<HashMap<String, (String, String)>> {
    let listed = read(&["ls-files".to_string(), "-u".into(), "-z".into(), "--".into(), literal_path(relative_path)], cwd).await?;
    let listed = check(listed, &["ls-files", "-u"])?;
    // Each record: "<mode> <object> <stage><TAB><path>".
    let stages: HashMap<String, (String, String)> = listed
        .stdout
        .split('\0')
        .filter_map(|record| {
            let mut fields = record.split('\t').next()?.split(' ').map(str::to_string);
            let (mode, object, stage) = (fields.next()?, fields.next()?, fields.next()?);
            Some((stage, (mode, object)))
        })
        .collect();
    if stages.is_empty() {
        bail!(msg!("git.notConflicted", relative_path));
    }
    Ok(stages)
}

const SUBMODULE_MODE: &str = "160000";

/// Ends a conflict by keeping one side's whole file: for what has no text
/// blocks to pick from (binary files, one side deleted the file). When that
/// side deleted it, keeping it means accepting the deletion.
pub async fn resolve_conflict_with_side(cwd: &Path, relative_path: &str, side: &Value) -> AppResult<()> {
    // Anything else would land in the `git rm` branch below.
    let side = match side.as_str() {
        Some(side @ ("ours" | "theirs")) => side,
        _ => bail!(msg!("git.invalidValue", js::string(side))),
    };
    assert_worktree_paths_within_repo(&text(cwd), &[relative_path.to_string()])?;
    let _turn = lock(cwd).await;
    let stages = conflict_stages(cwd, relative_path).await?;
    let literal = literal_path(relative_path);
    let kept = stages.get(if side == "ours" { "2" } else { "3" });
    if let Some((mode, commit)) = kept.filter(|(mode, _)| mode == SUBMODULE_MODE) {
        // `git add` records whatever commit the submodule's folder is on.
        let entry = format!("{mode},{commit},{relative_path}");
        check(exec(&["update-index", "--cacheinfo", &entry], cwd, GitOptions::default()).await?, &["update-index"])?;
    } else if kept.is_some() {
        let flag = format!("--{side}");
        check(exec(&["checkout", &flag, "--", &literal], cwd, GitOptions::default()).await?, &["checkout", &flag])?;
        check(exec(&["add", "--", &literal], cwd, GitOptions::default()).await?, &["add"])?;
    } else {
        check(exec(&["rm", "-q", "--", &literal], cwd, GitOptions::default()).await?, &["rm"])?;
    }
    Ok(())
}

/// A conflicted file merged again in diff3 style, so each block also carries
/// the merge-base lines: what the code looked like before either side changed
/// it. Built from the index stages (1 base, 2 ours, 3 theirs) in a temp folder;
/// the working copy, which the user may be editing, is never touched. None when
/// a stage is missing (add/add, modify/delete) or the merge itself fails.
pub async fn get_conflict_diff3(cwd: &Path, relative_path: &str) -> AppResult<Option<String>> {
    let specs = [1, 2, 3].map(|stage| ["show".to_string(), format!(":{stage}:{relative_path}")]);
    let (base, ours, theirs) = tokio::join!(read(&specs[0], cwd), read(&specs[1], cwd), read(&specs[2], cwd));
    let stages = [base?, ours?, theirs?];
    if stages.iter().any(|stage| !stage.ok()) {
        return Ok(None);
    }

    let prefix = text(&std::env::temp_dir().join("opengitdesktop-merge-"));
    let dir = blocking(move || fsops::fs_mkdtemp(prefix)).await.map_err(fs_error)?;
    let merged = merge_stages(cwd, &dir, stages).await;
    let cleanup = dir.clone();
    blocking(move || fsops::fs_rm(cleanup, true, true)).await.map_err(fs_error)?;
    merged
}

async fn merge_stages(cwd: &Path, dir: &str, stages: [GitResult; 3]) -> AppResult<Option<String>> {
    let [base, ours, theirs] = ["base", "ours", "theirs"].map(|name| paths::join(&[dir, name]));
    let files = [(base.clone(), stages[0].stdout.clone()), (ours.clone(), stages[1].stdout.clone()), (theirs.clone(), stages[2].stdout.clone())];
    blocking(move || {
        files.iter().try_for_each(|(path, content)| fs::write(path, content).map_err(|err| io_error(&err, "open", path)))
    })
    .await?;
    // zdiff3 moves the lines both sides share out of the conflict, as the
    // default style git merge wrote into the working file does; plain diff3
    // keeps them in, and the blocks would no longer match (attachBaseLines).
    // zdiff3 needs git 2.35+; older ones fall back to diff3.
    let (ours, base, theirs) = (ours.as_str(), base.as_str(), theirs.as_str());
    let merge_file = |style: &'static str| async move {
        read(&["merge-file", "-p", style, "-L", "ours", "-L", "base", "-L", "theirs", ours, base, theirs], cwd).await
    };
    // The exit code is the number of conflicts (capped at 127); above that,
    // git failed (bad option 129, error 255).
    let failed = |result: &GitResult| result.exit_code.is_none_or(|code| code > 127);
    let mut merged = merge_file("--zdiff3").await?;
    if failed(&merged) {
        merged = merge_file("--diff3").await?;
    }
    Ok(if failed(&merged) { None } else { Some(merged.stdout) })
}

// --- Stashes ------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct StashEntry {
    /// stash@{n}: shifts when an older or newer stash is popped or dropped.
    #[serde(rename = "ref")]
    pub reference: String,
    /// The stash commit: what identifies this stash across those shifts.
    pub hash: String,
    pub message: String,
}

pub async fn list_stashes(cwd: &Path) -> AppResult<Vec<StashEntry>> {
    let result = read(&["stash".to_string(), "list".into(), format!("--pretty=format:%gd{FS}%H{FS}%s")], cwd).await?;
    let result = check(result, &["stash", "list"])?;
    Ok(result
        .stdout
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            let mut fields = line.split(FS).map(str::to_string);
            let mut field = || fields.next().unwrap_or_default();
            StashEntry { reference: field(), hash: field(), message: field() }
        })
        .collect())
}

pub async fn push_stash(cwd: &Path, message: &str) -> AppResult<()> {
    // -u takes the untracked files too, deleting them from where git found them.
    super::repo::assert_changes_within_repo(cwd).await?;
    let message = js::trim(message);
    let args = if message.is_empty() { vec!["stash", "push", "-u"] } else { vec!["stash", "push", "-u", "-m", message] };
    let _turn = lock(cwd).await;
    // A stash ends a merge, cherry-pick or revert, and popping it does not bring that back.
    if get_operation_in_progress(cwd).await? != Some("rebase") {
        assert_no_operation(cwd).await?;
    }
    let newest = ["rev-parse", "--verify", "--quiet", "refs/stash"];
    let before = read(&newest, cwd).await?.stdout;
    check(exec(&args, cwd, GitOptions::default()).await?, &args)?;
    // Git also succeeds when it saved nothing (changes only inside a submodule).
    if read(&newest, cwd).await?.stdout == before {
        bail!(msg!("git.nothingStashed"));
    }
    Ok(())
}

/// Full patch of a stash, so its content can be reviewed before applying.
/// --include-untracked (git >= 2.32) adds the new files `stash push -u` saved;
/// older git rejects the flag and gets the tracked part only.
pub async fn get_stash_patch(cwd: &Path, reference: &str) -> AppResult<String> {
    assert_not_option(reference, msg!("git.labels.stashRef"))?;
    // core.quotePath=false keeps non-ASCII names unquoted, so splitPatchByFile reads their headers.
    let with_untracked = read(&["-c", "core.quotePath=false", "stash", "show", "-p", "--include-untracked", reference], cwd).await?;
    if with_untracked.ok() {
        return Ok(with_untracked.stdout);
    }
    if !Regex::new(r"(?i)unknown option|include-untracked").unwrap().is_match(&with_untracked.stderr) {
        check(with_untracked, &["stash", "show"])?;
    }
    let plain = read(&["-c", "core.quotePath=false", "stash", "show", "-p", reference], cwd).await?;
    Ok(check(plain, &["stash", "show"])?.stdout)
}

/// stash@{n} shifts when a stash is created or removed (here, in a terminal,
/// by another tool): with the stash commit the user picked, the action only
/// runs if the ref still names it.
async fn assert_stash_at(cwd: &Path, reference: &str, expected_hash: Option<&str>) -> AppResult<()> {
    assert_not_option(reference, msg!("git.labels.stashRef"))?;
    let Some(expected) = expected_hash.filter(|hash| !hash.is_empty()) else {
        return Ok(());
    };
    let current = read(&["rev-parse", "--verify", "--quiet", reference], cwd).await?;
    if !current.ok() || js::trim(&current.stdout) != expected {
        bail!(msg!("git.stashMoved", reference));
    }
    Ok(())
}

/// `git stash apply|pop|drop <ref>`, once the ref still names the stash
/// picked. The check and the action hold the repository's queue together, so
/// no stash push in between can move the ref to another stash.
pub async fn stash_action(cwd: &Path, action: &str, reference: &str, expected_hash: Option<&str>) -> AppResult<()> {
    let _turn = lock(cwd).await;
    assert_stash_at(cwd, reference, expected_hash).await?;
    check(exec(&["stash", action, reference], cwd, GitOptions::default()).await?, &["stash", action])?;
    Ok(())
}


// --- Paths inside the repository -----------------------------------------------

/// What follows `root` in `target`, a path inside it (`target.slice(root.length)`).
fn inside_part<'a>(root: &str, target: &'a str) -> &'a str {
    let skip = root.chars().count();
    target.char_indices().nth(skip).map_or("", |(at, _)| &target[at..])
}

/// path.relative(realRoot, target) with `/`, for a target inside the root.
fn to_repo_relative(real_root: &str, target: &str) -> String {
    inside_part(real_root, target).split(MAIN_SEPARATOR).filter(|part| !part.is_empty()).collect::<Vec<_>>().join("/")
}

fn realpath(path: &str) -> AppResult<String> {
    fsops::fs_realpath(path.to_string()).map_err(fs_error)
}

/// The real target and the real repository root.
///
/// resolve_within_repo is purely lexical, so a symlink committed to a cloned
/// repo ("notes.txt -> ~/.ssh/id_rsa") or a Windows alias of .git (the 8.3
/// short name "GIT~1", or ".git." — Win32 drops trailing dots) walks right
/// past it. realpath resolves all of those to the real on-disk location, which
/// is what gets checked here. For a path that does not exist yet, the nearest
/// existing ancestor is what gets resolved.
fn resolve_real(cwd: &str, relative_path: &str) -> AppResult<(String, String)> {
    let lexical = resolve_within_repo(cwd, relative_path)?;
    let real_root = realpath(&resolve(cwd, ""))?;

    let mut existing = PathBuf::from(lexical);
    let mut suffix: Option<PathBuf> = None;
    loop {
        match fsops::fs_realpath(text(&existing)) {
            Ok(real) => {
                let target = match &suffix {
                    Some(suffix) => text(&Path::new(&real).join(suffix)),
                    None => real,
                };
                if !is_same_or_inside(&real_root, &target) {
                    bail!(msg!("paths.outsideRepo", relative_path));
                }
                return Ok((target, real_root));
            }
            Err(err) => {
                let (code, message) = node_parts(&err);
                if code != "ENOENT" {
                    bail!(AppError::raw(message));
                }
                // There but unresolvable: a link to a missing target, which a
                // write would create wherever the link points.
                if fsops::fs_stat(text(&existing), false).is_ok() {
                    bail!(msg!("paths.outsideRepo", relative_path));
                }
                let Some(parent) = existing.parent().map(Path::to_path_buf) else {
                    bail!(AppError::raw(message));
                };
                let name = PathBuf::from(existing.file_name().unwrap_or_default());
                suffix = Some(match suffix {
                    Some(suffix) => name.join(suffix),
                    None => name,
                });
                existing = parent;
            }
        }
    }
}

pub fn resolve_real_within_repo(cwd: &str, relative_path: &str) -> AppResult<String> {
    Ok(resolve_real(cwd, relative_path)?.0)
}

/// Paths git is about to read or write in the working tree (stage, restore,
/// blame, delete). Git walks a junction or a linked folder like any other
/// folder, so one in the repository would let it reach files outside: each
/// path's folder must really be inside the repository, and a link at the end
/// must point inside too. Folders are resolved once each.
pub fn assert_worktree_paths_within_repo(cwd: &str, relative_paths: &[String]) -> AppResult<()> {
    let mut inside: HashSet<&str> = HashSet::new();
    for relative_path in relative_paths {
        let trimmed = relative_path.trim_end_matches(['/', '\\']);
        let folder = trimmed.rsplit_once(['/', '\\']).map_or("", |(folder, _)| folder);
        if inside.insert(folder) {
            resolve_real(cwd, folder)?;
        }
        let lexical = resolve_within_repo(cwd, trimmed)?;
        if fs::symlink_metadata(&lexical).is_ok_and(|meta| meta.file_type().is_symlink()) {
            resolve_real(cwd, trimmed)?;
        }
    }
    Ok(())
}

/// The repo-relative name of the file `relative_path` really reads (links and Windows short names resolved).
pub fn real_repo_relative_path(cwd: &str, relative_path: &str) -> AppResult<String> {
    let (target, real_root) = resolve_real(cwd, relative_path)?;
    Ok(to_repo_relative(&real_root, &target))
}

/// The .gitignore rule alone leaves a hole: git never ignores its own
/// directory, so check-ignore reports .git/config as readable, and that file
/// routinely holds an embedded token ("https://user:ghp_xxx@github.com/..."),
/// which is the exact thing the ignore rule exists to keep away from the model.
/// The repo's internals are not source code the agent has any reason to read.
///
/// Takes the already-resolved absolute path, so "src/../.git/config" cannot
/// slip past a string match. Every segment is checked rather than just the
/// first: a nested clone or a vendored dependency carries its own .git with
/// its own credentials.
fn is_inside_git_dir(root: &str, absolute_target: &str) -> bool {
    inside_part(root, absolute_target).split(['\\', '/']).any(|segment| segment.to_lowercase() == ".git")
}

/// resolve_real, refusing the repo's own internals too (see is_inside_git_dir):
/// .git/config can hold a token, and a write to .git/config or .git/hooks runs
/// code on the next git command.
fn resolve_real_outside_git_dir(cwd: &str, relative_path: &str, refusal: fn(&str) -> Msg) -> AppResult<(String, String)> {
    let (target, real_root) = resolve_real(cwd, relative_path)?;
    if is_inside_git_dir(&real_root, &target) {
        bail!(refusal(relative_path));
    }
    Ok((target, real_root))
}

fn inside_git_dir_refusal(path: &str) -> Msg {
    msg!("paths.insideGitDir", path)
}

/// `max_bytes`: for a preview, the head of the file instead of all of it.
pub fn read_repo_file(cwd: &str, relative_path: &str, max_bytes: Option<u64>) -> AppResult<String> {
    // Same real-path check as write_repo_file. A lexical join follows a symlink
    // (`notes.txt` → `~/.ssh/id_rsa`) out of the repo, and this reader feeds
    // the diff, conflict resolution and the fix proposal that goes to the model.
    let (target, _) = resolve_real_outside_git_dir(cwd, relative_path, inside_git_dir_refusal)?;
    read_text(&target, max_bytes)
}

pub fn write_repo_file(cwd: &str, relative_path: &str, content: &str) -> AppResult<()> {
    // Real path, so a symlinked file or folder in the repo cannot redirect the
    // write (a conflict resolution or an AI-proposed fix) outside of it.
    let (target, _) = resolve_real_outside_git_dir(cwd, relative_path, inside_git_dir_refusal)?;
    // The content came from read_repo_file, which turns what is not UTF-8 into
    // U+FFFD: writing it back would destroy every accent of a Latin-1 file.
    if fs::read(&target).is_ok_and(|current| std::str::from_utf8(&current).is_err()) {
        bail!(msg!("git.fileNotUtf8", relative_path));
    }
    fsops::fs_mkdir(dirname(&target), true, None).map_err(fs_error)?;
    fs::write(&target, content).map_err(|err| io_error(&err, "open", &target))
}

pub fn resolve_repo_path(cwd: &str, relative_path: &str) -> AppResult<String> {
    resolve_within_repo(cwd, relative_path)
}

// --- Files the AI agent is allowed to see -------------------------------------
//
// One rule, enforced in the backend so no UI caller can forget it: tracked
// files plus new files that are not gitignored. Whatever the user deliberately
// kept out of git (.env, keys, credentials) is exactly what must not be
// shipped to a cloud model, and node_modules would only burn tokens.

/// `--cached` are the tracked files; `--others --exclude-standard` adds new
/// ones that .gitignore does not cover. Together they *are* the policy, so the
/// listing can never show a file that read_file_for_agent would refuse.
/// `literal`: the pattern is a path, not a glob ("file[1].txt" is that file
/// alone, not file1.txt too): for a list that gets acted on, like untracking.
pub async fn list_repo_files(cwd: &Path, pattern: Option<&str>, literal: bool) -> AppResult<Vec<String>> {
    // -z: names come raw, not quoted ("caf\303\251.txt") and not trimmed.
    let mut args = vec!["ls-files".to_string(), "-z".into(), "--cached".into(), "--others".into(), "--exclude-standard".into()];
    // After `--` so a pattern starting with "-" cannot be read as an option.
    if let Some(pattern) = pattern.map(js::trim).filter(|pattern| !pattern.is_empty()) {
        args.extend(["--".to_string(), if literal { literal_path(pattern) } else { pattern.to_string() }]);
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = check(read(&args, cwd).await?, &args)?;
    let mut names: Vec<String> = result.stdout.split('\0').filter(|name| !name.is_empty()).map(str::to_string).collect();
    // A file in conflict comes once per version.
    names.dedup();
    Ok(names)
}

/// check-ignore consults the index by default, so a tracked file that happens
/// to match a .gitignore pattern is correctly reported as NOT ignored.
pub async fn is_path_ignored(cwd: &Path, relative_path: &str) -> AppResult<bool> {
    let result = read(&["check-ignore", "-q", "--", relative_path], cwd).await?;
    // 1 is "not ignored"; anything else is no answer (a path inside a
    // submodule), and must not read as leave to show the file.
    if result.exit_code == Some(1) {
        return Ok(false);
    }
    check(result, &["check-ignore"])?;
    Ok(true)
}

/// A NUL byte in the head of the file is the usual "this is not text" signal.
fn looks_binary(content: &str) -> bool {
    content.encode_utf16().take(8000).any(|unit| unit == 0)
}

// The model reads by line range and sees a few thousand characters at a time;
// past this, the whole file would only sit in memory.
pub const AGENT_READ_MAX_MB: u64 = 10;

pub async fn read_file_for_agent(cwd: &str, relative_path: &str) -> AppResult<String> {
    // Refuses anything outside the repo, and hands back the real (symlinks and
    // Windows aliases resolved) absolute path, which is what makes the .git
    // check safe to do by segment.
    let (owned_cwd, owned_path) = (cwd.to_string(), relative_path.to_string());
    let (target, real_root) =
        blocking(move || resolve_real_outside_git_dir(&owned_cwd, &owned_path, |path| msg!("git.agentReadGitDir", path))).await?;
    // Both names: a symlink or a Windows short name ("SECRET~1.LOC") is not
    // what .gitignore lists, but the file it reads is.
    let repo = Path::new(cwd);
    if is_path_ignored(repo, relative_path).await? || is_path_ignored(repo, &to_repo_relative(&real_root, &target)).await? {
        bail!(msg!("git.agentReadIgnored", relative_path));
    }
    let relative_path = relative_path.to_string();
    blocking(move || {
        let size = fs::metadata(&target).map_err(|err| io_error(&err, "stat", &target))?.len();
        if size > AGENT_READ_MAX_MB * 1024 * 1024 {
            bail!(msg!("git.agentReadTooLarge", relative_path, AGENT_READ_MAX_MB));
        }
        let content = read_text(&target, None)?;
        if looks_binary(&content) {
            bail!(msg!("git.agentReadBinary", relative_path));
        }
        Ok(content)
    })
    .await
}

/// read_file on a .env, a private key…: refused outright, like an ignored file.
pub fn assert_agent_may_read(user_data: &Path, path: &str, is_sensitive: bool) -> AppResult<()> {
    if is_sensitive && crate::settings::get_settings(user_data).get("sensitiveCheck").and_then(Value::as_bool).unwrap_or(false) {
        bail!(msg!("git.agentReadSensitive", path));
    }
    Ok(())
}

// --- History of one file --------------------------------------------------------

// "Published" means some remote-tracking ref already has the commit, not "is
// behind the upstream": a branch pushed without -u has no upstream, yet its
// commits are on the remote (push updates refs/remotes/<remote>/<branch>).
const UNPUBLISHED_RANGE: [&str; 3] = ["HEAD", "--not", "--remotes"];

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LocalCommit {
    pub hash: String,
    pub short_hash: String,
    pub summary: String,
}

/// Where a file sits relative to the upstream, so the AI chat can be handed the
/// facts instead of guessing them (e.g. "the rejected big file is only local").
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FileHistoryLocation {
    pub path: String,
    pub upstream: Option<String>,
    /// Unpublished commits that add or change the file (deletions excluded),
    /// including ones on merged branches, newest first.
    #[cfg_attr(test, ts(inline))]
    pub local_commits: Vec<LocalCommit>,
    /// How many `reset --soft HEAD~1` it takes to get past the oldest of them.
    pub undo_count: usize,
    /// Some commit already on the upstream touches the path (maybe an older version).
    pub on_remote: bool,
    pub exists_on_disk: bool,
    pub in_index: bool,
}

pub async fn locate_file_in_history(cwd: &str, relative_path: &str) -> AppResult<FileHistoryLocation> {
    let path = normalize_git_ignore_pattern(relative_path);
    let absolute = resolve_within_repo(cwd, &path)?;
    let repo = Path::new(cwd);
    let literal = literal_path(&path);

    let upstream_result = read(&["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], repo).await?;
    let upstream = Some(js::trim(&upstream_result.stdout)).filter(|name| upstream_result.ok() && !name.is_empty()).map(str::to_string);

    // --full-history without --first-parent: push sends every unpublished
    // commit, including a merged branch's commit that added the file and a
    // later one that removed it before the merge. --diff-filter=d skips
    // deletions, so the fix commit that only drops the file is never mistaken
    // for the offending one. Diff merges against their first parent too:
    // conflict resolutions can add content absent from both parents. This does
    // not limit history traversal. --no-patch drops the patch output
    // --diff-merges turns on; only metadata is needed.
    let mut log_args = vec!["log", "--full-history", "--diff-merges=first-parent", "--no-patch", "--diff-filter=d", "--format=%H%x09%h%x09%s"];
    log_args.extend(UNPUBLISHED_RANGE);
    log_args.extend(["--", &literal]);
    let touching = read(&log_args, repo).await?;
    let local_commits: Vec<LocalCommit> = if touching.ok() {
        touching
            .stdout
            .split('\n')
            .filter(|line| !line.is_empty())
            .map(|line| {
                let mut fields = line.split('\t');
                let hash = fields.next().unwrap_or_default().to_string();
                let short_hash = fields.next().unwrap_or_default().to_string();
                LocalCommit { hash, short_hash, summary: fields.collect::<Vec<_>>().join("\t") }
            })
            .collect()
    } else {
        Vec::new()
    };

    // `reset --soft HEAD~1` walks first parents only: a commit on a merged
    // branch is gone once the oldest first-parent commit containing it (the
    // merge) is.
    let mut undo_count = 0;
    if !local_commits.is_empty() {
        let mut fp_args = vec!["rev-list", "--first-parent"];
        fp_args.extend(UNPUBLISHED_RANGE);
        fp_args.push("--");
        let fp_result = read(&fp_args, repo).await?;
        let first_parents: Vec<&str> =
            if fp_result.ok() { fp_result.stdout.split('\n').map(js::trim).filter(|line| !line.is_empty()).collect() } else { Vec::new() };
        let mut graph_args = vec!["rev-list", "--parents"];
        graph_args.extend(UNPUBLISHED_RANGE);
        graph_args.push("--");
        let graph = read(&graph_args, repo).await?;
        let mut parents: HashMap<&str, Vec<&str>> = graph
            .stdout
            .lines()
            .filter_map(|line| {
                let mut hashes = line.split(' ');
                Some((hashes.next()?, hashes.collect()))
            })
            .collect();
        // Oldest first: each first parent claims the commits no older one contains.
        let mut undos: HashMap<&str, usize> = HashMap::new();
        for (index, first_parent) in first_parents.iter().enumerate().rev() {
            let mut reached = vec![*first_parent];
            while let Some(hash) = reached.pop() {
                if let Some(next) = parents.remove(hash) {
                    undos.insert(hash, index + 1);
                    reached.extend(next);
                }
            }
        }
        undo_count = local_commits.iter().filter_map(|commit| undos.get(commit.hash.as_str()).copied()).max().unwrap_or(0);
    }

    let remote_result = read(&["log", "-1", "--format=%h", "--remotes", "--", &literal], repo).await?;
    let on_remote = remote_result.ok() && !js::trim(&remote_result.stdout).is_empty();
    let exists_on_disk = path_exists(&absolute);
    let in_index = read(&["ls-files", "--error-unmatch", "--", &literal], repo).await?.ok();

    Ok(FileHistoryLocation { path, upstream, local_commits, undo_count, on_remote, exists_on_disk, in_index })
}

// --- .gitignore and tracking ------------------------------------------------------

/// Windows separators become /, but a backslash that escapes a glob character,
/// #, !, a space or itself stays: it is how a literal name is written
/// (toIgnorePattern writes "file\[1\].txt"). An escaped trailing space is kept.
pub fn normalize_git_ignore_pattern(pattern: &str) -> String {
    const ESCAPABLE: [char; 8] = ['[', ']', '*', '?', '#', '!', ' ', '\\'];
    let chars: Vec<char> = pattern.chars().collect();
    let slashed: String = chars
        .iter()
        .enumerate()
        .map(|(i, &c)| if c == '\\' && !chars.get(i + 1).is_some_and(|next| ESCAPABLE.contains(next)) { '/' } else { c })
        .collect();
    let mut kept: Vec<char> = slashed.trim_start_matches(js::is_space).chars().collect();
    // The trailing run of spaces goes, but not one a backslash escapes.
    let mut start = kept.len();
    while start > 0 && js::is_space(kept[start - 1]) {
        start -= 1;
    }
    if start > 0 && kept[start - 1] == '\\' {
        start += 1;
    }
    kept.truncate(start);
    let mut normalized: String = kept.into_iter().collect();
    while let Some(rest) = normalized.strip_prefix("./") {
        normalized = rest.to_string();
    }
    normalized
}

/// `{ success, message }`; the message is a catalog message or text from elsewhere.
#[derive(Debug, Serialize)]
pub struct Outcome {
    pub success: bool,
    pub message: Value,
}

impl Outcome {
    fn new(success: bool, message: impl Serialize) -> Self {
        Outcome { success, message: serde_json::to_value(message).unwrap_or_default() }
    }

    /// `{ success: false, message: err.message }`.
    fn failed(err: AppError) -> Self {
        match err {
            AppError::Msg(message) => Outcome::new(false, message),
            AppError::Raw(text) => Outcome::new(false, text),
        }
    }
}

pub fn add_to_git_ignore(cwd: &str, patterns: &[String]) -> Outcome {
    // A line break would slip extra rules (a "!" negation, say) into the file.
    if patterns.iter().any(|pattern| pattern.contains(['\r', '\n'])) {
        return Outcome::new(false, msg!("git.gitignorePatternMultiline"));
    }
    let mut normalized: Vec<String> = Vec::new();
    for pattern in patterns.iter().map(|pattern| normalize_git_ignore_pattern(pattern)) {
        if !pattern.is_empty() && !normalized.contains(&pattern) {
            normalized.push(pattern);
        }
    }
    if normalized.is_empty() {
        return Outcome::new(true, "");
    }
    append_to_git_ignore(cwd, normalized).unwrap_or_else(Outcome::failed)
}

fn append_to_git_ignore(cwd: &str, normalized: Vec<String>) -> AppResult<Outcome> {
    // Through read_repo_file/write_repo_file: a .gitignore committed as a link
    // to a file outside the repo (~/.gitconfig) is refused, not appended to.
    let existing_text = match read_repo_file(cwd, ".gitignore", None) {
        Ok(text) => text,
        Err(err) if is_enoent(&err) => String::new(),
        Err(err) => return Err(err),
    };
    let existing: HashSet<&str> = existing_text.split('\n').map(js::trim).collect();

    let to_add: Vec<String> = normalized.into_iter().filter(|pattern| !existing.contains(pattern.as_str())).collect();
    if to_add.is_empty() {
        return Ok(Outcome::new(true, msg!("git.gitignorePatternExists")));
    }

    let mut next = existing_text.clone();
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    for pattern in &to_add {
        next.push_str(pattern);
        next.push('\n');
    }
    write_repo_file(cwd, ".gitignore", &next)?;
    Ok(Outcome::new(true, msg!("git.gitignoreAdded", to_add.join(", "))))
}

pub async fn stop_tracking(cwd: &Path, paths: &[String]) -> AppResult<Outcome> {
    let mut distinct: Vec<&str> = Vec::new();
    for path in paths.iter().filter(|path| !path.is_empty()) {
        if !distinct.contains(&path.as_str()) {
            distinct.push(path);
        }
    }
    if distinct.is_empty() {
        return Ok(Outcome::new(true, ""));
    }

    let pathspecs: Vec<String> = distinct.iter().map(|path| literal_path(path)).collect();
    let result = {
        let _turn = lock(cwd).await;
        exec_on_paths(&["rm", "--cached", "-f"], &pathspecs, cwd, HashMap::new()).await?
    };
    if result.ok() {
        return Ok(Outcome::new(true, ""));
    }
    let message = js::trim(if result.stderr.is_empty() { &result.stdout } else { &result.stderr });
    Ok(if message.is_empty() { Outcome::new(false, msg!("git.stopTrackingFailed")) } else { Outcome::new(false, message) })
}

// --- Repository scans and the base folder ---------------------------------------

const MAX_SCAN_DEPTH: usize = 2;
const MAX_RESULTS: usize = 200;
const SKIP_DIR_NAMES: [&str; 7] = ["node_modules", "dist", "build", "out", "venv", "__pycache__", "vendor"];

/// The folders in `dir`, or None when it cannot be listed.
fn subfolders(dir: &str) -> Option<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        // Not followed: a link to a folder is not walked into, as Node's Dirent told it.
        if entry.file_type().ok()?.is_dir() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    Some(names)
}

fn scan_level(dir: &str, depth: usize, max_depth: usize, max: usize, results: &mut Vec<String>) {
    if results.len() >= max {
        return;
    }
    let Some(names) = subfolders(dir) else { return };
    let mut sub_dirs = Vec::new();
    for name in names {
        if name == ".git" {
            results.push(dir.to_string());
            return; // don't recurse into a repo's own working tree
        }
        if name.starts_with('.') || SKIP_DIR_NAMES.contains(&name.as_str()) {
            continue;
        }
        sub_dirs.push(name);
    }
    if depth >= max_depth {
        return;
    }
    for name in sub_dirs {
        if results.len() >= max {
            return;
        }
        scan_level(&paths::join(&[dir, &name]), depth + 1, max_depth, max, results);
    }
}

/// Finds git repositories nested inside a chosen folder (e.g. a projects
/// folder containing many repos as immediate or one-level-deep children).
/// Stops descending as soon as it finds a `.git` folder, so it returns
/// top-level repos rather than every nested submodule. At most `max`: a list
/// to pick from stops at 200, but whoever acts on every repository
/// (reorganizing the folder) passes usize::MAX, since a silent cut would leave
/// the rest out.
pub fn scan_for_repositories(root_path: &str, max_depth: usize, max: usize) -> Vec<String> {
    let mut results = Vec::new();
    let Some(names) = subfolders(root_path) else { return results };
    for name in names.iter().filter(|name| !name.starts_with('.') && !SKIP_DIR_NAMES.contains(&name.as_str())) {
        if results.len() >= max {
            break;
        }
        scan_level(&paths::join(&[root_path, name]), 1, max_depth, max, &mut results);
    }
    results
}

#[derive(PartialEq)]
enum Kind {
    Folder,
    Other,
}

fn kind(path: &str) -> Option<Kind> {
    fs::metadata(path).ok().map(|meta| if meta.is_dir() { Kind::Folder } else { Kind::Other })
}

/// Where people usually keep repositories (GitHub Desktop's default first), else ~/GitHub.
pub fn suggest_base_folder(home: &str) -> String {
    let candidates = [paths::join(&[home, "Documents", "GitHub"]), paths::join(&[home, "GitHub"]), paths::join(&[home, "source", "repos"])];
    candidates.into_iter().find(|path| kind(path) == Some(Kind::Folder)).unwrap_or_else(|| paths::join(&[home, "GitHub"]))
}

// Writing a file is the only test that holds on Windows, where access(W_OK)
// looks at the read-only flag and not at the folder's permissions.
fn can_write(folder: &str) -> bool {
    let mut random = [0u8; 4];
    let _ = getrandom::fill(&mut random);
    let hex: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let probe = paths::join(&[folder, &format!(".ogd-write-{hex}")]);
    if fs::write(&probe, "").is_err() {
        return false;
    }
    // The write is the answer. An antivirus may hold the new file for a moment:
    // the removal retries (EBUSY, EPERM) so no probe is left behind in the
    // user's folder, as Node's rm with maxRetries 5 did.
    for attempt in 1..=6u64 {
        match fsops::fs_rm(probe.clone(), false, true) {
            Err(err) if attempt < 6 && ["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"].contains(&node_parts(&err).0.as_str()) => {
                std::thread::sleep(Duration::from_millis(100 * attempt));
            }
            _ => break,
        }
    }
    true
}

/// What the welcome screen learns about the folder chosen for repositories.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BaseFolderCheck {
    pub path: String,
    /// false: the folder will be created (its nearest existing parent is what `writable` checks).
    pub exists: bool,
    /// Something other than a folder sits at that path.
    pub not_folder: bool,
    pub writable: bool,
    /// The folder is itself a repository, not a folder that holds them.
    pub is_repository: bool,
    pub repositories: Vec<String>,
}

pub fn inspect_base_folder(raw_path: &str) -> BaseFolderCheck {
    let path = resolve(raw_path, "");
    let found = kind(&path);
    let empty = BaseFolderCheck {
        path: path.clone(),
        exists: found.is_some(),
        not_folder: found == Some(Kind::Other),
        writable: false,
        is_repository: false,
        repositories: Vec::new(),
    };
    match found {
        Some(Kind::Other) => empty,
        None => {
            // It will be created inside its nearest existing parent.
            let mut parent = dirname(&path);
            while kind(&parent).is_none() && dirname(&parent) != parent {
                parent = dirname(&parent);
            }
            BaseFolderCheck { writable: kind(&parent) == Some(Kind::Folder) && can_write(&parent), ..empty }
        }
        Some(Kind::Folder) => {
            let is_repository = kind(&paths::join(&[&path, ".git"])).is_some();
            BaseFolderCheck {
                writable: can_write(&path),
                is_repository,
                repositories: if is_repository { Vec::new() } else { scan_for_repositories(&path, MAX_SCAN_DEPTH, MAX_RESULTS) },
                ..empty
            }
        }
    }
}

pub fn create_base_folder(path: &str) -> AppResult<()> {
    fsops::fs_mkdir(resolve(path, ""), true, None).map_err(fs_error)
}

// --- File manager and default app -------------------------------------------------

// Real paths: a symlinked file or folder in the repo must not lead the file
// manager or the default app (which may run it) outside of it.
pub async fn show_item_in_folder(ctx: &Ctx, cwd: &str, relative_path: &str) -> AppResult<()> {
    let (owned_cwd, owned_path) = (cwd.to_string(), relative_path.to_string());
    let full_path = blocking(move || resolve_real_within_repo(&owned_cwd, &owned_path)).await?;
    if !path_exists(&full_path) {
        bail!(msg!("shell.fileNotFound", full_path));
    }
    // Not waited on, and its failure not reported, as before.
    if let Some(app) = ctx.app().cloned() {
        tauri::async_runtime::spawn_blocking(move || {
            let _ = app.opener().reveal_item_in_dir(full_path);
        });
    }
    Ok(())
}

pub async fn open_path(ctx: &Ctx, cwd: &str, relative_path: &str) -> AppResult<String> {
    let (owned_cwd, owned_path) = (cwd.to_string(), relative_path.to_string());
    let full_path = blocking(move || resolve_real_within_repo(&owned_cwd, &owned_path)).await?;
    let target = if path_exists(&full_path) {
        full_path
    } else {
        // Open parent folder when the path is a deleted file. A missing path is
        // never the repo root itself, so its parent is still inside the repo.
        let parent = dirname(&full_path);
        if !path_exists(&parent) {
            bail!(msg!("shell.fileNotFound", full_path));
        }
        parent
    };
    if let Some(app) = ctx.app().cloned() {
        if let Err(err) = blocking(move || app.opener().open_path(target, None::<&str>)).await {
            let message = err.to_string();
            if !message.is_empty() {
                bail!(AppError::raw(message));
            }
        }
    }
    Ok(String::new())
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    // Most channels take the repository first; merge and revert take it second.
    let string = |index: usize| args.get::<String>(index);
    let value = match channel {
        "git:merge" => json(merge_branch(&string(0)?, Path::new(&string(1)?)).await?)?,
        "git:revertCommit" => json(revert_commit(&string(0)?, Path::new(&string(1)?)).await?)?,
        "git:abortOperation" => json(abort_operation(Path::new(&string(0)?)).await?)?,
        "git:operationInProgress" => json(get_operation_in_progress(Path::new(&string(0)?)).await?)?,
        "git:continueOperation" => {
            let skip: Option<bool> = args.get(1)?;
            json(continue_operation(Path::new(&string(0)?), skip.unwrap_or(false)).await?)?
        }
        "git:conflictSides" => json(get_conflict_sides(Path::new(&string(0)?), &string(1)?).await?)?,
        "git:resolveConflictWithSide" => {
            json(resolve_conflict_with_side(Path::new(&string(0)?), &string(1)?, &args.get::<Value>(2)?).await?)?
        }
        "git:conflictDiff3" => json(get_conflict_diff3(Path::new(&string(0)?), &string(1)?).await?)?,

        "git:stashList" => json(list_stashes(Path::new(&string(0)?)).await?)?,
        "git:stashPush" => json(push_stash(Path::new(&string(0)?), &string(1)?).await?)?,
        "git:stashPatch" => json(get_stash_patch(Path::new(&string(0)?), &string(1)?).await?)?,
        "git:stashApply" | "git:stashPop" | "git:stashDrop" => {
            let (cwd, reference, hash): (String, String, Option<String>) = (string(0)?, string(1)?, args.get(2)?);
            let action = channel.trim_start_matches("git:stash").to_lowercase();
            json(stash_action(Path::new(&cwd), &action, &reference, hash.as_deref()).await?)?
        }

        "fs:readRepoFile" => {
            let (cwd, path) = (string(0)?, string(1)?);
            let max_bytes: Option<u64> = args.get(2)?;
            json(blocking(move || read_repo_file(&cwd, &path, max_bytes)).await?)?
        }
        "fs:writeRepoFile" => {
            let (cwd, path, content) = (string(0)?, string(1)?, string(2)?);
            json(blocking(move || write_repo_file(&cwd, &path, &content)).await?)?
        }
        "fs:resolveRepoPath" => json(resolve_repo_path(&string(0)?, &string(1)?)?)?,
        "fs:pathExists" => {
            let path = string(0)?;
            json(blocking(move || path_exists(&path)).await)?
        }

        "git:listFiles" => {
            let pattern: Option<String> = args.get(1)?;
            let literal: Option<bool> = args.get(2)?;
            json(list_repo_files(Path::new(&string(0)?), pattern.as_deref(), literal.unwrap_or(false)).await?)?
        }
        "git:readFileForAgent" => {
            let (cwd, path) = (string(0)?, string(1)?);
            // The name the model gave and the file it really reads (a link or a Windows short name).
            let (owned_cwd, owned_path) = (cwd.clone(), path.clone());
            let real = blocking(move || real_repo_relative_path(&owned_cwd, &owned_path)).await?;
            let sensitive = crate::sensitive::sensitive_file_kind(&path).is_some() || crate::sensitive::sensitive_file_kind(&real).is_some();
            let (user_data, owned_path) = (ctx.user_data.clone(), path.clone());
            blocking(move || assert_agent_may_read(&user_data, &owned_path, sensitive)).await?;
            json(read_file_for_agent(&cwd, &path).await?)?
        }
        "git:isPathIgnored" => json(is_path_ignored(Path::new(&string(0)?), &string(1)?).await?)?,
        "git:locateFileInHistory" => json(locate_file_in_history(&string(0)?, &string(1)?).await?)?,
        "git:addToGitIgnore" => {
            let (cwd, patterns): (String, Vec<String>) = (string(0)?, args.get(1)?);
            json(blocking(move || add_to_git_ignore(&cwd, &patterns)).await)?
        }
        "git:stopTracking" => {
            let paths: Vec<String> = args.get(1)?;
            json(stop_tracking(Path::new(&string(0)?), &paths).await?)?
        }

        "git:scanForRepositories" => {
            let root = string(0)?;
            json(blocking(move || scan_for_repositories(&root, MAX_SCAN_DEPTH, MAX_RESULTS)).await)?
        }
        "baseFolder:suggest" => {
            let home = paths::home_dir();
            json(blocking(move || suggest_base_folder(&home)).await)?
        }
        "baseFolder:inspect" => {
            let path = string(0)?;
            json(blocking(move || inspect_base_folder(&path)).await)?
        }
        "baseFolder:create" => {
            let path = string(0)?;
            json(blocking(move || create_base_folder(&path)).await?)?
        }

        "shell:showItemInFolder" => json(show_item_in_folder(ctx, &string(0)?, &string(1)?).await?)?,
        "shell:openPath" => json(open_path(ctx, &string(0)?, &string(1)?).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{commit_file, git, repo, TempDir};

    fn key(err: AppError) -> &'static str {
        match err {
            AppError::Msg(message) => message.key,
            AppError::Raw(text) => panic!("expected a catalog message, got {text:?}"),
        }
    }

    /// For commands expected to stop on conflicts (non-zero exit): whether it succeeded.
    fn git_may_fail(cwd: &Path, args: &[&str]) -> bool {
        std::process::Command::new("git").args(args).current_dir(cwd).output().unwrap().status.success()
    }

    fn read_file(dir: &TempDir, name: &str) -> String {
        fs::read_to_string(dir.path(name)).unwrap()
    }

    fn write_file(dir: &TempDir, name: &str, content: &str) {
        fs::write(dir.path(name), content).unwrap();
    }

    /// A folder link: a junction on Windows, which needs no extra rights.
    fn link_dir(target: &str, link: &str) {
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/c", "mklink", "/J", link, target]).output().unwrap().status.success());
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    /// A file link, or false where the OS refuses one (Windows without developer mode).
    fn link_file(target: &str, link: &str) -> bool {
        #[cfg(windows)]
        return std::os::windows::fs::symlink_file(target, link).is_ok();
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, link).is_ok();
    }

    fn plain_repo(label: &str) -> TempDir {
        let dir = repo(label);
        git(&dir.0, &["config", "core.autocrlf", "false"]);
        dir
    }

    #[tokio::test]
    async fn merges_the_branch_and_not_the_tag_of_the_same_name() {
        let dir = plain_repo("merge-tag");
        commit_file(&dir.0, "a.txt", "a\n", "base");
        git(&dir.0, &["tag", "v1"]);
        git(&dir.0, &["checkout", "-q", "-b", "v1"]);
        commit_file(&dir.0, "b.txt", "b\n", "on the branch");
        git(&dir.0, &["checkout", "-q", "main"]);
        commit_file(&dir.0, "c.txt", "c\n", "on main");

        assert!(crate::git::repo::get_branch_diff(&dir.0, "main", "v1").await.unwrap().contains("b.txt"));
        assert!(merge_branch("v1", &dir.0).await.unwrap().ok());
        assert_eq!(read_file(&dir, "b.txt"), "b\n");
        assert_eq!(git(&dir.0, &["log", "-1", "--format=%s"]), "Merge branch 'v1'");
    }

    // --- getConflictDiff3 ---

    /// The base lines of the first conflict block of a diff3-style merge.
    fn base_lines(diff3: &str) -> Vec<&str> {
        diff3.lines().skip_while(|line| *line != "||||||| base").skip(1).take_while(|line| *line != "=======").collect()
    }

    const BASE: &str = "const config = {\n  porta: 3000,\n  timeout: 5000,\n  log: 'info'\n}\n";

    fn diff3_repo() -> TempDir {
        let dir = plain_repo("diff3");
        commit_file(&dir.0, "config.js", BASE, "base");
        git(&dir.0, &["checkout", "-q", "-b", "feature"]);
        commit_file(&dir.0, "config.js", &BASE.replace("timeout: 5000", "timeout: 10000"), "feature");
        git(&dir.0, &["checkout", "-q", "main"]);
        commit_file(&dir.0, "config.js", &BASE.replace("porta: 3000", "porta: 8080").replace("'info'", "'warn'"), "main");
        assert!(!git_may_fail(&dir.0, &["merge", "feature"]));
        dir
    }

    #[tokio::test]
    async fn diff3_rebuilds_the_conflict_with_the_merge_base_lines_leaving_the_working_file_alone() {
        let dir = diff3_repo();
        let before = read_file(&dir, "config.js");
        let diff3 = get_conflict_diff3(&dir.0, "config.js").await.unwrap().unwrap();
        assert!(diff3.contains("||||||| base"));
        assert_eq!(read_file(&dir, "config.js"), before);
        assert_eq!(base_lines(&diff3), ["  porta: 3000,", "  timeout: 5000,", "  log: 'info'"]);
    }

    #[tokio::test]
    async fn diff3_matches_the_working_file_when_both_sides_add_the_same_lines() {
        let dir = plain_repo("zdiff3");
        commit_file(&dir.0, "f.txt", "k1\na\nk2\n", "base");
        git(&dir.0, &["checkout", "-q", "-b", "other"]);
        commit_file(&dir.0, "f.txt", "k1\nx\nz\nk2\n", "other");
        git(&dir.0, &["checkout", "-q", "main"]);
        commit_file(&dir.0, "f.txt", "k1\nx\ny\nk2\n", "main");
        git_may_fail(&dir.0, &["merge", "other"]);
        let diff3 = get_conflict_diff3(&dir.0, "f.txt").await.unwrap().unwrap();
        assert_eq!(base_lines(&diff3), ["a"]);
    }

    #[tokio::test]
    async fn diff3_is_none_for_a_file_not_in_conflict() {
        let dir = diff3_repo();
        write_file(&dir, "other.txt", "x\n");
        assert_eq!(get_conflict_diff3(&dir.0, "other.txt").await.unwrap(), None);
    }

    // --- operations in progress and conflicts ---

    /// main and feature both change a.txt; feature also deletes gone.txt, which main changes.
    fn conflict_repo() -> TempDir {
        let dir = plain_repo("conflicts");
        let cwd = &dir.0;
        commit_file(cwd, "a.txt", "base\n", "initial");
        commit_file(cwd, "gone.txt", "keep me\n", "add gone.txt");
        git(cwd, &["checkout", "-q", "-b", "feature"]);
        commit_file(cwd, "a.txt", "feature\n", "feature edit");
        git(cwd, &["rm", "-q", "gone.txt"]);
        git(cwd, &["commit", "-q", "-m", "delete gone.txt"]);
        git(cwd, &["checkout", "-q", "main"]);
        commit_file(cwd, "a.txt", "main\n", "main edit");
        commit_file(cwd, "gone.txt", "changed on main\n", "main changes gone.txt");
        dir
    }

    fn merged_conflict_repo() -> TempDir {
        let dir = conflict_repo();
        git_may_fail(&dir.0, &["merge", "feature"]);
        dir
    }

    #[tokio::test]
    async fn tells_a_merge_from_a_rebase_and_nothing_from_both() {
        let dir = conflict_repo();
        let cwd = &dir.0;
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), None);

        git_may_fail(cwd, &["merge", "feature"]);
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), Some("merge"));
        abort_operation(cwd).await.unwrap();
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), None);

        git(cwd, &["checkout", "-q", "feature"]);
        git_may_fail(cwd, &["rebase", "main"]);
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), Some("rebase"));
        abort_operation(cwd).await.unwrap();
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), None);
        assert_eq!(git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]), "feature");
    }

    #[tokio::test]
    async fn reports_nothing_for_a_stash_pop_that_conflicted() {
        let dir = conflict_repo();
        let cwd = &dir.0;
        write_file(&dir, "a.txt", "stashed\n");
        git(cwd, &["stash", "push", "-q"]);
        commit_file(cwd, "a.txt", "newer on main\n", "move a.txt on");
        git_may_fail(cwd, &["stash", "pop"]);

        assert!(git(cwd, &["status", "--porcelain"]).contains("UU a.txt"));
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), None);
        assert_eq!(key(abort_operation(cwd).await.unwrap_err()), "git.noOperationInProgress");
    }

    /// main and "other" both changed a.txt; HEAD is on main.
    fn diverged_repo(label: &str, message: &str) -> TempDir {
        let dir = plain_repo(label);
        commit_file(&dir.0, "a.txt", "base\n", "base");
        git(&dir.0, &["checkout", "-q", "-b", "other"]);
        commit_file(&dir.0, "a.txt", "other\n", message);
        git(&dir.0, &["checkout", "-q", "main"]);
        commit_file(&dir.0, "a.txt", "main\n", "main work");
        dir
    }

    #[tokio::test]
    async fn an_operation_stopped_midway_refuses_what_would_lose_it() {
        let dir = diverged_repo("midway", "other work");
        let cwd = &dir.0;
        let refused = |err: AppError| assert_eq!(key(err), "git.operationBlocksThis");
        for start in [["merge", "other"], ["cherry-pick", "other"], ["rebase", "other"]] {
            assert!(!git_may_fail(cwd, &start));
            write_file(&dir, "a.txt", "resolved\n");
            git(cwd, &["add", "a.txt"]);
            let head = git(cwd, &["rev-parse", "HEAD"]);
            refused(crate::git::history::switch_branch("other", cwd).await.unwrap_err());
            refused(crate::git::history::create_branch("new", cwd, true, None).await.unwrap_err());
            refused(crate::git::repo::reset_soft_head(cwd).await.unwrap_err());
            if start[0] != "rebase" {
                refused(push_stash(cwd, "").await.unwrap_err());
            }
            assert_eq!((git(cwd, &["rev-parse", "HEAD"]), read_file(&dir, "a.txt")), (head, "resolved\n".to_string()));
            // Without moving to it, a branch can be created.
            crate::git::history::create_branch(&format!("from-{}", start[0]), cwd, false, None).await.unwrap();
            abort_operation(cwd).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_rebase_stopped_for_an_edit_lets_the_commit_be_undone() {
        let dir = plain_repo("rebase-edit");
        let cwd = &dir.0;
        commit_file(cwd, "a.txt", "a\n", "one");
        commit_file(cwd, "b.txt", "b\n", "two");
        git(cwd, &["-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "-q", "-i", "HEAD~1"]);
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), Some("rebase"));
        crate::git::repo::reset_soft_head(cwd).await.unwrap();
        assert_eq!(git(cwd, &["log", "-1", "--format=%s"]), "one");
    }

    #[tokio::test]
    async fn continue_keeps_the_lines_of_a_message_that_start_with_a_hash() {
        let message = "#123 fix login\n\n# Why\nbecause\n\n## Details\n- x";
        for start in ["cherry-pick", "rebase"] {
            let dir = diverged_repo("hash-message", "placeholder");
            let cwd = &dir.0;
            git(cwd, &["checkout", "-q", "other"]);
            git(cwd, &["commit", "-q", "--amend", "--cleanup=verbatim", "-m", message]);
            // A second one, to stop again in the same rebase.
            commit_file(cwd, "a.txt", "other again\n", "plain message");
            if start == "cherry-pick" {
                git(cwd, &["checkout", "-q", "main"]);
            }
            let args = if start == "rebase" { ["rebase", "main"].as_slice() } else { &["cherry-pick", "other~1", "other"] };
            assert!(!git_may_fail(cwd, args));
            for (text, left) in [("one\n", true), ("two\n", false)] {
                write_file(&dir, "a.txt", text);
                git(cwd, &["add", "a.txt"]);
                continue_operation(cwd, false).await.unwrap();
                assert_eq!(get_operation_in_progress(cwd).await.unwrap().is_some(), left, "{start}");
            }
            assert_eq!(git(cwd, &["log", "-1", "--skip=1", "--format=%B"]), message, "{start}");
            assert_eq!(git(cwd, &["log", "-1", "--format=%B"]), "plain message", "{start}");
        }
    }

    #[tokio::test]
    async fn a_switch_and_a_merge_leave_an_ignored_file_alone() {
        let dir = plain_repo("ignored");
        let cwd = &dir.0;
        commit_file(cwd, "a.txt", "a\n", "base");
        git(cwd, &["checkout", "-q", "-b", "with-env"]);
        commit_file(cwd, "ação/.env", "KEY=example\n", "env");
        commit_file(cwd, "b.txt", "b\n", "b");
        git(cwd, &["checkout", "-q", "main"]);
        commit_file(cwd, ".gitignore", ".env\n", "ignore");
        fs::create_dir_all(dir.path("ação")).unwrap();
        write_file(&dir, "ação/.env", "KEY=real\n");

        let expected: AppError = msg!("git.ignoredWouldOverwrite", "ação/.env").into();
        assert_eq!(crate::git::history::switch_branch("with-env", cwd).await.unwrap_err(), expected);
        assert_eq!(merge_branch("with-env", cwd).await.unwrap_err(), expected);
        assert_eq!(read_file(&dir, "ação/.env"), "KEY=real\n");

        fs::remove_file(dir.path("ação/.env")).unwrap();
        assert!(merge_branch("with-env", cwd).await.unwrap().ok());
    }

    #[tokio::test]
    async fn keeps_the_chosen_commit_of_a_submodule_in_conflict() {
        let dir = plain_repo("submodule-conflict");
        let cwd = &dir.0;
        let sub = dir.dir("sub");
        let sub = Path::new(&sub);
        crate::testing::init_repo(sub);
        commit_file(sub, "s.txt", "0\n", "s0");
        let point = |message: &str| {
            commit_file(sub, "s.txt", message, message);
            git(cwd, &["add", "sub"]);
            git(cwd, &["commit", "-q", "-m", message]);
            git(sub, &["rev-parse", "HEAD"])
        };
        point("base");
        git(cwd, &["checkout", "-q", "-b", "other"]);
        git(sub, &["checkout", "-q", "-b", "theirs"]);
        let theirs = point("theirs");
        git(cwd, &["checkout", "-q", "main"]);
        git(sub, &["checkout", "-q", "main"]);
        point("ours");
        assert!(!git_may_fail(cwd, &["merge", "other"]));

        assert!(matches!(read_repo_file(&dir.path(""), "sub", None), Err(AppError::Raw(text)) if text.starts_with("EISDIR")));
        resolve_conflict_with_side(cwd, "sub", &Value::from("theirs")).await.unwrap();
        assert_eq!(git(cwd, &["rev-parse", ":sub"]), theirs);
        assert_eq!(git(cwd, &["ls-files", "-u"]), "");

        // Only the submodule's inside changes: nothing a stash can take.
        git(cwd, &["commit", "-q", "-m", "merged"]);
        git(sub, &["checkout", "-q", "theirs"]);
        write_file(&dir, "sub/s.txt", "edited\n");
        assert_eq!(key(push_stash(cwd, "").await.unwrap_err()), "git.nothingStashed");
    }

    #[tokio::test]
    async fn continue_refuses_a_merge_and_finishes_a_rebase_without_opening_an_editor() {
        let dir = conflict_repo();
        let cwd = &dir.0;
        git_may_fail(cwd, &["merge", "feature"]);
        assert_eq!(key(continue_operation(cwd, false).await.unwrap_err()), "git.nothingToContinue");
        abort_operation(cwd).await.unwrap();

        git(cwd, &["checkout", "-q", "feature"]);
        git_may_fail(cwd, &["rebase", "main"]);
        write_file(&dir, "a.txt", "both\n");
        git(cwd, &["add", "a.txt"]);
        // Stops again on the next commit: feature deletes gone.txt, which main changed.
        let first = continue_operation(cwd, false).await.unwrap();
        assert_ne!(first.exit_code, Some(0));
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), Some("rebase"));

        resolve_conflict_with_side(cwd, "gone.txt", &Value::from("theirs")).await.unwrap();
        let second = continue_operation(cwd, false).await.unwrap();
        assert_eq!(second.exit_code, Some(0));
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), None);
        assert_eq!(read_file(&dir, "a.txt"), "both\n");
        assert!(!Path::new(&dir.path("gone.txt")).exists());
        assert_eq!(git(cwd, &["log", "-1", "--format=%s"]), "delete gone.txt");
    }

    #[tokio::test]
    async fn skips_a_cherry_pick_left_empty_and_refuses_to_skip_one_with_changes() {
        let dir = conflict_repo();
        let cwd = &dir.0;
        git_may_fail(cwd, &["cherry-pick", "feature~1"]);
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), Some("cherry-pick"));

        // Keeping main's a.txt leaves the picked commit with nothing in it.
        resolve_conflict_with_side(cwd, "a.txt", &Value::from("ours")).await.unwrap();
        write_file(&dir, "stray.txt", "x\n");
        git(cwd, &["add", "stray.txt"]);
        assert_eq!(key(continue_operation(cwd, true).await.unwrap_err()), "git.skipNotEmpty");
        git(cwd, &["rm", "-q", "--cached", "stray.txt"]);
        fs::remove_file(dir.path("stray.txt")).unwrap();

        let stuck = continue_operation(cwd, false).await.unwrap();
        assert_ne!(stuck.exit_code, Some(0));
        let said = format!("{}{}", stuck.stderr, stuck.stdout);
        assert!(Regex::new(r"(?i)now empty|no changes|nothing to commit").unwrap().is_match(&said), "{said}");

        let head = git(cwd, &["rev-parse", "HEAD"]);
        let skipped = continue_operation(cwd, true).await.unwrap();
        assert_eq!(skipped.exit_code, Some(0));
        assert_eq!(get_operation_in_progress(cwd).await.unwrap(), None);
        assert_eq!(git(cwd, &["rev-parse", "HEAD"]), head);
    }

    #[tokio::test]
    async fn a_skip_looks_for_changes_once_its_turn_comes() {
        let dir = conflict_repo();
        git_may_fail(&dir.0, &["cherry-pick", "feature~1"]);
        resolve_conflict_with_side(&dir.0, "a.txt", &Value::from("ours")).await.unwrap();

        let turn = lock(&dir.0).await;
        let cwd = dir.0.clone();
        let skipping = tokio::spawn(async move { continue_operation(&cwd, true).await });
        tokio::time::sleep(Duration::from_millis(1000)).await;
        assert!(!skipping.is_finished());
        // Staged by the write that had the turn: a skip now would throw it away.
        write_file(&dir, "stray.txt", "x\n");
        git(&dir.0, &["add", "stray.txt"]);
        drop(turn);

        assert_eq!(key(skipping.await.unwrap().unwrap_err()), "git.skipNotEmpty");
        assert!(Path::new(&dir.path("stray.txt")).exists());
    }

    #[tokio::test]
    async fn says_which_side_deleted_the_file() {
        let dir = merged_conflict_repo();
        assert_eq!(get_conflict_sides(&dir.0, "gone.txt").await.unwrap(), ConflictSides { ours: true, theirs: false });
        assert_eq!(get_conflict_sides(&dir.0, "a.txt").await.unwrap(), ConflictSides { ours: true, theirs: true });
        assert_eq!(key(get_conflict_sides(&dir.0, "nope.txt").await.unwrap_err()), "git.notConflicted");
    }

    #[tokio::test]
    async fn keeps_our_modified_file_over_their_deletion() {
        let dir = merged_conflict_repo();
        resolve_conflict_with_side(&dir.0, "gone.txt", &Value::from("ours")).await.unwrap();
        assert_eq!(read_file(&dir, "gone.txt"), "changed on main\n");
        assert_eq!(git(&dir.0, &["status", "--porcelain", "--", "gone.txt"]), "");
    }

    #[tokio::test]
    async fn accepts_their_deletion() {
        let dir = merged_conflict_repo();
        resolve_conflict_with_side(&dir.0, "gone.txt", &Value::from("theirs")).await.unwrap();
        assert!(!Path::new(&dir.path("gone.txt")).exists());
        assert_eq!(git(&dir.0, &["status", "--porcelain", "--", "gone.txt"]), "D  gone.txt");
    }

    #[tokio::test]
    async fn treats_the_conflicted_path_literally_not_as_a_glob() {
        let dir = merged_conflict_repo();
        let cwd = &dir.0;
        abort_operation(cwd).await.unwrap();
        commit_file(cwd, "[b].txt", "base\n", "add [b].txt");
        commit_file(cwd, "b.txt", "b\n", "add b.txt");
        git(cwd, &["checkout", "-q", "-b", "glob"]);
        commit_file(cwd, "[b].txt", "glob side\n", "glob edit");
        git(cwd, &["checkout", "-q", "main"]);
        commit_file(cwd, "[b].txt", "main side\n", "main edit of [b].txt");
        git_may_fail(cwd, &["merge", "glob"]);
        write_file(&dir, "b.txt", "unsaved work\n");

        assert_eq!(get_conflict_sides(cwd, "[b].txt").await.unwrap(), ConflictSides { ours: true, theirs: true });
        resolve_conflict_with_side(cwd, "[b].txt", &Value::from("theirs")).await.unwrap();
        assert_eq!(read_file(&dir, "[b].txt"), "glob side\n");
        assert_eq!(read_file(&dir, "b.txt"), "unsaved work\n");
    }

    #[tokio::test]
    async fn takes_their_whole_version_of_a_text_file() {
        let dir = merged_conflict_repo();
        resolve_conflict_with_side(&dir.0, "a.txt", &Value::from("theirs")).await.unwrap();
        assert_eq!(read_file(&dir, "a.txt"), "feature\n");
        assert_eq!(git(&dir.0, &["status", "--porcelain", "--", "a.txt"]), "M  a.txt");
    }

    #[tokio::test]
    async fn refuses_an_unknown_conflict_side() {
        let dir = plain_repo("enum");
        commit_file(&dir.0, "a.txt", "a\n", "initial");
        let err = resolve_conflict_with_side(&dir.0, "a.txt", &Value::from("base")).await.unwrap_err();
        assert_eq!(err, msg!("git.invalidValue", "base").into());
        assert_eq!(git(&dir.0, &["ls-files", "a.txt"]), "a.txt");
    }

    // --- stashes ---

    #[tokio::test]
    async fn checks_and_acts_on_a_stash_in_one_turn_of_the_repository_queue() {
        let dir = plain_repo("stash-queue");
        commit_file(&dir.0, "a.txt", "base\n", "base");
        write_file(&dir, "a.txt", "one\n");
        git(&dir.0, &["stash", "push", "-q", "-m", "one"]);
        let one = list_stashes(&dir.0).await.unwrap().remove(0);
        // Another write holds the queue: the check must wait too, not run ahead of it.
        let turn = lock(&dir.0).await;
        let cwd = dir.0.clone();
        let action = tokio::spawn(async move { stash_action(&cwd, "drop", &one.reference, Some(&one.hash)).await });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!action.is_finished());
        drop(turn);
        action.await.unwrap().unwrap();
        assert!(list_stashes(&dir.0).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn refuses_when_the_stash_ref_names_another_stash_by_now_and_runs_when_it_does_not() {
        let dir = plain_repo("stash-moved");
        let cwd = &dir.0;
        commit_file(cwd, "a.txt", "base\n", "base");
        for n in ["one", "two"] {
            write_file(&dir, "a.txt", &format!("{n}\n"));
            git(cwd, &["stash", "push", "-q", "-m", n]);
        }
        let last_words = |stashes: Vec<StashEntry>| -> Vec<String> {
            stashes.into_iter().map(|s| s.message.rsplit(": ").next().unwrap().to_string()).collect()
        };

        let one = list_stashes(cwd).await.unwrap().remove(1);
        assert!(one.message.contains("one"));
        // Another stash created meanwhile (a terminal, another tool): "one" is stash@{2} now.
        write_file(&dir, "a.txt", "three\n");
        git(cwd, &["stash", "push", "-q", "-m", "three"]);

        let err = stash_action(cwd, "drop", &one.reference, Some(&one.hash)).await.unwrap_err();
        assert_eq!(key(err), "git.stashMoved");
        assert_eq!(last_words(list_stashes(cwd).await.unwrap()), ["three", "two", "one"]);

        let fresh = list_stashes(cwd).await.unwrap().into_iter().find(|s| s.hash == one.hash).unwrap();
        stash_action(cwd, "pop", &fresh.reference, Some(&fresh.hash)).await.unwrap();
        assert_eq!(last_words(list_stashes(cwd).await.unwrap()), ["three", "two"]);
    }

    #[tokio::test]
    async fn stash_patch_keeps_an_accented_file_name_unquoted() {
        let dir = repo("stash-patch");
        let cwd = &dir.0;
        write_file(&dir, "café.txt", "a\n");
        write_file(&dir, "plain.txt", "a\n");
        git(cwd, &["add", "."]);
        git(cwd, &["commit", "-q", "-m", "initial"]);
        write_file(&dir, "café.txt", "b\n");
        write_file(&dir, "plain.txt", "b\n");
        git(cwd, &["stash", "push", "-q"]);

        // One diff per file, as splitPatchByFile (TS) cuts the patch.
        let patch = get_stash_patch(cwd, "stash@{0}").await.unwrap();
        let files: Vec<&str> = patch.split("diff --git ").filter(|file| !file.is_empty()).collect();
        assert_eq!(files.len(), 2);
        assert!(files[0].starts_with("a/café.txt b/café.txt"), "{patch}");
        assert!(files[0].contains("+b") && !files[0].contains("plain.txt"));
        assert!(files[1].starts_with("a/plain.txt b/plain.txt"));
    }

    // --- .gitignore ---

    fn is_ignored(cwd: &Path, path: &str) -> bool {
        git_may_fail(cwd, &["check-ignore", "-q", "--", path])
    }

    // check-ignore matches names, existing or not: * and ? cannot even be file names on Windows.
    #[test]
    fn ignores_exactly_the_named_file_glob_characters_and_all() {
        let dir = plain_repo("ignore-glob");
        // What toIgnorePattern (renderer) writes for file[1].txt, a*b.txt, #notes.txt and q?.txt.
        let patterns = [r"/file\[1\].txt", r"/a\*b.txt", "/#notes.txt", r"/q\?.txt"].map(String::from);
        assert!(add_to_git_ignore(&text(&dir.0), &patterns).success);
        let cwd = &dir.0;
        assert!(is_ignored(cwd, "file[1].txt"));
        assert!(!is_ignored(cwd, "file1.txt"));
        assert!(is_ignored(cwd, "a*b.txt"));
        assert!(!is_ignored(cwd, "aXb.txt"));
        assert!(is_ignored(cwd, "#notes.txt"));
        assert!(is_ignored(cwd, "q?.txt"));
        assert!(!is_ignored(cwd, "qq.txt"));
    }

    #[test]
    fn still_turns_windows_separators_into_slashes() {
        let dir = plain_repo("ignore-sep");
        add_to_git_ignore(&text(&dir.0), &[r"logs\app.log".to_string()]);
        assert!(is_ignored(&dir.0, "logs/app.log"));
    }

    #[test]
    fn refuses_a_pattern_with_a_line_break_and_adds_a_plain_one() {
        let dir = plain_repo("ignore-plain");
        let cwd = text(&dir.0);
        assert!(!add_to_git_ignore(&cwd, &["a.log\n!secret.env".to_string()]).success);
        assert!(!Path::new(&dir.path(".gitignore")).exists());
        let added = add_to_git_ignore(&cwd, &["a.log".to_string()]);
        assert!(added.success);
        assert_eq!(added.message, serde_json::to_value(msg!("git.gitignoreAdded", "a.log")).unwrap());
        assert_eq!(read_file(&dir, ".gitignore"), "a.log\n");
    }

    #[test]
    fn refuses_a_gitignore_that_links_out_of_the_repo_leaving_its_target_alone() {
        let dir = plain_repo("ignore-link");
        let outside = TempDir::new("outside");
        let target = outside.path("gitconfig");
        fs::write(&target, "keep\n").unwrap();
        if !link_file(&target, &dir.path(".gitignore")) {
            return; // file symlinks need extra rights on Windows
        }
        assert!(!add_to_git_ignore(&text(&dir.0), &["*.log".to_string()]).success);
        assert_eq!(fs::read_to_string(&target).unwrap(), "keep\n");
    }

    #[test]
    fn does_not_create_the_missing_target_of_a_gitignore_link() {
        let dir = plain_repo("ignore-missing");
        let outside = TempDir::new("outside");
        let target = outside.path("missing");
        if !link_file(&target, &dir.path(".gitignore")) {
            return;
        }
        assert!(!add_to_git_ignore(&text(&dir.0), &["*.log".to_string()]).success);
        assert!(!Path::new(&target).exists());
    }

    // --- repository files ---

    #[tokio::test]
    async fn refuses_an_ignored_file_reached_by_its_short_name() {
        if !cfg!(windows) {
            return; // Windows gives long names an 8.3 alias that .gitignore does not list.
        }
        let dir = plain_repo("short-name");
        write_file(&dir, ".gitignore", "*.local\n");
        write_file(&dir, "secret.env.local", "TOKEN=1\n");
        if !Path::new(&dir.path("SECRET~1.LOC")).exists() {
            return; // short names off on this volume
        }
        assert_eq!(key(read_file_for_agent(&text(&dir.0), "SECRET~1.LOC").await.unwrap_err()), "git.agentReadIgnored");
    }

    #[tokio::test]
    async fn refuses_a_file_too_large_to_hold_in_memory() {
        let dir = plain_repo("too-large");
        fs::write(dir.path("dump.sql"), vec![b'a'; 11 * 1024 * 1024]).unwrap();
        let err = read_file_for_agent(&text(&dir.0), "dump.sql").await.unwrap_err();
        assert_eq!(err, msg!("git.agentReadTooLarge", "dump.sql", 10).into());
    }

    #[tokio::test]
    async fn lists_non_ascii_names_and_leading_spaces_as_they_are() {
        let dir = plain_repo("list-files");
        write_file(&dir, "café.txt", "x\n");
        write_file(&dir, " lead.txt", "x\n");
        git(&dir.0, &["add", "-A"]);
        git(&dir.0, &["commit", "-q", "-m", "initial"]);
        write_file(&dir, "nova ação.txt", "y\n");
        let mut files = list_repo_files(&dir.0, None, false).await.unwrap();
        files.sort();
        assert_eq!(files, [" lead.txt", "café.txt", "nova ação.txt"]);
    }

    #[tokio::test]
    async fn lists_a_literal_name_alone_and_a_glob_as_a_glob() {
        let dir = plain_repo("list-literal");
        write_file(&dir, "file1.txt", "x\n");
        write_file(&dir, "file[1].txt", "x\n");
        assert_eq!(list_repo_files(&dir.0, Some("file[1].txt"), true).await.unwrap(), ["file[1].txt"]);
        let mut globbed = list_repo_files(&dir.0, Some("file[1].txt"), false).await.unwrap();
        globbed.sort();
        assert_eq!(globbed, ["file1.txt", "file[1].txt"]);
    }

    #[test]
    fn read_and_write_refuse_the_git_internals() {
        let dir = plain_repo("git-internals");
        let cwd = text(&dir.0);
        assert_eq!(key(read_repo_file(&cwd, ".git/config", None).unwrap_err()), "paths.insideGitDir");
        assert_eq!(key(write_repo_file(&cwd, "src/../.git/hooks/pre-commit", "x").unwrap_err()), "paths.insideGitDir");
        assert!(!Path::new(&dir.path(".git/hooks/pre-commit")).exists());
    }

    #[test]
    fn write_refuses_a_link_to_a_missing_folder_out_of_the_repo_without_creating_it() {
        let dir = plain_repo("missing-link");
        let outside = TempDir::new("outside");
        let missing = outside.path("missing");
        link_dir(&missing, &dir.path("leak"));
        assert_eq!(key(write_repo_file(&text(&dir.0), "leak/x.txt", "x").unwrap_err()), "paths.outsideRepo");
        assert!(!Path::new(&missing).exists());
    }

    #[test]
    fn reads_a_file_inside_the_repo_and_refuses_a_link_that_leaves_it() {
        let dir = repo("read-link");
        commit_file(&dir.0, "a.txt", "a\n", "initial");
        let cwd = text(&dir.0);
        assert_eq!(read_repo_file(&cwd, "a.txt", None).unwrap(), "a\n");
        assert_eq!(read_repo_file(&cwd, "a.txt", Some(1)).unwrap(), "a");
        let outside = TempDir::new("outside");
        fs::write(outside.path("secret.txt"), "secret").unwrap();
        link_dir(&text(&outside.0), &dir.path("leak"));
        assert_eq!(key(read_repo_file(&cwd, "leak/secret.txt", None).unwrap_err()), "paths.outsideRepo");
    }

    #[tokio::test]
    async fn git_does_not_stage_restore_blame_stash_or_commit_through_a_link_out_of_the_repo() {
        use crate::git::history::get_file_blame;
        use crate::git::repo::{create_initial_commit, discard_files, scan_sensitive, stage_files, SensitiveScanScope};
        use std::collections::HashMap;
        let dir = plain_repo("git-link");
        commit_file(&dir.0, "leak/secret.txt", "committed\n", "initial");
        // The committed folder becomes a link to a folder outside, with the same file in it.
        fs::remove_dir_all(dir.path("leak")).unwrap();
        let outside = TempDir::new("outside");
        fs::write(outside.path("secret.txt"), "outside\n").unwrap();
        link_dir(&text(&outside.0), &dir.path("leak"));
        let paths = vec!["leak/secret.txt".to_string()];
        assert_eq!(key(stage_files(&paths, &dir.0).await.unwrap_err()), "paths.outsideRepo");
        assert_eq!(key(stage_files(&["leak".to_string()], &dir.0).await.unwrap_err()), "paths.outsideRepo");
        assert_eq!(key(discard_files(&paths, &dir.0, &HashMap::new()).await.unwrap_err()), "paths.outsideRepo");
        assert_eq!(key(get_file_blame(&dir.0, "leak/secret.txt", None).await.unwrap_err()), "paths.outsideRepo");
        assert_eq!(key(push_stash(&dir.0, "").await.unwrap_err()), "paths.outsideRepo");
        assert_eq!(fs::read_to_string(outside.path("secret.txt")).unwrap(), "outside\n");
        // The file outside is neither read by the scan nor kept from it by name.
        let token = format!("gh{}_{}", "p", "A1b2C3d4E5".repeat(4));
        fs::write(outside.path("notes.txt"), format!("token = {token}\n")).unwrap();
        let scan = scan_sensitive(&dir.0, SensitiveScanScope::All, None).await.unwrap();
        assert!(scan.findings.iter().all(|finding| finding.kind != "githubToken"), "{:?}", scan.findings);
        // A plain change next to it still goes through.
        fs::write(dir.path("plain.txt"), "x").unwrap();
        stage_files(&["plain.txt".to_string()], &dir.0).await.unwrap();

        let fresh = plain_repo("git-link-initial");
        let (ctx, _) = Ctx::for_test(fresh.0.clone());
        link_dir(&text(&outside.0), &fresh.path("leak"));
        assert_eq!(key(create_initial_commit(&ctx, &fresh.0, "first").await.unwrap_err()), "paths.outsideRepo");
    }

    #[tokio::test]
    async fn shell_does_not_open_or_reveal_a_file_reached_through_a_link_out_of_the_repo() {
        let dir = plain_repo("shell-link");
        let (ctx, _) = Ctx::for_test(dir.0.clone());
        let outside = TempDir::new("outside");
        fs::write(outside.path("run.cmd"), "x").unwrap();
        link_dir(&text(&outside.0), &dir.path("leak"));
        let cwd = text(&dir.0);
        assert_eq!(key(open_path(&ctx, &cwd, "leak/run.cmd").await.unwrap_err()), "paths.outsideRepo");
        assert_eq!(key(open_path(&ctx, &cwd, "leak/gone.txt").await.unwrap_err()), "paths.outsideRepo");
        assert_eq!(key(show_item_in_folder(&ctx, &cwd, "leak/run.cmd").await.unwrap_err()), "paths.outsideRepo");
    }

    // --- locateFileInHistory ---

    /// A clone of a bare remote, with base.txt pushed to origin/main.
    struct Published {
        _root: TempDir,
        local: PathBuf,
    }

    fn published() -> Published {
        let root = TempDir::new("locate");
        let (remote, local) = (root.path("remote.git"), root.path("local"));
        git(&root.0, &["init", "-q", "--bare", "-b", "main", &remote]);
        git(&root.0, &["clone", "-q", &remote, &local]);
        let local = PathBuf::from(local);
        git(&local, &["config", "user.name", "Test"]);
        git(&local, &["config", "user.email", "test@example.com"]);
        git(&local, &["config", "commit.gpgsign", "false"]);
        git(&local, &["checkout", "-q", "-B", "main"]);
        commit_file(&local, "base.txt", "base\n", "base");
        git(&local, &["push", "-q", "-u", "origin", "main"]);
        Published { _root: root, local }
    }

    async fn locate(cwd: &Path, path: &str) -> FileHistoryLocation {
        locate_file_in_history(&text(cwd), path).await.unwrap()
    }

    fn summaries(info: &FileHistoryLocation) -> Vec<&str> {
        info.local_commits.iter().map(|commit| commit.summary.as_str()).collect()
    }

    #[tokio::test]
    async fn locate_a_file_only_in_unpushed_commits_deleted_from_disk() {
        let Published { local, .. } = &published();
        commit_file(local, "big.sql", "dump\n", "add dump");
        commit_file(local, "later.txt", "l\n", "later work");
        git(local, &["rm", "-q", "big.sql"]);

        let info = locate(local, "big.sql").await;
        assert_eq!(info.upstream.as_deref(), Some("origin/main"));
        assert_eq!(summaries(&info), ["add dump"]);
        // "add dump" is the second commit ahead, so two undos get past it.
        assert_eq!(info.undo_count, 2);
        assert!(!info.on_remote);
        assert!(!info.exists_on_disk);
        assert!(!info.in_index);
    }

    #[tokio::test]
    async fn locate_a_small_version_on_the_upstream_replaced_by_a_local_commit() {
        let Published { local, .. } = &published();
        commit_file(local, "backup.sql", "small\n", "small backup");
        git(local, &["push", "-q"]);
        commit_file(local, "backup.sql", "huge\n", "huge backup");

        let info = locate(local, "backup.sql").await;
        assert!(info.on_remote);
        assert_eq!(summaries(&info), ["huge backup"]);
        assert_eq!(info.undo_count, 1);
    }

    #[tokio::test]
    async fn locate_the_fix_commit_that_only_removes_the_file_is_not_a_culprit() {
        let Published { local, .. } = &published();
        commit_file(local, "backup.sql", "small\n", "small backup");
        git(local, &["push", "-q"]);
        commit_file(local, "backup.sql", "huge\n", "huge backup");
        // The flow: undo, stop tracking, commit the removal.
        git(local, &["reset", "-q", "--soft", "HEAD~1"]);
        git(local, &["rm", "-q", "--cached", "backup.sql"]);
        git(local, &["commit", "-q", "-m", "stop tracking backup"]);

        let info = locate(local, "backup.sql").await;
        assert!(info.local_commits.is_empty());
        assert_eq!(info.undo_count, 0);
    }

    #[tokio::test]
    async fn locate_a_removal_on_top_does_not_hide_the_commit_that_added_it() {
        let Published { local, .. } = &published();
        commit_file(local, "big.sql", "dump\n", "add dump");
        git(local, &["rm", "-q", "big.sql"]);
        git(local, &["commit", "-q", "-m", "remove dump"]);

        let info = locate(local, "big.sql").await;
        // push would still send "add dump"
        assert_eq!(summaries(&info), ["add dump"]);
        assert_eq!(info.undo_count, 2);
    }

    #[tokio::test]
    async fn locate_finds_a_file_added_and_removed_inside_a_merged_branch() {
        let Published { local, .. } = &published();
        git(local, &["checkout", "-q", "-b", "feature"]);
        commit_file(local, "big.sql", "dump\n", "add dump");
        git(local, &["rm", "-q", "big.sql"]);
        git(local, &["commit", "-q", "-m", "remove dump"]);
        commit_file(local, "more.txt", "x\n", "more feature work");
        git(local, &["checkout", "-q", "main"]);
        commit_file(local, "main.txt", "m\n", "main work");
        git(local, &["merge", "-q", "--no-ff", "--no-edit", "feature"]);

        let info = locate(local, "big.sql").await;
        // The merge result never has the file, but push sends "add dump". It
        // sits behind the merge, which is HEAD: one first-parent undo, not four.
        assert_eq!(summaries(&info), ["add dump"]);
        assert_eq!(info.undo_count, 1);
        // The oldest merge that contains it counts, not a later one.
        git(local, &["checkout", "-q", "feature"]);
        commit_file(local, "again.txt", "x\n", "work after the merge");
        git(local, &["checkout", "-q", "main"]);
        git(local, &["merge", "-q", "--no-ff", "--no-edit", "feature"]);
        assert_eq!(locate(local, "big.sql").await.undo_count, 2);
    }

    #[tokio::test]
    async fn locate_finds_a_file_added_or_modified_by_the_merge_resolution_itself() {
        for change in ["added", "modified"] {
            let Published { local, .. } = &published();
            if change == "modified" {
                commit_file(local, "backup.sql", "small\n", "small backup");
                git(local, &["push", "-q"]);
            }
            git(local, &["checkout", "-q", "-b", "feature"]);
            commit_file(local, "base.txt", "feature\n", "feature work");
            git(local, &["checkout", "-q", "main"]);
            commit_file(local, "base.txt", "main\n", "main work");
            assert!(!git_may_fail(local, &["merge", "--no-ff", "--no-edit", "feature"]));

            // The rejected content exists only in the merge resolution, not in
            // either parent's history. Later work also needs undoing to get past the merge.
            fs::write(local.join("base.txt"), "resolved\n").unwrap();
            git(local, &["add", "base.txt"]);
            commit_file(local, "backup.sql", "large dump\n", "resolve merge with dump");
            let merge_hash = git(local, &["rev-parse", "HEAD"]);
            assert_eq!(git(local, &["rev-list", "--parents", "-1", "HEAD"]).split(' ').count(), 3);
            commit_file(local, "later.txt", "later\n", "later work");

            let info = locate(local, "backup.sql").await;
            let hashes: Vec<&str> = info.local_commits.iter().map(|commit| commit.hash.as_str()).collect();
            assert_eq!(hashes, [merge_hash.as_str()], "{change}");
            assert_eq!(info.undo_count, 2, "{change}");
            assert_eq!(info.on_remote, change == "modified");
        }
    }

    #[tokio::test]
    async fn locate_a_branch_pushed_without_upstream_counts_as_published() {
        let Published { local, .. } = &published();
        git(local, &["checkout", "-q", "-b", "topic"]);
        commit_file(local, "big.sql", "dump\n", "add dump");
        git(local, &["push", "-q", "origin", "topic"]);

        let info = locate(local, "big.sql").await;
        assert_eq!(info.upstream, None);
        assert!(info.local_commits.is_empty());
    }

    #[tokio::test]
    async fn locate_a_file_already_on_the_upstream() {
        let Published { local, .. } = &published();
        let info = locate(local, "base.txt").await;
        assert!(info.local_commits.is_empty());
        assert_eq!(info.undo_count, 0);
        assert!(info.on_remote);
        assert!(info.exists_on_disk);
        assert!(info.in_index);
    }

    // --- repository scans and the base folder ---

    #[test]
    fn scan_stops_at_200_for_a_list_to_pick_from_and_finds_them_all_when_asked_to() {
        let root = TempDir::new("scan");
        for i in 0..205 {
            root.dir(&format!("repo-{i}/.git"));
        }
        let root_path = text(&root.0);
        assert_eq!(scan_for_repositories(&root_path, MAX_SCAN_DEPTH, MAX_RESULTS).len(), 200);
        assert_eq!(scan_for_repositories(&root_path, 2, usize::MAX).len(), 205);
    }

    #[test]
    fn inspect_finds_the_repositories_in_a_folder_and_leaves_no_write_probe_behind() {
        let root = TempDir::new("base");
        root.dir("acme/site/.git");
        root.dir("notes");
        let check = inspect_base_folder(&text(&root.0));
        assert!(check.exists && !check.not_folder && check.writable && !check.is_repository);
        assert_eq!(check.repositories, [root.path("acme/site")]);
        let mut names: Vec<String> = fs::read_dir(&root.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["acme", "notes"]);
    }

    #[test]
    fn inspect_checks_a_missing_folder_against_the_parent_it_would_be_created_in() {
        let root = TempDir::new("base-missing");
        let check = inspect_base_folder(&root.path("new/deeper"));
        assert!(!check.exists && !check.not_folder && check.writable);
        assert!(check.repositories.is_empty());
    }

    #[test]
    fn inspect_refuses_a_file_and_a_folder_that_is_a_repository_itself() {
        let root = TempDir::new("base-refuse");
        fs::write(root.path("file.txt"), "").unwrap();
        let file = inspect_base_folder(&root.path("file.txt"));
        assert!(file.not_folder && !file.writable);
        root.dir("repo/.git");
        let repository = inspect_base_folder(&root.path("repo"));
        assert!(repository.is_repository && repository.repositories.is_empty());
    }

    #[test]
    fn creates_the_base_folder_with_its_parents() {
        let root = TempDir::new("base-create");
        create_base_folder(&root.path("a/b")).unwrap();
        assert!(inspect_base_folder(&root.path("a/b")).exists);
    }

    #[test]
    fn never_writes_over_a_file_that_is_not_utf8() {
        let dir = TempDir::new("ops-latin1");
        let latin1 = b"relat\xf3rio\n";
        fs::write(dir.0.join("a.txt"), latin1).unwrap();
        let content = read_repo_file(&dir.path(""), "a.txt", None).unwrap();
        assert_eq!(write_repo_file(&dir.path(""), "a.txt", &content).unwrap_err(), msg!("git.fileNotUtf8", "a.txt").into());
        assert_eq!(fs::read(dir.0.join("a.txt")).unwrap(), latin1);
    }

    #[tokio::test]
    async fn no_answer_from_check_ignore_is_not_leave_to_read() {
        let dir = repo("ops-ignore");
        fs::write(dir.0.join(".gitignore"), "secret.json\n").unwrap();
        assert!(is_path_ignored(&dir.0, "secret.json").await.unwrap());
        assert!(!is_path_ignored(&dir.0, "a.txt").await.unwrap());
        // What git also exits 128 for, as it does for a path inside a submodule.
        assert!(is_path_ignored(&dir.0, "../outside.txt").await.is_err());
    }
}
