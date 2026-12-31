//! Branches, worktrees, the log and what is built on it (graph, stats, blame,
//! a file's timeline, history search), tags, and the reorganization of local
//! commits. The parsing of git's output and the matching of the history search
//! live here too: same arguments, same parsing, same answers as before.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use super::{literal_path, ref_exists, assert_not_option, check, cwd_arg, GitOptions, GitResult, FS, RS};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult, Msg};
use crate::ipc::{blocking, json, Args};
use super::ops::normalize_git_ignore_pattern;
use super::repo::parse_numstat_z;
use crate::js;
use crate::paths;
use crate::{bail, msg};

/// Group separator: ends the formatted part of a log record.
const GS: char = '\x1d';

// %b (body) is everything after the subject's blank line: the bullet-list
// description AI-generated commits carry, which the History view shows
// alongside the one-line summary.
const LOG_FORMAT_FIELDS: [&str; 7] = ["%H", "%h", "%an", "%ae", "%aI", "%s", "%b"];

const BLAME_MAX_LINES: usize = 8000;
const MAX_LOCAL_REBASE_COMMITS: usize = 100;
const HOTSPOT_COUNT: usize = 12;

static LINE_BREAK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n").unwrap());
static NUMSTAT_ROW: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]+|-)\t([0-9]+|-)\t").unwrap());
/// An empty repository, or a ref that names nothing yet: no history, not an error.
static NO_HISTORY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)does not have any commits yet|unknown revision").unwrap());
static NO_HISTORY_AT_HEAD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)does not have any commits yet|unknown revision|bad revision|ambiguous argument 'HEAD'").unwrap()
});

// --- Types the UI receives ---------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BranchInfo {
    pub name: String,
    pub is_current: bool,
    /// Folder of another worktree that has this branch checked out. Git refuses
    /// to check out (or delete) it here, so the branch is opened there instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub worktree_path: Option<String>,
    /// That worktree's folder no longer exists: `git worktree prune` frees the branch.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub worktree_missing: Option<bool>,
}

/// One entry of `git worktree list`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorktreeInfo {
    pub path: String,
    /// Short branch name; None on a detached HEAD (or bare).
    pub branch: Option<String>,
    pub head: String,
    /// The repository's original folder; the others are linked worktrees.
    pub is_main: bool,
    pub locked: bool,
    /// Its folder is gone; `git worktree prune` removes the leftover entry.
    pub missing: bool,
    /// The folder open in the app; left false by [`parse_worktree_list`].
    pub is_current: bool,
}

/// A checkout git refused: because of local changes (`blocking_files`) or
/// because the branch is checked out in another worktree (`worktree_path`).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchBranchResult {
    pub switched: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocking_files: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    /// The last of the commits that were on no branch, and now are on none still.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_behind: Option<String>,
}

impl SwitchBranchResult {
    fn switched() -> Self {
        SwitchBranchResult { switched: true, blocking_files: None, worktree_path: None, left_behind: None }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitSummary {
    pub hash: String,
    pub short_hash: String,
    pub author_name: String,
    pub author_email: String,
    pub date: String,
    pub summary: String,
    pub body: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitDetails {
    #[serde(flatten)]
    pub commit: CommitSummary,
    pub parents: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitFile {
    pub status: String,
    /// A rename's or copy's previous name.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub old_path: Option<String>,
    /// For a rename or copy, the new name.
    pub path: String,
}

/// A ref pointing at a commit: kind is "head", "local", "remote" or "tag".
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitRef {
    /// Short name: "main", "origin/main", "v1.2.0", or "HEAD" when detached.
    pub name: String,
    #[cfg_attr(test, ts(type = "'head' | 'local' | 'remote' | 'tag'"))]
    pub kind: &'static str,
    /// The local branch HEAD points at.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub current: Option<bool>,
}

/// A commit of the History graph: every branch, remote and tag, newest first.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct GraphCommit {
    #[serde(flatten)]
    pub commit: CommitSummary,
    pub parents: Vec<String>,
    pub refs: Vec<CommitRef>,
    /// Not reachable from any remote-tracking ref: never pushed. Left out when
    /// the repository has no remote.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub unpublished: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitStats {
    pub additions: u64,
    pub deletions: u64,
    pub files: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CommitSummaryWithStats {
    #[serde(flatten)]
    pub commit: CommitSummary,
    #[serde(flatten)]
    pub stats: CommitStats,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FileTimelineEntry {
    #[serde(flatten)]
    pub commit: CommitSummary,
    pub additions: u64,
    pub deletions: u64,
    /// The file's name in this commit: --follow goes past renames.
    pub path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitFileStat {
    pub path: String,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
    pub binary: bool,
}

/// Commits on `head` that `base` does not have, newest first.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct CommitRange {
    pub commits: Vec<CommitSummary>,
    /// Full count: `commits` is capped.
    pub total: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BlameCommit {
    pub hash: String,
    pub short_hash: String,
    pub author_name: String,
    /// ISO date of the authoring.
    pub date: String,
    pub summary: String,
    /// Lines not committed yet (the all-zero hash git uses for the working tree).
    pub uncommitted: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BlameLine {
    /// 1-based line number in the blamed version.
    pub line: u64,
    pub content: String,
    pub hash: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FileBlame {
    pub path: String,
    /// The revision blamed, or null for the working tree.
    pub rev: Option<String>,
    pub lines: Vec<BlameLine>,
    /// By hash, in the order they first appear.
    #[serde(serialize_with = "by_hash")]
    #[cfg_attr(test, ts(as = "std::collections::HashMap<String, BlameCommit>"))]
    pub commits: Vec<BlameCommit>,
    pub total_lines: usize,
    /// Only the first lines were kept (very large files).
    pub truncated: bool,
}

fn by_hash<S: Serializer>(commits: &[BlameCommit], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_map(commits.iter().map(|commit| (&commit.hash, commit)))
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct TagInfo {
    pub name: String,
    /// Commit the tag points at (peeled for annotated tags).
    pub target: String,
    pub short_target: String,
    pub date: String,
    pub annotated: bool,
    /// First line of the annotation, empty for lightweight tags.
    pub message: String,
}

/// One step of a reorganization: action is pick, reword, squash, fixup or drop.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RebaseStep {
    pub hash: String,
    #[cfg_attr(test, ts(type = "'pick' | 'reword' | 'squash' | 'fixup' | 'drop'"))]
    pub action: String,
    /// New message for reword; optional combined message for squash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub message: Option<String>,
}

/// Why a plan does not fit the local commits.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum RebasePlanProblem {
    Unknown { hash: String },
    Ambiguous { hash: String },
    Duplicate { hash: String },
    Missing { hashes: Vec<String> },
    SquashFirst,
    NothingKept,
    EmptyMessage { hash: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum LocalRebaseBlock {
    Detached,
    Dirty,
    OperationInProgress,
    Merges,
    Root,
    TooFew,
    TooMany,
}

impl LocalRebaseBlock {
    fn reason(self) -> Msg {
        match self {
            LocalRebaseBlock::Detached => msg!("git.rebaseBlockReason.detached"),
            LocalRebaseBlock::Dirty => msg!("git.rebaseBlockReason.dirty"),
            LocalRebaseBlock::OperationInProgress => msg!("git.rebaseBlockReason.operationInProgress"),
            LocalRebaseBlock::Merges => msg!("git.rebaseBlockReason.merges"),
            LocalRebaseBlock::Root => msg!("git.rebaseBlockReason.root"),
            LocalRebaseBlock::TooFew => msg!("git.rebaseBlockReason.tooFew"),
            LocalRebaseBlock::TooMany => msg!("git.rebaseBlockReason.tooMany"),
        }
    }
}

/// The commits the app lets the user reorganize: those of the current branch
/// that no remote has yet, so a reorganization never rewrites shared history.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalRebaseInfo {
    pub branch: Option<String>,
    pub head: Option<String>,
    /// Parent of the oldest local commit; the new history is rebuilt on it.
    pub base: Option<String>,
    /// Oldest first, the order a rebase replays them.
    pub commits: Vec<CommitSummary>,
    pub blocked: Option<LocalRebaseBlock>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct LocalRebaseResult {
    pub new_head: String,
    /// Commits on the branch after the reorganization (from the base).
    pub commit_count: u64,
}

/// One local branch at a glance — when it last moved and how it sits against its upstream.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct BranchOverview {
    pub name: String,
    pub is_current: bool,
    /// Committer date of the tip, ISO 8601.
    pub date: String,
    pub subject: String,
    pub upstream: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    /// The upstream was deleted on the remote.
    pub gone: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ChurnPoint {
    pub date: String,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct FileHotspot {
    pub path: String,
    pub commits: u64,
    pub additions: u64,
    pub deletions: u64,
}

/// Line churn of a period: one point per commit plus the files touched most often.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RepoChurn {
    pub commits: Vec<ChurnPoint>,
    pub hotspots: Vec<FileHotspot>,
    pub truncated: bool,
}

/// One commit search_history found, and why.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct HistorySearchHit {
    pub commit: CommitSummary,
    /// The commit message mentions a term.
    pub by_message: bool,
    /// Files the commit changed under the paths the terms named.
    pub files: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct HistorySearchResult {
    pub terms: Vec<String>,
    /// Folders (ending in "/") and files whose names match a term: the paths searched.
    pub paths: Vec<String>,
    /// More paths matched than were searched.
    pub paths_cut: bool,
    pub hits: Vec<HistorySearchHit>,
}

// --- Parsing git's output ----------------------------------------------------

/// Parses `%D` from a log run with `--decorate=full`:
///   "HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1.0"
/// Full ref names keep a branch called "origin/x" from being mistaken for a
/// remote one. Symbolic remote HEADs, the stash and notes are left out.
pub fn parse_decorations(raw: &str) -> Vec<CommitRef> {
    let mut refs = Vec::new();
    for part in raw.split(", ").map(str::trim).filter(|part| !part.is_empty()) {
        if part == "HEAD" {
            refs.push(CommitRef { name: "HEAD".into(), kind: "head", current: None });
            continue;
        }
        let (name, current) = match part.strip_prefix("HEAD -> ") {
            Some(rest) => (rest, true),
            None => (part, false),
        };
        if let Some(tag) = name.strip_prefix("tag: ") {
            refs.push(CommitRef { name: tag.strip_prefix("refs/tags/").unwrap_or(tag).into(), kind: "tag", current: None });
        } else if let Some(local) = name.strip_prefix("refs/heads/") {
            refs.push(CommitRef { name: local.into(), kind: "local", current: current.then_some(true) });
        } else if let Some(short) = name.strip_prefix("refs/remotes/") {
            if !short.ends_with("/HEAD") {
                refs.push(CommitRef { name: short.into(), kind: "remote", current: None });
            }
        }
    }
    // Current branch first, then local, remote, tags: the order the eye scans.
    let rank = |kind: &str| ["head", "local", "remote", "tag"].iter().position(|k| *k == kind);
    refs.sort_by_key(|r| (r.current != Some(true), rank(r.kind)));
    refs
}

/// `new Date(seconds * 1000).toISOString()`.
fn iso_from_unix_seconds(value: &str) -> AppResult<String> {
    let invalid = || AppError::raw("Invalid time value");
    let trimmed = value.trim();
    let seconds: f64 = if trimmed.is_empty() { 0.0 } else { trimmed.parse().map_err(|_| invalid())? };
    let millis = (seconds * 1000.0).trunc();
    if !millis.is_finite() {
        return Err(invalid());
    }
    let at = OffsetDateTime::from_unix_timestamp_nanos(millis as i128 * 1_000_000).map_err(|_| invalid())?;
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        at.year(),
        u8::from(at.month()),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.millisecond()
    ))
}

/// Parses `git blame --porcelain`. Commit headers appear only on a hash's
/// first line. The commits come in the order they first appear.
pub fn parse_blame_porcelain(stdout: &str) -> AppResult<(Vec<BlameLine>, Vec<BlameCommit>)> {
    // 40 hex digits, or 64 in a SHA-256 repository.
    static HEADER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^([0-9a-f]{40}(?:[0-9a-f]{24})?) [0-9]+ ([0-9]+)(?: [0-9]+)?$").unwrap());
    let mut lines = Vec::new();
    let mut commits: Vec<BlameCommit> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    // The commit (by position in `commits`) and line number the next content row belongs to.
    let mut current: Option<(usize, u64)> = None;

    for row in stdout.split('\n') {
        if let Some(content) = row.strip_prefix('\t') {
            if let Some((at, line)) = current.take() {
                let content = content.strip_suffix('\r').unwrap_or(content);
                lines.push(BlameLine { line, content: content.into(), hash: commits[at].hash.clone() });
            }
            continue;
        }
        if let Some(header) = HEADER.captures(row) {
            let hash = &header[1];
            let at = *index.entry(hash.to_string()).or_insert_with(|| {
                commits.push(BlameCommit {
                    hash: hash.into(),
                    short_hash: hash[..7].into(),
                    author_name: String::new(),
                    date: String::new(),
                    summary: String::new(),
                    // Not yet committed lines carry the all-zero hash, of either length.
                    uncommitted: hash.chars().all(|c| c == '0'),
                });
                commits.len() - 1
            });
            current = Some((at, header[2].parse().unwrap_or(0)));
            continue;
        }
        let Some((at, _)) = current else { continue };
        let commit = &mut commits[at];
        let (key, value) = row.split_once(' ').unwrap_or((row, ""));
        match key {
            "author" => commit.author_name = value.into(),
            "author-time" => commit.date = iso_from_unix_seconds(value)?,
            "summary" => commit.summary = value.into(),
            _ => {}
        }
    }
    Ok((lines, commits))
}

/// Sums `--numstat` lines ("12\t3\tpath", "-\t-\tbinary").
pub fn sum_numstat(block: &str) -> CommitStats {
    let mut stats = CommitStats::default();
    for line in block.split('\n') {
        let Some(row) = NUMSTAT_ROW.captures(line) else { continue };
        stats.files += 1;
        stats.additions += row[1].parse::<u64>().unwrap_or(0);
        stats.deletions += row[2].parse::<u64>().unwrap_or(0);
    }
    stats
}

/// Checks a plan against the local commits (oldest first) and expands short
/// hashes to full ones. Every local commit must appear exactly once, so an
/// omission can never silently drop work. The UI runs the same check.
pub fn validate_rebase_plan(steps: &[RebaseStep], local_hashes: &[String]) -> Result<Vec<RebaseStep>, RebasePlanProblem> {
    let mut resolved = Vec::new();
    let mut seen = HashSet::new();
    for step in steps {
        let prefix = step.hash.to_lowercase();
        let matches: Vec<&String> = local_hashes.iter().filter(|h| h.starts_with(&prefix)).collect();
        let hash = match matches.as_slice() {
            [] => return Err(RebasePlanProblem::Unknown { hash: step.hash.clone() }),
            [one] => (*one).clone(),
            _ => return Err(RebasePlanProblem::Ambiguous { hash: step.hash.clone() }),
        };
        if !seen.insert(hash.clone()) {
            return Err(RebasePlanProblem::Duplicate { hash: step.hash.clone() });
        }
        if step.action == "reword" && step.message.as_deref().is_none_or(|m| m.trim().is_empty()) {
            return Err(RebasePlanProblem::EmptyMessage { hash: step.hash.clone() });
        }
        resolved.push(RebaseStep { hash, ..step.clone() });
    }
    let missing: Vec<String> = local_hashes.iter().filter(|h| !seen.contains(*h)).cloned().collect();
    if !missing.is_empty() {
        return Err(RebasePlanProblem::Missing { hashes: missing });
    }
    match resolved.iter().find(|s| s.action != "drop") {
        None => Err(RebasePlanProblem::NothingKept),
        Some(first) if first.action == "squash" || first.action == "fixup" => Err(RebasePlanProblem::SquashFirst),
        Some(_) => Ok(resolved),
    }
}

/// `for-each-ref` rows of: name, HEAD marker, ISO date, upstream, track, subject, split by \x1f.
pub fn parse_branch_overview(out: &str) -> Vec<BranchOverview> {
    static AHEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"ahead ([0-9]+)").unwrap());
    static BEHIND: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"behind ([0-9]+)").unwrap());
    let count = |pattern: &Regex, track: &str| pattern.captures(track).map_or(0, |c| c[1].parse().unwrap_or(0));
    out.split('\n')
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let mut fields = line.split('\x1f');
            let mut next = || fields.next().unwrap_or("");
            let (name, head, date, upstream, track) = (next(), next(), next(), next(), next());
            let subject: Vec<&str> = fields.collect();
            BranchOverview {
                name: name.into(),
                is_current: head.trim() == "*",
                date: date.into(),
                subject: subject.join("\x1f"),
                upstream: (!upstream.is_empty()).then(|| upstream.into()),
                ahead: count(&AHEAD, track),
                behind: count(&BEHIND, track),
                gone: track.contains("gone"),
            }
        })
        .collect()
}

/// `git log -z --numstat --format=\x1e%aI`: one record per commit, its date and
/// a NUL, then a newline and the `--numstat -z` rows (see parse_numstat_z).
/// Returns per-commit totals and the most-touched files.
pub fn parse_churn_log(out: &str, limit: i64) -> RepoChurn {
    let records: Vec<&str> = out.split('\x1e').filter(|record| !record.trim().is_empty()).collect();
    let mut commits = Vec::new();
    let mut files: Vec<FileHotspot> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for record in &records {
        let end = record.find('\0');
        let date = end.map_or(*record, |end| &record[..end]).trim();
        let rows = end.map_or_else(Vec::new, |end| {
            let rest = &record[end + 1..];
            parse_numstat_z(rest.strip_prefix('\n').unwrap_or(rest))
        });
        let (mut additions, mut deletions) = (0, 0);
        for row in rows {
            additions += row.additions;
            deletions += row.deletions;
            match index.get(&row.path) {
                Some(&at) => {
                    files[at].commits += 1;
                    files[at].additions += row.additions;
                    files[at].deletions += row.deletions;
                }
                None => {
                    index.insert(row.path.clone(), files.len());
                    files.push(FileHotspot { path: row.path, commits: 1, additions: row.additions, deletions: row.deletions });
                }
            }
        }
        commits.push(ChurnPoint { date: date.into(), additions, deletions });
    }
    files.sort_by(|a, b| b.commits.cmp(&a.commits).then((b.additions + b.deletions).cmp(&(a.additions + a.deletions))));
    files.truncate(HOTSPOT_COUNT);
    RepoChurn { commits, hotspots: files, truncated: records.len() as i64 >= limit }
}

/// Parses `git worktree list --porcelain`: one block per worktree, separated by
/// blank lines; the first block is the main worktree. `is_current` is left to
/// the caller, which knows the folder that is open.
pub fn parse_worktree_list(porcelain: &str) -> Vec<WorktreeInfo> {
    static BLOCKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n\r?\n").unwrap());
    let mut worktrees = Vec::new();
    for block in BLOCKS.split(porcelain) {
        let (mut path, mut head, mut branch) = ("", "", None);
        let (mut locked, mut missing) = (false, false);
        for line in LINE_BREAK.split(block) {
            if let Some(value) = line.strip_prefix("worktree ") {
                path = value;
            } else if let Some(value) = line.strip_prefix("HEAD ") {
                head = value;
            } else if let Some(value) = line.strip_prefix("branch ") {
                branch = Some(value.strip_prefix("refs/heads/").unwrap_or(value).to_string());
            } else if line == "locked" || line.starts_with("locked ") {
                locked = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                missing = true;
            }
        }
        if !path.is_empty() {
            let is_main = worktrees.is_empty();
            worktrees.push(WorktreeInfo { path: path.into(), branch, head: head.into(), is_main, locked, missing, is_current: false });
        }
    }
    worktrees
}

/// A branch open in another worktree, from git's refusal to touch it.
#[derive(Clone, Debug, PartialEq)]
pub struct WorktreeConflict {
    pub branch: String,
    pub path: String,
}

/// Branch and folder from git's refusal to touch a branch open in another
/// worktree, or None for any other message. Covers checkout ("'x' is already
/// used by worktree at 'p'", older gits: "is already checked out at") and
/// delete ("cannot delete branch 'x' used by worktree at 'p'"). Expects git's
/// untranslated output.
pub fn parse_worktree_conflict(message: &str) -> Option<WorktreeConflict> {
    // Names may hold apostrophes: the branch runs to the last quote before the
    // phrase (branch names have no spaces), the folder to the quote ending the line.
    static CONFLICT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?imR)'(\S+)'\s+(?:is already\s+)?(?:used by worktree|checked out) at '(.+)'\s*$").unwrap()
    });
    CONFLICT.captures(message).map(|found| WorktreeConflict { branch: found[1].into(), path: found[2].into() })
}

/// Files listed under git's "would be overwritten by checkout:" headers
/// (tracked changes and untracked files alike), or None when the failure is
/// something else. Expects git's untranslated output (LC_ALL=C).
pub fn parse_checkout_blockers(stderr: &str) -> Option<Vec<String>> {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"would be overwritten by checkout:\s*$").unwrap());
    let mut files = Vec::new();
    let (mut in_list, mut matched) = (false, false);
    for line in LINE_BREAK.split(stderr) {
        if HEADER.is_match(line) {
            in_list = true;
            matched = true;
        } else if in_list && line.starts_with('\t') {
            files.push(line.trim().to_string());
        } else {
            in_list = false;
        }
    }
    matched.then_some(files)
}

// --- History search: which terms, and which paths they name ------------------

const MAX_TERMS: usize = 10;
/// Below this, a term only matches a whole word: "ai" must not match "maintain".
const PREFIX_FROM: usize = 4;
pub const MAX_SEARCH_PATHS: usize = 80;

/// "ai, assistant\ngitin" → ["ai", "assistant", "gitin"]: lower case, no repeats, at least 2 characters.
pub fn search_terms(text: &str) -> Vec<String> {
    static SEPARATORS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[,;\n]+").unwrap());
    let mut terms: Vec<String> = Vec::new();
    for term in SEPARATORS.split(text).map(|term| term.trim().to_lowercase()).filter(|term| js::len(term) >= 2) {
        if !terms.contains(&term) {
            terms.push(term);
        }
    }
    terms.truncate(MAX_TERMS);
    terms
}

const ACCENTED: [(char, &str); 7] =
    [('a', "áàâãäå"), ('e', "éèêë"), ('i', "íìîï"), ('o', "óòôõö"), ('u', "úùûü"), ('c', "ç"), ('n', "ñ")];

/// An extended regular expression for git's --grep that finds the term with or
/// without accents: "histórico" → "hist(o|ó|ò|…)rico". Alternation, not a
/// bracket: git's regex reads bytes, and an accented letter is two.
pub fn accent_insensitive_pattern(term: &str) -> String {
    js::fold_accents(term)
        .chars()
        .map(|c| {
            let lower: String = c.to_lowercase().collect();
            let variants = ACCENTED.iter().find(|(base, _)| lower.chars().eq([*base])).map(|(_, variants)| *variants);
            match variants {
                None if ".*+?^${}()|[]\\".contains(c) => format!("\\{c}"),
                None => c.to_string(),
                Some(variants) => {
                    let upper = variants.to_uppercase();
                    let options: Vec<String> =
                        std::iter::once(lower).chain(variants.chars().chain(upper.chars()).map(String::from)).collect();
                    format!("({})", options.join("|"))
                }
            }
        })
        .collect()
}

/// Words of any text, camelCase and snake_case split, accents off: "Gitin's AiChatView" → ["gitin", "s", "ai", "chat", "view"].
pub fn text_words(text: &str) -> Vec<String> {
    static LOWER_UPPER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\p{Ll}|\p{N})(\p{Lu})").unwrap());
    static ACRONYM_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\p{Lu}+)(\p{Lu}\p{Ll})").unwrap());
    static NON_WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^\p{L}\p{N}]+").unwrap());
    let folded = js::fold_accents(text);
    let split = LOWER_UPPER.replace_all(&folded, "${1} ${2}");
    let split = ACRONYM_WORD.replace_all(&split, "${1} ${2}");
    NON_WORD.split(&split).map(str::to_lowercase).filter(|word| !word.is_empty()).collect()
}

/// The name without its last extension: "a.test.ts" → "a.test"; ".x" → "".
fn strip_extension(name: &str) -> &str {
    match name.rfind('.') {
        Some(dot) if dot + 1 < name.len() => &name[..dot],
        _ => name,
    }
}

/// The words of one path segment, extension left out: "AiChatView.tsx" → ["ai", "chat", "view"].
pub fn segment_words(segment: &str) -> Vec<String> {
    text_words(strip_extension(segment))
}

/// A term is in a list of words when it is one of them, or starts one if it is
/// long enough; a term of several words must find them in a row.
fn words_mention(words: &[String], term: &str) -> bool {
    let wanted = text_words(term);
    if wanted.is_empty() {
        return false;
    }
    let fits = |word: Option<&String>, part: &str| {
        word.is_some_and(|word| word == part || (js::len(part) >= PREFIX_FROM && word.starts_with(part)))
    };
    (0..words.len()).any(|start| wanted.iter().enumerate().all(|(i, part)| fits(words.get(start + i), part)))
}

/// The commit message names a term as a word, not inside another one ("ai" is not in "mais").
pub fn message_mentions(message: &str, terms: &[String]) -> bool {
    let words = text_words(message);
    terms.iter().any(|term| words_mention(&words, term))
}

fn compact(text: &str) -> String {
    js::fold_accents(text).to_lowercase().chars().filter(|&c| !js::is_space(c) && !matches!(c, '.' | '_' | '-')).collect()
}

/// A term names a segment when its words are there in a row ("model picker" in ModelPicker), or it is the whole name.
pub fn term_matches_segment(term: &str, segment: &str) -> bool {
    compact(term) == compact(strip_extension(segment)) || words_mention(&segment_words(segment), term)
}

/// The paths to search for a set of terms: a matching folder stands for
/// everything under it, a matching file for itself, and nothing is listed twice
/// under a folder already taken. Shallowest first, at most `max`. Returns the
/// paths and whether more matched.
pub fn matching_paths(files: &[String], terms: &[String], max: usize) -> (Vec<String>, bool) {
    let mut found: Vec<String> = Vec::new();
    let mut listed: HashSet<String> = HashSet::new();
    // A big repository repeats the same folder names in thousands of paths: each name is judged once.
    let mut judged: HashMap<String, bool> = HashMap::new();
    for file in files {
        let segments: Vec<&str> = file.split('/').collect();
        for (i, segment) in segments.iter().enumerate() {
            let matches = *judged
                .entry(segment.to_string())
                .or_insert_with(|| terms.iter().any(|term| term_matches_segment(term, segment)));
            if !matches {
                continue;
            }
            let path = if i < segments.len() - 1 { format!("{}/", segments[..=i].join("/")) } else { file.clone() };
            if listed.insert(path.clone()) {
                found.push(path);
            }
            break;
        }
    }
    let depth = |path: &str| path.strip_suffix('/').unwrap_or(path).split('/').count();
    found.sort_by(|a, b| depth(a).cmp(&depth(b)).then_with(|| js::locale_compare_variant(a, b)));
    let mut kept: Vec<String> = Vec::new();
    for path in found {
        if !kept.iter().any(|folder| folder.ends_with('/') && path.starts_with(folder.as_str())) {
            kept.push(path);
        }
        // One past the limit is enough to know it was cut.
        if kept.len() > max {
            break;
        }
    }
    let cut = kept.len() > max;
    kept.truncate(max);
    (kept, cut)
}

// --- Helpers -----------------------------------------------------------------

fn log_format(extra: &[&str]) -> String {
    LOG_FORMAT_FIELDS.iter().chain(extra).copied().collect::<Vec<_>>().join(&FS.to_string())
}

/// Git's messages in English, which the parsers read.
fn c_locale() -> HashMap<String, String> {
    HashMap::from([("LC_ALL".into(), "C".into()), ("LANGUAGE".into(), "C".into())])
}

/// Same folder, whatever the slashes, trailing separator or (on Windows/macOS) case.
fn same_folder(a: &str, b: &str) -> bool {
    let norm = |path: &str| {
        let normalized = paths::normalize(path);
        let trimmed = normalized.trim_end_matches(['/', '\\']);
        if cfg!(target_os = "linux") {
            trimmed.to_string()
        } else {
            trimmed.to_lowercase()
        }
    };
    norm(a) == norm(b)
}

/// The fields of one log record, as a commit plus every field for the caller's extras.
fn split_commit(record: &str) -> (CommitSummary, Vec<&str>) {
    let fields: Vec<&str> = record.split(FS).collect();
    let field = |i: usize| fields.get(i).copied().unwrap_or("").to_string();
    let commit = CommitSummary {
        hash: field(0),
        short_hash: field(1),
        author_name: field(2),
        author_email: field(3),
        date: field(4),
        summary: field(5),
        body: field(6).trim().to_string(),
    };
    (commit, fields)
}

fn parents_of(field: Option<&&str>) -> Vec<String> {
    field.map_or_else(Vec::new, |parents| parents.split_whitespace().map(String::from).collect())
}

/// The non-empty records of a `--pretty=format:...%x1e` log, each without the
/// newline git puts between records.
fn log_records(stdout: &str) -> impl Iterator<Item = &str> {
    stdout.split(RS).map(|record| record.strip_prefix('\n').unwrap_or(record)).filter(|record| !record.trim().is_empty())
}

fn parse_commit_records(stdout: &str) -> Vec<CommitSummary> {
    log_records(stdout).map(|record| split_commit(record).0).collect()
}

/// Records of `--pretty=format:%x1e<fields>%x1d` followed by per-commit output (numstat, names).
fn parse_stat_records(stdout: &str) -> Vec<(CommitSummary, String)> {
    stdout
        .split(RS)
        .filter(|record| record.contains(GS))
        .map(|record| {
            let mut parts = record.split(GS);
            let head = parts.next().unwrap_or("");
            let stat = parts.next().unwrap_or("");
            (split_commit(head.strip_prefix('\n').unwrap_or(head)).0, stat.to_string())
        })
        .collect()
}

// --- Branches and worktrees --------------------------------------------------

pub async fn get_branches(cwd: &Path) -> AppResult<Vec<BranchInfo>> {
    // %(worktreepath) names the folder each branch is checked out in: this one
    // for the current branch, another worktree's for a branch git will refuse
    // to check out here.
    let with_worktree = format!("--format=%(HEAD){FS}%(refname){FS}%(worktreepath)");
    let mut result = super::read(&["branch", with_worktree.as_str()], cwd).await?;
    // %(worktreepath) needs git 2.23+; older ones still list the branches, just
    // without knowing which are open elsewhere.
    if !result.ok() && result.stderr.contains("worktreepath") {
        let plain = format!("--format=%(HEAD){FS}%(refname)");
        result = super::read(&["branch", plain.as_str()], cwd).await?;
    }
    let result = check(result, &["branch"])?;
    let rows: Vec<(String, bool, String)> = result
        .stdout
        .split('\n')
        .filter_map(|line| {
            let mut fields = line.split(FS);
            let head = fields.next().unwrap_or("");
            // With HEAD detached git lists it too, as "(HEAD detached at abc123)": not a branch.
            let name = fields.next().unwrap_or("").strip_prefix("refs/heads/")?.to_string();
            Some((name, head == "*", fields.next().unwrap_or("").to_string()))
        })
        .collect();
    Ok(blocking(move || {
        rows.into_iter()
            .map(|(name, is_current, worktree)| {
                if is_current || worktree.is_empty() {
                    return BranchInfo { name, is_current, worktree_path: None, worktree_missing: None };
                }
                let path = paths::normalize(&worktree);
                let missing = !Path::new(&path).exists();
                BranchInfo { name, is_current, worktree_path: Some(path), worktree_missing: Some(missing) }
            })
            .collect()
    })
    .await)
}

/// Every worktree of the repository open at `cwd`, the main one first.
pub async fn list_worktrees(cwd: &Path) -> AppResult<Vec<WorktreeInfo>> {
    let (list, top) = tokio::join!(
        super::read(&["worktree", "list", "--porcelain"], cwd),
        super::read(&["rev-parse", "--show-toplevel"], cwd)
    );
    let (list, top) = (list?, top?);
    let list = check(list, &["worktree", "list"])?;
    let current = if top.ok() { top.stdout.trim().to_string() } else { cwd.to_string_lossy().into_owned() };
    let worktrees = parse_worktree_list(&list.stdout);
    Ok(blocking(move || {
        worktrees
            .into_iter()
            .map(|mut worktree| {
                worktree.path = paths::normalize(&worktree.path);
                worktree.is_current = same_folder(&worktree.path, &current);
                // git flags a worktree prunable once its folder is gone; check the disk too.
                worktree.missing = worktree.missing || !Path::new(&worktree.path).exists();
                worktree
            })
            .collect()
    })
    .await)
}

/// `git worktree prune`: forgets worktrees whose folder was deleted, which frees
/// their branches for checkout here. Locked worktrees are kept. Returns the
/// folders it forgot.
pub async fn prune_worktrees(cwd: &Path) -> AppResult<Vec<String>> {
    let before = list_worktrees(cwd).await?;
    let args = ["worktree", "prune"];
    check(super::run(&args, cwd, GitOptions::default()).await?, &args)?;
    let after: HashSet<String> = list_worktrees(cwd).await?.into_iter().map(|worktree| worktree.path).collect();
    Ok(before.into_iter().filter(|worktree| !after.contains(&worktree.path)).map(|worktree| worktree.path).collect())
}

pub async fn create_branch(name: &str, cwd: &Path, checkout: bool, from: Option<&str>) -> AppResult<()> {
    assert_not_option(name, msg!("git.optionLabel.branchName"))?;
    let from = from.filter(|from| !from.is_empty());
    if let Some(from) = from {
        assert_not_option(from, msg!("git.optionLabel.sourceBranch"))?;
    }
    let _turn = super::lock(cwd).await;
    if checkout {
        super::ops::assert_no_operation(cwd).await?;
    }
    let mut args = if checkout { vec!["checkout", KEEP_IGNORED, "-b", name] } else { vec!["branch", name] };
    if let Some(from) = from {
        // From origin/main git would make that the new branch's upstream, and
        // its push would be refused (or land on main).
        args.extend(["--no-track", from]);
    }
    check(super::exec(&args, cwd, GitOptions::default()).await?, &args)?;
    Ok(())
}

/// Remote-tracking branches (origin/foo), minus the symbolic origin/HEAD. Used
/// to offer branches that exist on the remote but were never checked out here.
pub async fn get_remote_branches(cwd: &Path) -> AppResult<Vec<String>> {
    let result = super::read(&["branch", "-r", "--format=%(refname:lstrip=2)%09%(symref)"], cwd).await?;
    let result = check(result, &["branch", "-r"])?;
    Ok(result
        .stdout
        .split('\n')
        .filter_map(|line| {
            let mut fields = line.split('\t');
            let (name, symref) = (fields.next().unwrap_or(""), fields.next().unwrap_or(""));
            (!name.is_empty() && symref.is_empty() && name.contains('/')).then(|| name.to_string())
        })
        .collect())
}

/// Creates the local branch tracking `remote_branch` (`origin/feature`) and
/// switches to it. `git checkout --track` names the local branch after the
/// part following the first slash, so `upstream/main` would collide with an
/// existing `main` and be refused. In that case the local branch keeps the
/// full remote name (`upstream/main`), which is a different ref. `origin/*`
/// keeps the old refusal: a local `feature` already is that branch.
pub async fn checkout_remote_branch(remote_branch: &str, cwd: &Path) -> AppResult<SwitchBranchResult> {
    assert_not_option(remote_branch, msg!("git.optionLabel.remoteBranch"))?;
    let (remote_name, short) = remote_branch.split_once('/').unwrap_or(("", remote_branch));
    let short_taken = short != remote_branch && ref_exists(cwd, &format!("refs/heads/{short}")).await?;
    if short_taken && remote_name != "origin" {
        if ref_exists(cwd, &format!("refs/heads/{remote_branch}")).await? {
            return run_checkout(&["checkout", KEEP_IGNORED, remote_branch], cwd).await;
        }
        // The start point is the full remote-tracking ref, so a local name equal
        // to `upstream/main` is not read as the remote ref itself.
        let start = format!("refs/remotes/{remote_branch}");
        return run_checkout(&["checkout", KEEP_IGNORED, "-b", remote_branch, "--track", &start], cwd).await;
    }
    run_checkout(&["checkout", KEEP_IGNORED, "--track", remote_branch], cwd).await
}

/// Without it git replaces an ignored file (a .env) that the other branch
/// tracks, and what it had is nowhere else.
const KEEP_IGNORED: &str = "--no-overwrite-ignore";

/// A checkout blocked by local changes comes back as data, not an error, so the
/// UI can offer to stash them. LC_ALL=C keeps git's message in English, which
/// is what parse_checkout_blockers reads; any other failure is an error.
async fn run_checkout(args: &[&str], cwd: &Path) -> AppResult<SwitchBranchResult> {
    // Git's warning when commits made on no branch are left; it lists them, the last one first.
    static LEFT_BEHIND: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Warning: you are leaving [^:]+:\s+([0-9a-f]+) ").unwrap());
    let _turn = super::lock(cwd).await;
    super::ops::assert_no_operation(cwd).await?;
    let result = super::exec(args, cwd, GitOptions::env(c_locale())).await?;
    if result.ok() {
        let left_behind = LEFT_BEHIND.captures(&result.stderr).map(|found| found[1].to_string());
        return Ok(SwitchBranchResult { left_behind, ..SwitchBranchResult::switched() });
    }
    if let Some(files) = parse_checkout_blockers(&result.stderr) {
        // The offer to stash them would not help: a stash leaves ignored files where they are.
        if let Some(path) = super::ops::first_ignored_file(cwd, &files).await? {
            bail!(msg!("git.ignoredWouldOverwrite", path));
        }
        return Ok(SwitchBranchResult { switched: false, blocking_files: Some(files), worktree_path: None, left_behind: None });
    }
    if let Some(conflict) = parse_worktree_conflict(&result.stderr) {
        return Ok(SwitchBranchResult { switched: false, blocking_files: None, worktree_path: Some(paths::normalize(&conflict.path)), left_behind: None });
    }
    check(result, args)?;
    Ok(SwitchBranchResult::switched())
}

/// `-d` refuses a branch that is not merged into its upstream/HEAD, which is the
/// safety net the UI relies on; `force` (-D) is only sent after the user
/// explicitly confirms losing those commits.
pub async fn delete_branch(name: &str, cwd: &Path, force: bool) -> AppResult<()> {
    assert_not_option(name, msg!("git.optionLabel.branchName"))?;
    let args = ["branch", if force { "-D" } else { "-d" }, name];
    check(super::run(&args, cwd, GitOptions::default()).await?, &args)?;
    Ok(())
}

pub async fn rename_branch(old_name: &str, new_name: &str, cwd: &Path) -> AppResult<()> {
    assert_not_option(old_name, msg!("git.optionLabel.branchName"))?;
    assert_not_option(new_name, msg!("git.optionLabel.newBranchName"))?;
    let _turn = super::lock(cwd).await;
    // Changing only the case, git finds the old name's file where the disk
    // ignores case and says the new one exists: forced, unless it really does.
    let only_case = old_name != new_name && old_name.to_lowercase() == new_name.to_lowercase();
    let names = super::read(&["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], cwd).await?.stdout;
    let force = only_case && !names.lines().any(|name| name == new_name);
    let args = ["branch", if force { "-M" } else { "-m" }, old_name, new_name];
    check(super::exec(&args, cwd, GitOptions::default()).await?, &args)?;
    // The remote branch keeps the old name, and git refuses to push to a name
    // that differs (push.default=simple): without the upstream, the UI offers
    // to publish the new one.
    let target = ["for-each-ref", "--format=%(upstream:remoteref)%00%(push)", &format!("refs/heads/{new_name}")];
    if super::read(&target, cwd).await?.stdout.trim_end() == format!("refs/heads/{old_name}\0") {
        let args = ["branch", "--unset-upstream", new_name];
        check(super::exec(&args, cwd, GitOptions::default()).await?, &args)?;
    }
    Ok(())
}

/// Removes the branch from origin (e.g. after its pull request was merged).
/// With `expected_tip`, only while origin still has exactly that commit: a push
/// made after the last fetch makes git refuse instead of deleting it unseen.
pub async fn delete_remote_branch(ctx: &Ctx, name: &str, cwd: &Path, expected_tip: Option<&str>) -> AppResult<()> {
    static GONE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)remote ref does not exist").unwrap());
    assert_not_option(name, msg!("git.optionLabel.branchName"))?;
    let env = super::sync::origin_auth_env(ctx, cwd).await?;
    let lease = expected_tip.filter(|tip| !tip.is_empty()).map(|tip| format!("--force-with-lease=refs/heads/{name}:{tip}"));
    // In full: with the branch already gone there, the short name would delete a tag called the same.
    let remote_ref = format!("refs/heads/{name}");
    let mut args = vec!["push"];
    args.extend(lease.as_deref());
    args.extend(["origin", "--delete", &remote_ref]);
    let result = super::run(&args, cwd, GitOptions::env(env.clone())).await?;
    // A missing branch breaks the lease just like a moved one: 2 is "no such ref there".
    let gone = !result.ok()
        && (GONE.is_match(&result.stderr)
            || result.stderr.contains("(stale info)")
                && super::read_with(&["ls-remote", "--exit-code", "origin", &remote_ref], cwd, GitOptions::env(env)).await?.exit_code == Some(2));
    // Already gone there (GitHub deletes merged branches): only the stale origin/<name> is left.
    if gone {
        super::run(&["branch", "-d", "-r", &format!("origin/{name}")], cwd, GitOptions::default()).await?;
        return Ok(());
    }
    check(result, &args)?;
    Ok(())
}

pub async fn switch_branch(name: &str, cwd: &Path) -> AppResult<SwitchBranchResult> {
    assert_not_option(name, msg!("git.optionLabel.branchName"))?;
    // The trailing -- makes git take the name as a branch only: without it, a
    // name that is also a file or folder restores that path from the index
    // (dropping its uncommitted edits) and exits 0 without switching.
    run_checkout(&["checkout", KEEP_IGNORED, name, "--"], cwd).await
}

// --- Log, commits and history search -----------------------------------------

/// Commits whose message has a term as a word, newest first, `wanted` at most,
/// or git's failure. git's --grep finds a term anywhere ("ai" in "mais"): it
/// gathers candidates, with or without accents, and message_mentions keeps the
/// words. A window full of candidates that aren't grows fourfold, so a common
/// word inside others never hides the commit that has it; going deeper costs
/// about one more walk.
async fn commits_mentioning(cwd: &Path, terms: &[String], wanted: i64) -> AppResult<(Vec<CommitSummary>, Option<GitResult>)> {
    let grep: Vec<String> = ["-i".to_string(), "-E".to_string()]
        .into_iter()
        .chain(terms.iter().map(|term| format!("--grep={}", accent_insensitive_pattern(term))))
        .collect();
    let pretty = format!("--pretty=format:{}{RS}", log_format(&[]));
    let mut window = wanted * 5;
    loop {
        let mut args = vec!["log".to_string(), "-n".into(), window.to_string()];
        args.extend(grep.iter().cloned());
        args.extend([pretty.clone(), "HEAD".into(), "--".into()]);
        let result = super::read(&args, cwd).await?;
        if !result.ok() {
            return Ok((Vec::new(), Some(result)));
        }
        let candidates = parse_commit_records(&result.stdout);
        let scanned = candidates.len() as i64;
        let commits: Vec<CommitSummary> = candidates
            .into_iter()
            .filter(|commit| message_mentions(&format!("{}\n{}", commit.summary, commit.body), terms))
            .collect();
        // Fewer candidates than the window: git went through the whole history.
        if commits.len() as i64 >= wanted || scanned < window {
            return Ok((commits.into_iter().take(wanted.max(0) as usize).collect(), None));
        }
        window *= 4;
    }
}

/// search_history's heavy lifting: commits of the current branch that mention a
/// term in their message, or changed a folder or file whose name is one. The
/// model sends only the words; the paths are found here, from the repository's
/// own file list. Newest first.
pub async fn search_history(cwd: &Path, query: &str, limit: i64) -> AppResult<HistorySearchResult> {
    let terms = search_terms(query);
    if terms.is_empty() {
        return Ok(HistorySearchResult { terms, paths: Vec::new(), paths_cut: false, hits: Vec::new() });
    }
    let (paths, cut) = matching_paths(&super::ops::list_repo_files(cwd, None, false).await?, &terms, MAX_SEARCH_PATHS);
    // Twice the limit from each side: merged and cut to the newest, neither crowds out the other.
    let path_args: Option<Vec<String>> = (!paths.is_empty()).then(|| {
        let pretty = format!("--pretty=format:{RS}{}{GS}", log_format(&[]));
        // core.quotePath=false: "ai/histórico.ts" comes as is, not as "ai/hist\303\263rico.ts".
        let head = ["-c", "core.quotePath=false", "log", "-n", &(limit * 2).to_string(), &pretty, "--name-only", "HEAD", "--"]
            .map(String::from);
        head.into_iter().chain(paths.iter().map(|path| literal_path(path))).collect()
    });
    let by_path = async {
        match &path_args {
            Some(args) => super::read(args, cwd).await.map(Some),
            None => Ok(None),
        }
    };
    let (messages, path_result) = tokio::join!(commits_mentioning(cwd, &terms, limit * 2), by_path);
    let ((by_message, failed), path_result) = (messages?, path_result?);
    for result in [&failed, &path_result].into_iter().flatten() {
        if result.ok() {
            continue;
        }
        if NO_HISTORY_AT_HEAD.is_match(&result.stderr) {
            return Ok(HistorySearchResult { terms, paths, paths_cut: cut, hits: Vec::new() });
        }
        check(result.clone(), &["log"])?;
    }
    let mut hits: Vec<HistorySearchHit> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for commit in by_message {
        index.insert(commit.hash.clone(), hits.len());
        hits.push(HistorySearchHit { commit, by_message: true, files: Vec::new() });
    }
    for (commit, stat) in path_result.map(|result| parse_stat_records(&result.stdout)).unwrap_or_default() {
        let files: Vec<String> = stat.split('\n').map(str::trim).filter(|line| !line.is_empty()).map(String::from).collect();
        // A merge lists no files of its own: it only brought in commits that are listed themselves.
        if files.is_empty() {
            continue;
        }
        match index.get(&commit.hash) {
            Some(&at) => hits[at].files = files,
            None => {
                index.insert(commit.hash.clone(), hits.len());
                hits.push(HistorySearchHit { commit, by_message: false, files });
            }
        }
    }
    // %aI carries each author's offset: compared as text, 22:00-03:00 would come before 00:30+00:00 of the next day.
    let moment = |hit: &HistorySearchHit| OffsetDateTime::parse(&hit.commit.date, &Rfc3339).map_or(i128::MIN, |at| at.unix_timestamp_nanos());
    hits.sort_by_key(|hit| Reverse(moment(hit)));
    hits.truncate(limit.max(0) as usize);
    Ok(HistorySearchResult { terms, paths, paths_cut: cut, hits })
}

pub async fn get_log(cwd: &Path, limit: i64, path: Option<&str>) -> AppResult<Vec<CommitSummary>> {
    let mut args = vec!["log".to_string(), format!("--pretty=format:{}{RS}", log_format(&[])), "-n".into(), limit.to_string()];
    if let Some(path) = path.map(str::trim).filter(|path| !path.is_empty()) {
        args.extend(["--".to_string(), literal_path(path)]);
    }
    let result = super::read(&args, cwd).await?;
    // Empty repo with no commits yet is not an error condition for the UI.
    if !result.ok() && NO_HISTORY.is_match(&result.stderr) {
        return Ok(Vec::new());
    }
    Ok(parse_commit_records(&check(result, &["log"])?.stdout))
}

pub async fn get_commit_details(cwd: &Path, reference: &str) -> AppResult<Option<CommitDetails>> {
    static NO_SUCH_REF: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)unknown revision|bad revision|ambiguous argument").unwrap());
    // The AI agent's read_commit tool passes a model-chosen ref here with no
    // approval step, and `git show --output=<file>` writes an arbitrary file.
    assert_not_option(reference, msg!("git.labels.commitRef"))?;
    let pretty = format!("--pretty=format:{}{RS}", log_format(&["%P"]));
    // ^{commit}: an annotated tag would print its own message first.
    let result = super::read(&["show", "-s", pretty.as_str(), &format!("{reference}^{{commit}}")], cwd).await?;
    if !result.ok() && NO_SUCH_REF.is_match(&result.stderr) {
        return Ok(None);
    }
    let result = check(result, &["show"])?;
    let record = result.stdout.split(RS).next().unwrap_or("");
    let record = record.strip_prefix('\n').unwrap_or(record);
    if record.trim().is_empty() {
        return Ok(None);
    }
    let (commit, fields) = split_commit(record);
    Ok(Some(CommitDetails { commit, parents: parents_of(fields.get(7)) }))
}

// `git show` on a merge commit produces no diff/name-status by default:
// --diff-merges=first-parent (git >= 2.31) makes it behave like a normal
// commit's diff against its first parent. Older git rejects the flag, so
// fall back to the plain invocation (empty diff for merges, same as before).
async fn run_show_with_merge_diff(args: &[&str], cwd: &Path) -> AppResult<GitResult> {
    static UNKNOWN_FLAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)unknown option|diff-merges").unwrap());
    let with_flag: Vec<&str> = ["show", "--diff-merges=first-parent"].into_iter().chain(args.iter().copied()).collect();
    let result = super::read(&with_flag, cwd).await?;
    if result.ok() || !UNKNOWN_FLAG.is_match(&result.stderr) {
        return Ok(result);
    }
    let plain: Vec<&str> = std::iter::once("show").chain(args.iter().copied()).collect();
    super::read(&plain, cwd).await
}

pub async fn get_commit_files(hash: &str, cwd: &Path) -> AppResult<Vec<CommitFile>> {
    assert_not_option(hash, msg!("git.labels.commitRef"))?;
    let result = check(run_show_with_merge_diff(&["--name-status", "-z", "--pretty=format:", &format!("{hash}^{{commit}}")], cwd).await?, &["show"])?;
    Ok(parse_name_status(&result.stdout))
}

/// Asked for by its new name alone, git shows a renamed file as entirely new.
pub(super) fn is_new_file(diff: &str) -> bool {
    diff.lines().any(|line| line.starts_with("new file mode "))
}

/// The renamed file's part of a diff asked for by both its names: a name that
/// is a folder on the other side brings the files in it along.
pub(super) fn renamed_part(diff: &str) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for line in diff.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            parts.push(String::new());
        }
        if let Some(part) = parts.last_mut() {
            part.push_str(line);
        }
    }
    parts.into_iter().find(|part| part.lines().any(|line| line.starts_with("rename from ")))
}

/// The name `path` had before being renamed.
pub(super) fn renamed_from(files: Vec<CommitFile>, path: &str) -> Option<String> {
    files.into_iter().find(|file| file.path == path && file.status.starts_with('R')).and_then(|file| file.old_path)
}

/// `--name-status -z`. -z: names come raw (no "a\303\247..." quoting of
/// non-ASCII) and a rename is three records (status, old, new) instead of one
/// tab-joined line.
pub(super) fn parse_name_status(output: &str) -> Vec<CommitFile> {
    let parts: Vec<&str> = output.split('\0').collect();
    let part = |i: usize| parts.get(i).copied().unwrap_or("").to_string();
    let mut files = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        let status = parts[i].trim();
        if status.is_empty() {
            i += 1;
        } else if status.starts_with('R') || status.starts_with('C') {
            files.push(CommitFile { status: status.into(), old_path: Some(part(i + 1)), path: part(i + 2) });
            i += 3;
        } else {
            files.push(CommitFile { status: status.into(), old_path: None, path: part(i + 1) });
            i += 2;
        }
    }
    files
}

pub async fn get_commit_patch(cwd: &Path, reference: &str) -> AppResult<String> {
    assert_not_option(reference, msg!("git.labels.commitRef"))?;
    let result = run_show_with_merge_diff(&["-U3", "--pretty=format:", &format!("{reference}^{{commit}}")], cwd).await?;
    Ok(check(result, &["show"])?.stdout)
}

pub async fn get_commit_diff(hash: &str, path: &str, cwd: &Path) -> AppResult<String> {
    assert_not_option(hash, msg!("git.labels.commitRef"))?;
    // Same first-parent handling as get_commit_patch/get_commit_files: a plain
    // `git show` on a merge commit prints no diff at all.
    let literal = literal_path(path);
    let args = ["-U3", "--pretty=format:", hash, "--", &literal];
    let diff = check(run_show_with_merge_diff(&args, cwd).await?, &["show"])?.stdout;
    if !is_new_file(&diff) {
        return Ok(diff);
    }
    let Some(old) = renamed_from(get_commit_files(hash, cwd).await?, path) else { return Ok(diff) };
    let old = literal_path(&old);
    let both = check(run_show_with_merge_diff(&[&args[..], &[&old]].concat(), cwd).await?, &["show"])?.stdout;
    Ok(renamed_part(&both).unwrap_or(diff))
}

// --- History graph, stats, blame, tags, local reorganization -----------------

/// Commits on local branches (or a detached HEAD) that no remote-tracking ref
/// reaches. Asked of git directly: the graph may show only the current branch,
/// whose log need not contain any remote ref to reason from. None when there
/// is no remote, or git could not answer.
async fn get_unpublished_hashes(cwd: &Path) -> AppResult<Option<HashSet<String>>> {
    let remotes = super::read(&["remote"], cwd).await?;
    if !remotes.ok() || remotes.stdout.trim().is_empty() {
        return Ok(None);
    }
    let result = super::read(&["rev-list", "HEAD", "--branches", "--not", "--remotes", "--"], cwd).await?;
    if !result.ok() {
        return Ok(None);
    }
    Ok(Some(result.stdout.split('\n').map(str::trim).filter(|line| !line.is_empty()).map(String::from).collect()))
}

/// History graph source. By default only what is reachable from HEAD: the
/// checked-out branch's own history, so switching branches changes the list.
/// `all_branches` adds every local branch, remote branch and tag, so the graph
/// shows where branches split and meet. `--date-order` keeps parents below all
/// of their children, which the lane layout relies on. The stash is
/// deliberately not a source: its internal commits are not history. A file
/// filter always follows the current branch only. The closing `--`: without it,
/// a folder named `head` makes HEAD ambiguous on Windows and macOS.
pub async fn get_graph_log(cwd: &Path, limit: i64, path: Option<&str>, all_branches: bool) -> AppResult<Vec<GraphCommit>> {
    let pretty = format!("--pretty=format:{}{RS}", log_format(&["%P", "%D"]));
    let mut args: Vec<String> = ["log", "--date-order", "--decorate=full", &pretty, "-n", &limit.to_string()].map(String::from).into();
    if let Some(path) = path.map(str::trim).filter(|path| !path.is_empty()) {
        args.extend(["HEAD".to_string(), "--".into(), literal_path(path)]);
    } else if all_branches {
        args.extend(["--branches", "--remotes", "--tags", "HEAD", "--"].map(String::from));
    } else {
        args.extend(["HEAD".to_string(), "--".into()]);
    }
    let (result, unpublished) = tokio::join!(super::read(&args, cwd), get_unpublished_hashes(cwd));
    let (result, unpublished) = (result?, unpublished?);
    if !result.ok() && NO_HISTORY_AT_HEAD.is_match(&result.stderr) {
        return Ok(Vec::new());
    }
    let result = check(result, &["log"])?;
    Ok(log_records(&result.stdout)
        .map(|record| {
            let (commit, fields) = split_commit(record);
            let refs = parse_decorations(fields.get(8).copied().unwrap_or("").trim());
            let unpublished = unpublished.as_ref().map(|hashes| hashes.contains(&commit.hash));
            GraphCommit { parents: parents_of(fields.get(7)), commit, refs, unpublished }
        })
        .collect())
}

/// Recent commits of the current branch with their +/− totals (numstat, so no locale parsing).
pub async fn get_log_with_stats(cwd: &Path, limit: i64) -> AppResult<Vec<CommitSummaryWithStats>> {
    let pretty = format!("--pretty=format:{RS}{}{GS}", log_format(&[]));
    let result = super::read(&["log", "-n", &limit.to_string(), &pretty, "--numstat"], cwd).await?;
    if !result.ok() && NO_HISTORY.is_match(&result.stderr) {
        return Ok(Vec::new());
    }
    let result = check(result, &["log"])?;
    Ok(parse_stat_records(&result.stdout)
        .into_iter()
        .map(|(commit, stat)| CommitSummaryWithStats { commit, stats: sum_numstat(&stat) })
        .collect())
}

/// Per-file +/− of one commit (merges diffed against their first parent).
pub async fn get_commit_file_stats(cwd: &Path, reference: &str) -> AppResult<Vec<CommitFileStat>> {
    assert_not_option(reference, msg!("git.labels.commitRef"))?;
    let commit = format!("{reference}^{{commit}}");
    let numstat_args = ["--numstat", "--pretty=format:", &commit];
    let (numstat, files) = tokio::join!(run_show_with_merge_diff(&numstat_args, cwd), get_commit_files(reference, cwd));
    let (numstat, files) = (numstat?, files?);
    let numstat = check(numstat, &["show", "--numstat"])?;
    Ok(numstat
        .stdout
        .split('\n')
        .filter(|line| NUMSTAT_ROW.is_match(line))
        .enumerate()
        .map(|(index, line)| {
            let mut columns = line.split('\t');
            let (adds, dels) = (columns.next().unwrap_or(""), columns.next().unwrap_or(""));
            let rest: Vec<&str> = columns.collect();
            let binary = adds == "-";
            let count = |text: &str| if binary { 0 } else { text.parse().unwrap_or(0) };
            let listed = files.get(index);
            CommitFileStat {
                path: listed.map_or_else(|| rest.join("\t"), |file| file.path.clone()),
                status: listed.map_or_else(|| "M".to_string(), |file| file.status.clone()),
                additions: count(adds),
                deletions: count(dels),
                binary,
            }
        })
        .collect())
}

/// Commits on `head` missing from `base`, newest first. With `base` None the
/// comparison is against every remote-tracking branch: "what only exists here".
pub async fn get_commit_range(cwd: &Path, head: &str, base: Option<&str>, limit: i64) -> AppResult<CommitRange> {
    assert_not_option(head, msg!("git.labels.ref"))?;
    let base = base.filter(|base| !base.is_empty());
    if let Some(base) = base {
        assert_not_option(base, msg!("git.labels.ref"))?;
    }
    let range: Vec<String> = match base {
        Some(base) => vec![format!("{base}..{head}"), "--".into()],
        None => [head, "--not", "--remotes", "--"].map(String::from).into(),
    };
    let count_args: Vec<String> = ["rev-list".to_string(), "--count".into()].into_iter().chain(range.iter().cloned()).collect();
    let log_args: Vec<String> = ["log".to_string(), format!("--pretty=format:{}{RS}", log_format(&[])), "-n".into(), limit.to_string()]
        .into_iter()
        .chain(range.iter().cloned())
        .collect();
    let (count, log) = tokio::join!(super::read(&count_args, cwd), super::read(&log_args, cwd));
    let (count, log) = (count?, log?);
    let count = check(count, &["rev-list", "--count"])?;
    let log = check(log, &["log"])?;
    Ok(CommitRange { commits: parse_commit_records(&log.stdout), total: count.stdout.trim().parse().unwrap_or(0) })
}

/// Branches and tags (local and remote) that already contain a commit.
pub async fn get_refs_containing(cwd: &Path, reference: &str) -> AppResult<Vec<CommitRef>> {
    assert_not_option(reference, msg!("git.labels.commitRef"))?;
    let args = ["for-each-ref", "--contains", reference, "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"];
    let result = check(super::read(&args, cwd).await?, &["for-each-ref", "--contains"])?;
    let decorations: Vec<String> = result
        .stdout
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|name| if name.starts_with("refs/tags/") { format!("tag: {name}") } else { name.to_string() })
        .collect();
    Ok(parse_decorations(&decorations.join(", ")))
}

/// Line-by-line authorship of a file: the working tree version, or `rev`'s.
pub async fn get_file_blame(cwd: &Path, relative_path: &str, rev: Option<&str>) -> AppResult<FileBlame> {
    let path = normalize_git_ignore_pattern(relative_path);
    paths::resolve_within_repo(&paths::text(cwd), &path)?;
    let blamed = rev.filter(|rev| !rev.is_empty());
    // Without a revision git reads the file on disk.
    if blamed.is_none() {
        super::ops::assert_worktree_paths_within_repo(&paths::text(cwd), std::slice::from_ref(&path))?;
    }
    if let Some(rev) = blamed {
        assert_not_option(rev, msg!("git.labels.commitRef"))?;
    }
    let mut args = vec!["blame", "--porcelain"];
    args.extend(blamed);
    args.extend(["--", &path]);
    let result = check(super::read(&args, cwd).await?, &["blame"])?;
    let (mut lines, commits) = parse_blame_porcelain(&result.stdout)?;
    let total_lines = lines.len();
    lines.truncate(BLAME_MAX_LINES);
    let used: HashSet<&str> = lines.iter().map(|line| line.hash.as_str()).collect();
    let commits = commits.into_iter().filter(|commit| used.contains(commit.hash.as_str())).collect();
    let truncated = total_lines > lines.len();
    Ok(FileBlame { path, rev: rev.map(String::from), lines, commits, total_lines, truncated })
}

/// Commits that touched a file, following renames, with that file's +/−.
pub async fn get_file_timeline(cwd: &Path, relative_path: &str, limit: i64) -> AppResult<Vec<FileTimelineEntry>> {
    let path = normalize_git_ignore_pattern(relative_path);
    paths::resolve_within_repo(&paths::text(cwd), &path)?;
    let pretty = format!("--pretty=format:{RS}{}{GS}", log_format(&[]));
    let pathspec = literal_path(&path);
    let args = ["-c", "core.quotePath=false", "log", "--follow", "-n", &limit.to_string(), &pretty, "--raw", "--numstat", "--", &pathspec];
    let result = super::read(&args, cwd).await?;
    if !result.ok() && NO_HISTORY.is_match(&result.stderr) {
        return Ok(Vec::new());
    }
    let result = check(result, &["log", "--follow"])?;
    // Newest first: before the commit that renamed it, the file had the old name.
    let mut name = path;
    Ok(parse_stat_records(&result.stdout)
        .into_iter()
        .map(|(commit, stat)| {
            let stats = sum_numstat(&stat);
            // --raw: ":<modes> <blobs> R100\told\tnew", or a single path when it is not a rename.
            let raw: Vec<&str> = stat.lines().find(|line| line.starts_with(':')).map(|line| line.split('\t').skip(1).collect()).unwrap_or_default();
            // Quoted by git (a quote, a backslash or a tab in it): the name known so far is the real one.
            let plain = |path: Option<&&str>, known: &str| path.filter(|path| !path.starts_with('"')).map_or_else(|| known.to_string(), |path| path.to_string());
            let here = plain(raw.last(), &name);
            name = plain(raw.first(), &here);
            FileTimelineEntry { commit, additions: stats.additions, deletions: stats.deletions, path: here }
        })
        .collect())
}

pub async fn list_tags(cwd: &Path) -> AppResult<Vec<TagInfo>> {
    let fields = [
        "%(refname:lstrip=2)",
        "%(objecttype)",
        "%(objectname)",
        "%(*objectname)",
        "%(creatordate:iso-strict)",
        "%(contents:subject)",
    ];
    let format = format!("--format={}", fields.join(&FS.to_string()));
    let result = super::read(&["for-each-ref", "refs/tags", "--sort=-creatordate", &format], cwd).await?;
    let result = check(result, &["for-each-ref", "refs/tags"])?;
    Ok(result
        .stdout
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            let fields: Vec<&str> = line.split(FS).collect();
            let field = |i: usize| fields.get(i).copied().unwrap_or("");
            let annotated = field(1) == "tag";
            let target = if annotated && !field(3).is_empty() { field(3) } else { field(2) };
            TagInfo {
                name: field(0).into(),
                target: target.into(),
                short_target: target.chars().take(7).collect(),
                date: field(4).into(),
                annotated,
                message: if annotated { field(5).into() } else { String::new() },
            }
        })
        .collect())
}

async fn assert_valid_tag_name(cwd: &Path, name: &str) -> AppResult<()> {
    if name.trim().is_empty() || name.starts_with('-') {
        bail!(msg!("git.tagNameInvalid", name));
    }
    let checked = super::read(&["check-ref-format", &format!("refs/tags/{name}")], cwd).await?;
    if !checked.ok() {
        bail!(msg!("git.tagNameInvalid", name));
    }
    Ok(())
}

async fn tag_exists(cwd: &Path, name: &str) -> AppResult<bool> {
    Ok(super::read(&["rev-parse", "-q", "--verify", &format!("refs/tags/{name}")], cwd).await?.ok())
}

/// Annotated tag (the message defaults to the name), so it carries a date and an author.
pub async fn create_tag(cwd: &Path, name: &str, reference: &str, message: Option<&str>) -> AppResult<TagInfo> {
    assert_valid_tag_name(cwd, name).await?;
    assert_not_option(reference, msg!("git.labels.commitRef"))?;
    if tag_exists(cwd, name).await? {
        bail!(msg!("git.tagExists", name));
    }
    let message = message.map(str::trim).filter(|message| !message.is_empty()).unwrap_or(name);
    let args = ["tag", "-a", name, "-m", message, reference];
    check(super::run(&args, cwd, GitOptions::default()).await?, &["tag", "-a", name])?;
    match list_tags(cwd).await?.into_iter().find(|tag| tag.name == name) {
        Some(created) => Ok(created),
        None => Err(msg!("git.tagMissing", name).into()),
    }
}

/// Publishes one tag: never `--tags`, which would push every local tag at once.
pub async fn push_tag(ctx: &Ctx, cwd: &Path, name: &str) -> AppResult<()> {
    assert_valid_tag_name(cwd, name).await?;
    if !tag_exists(cwd, name).await? {
        bail!(msg!("git.tagMissing", name));
    }
    let env = super::sync::origin_auth_env(ctx, cwd).await?;
    let tag = format!("refs/tags/{name}");
    let args = ["push", "origin", &tag];
    check(super::run(&args, cwd, GitOptions::env(env)).await?, &args)?;
    Ok(())
}

/// Nearest tag reachable from `reference` (from its parent when `strict`, so a tag on it is skipped), or None.
pub async fn get_latest_tag(cwd: &Path, reference: &str, strict: bool) -> AppResult<Option<String>> {
    assert_not_option(reference, msg!("git.labels.ref"))?;
    let target = if strict { format!("{reference}^") } else { reference.to_string() };
    let result = super::read(&["describe", "--tags", "--abbrev=0", &target], cwd).await?;
    Ok(if result.ok() { Some(result.stdout.trim().to_string()).filter(|tag| !tag.is_empty()) } else { None })
}

/// The branch checked out, or None on a detached HEAD. Not `--short`: with a
/// tag of the same name that answers "heads/main", which is no branch's name.
pub async fn current_branch(cwd: &Path) -> AppResult<Option<String>> {
    let head = super::read(&["symbolic-ref", "-q", "HEAD"], cwd).await?;
    Ok(head.stdout.trim().strip_prefix("refs/heads/").filter(|name| head.ok() && !name.is_empty()).map(str::to_string))
}

/// Checked-out branch (None when detached) and HEAD hash (None before the first commit), read from git itself.
pub async fn read_branch_and_head(cwd: &Path) -> AppResult<(Option<String>, Option<String>)> {
    let branch = current_branch(cwd).await?;
    let head = super::read(&["rev-parse", "--verify", "-q", "HEAD"], cwd).await?;
    let head = head.ok().then(|| head.stdout.trim().to_string());
    Ok((branch, head))
}

pub async fn get_local_rebase_info(cwd: &Path) -> AppResult<LocalRebaseInfo> {
    let (branch, head) = read_branch_and_head(cwd).await?;
    let detached = branch.is_none() || head.as_deref().is_none_or(str::is_empty);
    let mut info = LocalRebaseInfo { branch, head, base: None, commits: Vec::new(), blocked: None };
    if detached {
        info.blocked = Some(LocalRebaseBlock::Detached);
        return Ok(info);
    }

    let range = get_commit_range(cwd, "HEAD", None, MAX_LOCAL_REBASE_COMMITS as i64 + 1).await?;
    let mut commits = range.commits;
    commits.reverse();
    info.commits = commits[commits.len().saturating_sub(MAX_LOCAL_REBASE_COMMITS)..].to_vec();
    if range.total > MAX_LOCAL_REBASE_COMMITS as u64 {
        info.blocked = Some(LocalRebaseBlock::TooMany);
        return Ok(info);
    }
    if commits.len() < 2 {
        info.blocked = Some(LocalRebaseBlock::TooFew);
        return Ok(info);
    }

    let merges = super::read(&["rev-list", "--merges", "-n", "1", "HEAD", "--not", "--remotes", "--"], cwd).await?;
    if !merges.stdout.trim().is_empty() {
        info.blocked = Some(LocalRebaseBlock::Merges);
        return Ok(info);
    }

    let parent = super::read(&["rev-parse", "-q", "--verify", &format!("{}^", commits[0].hash)], cwd).await?;
    if !parent.ok() {
        info.blocked = Some(LocalRebaseBlock::Root);
        return Ok(info);
    }
    info.base = Some(parent.stdout.trim().to_string());

    if super::ops::get_operation_in_progress(cwd).await?.is_some() {
        info.blocked = Some(LocalRebaseBlock::OperationInProgress);
        return Ok(info);
    }
    let dirty = super::read(&["status", "--porcelain", "--untracked-files=no"], cwd).await?;
    if !dirty.stdout.trim().is_empty() {
        info.blocked = Some(LocalRebaseBlock::Dirty);
    }
    Ok(info)
}

/// A step of the reorganization, already holding the repository's queue. No
/// editor may ever open: every message is given on the command line.
async fn rebase_git(cwd: &Path, args: &[&str]) -> AppResult<GitResult> {
    let mut env = c_locale();
    env.extend([("GIT_EDITOR".into(), "true".into()), ("GIT_SEQUENCE_EDITOR".into(), "true".into())]);
    super::exec(args, cwd, GitOptions::env(env)).await
}

async fn restore_branch(cwd: &Path, branch: &str) -> AppResult<()> {
    rebase_git(cwd, &["cherry-pick", "--abort"]).await?;
    // The tracked tree was clean when this started, so forcing the checkout
    // only discards the half-applied step, never the user's own work.
    rebase_git(cwd, &["checkout", "-f", "-q", branch]).await?;
    Ok(())
}

/// Puts the branch back and says which step stopped, with git's first lines.
async fn step_failed(cwd: &Path, branch: &str, label: &str, result: &GitResult) -> AppError {
    if let Err(err) = restore_branch(cwd, branch).await {
        return err;
    }
    let output = if result.stderr.is_empty() { &result.stdout } else { &result.stderr };
    let detail = output.trim().split('\n').take(6).collect::<Vec<_>>().join(" ");
    msg!("git.rebaseStepFailed", label, detail).into()
}

/// A file on disk that HEAD does not track but a commit being replayed does
/// ("ignore and stop tracking" leaves one). Git overwrites an ignored file
/// without a word, and the replay would then delete it.
async fn file_the_replay_would_overwrite(cwd: &Path, base: &str) -> AppResult<Option<String>> {
    let range = format!("{base}..HEAD");
    let changed_args = ["log", "--name-only", "--no-renames", "-z", "--format=", &range];
    let tree_args = ["ls-tree", "-r", "--name-only", "-z", "HEAD"];
    let (changed, tree) = tokio::join!(super::read(&changed_args, cwd), super::read(&tree_args, cwd));
    let (changed, tree) = (check(changed?, &changed_args)?.stdout, check(tree?, &tree_args)?.stdout);
    // Without case: after a rename that only changes it, the old name still
    // finds the tracked file where the disk ignores case.
    let tracked: HashSet<String> = tree.split('\0').map(str::to_lowercase).collect();
    Ok(changed
        .split('\0')
        .map(|path| path.trim_start_matches('\n'))
        .filter(|path| !path.is_empty() && !tracked.contains(&path.to_lowercase()))
        .find(|path| std::fs::symlink_metadata(cwd.join(path)).is_ok_and(|meta| !meta.is_dir()))
        .map(String::from))
}

/// Replays the local commits on their base in the planned order, on a detached
/// HEAD. The branch itself only moves at the very end, with a compare-and-swap
/// against the head the plan was built from, so a failure at any step leaves
/// it exactly where it was, and nothing that was published is ever touched
/// (get_local_rebase_info only offers commits no remote has).
pub async fn run_local_rebase(cwd: &Path, steps: &[RebaseStep], expected_head: Option<&str>) -> AppResult<LocalRebaseResult> {
    let _turn = super::lock(cwd).await;
    let info = get_local_rebase_info(cwd).await?;
    if info.head.as_deref() != expected_head {
        bail!(msg!("git.rebaseHeadChanged"));
    }
    if let Some(block) = info.blocked {
        bail!(msg!("git.rebaseBlocked", block.reason()));
    }
    let local: Vec<String> = info.commits.iter().map(|commit| commit.hash.clone()).collect();
    let Ok(plan) = validate_rebase_plan(steps, &local) else {
        bail!(msg!("git.rebasePlanMismatch"));
    };
    let branch = info.branch.clone().unwrap_or_default();
    let base = info.base.clone().unwrap_or_default();
    let head = info.head.clone().unwrap_or_default();
    let by_hash: HashMap<&str, &CommitSummary> = info.commits.iter().map(|commit| (commit.hash.as_str(), commit)).collect();

    if let Some(path) = file_the_replay_would_overwrite(cwd, &base).await? {
        bail!(msg!("git.rebaseWouldOverwrite", path));
    }

    let detach = rebase_git(cwd, &["checkout", "-q", "--no-overwrite-ignore", "--detach", &base]).await?;
    if !detach.ok() {
        rebase_git(cwd, &["checkout", "-q", &branch]).await?;
        check(detach, &["checkout", "--detach"])?;
    }

    for step in &plan {
        if step.action == "drop" {
            continue;
        }
        let commit = by_hash.get(step.hash.as_str());
        let label = commit.map_or_else(|| step.hash.chars().take(7).collect(), |commit| commit.summary.clone());

        if step.action == "pick" || step.action == "reword" {
            let pick = rebase_git(cwd, &["cherry-pick", "--allow-empty", &step.hash]).await?;
            if !pick.ok() {
                return Err(step_failed(cwd, &branch, &label, &pick).await);
            }
            if step.action == "reword" {
                let message = step.message.as_deref().unwrap_or("").trim();
                let amend = rebase_git(cwd, &["commit", "--amend", "--allow-empty", "-m", message]).await?;
                if !amend.ok() {
                    return Err(step_failed(cwd, &branch, &label, &amend).await);
                }
            }
            continue;
        }

        // squash / fixup: fold this commit's changes into the one just made.
        let previous = rebase_git(cwd, &["log", "-1", "--no-show-signature", "--format=%B"]).await?;
        let pick = rebase_git(cwd, &["cherry-pick", "--no-commit", &step.hash]).await?;
        if !pick.ok() {
            return Err(step_failed(cwd, &branch, &label, &pick).await);
        }
        let mut message = previous.stdout.trim().to_string();
        if step.action == "squash" {
            let own = commit.map_or_else(String::new, |commit| join_paragraphs(&[&commit.summary, &commit.body]));
            message = match step.message.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
                Some(given) => given.to_string(),
                None => join_paragraphs(&[&message, &own]),
            };
        }
        let amend = rebase_git(cwd, &["commit", "--amend", "--allow-empty", "-m", &message]).await?;
        if !amend.ok() {
            return Err(step_failed(cwd, &branch, &label, &amend).await);
        }
    }

    let new_head = rebase_git(cwd, &["rev-parse", "HEAD"]).await?.stdout.trim().to_string();
    let target = format!("refs/heads/{branch}");
    let update =
        rebase_git(cwd, &["update-ref", "-m", "OpenGitDesktop: reorganize local commits", &target, &new_head, &head]).await?;
    if !update.ok() {
        restore_branch(cwd, &branch).await?;
        check(update, &["update-ref"])?;
    }
    let back = rebase_git(cwd, &["checkout", "-q", &branch]).await?;
    check(back, &["checkout", &branch])?;
    let count = rebase_git(cwd, &["rev-list", "--count", &format!("{base}..{new_head}")]).await?;
    Ok(LocalRebaseResult { new_head, commit_count: count.stdout.trim().parse().unwrap_or(0) })
}

/// The non-empty parts, a blank line between them.
fn join_paragraphs(parts: &[&str]) -> String {
    parts.iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join("\n\n")
}

// --- Read-only overviews for Changes and Dashboard ---------------------------

/// Every local branch, most recently moved first.
pub async fn get_branch_overview(cwd: &Path) -> AppResult<Vec<BranchOverview>> {
    let fields = [
        "%(refname:lstrip=2)",
        "%(HEAD)",
        "%(committerdate:iso-strict)",
        "%(upstream:lstrip=2)",
        "%(upstream:track,nobracket)",
        "%(contents:subject)",
    ];
    let format = format!("--format={}", fields.join("%1f"));
    let result = super::read(&["for-each-ref", "--sort=-committerdate", &format, "refs/heads"], cwd).await?;
    Ok(if result.ok() { parse_branch_overview(&result.stdout) } else { Vec::new() })
}

/// Line churn since `since_days` ago (or the whole history when None), merges left out.
pub async fn get_repo_churn(cwd: &Path, since_days: Option<f64>, limit: i64) -> AppResult<RepoChurn> {
    let mut args = vec!["log".to_string(), "--no-merges".into(), "-n".into(), limit.to_string(), "-z".into(), "--numstat".into()];
    args.push(format!("--format={RS}%aI"));
    if let Some(days) = since_days {
        // Math.round, then at least one day.
        args.push(format!("--since={}.days.ago", (days + 0.5).floor().max(1.0) as i64));
    }
    let result = super::read(&args, cwd).await?;
    if !result.ok() && NO_HISTORY.is_match(&result.stderr) {
        return Ok(RepoChurn { commits: Vec::new(), hotspots: Vec::new(), truncated: false });
    }
    let result = check(result, &["log", "--numstat"])?;
    Ok(parse_churn_log(&result.stdout, limit))
}

// --- Channels ----------------------------------------------------------------

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let text = |index: usize| args.get::<String>(index);
    let optional = |index: usize| args.get::<Option<String>>(index);
    let number = |index: usize, default: i64| -> AppResult<i64> { Ok(args.get::<Option<i64>>(index)?.unwrap_or(default)) };
    let flag = |index: usize| -> AppResult<bool> { Ok(args.get::<Option<bool>>(index)?.unwrap_or(false)) };
    let value = match channel {
        "git:branches" => json(get_branches(&cwd_arg(args, 0)?).await?),
        "git:worktrees" => json(list_worktrees(&cwd_arg(args, 0)?).await?),
        "git:pruneWorktrees" => json(prune_worktrees(&cwd_arg(args, 0)?).await?),
        "git:createBranch" => {
            json(create_branch(&text(0)?, &cwd_arg(args, 1)?, flag(2)?, optional(3)?.as_deref()).await?)
        }
        "git:switchBranch" => {
            let (name, cwd) = (text(0)?, cwd_arg(args, 1)?);
            super::sync::prepare_checkout(ctx, &cwd, &name).await?;
            json(switch_branch(&name, &cwd).await?)
        }
        "git:remoteBranches" => json(get_remote_branches(&cwd_arg(args, 0)?).await?),
        "git:checkoutRemoteBranch" => {
            let (name, cwd) = (text(0)?, cwd_arg(args, 1)?);
            super::sync::prepare_checkout(ctx, &cwd, &name).await?;
            json(checkout_remote_branch(&name, &cwd).await?)
        }
        "git:deleteBranch" => json(delete_branch(&text(0)?, &cwd_arg(args, 1)?, flag(2)?).await?),
        "git:renameBranch" => json(rename_branch(&text(0)?, &text(1)?, &cwd_arg(args, 2)?).await?),
        "git:deleteRemoteBranch" => {
            json(delete_remote_branch(ctx, &text(0)?, &cwd_arg(args, 1)?, optional(2)?.as_deref()).await?)
        }
        "git:log" => json(get_log(&cwd_arg(args, 0)?, number(1, 100)?, optional(2)?.as_deref()).await?),
        "git:commitFiles" => json(get_commit_files(&text(0)?, &cwd_arg(args, 1)?).await?),
        "git:commitDiff" => json(get_commit_diff(&text(0)?, &text(1)?, &cwd_arg(args, 2)?).await?),
        "git:commitDetails" => json(get_commit_details(&cwd_arg(args, 0)?, &text(1)?).await?),
        "git:commitPatch" => json(get_commit_patch(&cwd_arg(args, 0)?, &text(1)?).await?),
        "git:graphLog" => {
            json(get_graph_log(&cwd_arg(args, 0)?, number(1, 400)?, optional(2)?.as_deref(), flag(3)?).await?)
        }
        "git:logWithStats" => json(get_log_with_stats(&cwd_arg(args, 0)?, number(1, 20)?).await?),
        "git:searchHistory" => json(search_history(&cwd_arg(args, 0)?, &text(1)?, number(2, 15)?).await?),
        "git:commitFileStats" => json(get_commit_file_stats(&cwd_arg(args, 0)?, &text(1)?).await?),
        "git:commitRange" => {
            json(get_commit_range(&cwd_arg(args, 0)?, &text(1)?, optional(2)?.as_deref(), number(3, 30)?).await?)
        }
        "git:refsContaining" => json(get_refs_containing(&cwd_arg(args, 0)?, &text(1)?).await?),
        "git:fileBlame" => json(get_file_blame(&cwd_arg(args, 0)?, &text(1)?, optional(2)?.as_deref()).await?),
        "git:fileTimeline" => json(get_file_timeline(&cwd_arg(args, 0)?, &text(1)?, number(2, 200)?).await?),
        "git:listTags" => json(list_tags(&cwd_arg(args, 0)?).await?),
        "git:createTag" => {
            let reference = optional(2)?;
            let reference = reference.as_deref().unwrap_or("HEAD");
            json(create_tag(&cwd_arg(args, 0)?, &text(1)?, reference, optional(3)?.as_deref()).await?)
        }
        "git:pushTag" => json(push_tag(ctx, &cwd_arg(args, 0)?, &text(1)?).await?),
        "git:latestTag" => {
            let reference = optional(1)?;
            json(get_latest_tag(&cwd_arg(args, 0)?, reference.as_deref().unwrap_or("HEAD"), flag(2)?).await?)
        }
        "git:localRebaseInfo" => json(get_local_rebase_info(&cwd_arg(args, 0)?).await?),
        "git:branchOverview" => json(get_branch_overview(&cwd_arg(args, 0)?).await?),
        "git:repoChurn" => json(get_repo_churn(&cwd_arg(args, 0)?, args.get::<Option<f64>>(1)?, number(2, 3000)?).await?),
        "git:runLocalRebase" => {
            let steps: Vec<RebaseStep> = args.get(1)?;
            json(run_local_rebase(&cwd_arg(args, 0)?, &steps, optional(2)?.as_deref()).await?)
        }
        _ => return Ok(None),
    }?;
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo::FileLineStat;
    use std::path::PathBuf;
    use crate::testing::{commit_file, git, init_repo, repo, TempDir};
    use std::fs;

    fn commit(cwd: &Path, name: &str, content: &str, message: &str) -> String {
        commit_file(cwd, name, content, message);
        git(cwd, &["rev-parse", "HEAD"])
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn step(hash: &str, action: &str) -> RebaseStep {
        RebaseStep { hash: hash.into(), action: action.into(), message: None }
    }

    fn reference(name: &str, kind: &'static str, current: Option<bool>) -> CommitRef {
        CommitRef { name: name.into(), kind, current }
    }

    fn summaries<'a>(commits: impl IntoIterator<Item = &'a CommitSummary>) -> Vec<&'a str> {
        commits.into_iter().map(|commit| commit.summary.as_str()).collect()
    }

    // --- parseDecorations and rebase plans (graphFeatures.test.ts) ---

    #[test]
    fn reads_current_local_remote_and_tag_refs_and_drops_remote_head() {
        let refs = parse_decorations("HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v1.0");
        assert_eq!(
            refs,
            [reference("main", "local", Some(true)), reference("origin/main", "remote", None), reference("v1.0", "tag", None)]
        );
        let json = serde_json::to_value(&refs).unwrap();
        assert_eq!(json[0], serde_json::json!({ "name": "main", "kind": "local", "current": true }));
        assert_eq!(json[1], serde_json::json!({ "name": "origin/main", "kind": "remote" }));
    }

    #[test]
    fn keeps_a_local_branch_whose_name_looks_like_a_remote_one_local() {
        assert_eq!(parse_decorations("refs/heads/origin/x"), [reference("origin/x", "local", None)]);
    }

    #[test]
    fn marks_a_detached_head() {
        assert_eq!(parse_decorations("HEAD, refs/stash"), [reference("HEAD", "head", None)]);
    }

    #[test]
    fn expands_short_hashes_and_requires_every_local_commit_once() {
        let local: Vec<String> = ["aaaa1111", "bbbb2222", "cccc3333"].iter().map(|h| format!("{h:0<40}")).collect();
        let ok = validate_rebase_plan(&[step("aaaa", "pick"), step("cccc", "fixup"), step("bbbb", "drop")], &local).unwrap();
        assert_eq!(ok.iter().map(|s| s.hash.as_str()).collect::<Vec<_>>(), [&local[0], &local[2], &local[1]]);
        assert!(matches!(
            validate_rebase_plan(&[step("aaaa", "pick"), step("bbbb", "pick")], &local),
            Err(RebasePlanProblem::Missing { .. })
        ));
        let twice = [step("aaaa", "pick"), step("aaaa", "pick"), step("bbbb", "pick"), step("cccc", "pick")];
        assert!(matches!(validate_rebase_plan(&twice, &local), Err(RebasePlanProblem::Duplicate { .. })));
        let squash_first = [step("aaaa", "squash"), step("bbbb", "pick"), step("cccc", "pick")];
        assert_eq!(validate_rebase_plan(&squash_first, &local), Err(RebasePlanProblem::SquashFirst));
        let all_dropped = [step("aaaa", "drop"), step("bbbb", "drop"), step("cccc", "drop")];
        assert_eq!(validate_rebase_plan(&all_dropped, &local), Err(RebasePlanProblem::NothingKept));
        assert_eq!(serde_json::to_value(RebasePlanProblem::SquashFirst).unwrap(), serde_json::json!({ "kind": "squashFirst" }));
    }

    // --- git history features (graphFeatures.test.ts) ---

    /// A repository with two commits pushed to a bare origin.
    struct History {
        repo: TempDir,
        _remote: TempDir,
    }

    fn history() -> History {
        let remote = TempDir::new("graph-remote");
        git(&remote.0, &["init", "-q", "--bare", "-b", "main"]);
        let repo = repo("graph");
        git(&repo.0, &["config", "tag.gpgsign", "false"]);
        git(&repo.0, &["remote", "add", "origin", &remote.0.to_string_lossy()]);
        commit_file(&repo.0, "a.txt", "one\n", "initial");
        commit_file(&repo.0, "a.txt", "one\ntwo\n", "second");
        git(&repo.0, &["push", "-q", "-u", "origin", "main"]);
        History { repo, _remote: remote }
    }

    #[tokio::test]
    async fn says_which_commits_made_on_no_branch_were_left() {
        let dir = repo("left-behind");
        let cwd = &dir.0;
        // Turned off by many, it takes git's suggestion out of the message.
        git(cwd, &["config", "advice.detachedHead", "false"]);
        commit_file(cwd, "a.txt", "a\n", "base");
        git(cwd, &["checkout", "-q", "--detach"]);
        assert_eq!(switch_branch("main", cwd).await.unwrap(), SwitchBranchResult::switched());
        git(cwd, &["checkout", "-q", "--detach"]);
        commit_file(cwd, "b.txt", "b\n", "on no branch");
        let made = git(cwd, &["rev-parse", "HEAD"]);
        let left = switch_branch("main", cwd).await.unwrap();
        assert!(left.switched && left.left_behind.is_some_and(|hash| made.starts_with(&hash)));
    }

    #[tokio::test]
    async fn renames_a_branch_changing_only_its_case() {
        let dir = repo("rename-case");
        let cwd = &dir.0;
        commit_file(cwd, "a.txt", "a\n", "base");
        git(cwd, &["branch", "Foo"]);
        rename_branch("Foo", "foo", cwd).await.unwrap();
        assert_eq!(git(cwd, &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]), "foo\nmain");
        git(cwd, &["branch", "bar"]);
        assert!(rename_branch("foo", "bar", cwd).await.is_err());
    }

    #[tokio::test]
    async fn returns_every_branch_with_parents_and_refs_for_the_graph() {
        let h = history();
        let repo = &h.repo.0;
        git(repo, &["checkout", "-q", "-b", "feature"]);
        commit_file(repo, "f.txt", "f\n", "feature work");
        git(repo, &["checkout", "-q", "main"]);
        commit_file(repo, "m.txt", "m\n", "main work");
        git(repo, &["merge", "-q", "--no-ff", "-m", "merge feature", "feature"]);
        git(repo, &["tag", "v1"]);

        let graph = get_graph_log(repo, 400, None, false).await.unwrap();
        assert_eq!(summaries(graph.iter().map(|c| &c.commit)), ["merge feature", "main work", "feature work", "second", "initial"]);
        assert_eq!(graph[0].parents.len(), 2);
        assert_eq!(graph[0].refs, [reference("main", "local", Some(true)), reference("v1", "tag", None)]);
        assert_eq!(graph[2].refs, [reference("feature", "local", None)]);
        assert_eq!(graph[3].refs, [reference("origin/main", "remote", None)]);
    }

    #[tokio::test]
    async fn shows_only_the_checked_out_branch_unless_every_branch_is_asked_for() {
        let h = history();
        let repo = &h.repo.0;
        git(repo, &["checkout", "-q", "-b", "feature"]);
        commit_file(repo, "f.txt", "f\n", "feature work");
        git(repo, &["checkout", "-q", "main"]);
        commit_file(repo, "m.txt", "m\n", "main work");

        let graph = get_graph_log(repo, 400, None, false).await.unwrap();
        assert_eq!(summaries(graph.iter().map(|c| &c.commit)), ["main work", "second", "initial"]);
        let all = get_graph_log(repo, 400, None, true).await.unwrap();
        let mut names = summaries(all.iter().map(|c| &c.commit));
        names.sort();
        assert_eq!(names, ["feature work", "initial", "main work", "second"]);
        git(repo, &["checkout", "-q", "feature"]);
        let graph = get_graph_log(repo, 400, None, false).await.unwrap();
        assert_eq!(summaries(graph.iter().map(|c| &c.commit)), ["feature work", "second", "initial"]);
    }

    #[tokio::test]
    async fn marks_unpublished_commits_even_when_no_remote_ref_is_in_the_branch_log() {
        let h = history();
        let repo = &h.repo.0;
        // origin/main moves past the point the feature branch started from.
        commit_file(repo, "a.txt", "one\ntwo\nthree\n", "third");
        git(repo, &["push", "-q", "origin", "main"]);
        git(repo, &["checkout", "-q", "-b", "feature", "HEAD~1"]);
        commit_file(repo, "f.txt", "f\n", "feature work");

        let graph = get_graph_log(repo, 400, None, false).await.unwrap();
        assert_eq!(summaries(graph.iter().map(|c| &c.commit)), ["feature work", "second", "initial"]);
        assert!(graph.iter().all(|c| c.refs.iter().all(|r| r.kind != "remote")));
        assert_eq!(graph.iter().map(|c| c.unpublished).collect::<Vec<_>>(), [Some(true), Some(false), Some(false)]);
    }

    #[tokio::test]
    async fn leaves_unpublished_unset_when_the_repository_has_no_remote() {
        let h = history();
        git(&h.repo.0, &["remote", "remove", "origin"]);
        let graph = get_graph_log(&h.repo.0, 400, None, false).await.unwrap();
        assert!(graph.iter().all(|c| c.unpublished.is_none()));
        assert!(serde_json::to_value(&graph[0]).unwrap().get("unpublished").is_none());
    }

    #[tokio::test]
    async fn the_file_timeline_names_the_file_as_it_was_before_a_rename() {
        let dir = crate::testing::repo("timeline-rename");
        let lines: String = (1..=20).map(|n| format!("{n}\n")).collect();
        crate::testing::commit_file(&dir.0, "histórico.txt", &lines, "one");
        crate::testing::git(&dir.0, &["mv", "histórico.txt", "new.txt"]);
        crate::testing::git(&dir.0, &["commit", "-q", "-m", "rename"]);
        crate::testing::commit_file(&dir.0, "new.txt", &format!("{lines}21\n"), "three");
        let timeline = get_file_timeline(&dir.0, "new.txt", 200).await.unwrap();
        assert_eq!(timeline.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["new.txt", "new.txt", "histórico.txt"]);
        for entry in &timeline {
            assert!(get_file_blame(&dir.0, &entry.path, Some(&entry.commit.hash)).await.is_ok(), "{}", entry.commit.summary);
        }
    }

    #[tokio::test]
    async fn reports_stats_ranges_containing_refs_blame_and_the_file_timeline() {
        let h = history();
        let repo = &h.repo.0;
        let third = commit(repo, "a.txt", "one\nTWO\nthree\n", "third");
        let stats = get_log_with_stats(repo, 5).await.unwrap();
        assert_eq!(stats[0].commit.summary, "third");
        assert_eq!(stats[0].stats, CommitStats { additions: 2, deletions: 1, files: 1 });

        let local = get_commit_range(repo, "HEAD", None, 30).await.unwrap();
        assert_eq!(local.total, 1);
        assert_eq!(local.commits[0].hash, third);
        assert_eq!(get_commit_range(repo, "HEAD", Some("origin/main"), 30).await.unwrap().total, 1);

        let containing = get_refs_containing(repo, "HEAD~1").await.unwrap();
        let mut names: Vec<&str> = containing.iter().map(|r| r.name.as_str()).collect();
        names.sort();
        assert_eq!(names, ["main", "origin/main"]);

        let blame = get_file_blame(repo, "a.txt", None).await.unwrap();
        assert_eq!(blame.lines.iter().map(|l| l.content.as_str()).collect::<Vec<_>>(), ["one", "TWO", "three"]);
        let summary_of = |hash: &str| blame.commits.iter().find(|c| c.hash == hash).unwrap().summary.clone();
        assert_eq!(summary_of(&blame.lines[0].hash), "initial");
        assert_eq!(summary_of(&blame.lines[1].hash), "third");

        let timeline = get_file_timeline(repo, "a.txt", 200).await.unwrap();
        assert_eq!(summaries(timeline.iter().map(|e| &e.commit)), ["third", "second", "initial"]);
        assert_eq!((timeline[0].additions, timeline[0].deletions), (2, 1));
        assert!(timeline.iter().all(|e| e.path == "a.txt"));
    }

    #[tokio::test]
    async fn blames_a_sha256_repository_uncommitted_lines_included() {
        let sha = TempDir::new("sha256");
        git(&sha.0, &["init", "-q", "--object-format=sha256", "-b", "main"]);
        git(&sha.0, &["config", "user.name", "Test"]);
        git(&sha.0, &["config", "user.email", "test@example.com"]);
        git(&sha.0, &["config", "commit.gpgsign", "false"]);
        commit_file(&sha.0, "a.txt", "one\n", "initial");
        fs::write(sha.0.join("a.txt"), "one\ntwo\n").unwrap();
        let blame = get_file_blame(&sha.0, "a.txt", None).await.unwrap();
        assert_eq!(blame.lines.iter().map(|l| l.content.as_str()).collect::<Vec<_>>(), ["one", "two"]);
        let commit_of = |hash: &str| blame.commits.iter().find(|c| c.hash == hash).unwrap().clone();
        let first = commit_of(&blame.lines[0].hash);
        assert_eq!((first.summary.as_str(), first.uncommitted), ("initial", false));
        assert_eq!(blame.lines[0].hash.len(), 64);
        assert!(commit_of(&blame.lines[1].hash).uncommitted);
        // The commits go to the UI keyed by hash.
        let json = serde_json::to_value(&blame).unwrap();
        assert_eq!(json["commits"][&blame.lines[0].hash]["summary"], "initial");
    }

    #[tokio::test]
    async fn reports_churn_with_accented_names_and_renames_as_git_wrote_them() {
        let h = history();
        let repo = &h.repo.0;
        commit_file(repo, "café.txt", "a\n", "accent");
        git(repo, &["mv", "a.txt", "b.txt"]);
        commit_file(repo, "café.txt", "a\nb\n", "rename and edit");
        let churn = get_repo_churn(repo, None, 3000).await.unwrap();
        assert_eq!(churn.commits.len(), 4);
        let mut hotspots: Vec<(&str, u64)> = churn.hotspots.iter().map(|h| (h.path.as_str(), h.commits)).collect();
        hotspots.sort();
        assert_eq!(hotspots, [("a.txt", 2), ("b.txt", 1), ("café.txt", 2)]);
    }

    #[tokio::test]
    async fn creates_annotated_tags_and_finds_the_latest_one() {
        let h = history();
        let repo = &h.repo.0;
        let created = create_tag(repo, "v0.1.0", "HEAD~1", Some("Primeira versão")).await.unwrap();
        assert_eq!((created.name.as_str(), created.annotated, created.message.as_str()), ("v0.1.0", true, "Primeira versão"));
        assert_eq!(created.target, git(repo, &["rev-parse", "HEAD~1"]));
        assert_eq!(create_tag(repo, "v0.1.0", "HEAD", None).await.unwrap_err(), msg!("git.tagExists", "v0.1.0").into());
        assert_eq!(create_tag(repo, "bad..name", "HEAD", None).await.unwrap_err(), msg!("git.tagNameInvalid", "bad..name").into());
        assert_eq!(list_tags(repo).await.unwrap().iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["v0.1.0"]);
        assert_eq!(get_latest_tag(repo, "HEAD", false).await.unwrap().as_deref(), Some("v0.1.0"));
    }

    #[tokio::test]
    async fn only_offers_unpublished_commits_and_reorganizes_them() {
        let h = history();
        let repo = &h.repo.0;
        let c3 = commit(repo, "b.txt", "b\n", "WIP 1");
        let c4 = commit(repo, "b.txt", "b\nb2\n", "WIP 2");
        let c5 = commit(repo, "c.txt", "c\n", "add c");
        let published = git(repo, &["rev-parse", "origin/main"]);

        let info = get_local_rebase_info(repo).await.unwrap();
        assert_eq!(info.blocked, None);
        assert_eq!(info.base.as_deref(), Some(published.as_str()));
        assert_eq!(info.commits.iter().map(|c| c.hash.as_str()).collect::<Vec<_>>(), [&c3, &c4, &c5]);

        let plan = [
            step(&c5, "pick"),
            RebaseStep { hash: c3.clone(), action: "reword".into(), message: Some("Arquivo b".into()) },
            step(&c4, "fixup"),
        ];
        let result = run_local_rebase(repo, &plan, Some(&c5)).await.unwrap();
        assert_eq!(result.commit_count, 2);
        assert_eq!(git(repo, &["log", "--format=%s", "-n", "3"]), "Arquivo b\nadd c\nsecond");
        assert_eq!(git(repo, &["rev-parse", "HEAD~2"]), published);
        assert_eq!(git(repo, &["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(git(repo, &["show", "HEAD:b.txt"]), "b\nb2");
        assert_eq!(git(repo, &["status", "--porcelain"]), "");
    }

    #[tokio::test]
    async fn rolls_back_completely_when_a_step_conflicts() {
        let h = history();
        let repo = &h.repo.0;
        let c3 = commit(repo, "a.txt", "one\ntwo\nX\n", "change line 3");
        let c4 = commit(repo, "a.txt", "one\ntwo\nY\n", "change it again");
        let err = run_local_rebase(repo, &[step(&c4, "pick"), step(&c3, "pick")], Some(&c4)).await.unwrap_err();
        let AppError::Msg(failure) = err else { panic!("{err}") };
        assert_eq!(failure.key, "git.rebaseStepFailed");
        assert_eq!(git(repo, &["rev-parse", "HEAD"]), c4);
        assert_eq!(git(repo, &["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(git(repo, &["status", "--porcelain"]), "");
    }

    #[tokio::test]
    async fn refuses_a_plan_built_for_another_head_and_a_dirty_tree() {
        let h = history();
        let repo = &h.repo.0;
        let c3 = commit(repo, "b.txt", "b\n", "one");
        let c4 = commit(repo, "b.txt", "b\nc\n", "two");
        let err = run_local_rebase(repo, &[step(&c3, "pick"), step(&c4, "pick")], Some(&c3)).await.unwrap_err();
        assert_eq!(err, msg!("git.rebaseHeadChanged").into());
        fs::write(repo.join("b.txt"), "dirty\n").unwrap();
        assert_eq!(get_local_rebase_info(repo).await.unwrap().blocked, Some(LocalRebaseBlock::Dirty));
        let err = run_local_rebase(repo, &[step(&c3, "pick"), step(&c4, "pick")], Some(&c4)).await.unwrap_err();
        assert_eq!(err, msg!("git.rebaseBlocked", msg!("git.rebaseBlockReason.dirty")).into());
    }

    // --- historySearch.test.ts ---

    #[test]
    fn splits_terms_on_commas_and_lines_lower_cases_and_drops_short_and_repeated_ones() {
        assert_eq!(search_terms("AI, assistant\nGitin, a, ai"), ["ai", "assistant", "gitin"]);
    }

    #[test]
    fn reads_the_words_of_a_file_or_folder_name() {
        assert_eq!(segment_words("AiChatView.tsx"), ["ai", "chat", "view"]);
        assert_eq!(segment_words("model-picker"), ["model", "picker"]);
        assert_eq!(segment_words("HTMLParser.ts"), ["html", "parser"]);
    }

    #[test]
    fn matches_a_whole_word_never_the_inside_of_one() {
        assert!(term_matches_segment("ai", "aiStore.ts"));
        assert!(term_matches_segment("ai", "ai"));
        assert!(!term_matches_segment("ai", "maintain.ts"));
        assert!(!term_matches_segment("ai", "detail.ts"));
    }

    #[test]
    fn lets_a_longer_term_match_the_start_of_a_word() {
        assert!(term_matches_segment("assist", "AssistantEdge.tsx"));
        assert!(term_matches_segment("chat", "AiChatView.tsx"));
    }

    #[test]
    fn matches_a_term_of_several_words_against_consecutive_words() {
        assert!(term_matches_segment("model picker", "ModelPicker.tsx"));
        assert!(term_matches_segment("chat view", "AiChatView.tsx"));
        assert!(!term_matches_segment("view chat", "AiChatView.tsx"));
    }

    #[test]
    fn takes_a_matching_folder_for_everything_under_it() {
        let files = strings(&["src/lib/ai/tools.ts", "src/lib/ai/prompts.ts", "src/store/aiStore.ts", "src/views/HistoryView.tsx", "README.md"]);
        assert_eq!(matching_paths(&files, &strings(&["ai"]), MAX_SEARCH_PATHS).0, ["src/lib/ai/", "src/store/aiStore.ts"]);
    }

    #[test]
    fn says_when_more_paths_matched_than_it_kept() {
        let files: Vec<String> = (0..5).map(|i| format!("ai{i}/x.ts")).collect();
        let terms = strings(&["ai0", "ai1", "ai2", "ai3", "ai4"]);
        assert_eq!(matching_paths(&files, &terms, 3), (strings(&["ai0/", "ai1/", "ai2/"]), true));
    }

    #[test]
    fn finds_a_term_only_as_a_word_of_the_message() {
        assert!(message_mentions("feat: assistente de IA no chat", &strings(&["ia"])));
        assert!(!message_mentions("fix: mais validações nas corridas", &strings(&["ai"])));
        assert!(message_mentions("Gitin's new face", &strings(&["gitin"])));
        assert!(message_mentions("refactor AiChatView", &strings(&["ai"])));
    }

    #[test]
    fn finds_a_term_with_or_without_accents() {
        assert!(message_mentions("fix: histórico do Gitin", &strings(&["historico"])));
        assert!(message_mentions("fix: historico do Gitin", &strings(&["histórico"])));
        assert!(term_matches_segment("historico", "HistóricoView.tsx"));
        assert!(term_matches_segment("configuração", "configuracao"));
    }

    #[test]
    fn needs_the_words_of_a_longer_term_in_a_row() {
        assert!(message_mentions("add the model picker to the chat", &strings(&["model picker"])));
        assert!(!message_mentions("picker for the model", &strings(&["model picker"])));
    }

    #[test]
    fn lets_each_vowel_and_c_come_with_or_without_an_accent_and_escapes_the_rest() {
        let finds = |term: &str, text: &str| Regex::new(&accent_insensitive_pattern(term)).unwrap().is_match(text);
        assert!(finds("histórico", "o histórico"));
        assert!(finds("historico", &"o HISTÓRICO".to_lowercase()));
        assert!(finds("ação", "acao"));
        assert!(!finds("a.b", "axb"));
    }

    /// Runs git with author and committer at `date`.
    fn git_at(cwd: &Path, args: &[&str], date: &str) {
        let output = std::process::Command::new("git")
            .args(args)
            .current_dir(cwd)
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    #[tokio::test]
    async fn finds_commits_by_message_and_by_the_paths_a_term_names_newest_first() {
        let dir = repo("history");
        let cwd = &dir.0;
        fs::create_dir_all(cwd.join("src").join("ai")).unwrap();
        fs::write(cwd.join("README.md"), "x\n").unwrap();
        git(cwd, &["add", "."]);
        git_at(cwd, &["commit", "-q", "-m", "Start"], "2026-01-01T10:00:00Z");
        fs::write(cwd.join("src").join("ai").join("chat.ts"), "chat\n").unwrap();
        fs::write(cwd.join("src").join("ai").join("histórico.ts"), "h\n").unwrap();
        git(cwd, &["add", "."]);
        git_at(cwd, &["commit", "-q", "-m", "Add the chat"], "2026-01-02T10:00:00Z");
        fs::write(cwd.join("README.md"), "y\n").unwrap();
        git(cwd, &["add", "."]);
        git_at(cwd, &["commit", "-q", "-m", "Explain the Gitin assistant"], "2026-01-03T10:00:00Z");
        fs::write(cwd.join("src").join("maintain.ts"), "m\n").unwrap();
        git(cwd, &["add", "."]);
        git_at(cwd, &["commit", "-q", "-m", "Unrelated work, mais nada"], "2026-01-04T10:00:00Z");

        let found = search_history(cwd, "ai, gitin", 15).await.unwrap();

        assert_eq!(found.paths, ["src/ai/"]);
        assert_eq!(summaries(found.hits.iter().map(|h| &h.commit)), ["Explain the Gitin assistant", "Add the chat"]);
        assert!(found.hits[0].by_message && found.hits[0].files.is_empty());
        assert!(!found.hits[1].by_message);
        assert_eq!(found.hits[1].files, ["src/ai/chat.ts", "src/ai/histórico.ts"]);
    }

    #[tokio::test]
    async fn orders_by_the_moment_whatever_the_author_s_time_zone() {
        let dir = repo("history-tz");
        // 22:00 at -03:00 is 01:00 UTC of the 6th: later than 00:30 UTC, though it reads earlier as text.
        git_at(&dir.0, &["commit", "-q", "--allow-empty", "-m", "ai later"], "2026-01-05T22:00:00-03:00");
        git_at(&dir.0, &["commit", "-q", "--allow-empty", "-m", "ai earlier"], "2026-01-06T00:30:00+00:00");
        let found = search_history(&dir.0, "ai", 15).await.unwrap();
        assert_eq!(summaries(found.hits.iter().map(|h| &h.commit)), ["ai later", "ai earlier"]);
    }

    #[tokio::test]
    async fn looks_past_a_window_full_of_the_term_inside_other_words() {
        let dir = repo("history-window");
        git(&dir.0, &["commit", "-q", "--allow-empty", "-m", "feat: o chat da ai"]);
        // Newer, and each has "ai" only inside "mais": with limit 1 the first window holds 10.
        for i in 0..12 {
            git(&dir.0, &["commit", "-q", "--allow-empty", "-m", &format!("fix: mais um ajuste {i}")]);
        }
        let found = search_history(&dir.0, "ai", 1).await.unwrap();
        assert_eq!(summaries(found.hits.iter().map(|h| &h.commit)), ["feat: o chat da ai"]);
    }

    #[tokio::test]
    async fn finds_an_accented_message_from_a_term_without_accents() {
        let dir = repo("history-accent");
        git(&dir.0, &["commit", "-q", "--allow-empty", "-m", "feat: busca no histórico"]);
        let found = search_history(&dir.0, "historico", 15).await.unwrap();
        assert_eq!(summaries(found.hits.iter().map(|h| &h.commit)), ["feat: busca no histórico"]);
    }

    #[tokio::test]
    async fn answers_an_empty_repository_with_no_hits() {
        let dir = TempDir::new("history-empty");
        git(&dir.0, &["init", "-q"]);
        assert!(search_history(&dir.0, "ai", 15).await.unwrap().hits.is_empty());
    }

    // --- worktrees.test.ts ---

    fn conflict(branch: &str, path: &str) -> Option<WorktreeConflict> {
        Some(WorktreeConflict { branch: branch.into(), path: path.into() })
    }

    #[test]
    fn reads_the_branch_and_folder_from_the_checkout_refusal() {
        assert_eq!(
            parse_worktree_conflict("fatal: 'paulo/Dublagem' is already used by worktree at 'C:/Users/p/orca/Dublagem'"),
            conflict("paulo/Dublagem", "C:/Users/p/orca/Dublagem")
        );
        assert_eq!(parse_worktree_conflict("fatal: 'feat' is already checked out at '/home/p/wt'"), conflict("feat", "/home/p/wt"));
    }

    #[test]
    fn reads_the_delete_refusal_too_even_wrapped_in_the_ipc_error() {
        let message = "Error invoking remote method 'git:deleteBranch': Error: error: cannot delete branch 'main' used by worktree at 'C:/Github/Dublagem'";
        assert_eq!(parse_worktree_conflict(message), conflict("main", "C:/Github/Dublagem"));
    }

    #[test]
    fn keeps_apostrophes_in_the_branch_and_the_folder_and_drops_a_crlf_ending() {
        assert_eq!(
            parse_worktree_conflict("fatal: 'o'brien' is already used by worktree at 'C:/wt/o'brien-audit'\r\n"),
            conflict("o'brien", "C:/wt/o'brien-audit")
        );
    }

    #[test]
    fn returns_none_for_any_other_failure() {
        assert_eq!(parse_worktree_conflict("error: pathspec 'nope' did not match any file(s) known to git"), None);
    }

    #[test]
    fn parses_branches_detached_heads_locked_and_prunable_entries() {
        let porcelain = [
            "worktree C:/Github/Dublagem",
            "HEAD 4556382b1540d5758cef1cbfe3621f2ff5608a28",
            "branch refs/heads/main",
            "",
            "worktree C:/Users/p/orca/Dublagem",
            "HEAD 4556382b1540d5758cef1cbfe3621f2ff5608a28",
            "branch refs/heads/paulo/Dublagem",
            "locked",
            "",
            "worktree /tmp/detached",
            "HEAD 1111111111111111111111111111111111111111",
            "detached",
            "",
            "worktree /tmp/gone",
            "HEAD 2222222222222222222222222222222222222222",
            "branch refs/heads/old",
            "prunable gitdir file points to non-existent location",
            "",
        ]
        .join("\r\n");
        let entry = |path: &str, branch: Option<&str>, head: &str, is_main: bool, locked: bool, missing: bool| WorktreeInfo {
            path: path.into(),
            branch: branch.map(String::from),
            head: head.into(),
            is_main,
            locked,
            missing,
            is_current: false,
        };
        assert_eq!(
            parse_worktree_list(&porcelain),
            [
                entry("C:/Github/Dublagem", Some("main"), "4556382b1540d5758cef1cbfe3621f2ff5608a28", true, false, false),
                entry("C:/Users/p/orca/Dublagem", Some("paulo/Dublagem"), "4556382b1540d5758cef1cbfe3621f2ff5608a28", false, true, false),
                entry("/tmp/detached", None, "1111111111111111111111111111111111111111", false, false, false),
                entry("/tmp/gone", Some("old"), "2222222222222222222222222222222222222222", false, false, true),
            ]
        );
    }

    /// A repository on main with a linked worktree on `feat`.
    struct Worktrees {
        _root: TempDir,
        repo: PathBuf,
        worktree: PathBuf,
    }

    fn worktrees() -> Worktrees {
        let root = TempDir::new("worktrees");
        let (repo, worktree) = (root.0.join("repo"), root.0.join("wt"));
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        git(&repo, &["worktree", "add", "-q", &worktree.to_string_lossy(), "-b", "feat"]);
        Worktrees { _root: root, repo, worktree }
    }

    fn normalized(path: &Path) -> String {
        paths::normalize(&path.to_string_lossy())
    }

    fn in_worktree(path: &Path) -> SwitchBranchResult {
        SwitchBranchResult { switched: false, blocking_files: None, worktree_path: Some(normalized(path)), left_behind: None }
    }

    #[tokio::test]
    async fn get_branches_says_which_folder_holds_each_branch_that_is_open_elsewhere() {
        let w = worktrees();
        assert_eq!(
            get_branches(&w.repo).await.unwrap(),
            [
                BranchInfo { name: "feat".into(), is_current: false, worktree_path: Some(normalized(&w.worktree)), worktree_missing: Some(false) },
                BranchInfo { name: "main".into(), is_current: true, worktree_path: None, worktree_missing: None },
            ]
        );
    }

    #[tokio::test]
    async fn switch_branch_returns_the_worktree_folder_instead_of_failing() {
        let w = worktrees();
        assert_eq!(switch_branch("feat", &w.repo).await.unwrap(), in_worktree(&w.worktree));
        assert_eq!(git(&w.repo, &["branch", "--show-current"]), "main");
    }

    #[tokio::test]
    async fn a_refused_delete_still_carries_the_folder() {
        let w = worktrees();
        let err = delete_branch("feat", &w.repo, true).await.unwrap_err().to_string();
        assert!(err.contains("used by worktree at") || err.contains("checked out at"), "{err}");
    }

    #[tokio::test]
    async fn list_worktrees_marks_the_main_worktree_and_the_one_open_in_the_app() {
        let w = worktrees();
        let from_repo = list_worktrees(&w.repo).await.unwrap();
        let summary: Vec<(String, Option<String>, bool, bool, bool)> =
            from_repo.into_iter().map(|w| (w.path, w.branch, w.is_main, w.is_current, w.missing)).collect();
        assert_eq!(
            summary,
            [
                (normalized(&w.repo), Some("main".to_string()), true, true, false),
                (normalized(&w.worktree), Some("feat".to_string()), false, false, false),
            ]
        );
        let from_worktree = list_worktrees(&w.worktree).await.unwrap();
        assert_eq!(from_worktree.iter().find(|w| w.is_current).and_then(|w| w.branch.as_deref()), Some("feat"));
    }

    #[tokio::test]
    async fn a_deleted_worktree_folder_keeps_holding_its_branch_until_prune_frees_it() {
        let w = worktrees();
        fs::remove_dir_all(&w.worktree).unwrap();
        let branches = get_branches(&w.repo).await.unwrap();
        assert_eq!(branches.iter().find(|b| b.name == "feat").unwrap().worktree_missing, Some(true));
        assert!(list_worktrees(&w.repo).await.unwrap()[1].missing);
        assert_eq!(switch_branch("feat", &w.repo).await.unwrap(), in_worktree(&w.worktree));

        assert_eq!(prune_worktrees(&w.repo).await.unwrap(), [normalized(&w.worktree)]);
        assert_eq!(list_worktrees(&w.repo).await.unwrap().len(), 1);
        assert_eq!(switch_branch("feat", &w.repo).await.unwrap(), SwitchBranchResult::switched());
    }

    #[tokio::test]
    async fn a_locked_worktree_survives_the_prune_even_with_its_folder_gone() {
        let w = worktrees();
        git(&w.repo, &["worktree", "lock", &w.worktree.to_string_lossy()]);
        fs::remove_dir_all(&w.worktree).unwrap();
        assert!(prune_worktrees(&w.repo).await.unwrap().is_empty());
        let held = list_worktrees(&w.repo).await.unwrap().into_iter().find(|w| w.branch.as_deref() == Some("feat")).unwrap();
        assert!(held.locked && held.missing);
        assert_eq!(switch_branch("feat", &w.repo).await.unwrap(), in_worktree(&w.worktree));
    }

    #[tokio::test]
    async fn prune_worktrees_leaves_worktrees_whose_folder_still_exists() {
        let w = worktrees();
        assert!(prune_worktrees(&w.repo).await.unwrap().is_empty());
        assert_eq!(list_worktrees(&w.repo).await.unwrap().len(), 2);
    }

    // --- overviewParsing.test.ts ---

    #[test]
    fn reads_plain_numstat_rows_binaries_and_renames() {
        let out = "3\t1\tsrc/a.ts\0-\t-\timg.png\x005\t0\t\0old/b.ts\0new/b.ts\0";
        let stat = |path: &str, additions, deletions, binary| FileLineStat { path: path.into(), additions, deletions, binary };
        assert_eq!(
            parse_numstat_z(out),
            [stat("src/a.ts", 3, 1, false), stat("img.png", 0, 0, true), stat("new/b.ts", 5, 0, false)]
        );
    }

    #[test]
    fn reads_ahead_behind_gone_and_the_current_branch() {
        let row = |fields: &[&str]| fields.join("\x1f");
        let out = [
            row(&["main", "*", "2026-10-01T10:00:00-03:00", "origin/main", "ahead 2, behind 1", "Fix a | b"]),
            row(&["old", " ", "2026-01-01T10:00:00-03:00", "origin/old", "gone", "Old"]),
            row(&["local", " ", "2026-02-01T10:00:00-03:00", "", "", "Local only"]),
        ]
        .join("\n");
        let branches = parse_branch_overview(&out);
        let (main, old, local) = (&branches[0], &branches[1], &branches[2]);
        assert_eq!((main.name.as_str(), main.is_current, main.ahead, main.behind, main.gone), ("main", true, 2, 1, false));
        assert_eq!((main.upstream.as_deref(), main.subject.as_str()), (Some("origin/main"), "Fix a | b"));
        assert_eq!((old.is_current, old.gone, old.ahead, old.behind), (false, true, 0, 0));
        assert_eq!((local.upstream.as_deref(), local.gone), (None, false));
    }

    /// The shape of `git log -z --numstat --format=\x1e%aI`: date, NUL, newline, then NUL-ended rows.
    fn churn_record(date: &str, rows: &[&str]) -> String {
        [format!("\x1e{date}"), format!("\n{}", rows.join("\0")), String::new()].join("\0")
    }

    #[test]
    fn sums_per_commit_and_ranks_hotspots_following_renames() {
        let out = churn_record("2026-10-02T10:00:00Z", &["10\t2\tsrc/a.ts", "1\t1\tREADME.md"])
            + &churn_record("2026-10-01T10:00:00Z", &["4\t0\t", "src/old.ts", "src/a.ts", "-\t-\tlogo.png"]);
        let churn = parse_churn_log(&out, 100);
        assert_eq!(
            churn.commits,
            [
                ChurnPoint { date: "2026-10-02T10:00:00Z".into(), additions: 11, deletions: 3 },
                ChurnPoint { date: "2026-10-01T10:00:00Z".into(), additions: 4, deletions: 0 },
            ]
        );
        assert_eq!(churn.hotspots[0], FileHotspot { path: "src/a.ts".into(), commits: 2, additions: 14, deletions: 2 });
        assert!(!churn.truncated);
        assert!(parse_churn_log(&out, 2).truncated);
    }

    #[test]
    fn keeps_churn_names_verbatim_accents_and_a_literal_arrow() {
        let churn = parse_churn_log(&churn_record("2026-10-02T10:00:00Z", &["1\t0\tcafé.txt", "2\t0\tx => y.txt"]), 100);
        let mut paths: Vec<&str> = churn.hotspots.iter().map(|h| h.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, ["café.txt", "x => y.txt"]);
    }

    // --- gitPathsAndRefs.test.ts ---

    fn paths_repo() -> TempDir {
        let dir = repo("paths");
        git(&dir.0, &["config", "core.autocrlf", "false"]);
        dir
    }

    fn commit_all(cwd: &Path, message: &str) {
        git(cwd, &["add", "-A"]);
        git(cwd, &["commit", "-q", "-m", message]);
    }

    #[tokio::test]
    async fn switch_branch_refuses_a_name_that_is_a_folder_keeping_its_edits() {
        let dir = paths_repo();
        fs::create_dir_all(dir.0.join("docs")).unwrap();
        fs::write(dir.0.join("docs").join("guide.md"), "a\n").unwrap();
        commit_all(&dir.0, "initial");
        fs::write(dir.0.join("docs").join("guide.md"), "edited\n").unwrap();
        assert!(switch_branch("docs", &dir.0).await.is_err());
        assert_eq!(fs::read_to_string(dir.0.join("docs").join("guide.md")).unwrap(), "edited\n");
    }

    #[tokio::test]
    async fn lists_a_branch_name_shared_with_another_ref_and_switching_to_it_does_not_detach_head() {
        let dir = paths_repo();
        fs::write(dir.0.join("a.txt"), "a\n").unwrap();
        commit_all(&dir.0, "initial");
        git(&dir.0, &["update-ref", "refs/remotes/upstream/main", "HEAD"]);
        git(&dir.0, &["branch", "upstream/main"]);
        git(&dir.0, &["tag", "v1"]);
        git(&dir.0, &["branch", "v1"]);

        let names: Vec<String> = get_branches(&dir.0).await.unwrap().into_iter().map(|b| b.name).collect();
        assert!(names.contains(&"upstream/main".to_string()));
        assert!(names.contains(&"v1".to_string()));
        assert!(get_remote_branches(&dir.0).await.unwrap().contains(&"upstream/main".to_string()));

        switch_branch("upstream/main", &dir.0).await.unwrap();
        assert_eq!(git(&dir.0, &["branch", "--show-current"]), "upstream/main");
    }

    #[tokio::test]
    async fn get_commit_files_gives_a_rename_both_paths_and_non_ascii_names_as_they_are() {
        let dir = paths_repo();
        fs::write(dir.0.join("a.txt"), "line one\nline two\nline three\n").unwrap();
        fs::write(dir.0.join("ação.txt"), "x\n").unwrap();
        commit_all(&dir.0, "initial");
        git(&dir.0, &["mv", "a.txt", "b.txt"]);
        fs::write(dir.0.join("ação.txt"), "y\n").unwrap();
        commit_all(&dir.0, "rename");

        let files = get_commit_files("HEAD", &dir.0).await.unwrap();
        assert!(files.contains(&CommitFile { status: "M".into(), old_path: None, path: "ação.txt".into() }));
        assert!(files.contains(&CommitFile { status: "R100".into(), old_path: Some("a.txt".into()), path: "b.txt".into() }));
        let json = serde_json::to_value(&files).unwrap();
        assert!(json.as_array().unwrap().contains(&serde_json::json!({ "status": "M", "path": "ação.txt" })));
    }

    #[tokio::test]
    async fn logs_only_the_named_file_not_the_ones_its_glob_would_match() {
        let dir = paths_repo();
        fs::write(dir.0.join("file[1].txt"), "a\n").unwrap();
        fs::write(dir.0.join("file1.txt"), "a\n").unwrap();
        commit_all(&dir.0, "initial");
        fs::write(dir.0.join("file1.txt"), "b\n").unwrap();
        commit_all(&dir.0, "only file1");
        fs::write(dir.0.join("file1.txt"), "c\n").unwrap();
        let log = get_log(&dir.0, 10, Some("file[1].txt")).await.unwrap();
        assert_eq!(summaries(&log), ["initial"]);
    }

    // --- gitProcess.test.ts ---

    #[tokio::test]
    async fn checks_out_origin_feature_as_feature_and_upstream_main_beside_an_existing_main() {
        let dir = repo("checkout-remote");
        let cwd = &dir.0;
        commit_file(cwd, "a.txt", "a\n", "initial");
        let url = cwd.to_string_lossy();
        git(cwd, &["remote", "add", "origin", &url]);
        git(cwd, &["remote", "add", "upstream", &url]);
        git(cwd, &["update-ref", "refs/remotes/origin/feature", "HEAD"]);
        git(cwd, &["update-ref", "refs/remotes/upstream/main", "HEAD"]);

        assert!(checkout_remote_branch("origin/feature", cwd).await.unwrap().switched);
        assert_eq!(git(cwd, &["branch", "--show-current"]), "feature");

        git(cwd, &["checkout", "-q", "main"]);
        assert!(checkout_remote_branch("upstream/main", cwd).await.unwrap().switched);
        assert_eq!(git(cwd, &["branch", "--show-current"]), "upstream/main");
        // The short name is ambiguous with the local branch, so git prints
        // remotes/upstream/main. The upstream ref itself is still the remote one.
        assert_eq!(git(cwd, &["rev-parse", "@{upstream}"]), git(cwd, &["rev-parse", "refs/remotes/upstream/main"]));
        assert_eq!(git(cwd, &["rev-parse", "main"]), git(cwd, &["rev-parse", "upstream/main"]));
    }

    // --- branchIntegration.test.ts: deleteRemoteBranch ---

    /// A repository whose `squashed` branch is on a bare origin.
    struct Pushed {
        repo: TempDir,
        remote: TempDir,
        other: TempDir,
    }

    fn pushed() -> Pushed {
        let repo = repo("integration");
        commit_file(&repo.0, "a.txt", "a\n", "initial");
        git(&repo.0, &["checkout", "-q", "-b", "squashed"]);
        commit_file(&repo.0, "s1.txt", "1\n", "squash part 1");
        commit_file(&repo.0, "s2.txt", "2\n", "squash part 2");
        git(&repo.0, &["checkout", "-q", "main"]);
        let remote = TempDir::new("remote");
        git(&remote.0, &["init", "-q", "--bare"]);
        git(&repo.0, &["remote", "add", "origin", &remote.0.to_string_lossy()]);
        git(&repo.0, &["push", "-q", "origin", "squashed"]);
        Pushed { repo, remote, other: TempDir::new("other") }
    }

    #[tokio::test]
    async fn refuses_when_origin_moved_since_the_last_fetch_and_deletes_at_the_expected_tip() {
        let p = pushed();
        let (ctx, _) = Ctx::for_test(p.other.0.join("user-data"));
        let seen = git(&p.repo.0, &["rev-parse", "origin/squashed"]);
        // Someone else pushes to the branch after our fetch.
        let other = p.other.0.join("clone");
        fs::create_dir_all(&other).unwrap();
        git(&other, &["clone", "-q", "-b", "squashed", &p.remote.0.to_string_lossy(), "."]);
        git(&other, &["config", "user.name", "Other"]);
        git(&other, &["config", "user.email", "other@example.com"]);
        git(&other, &["config", "commit.gpgsign", "false"]);
        commit_file(&other, "theirs.txt", "x\n", "pushed by someone else");
        git(&other, &["push", "-q", "origin", "squashed"]);

        assert!(delete_remote_branch(&ctx, "squashed", &p.repo.0, Some(&seen)).await.is_err());
        assert_ne!(git(&p.remote.0, &["branch", "--list", "squashed"]), "");

        git(&p.repo.0, &["fetch", "-q", "origin"]);
        let tip = git(&p.repo.0, &["rev-parse", "origin/squashed"]);
        delete_remote_branch(&ctx, "squashed", &p.repo.0, Some(&tip)).await.unwrap();
        assert_eq!(git(&p.remote.0, &["branch", "--list", "squashed"]), "");
    }

    #[tokio::test]
    async fn treats_a_branch_already_gone_on_origin_as_deleted_dropping_the_stale_ref() {
        let p = pushed();
        let (ctx, _) = Ctx::for_test(p.other.0.join("user-data"));
        git(&p.remote.0, &["branch", "-D", "squashed"]);
        let tip = git(&p.repo.0, &["rev-parse", "origin/squashed"]);
        delete_remote_branch(&ctx, "squashed", &p.repo.0, Some(&tip)).await.unwrap();
        assert_eq!(git(&p.repo.0, &["branch", "-r", "--list", "origin/squashed"]), "");
    }

    #[tokio::test]
    async fn deleting_a_remote_branch_never_touches_the_tag_of_the_same_name() {
        let p = pushed();
        let (ctx, _) = Ctx::for_test(p.other.0.join("user-data"));
        git(&p.repo.0, &["tag", "squashed"]);
        git(&p.repo.0, &["push", "-q", "origin", "refs/tags/squashed"]);
        let tip = git(&p.repo.0, &["rev-parse", "refs/remotes/origin/squashed"]);
        let on_origin = || git(&p.remote.0, &["for-each-ref", "--format=%(refname)"]);
        delete_remote_branch(&ctx, "squashed", &p.repo.0, Some(&tip)).await.unwrap();
        assert_eq!(on_origin(), "refs/tags/squashed");
        // GitHub had deleted it already, with and without a known tip.
        for expected in [Some(tip.as_str()), None] {
            git(&p.repo.0, &["update-ref", "refs/remotes/origin/squashed", &tip]);
            delete_remote_branch(&ctx, "squashed", &p.repo.0, expected).await.unwrap();
            assert_eq!(on_origin(), "refs/tags/squashed");
            assert_eq!(git(&p.repo.0, &["for-each-ref", "refs/remotes/origin/squashed"]), "");
        }
    }

    #[tokio::test]
    async fn a_renamed_published_branch_is_ready_to_be_published_again() {
        let p = pushed();
        let cwd = &p.repo.0;
        let upstream = |branch: &str| git(cwd, &["for-each-ref", "--format=%(upstream)", &format!("refs/heads/{branch}")]);
        git(cwd, &["branch", "-q", "--set-upstream-to=origin/squashed", "squashed"]);
        rename_branch("squashed", "renamed", cwd).await.unwrap();
        assert_eq!(upstream("renamed"), "");
        // One that already followed another name keeps following it.
        git(cwd, &["branch", "-q", "--track", "topic", "origin/squashed"]);
        rename_branch("topic", "topic2", cwd).await.unwrap();
        assert_eq!(upstream("topic2"), "refs/remotes/origin/squashed");
        // So does one git can still push there.
        git(cwd, &["config", "push.default", "upstream"]);
        git(cwd, &["branch", "-q", "--track", "squashed", "origin/squashed"]);
        rename_branch("squashed", "mine", cwd).await.unwrap();
        assert_eq!(upstream("mine"), "refs/remotes/origin/squashed");
    }

    // --- The helpers ported with them ---

    #[test]
    fn parses_checkout_blockers_only_under_their_header() {
        let stderr = "error: Your local changes to the following files would be overwritten by checkout:\n\ta.txt\n\tdir/b.txt\nPlease commit your changes or stash them before you switch branches.\nAborting\n";
        assert_eq!(parse_checkout_blockers(stderr), Some(strings(&["a.txt", "dir/b.txt"])));
        assert_eq!(parse_checkout_blockers("error: pathspec 'x' did not match"), None);
    }

    #[test]
    fn normalizes_blamed_paths_like_ignore_patterns() {
        assert_eq!(normalize_git_ignore_pattern("./src\\a.ts "), "src/a.ts");
        assert_eq!(normalize_git_ignore_pattern("file\\[1\\].txt"), "file\\[1\\].txt");
        assert_eq!(normalize_git_ignore_pattern("name\\  "), "name\\ ");
    }

    #[test]
    fn serializes_switch_results_and_commit_details_as_the_ui_reads_them() {
        assert_eq!(serde_json::to_value(SwitchBranchResult::switched()).unwrap(), serde_json::json!({ "switched": true }));
        let blocked = SwitchBranchResult { switched: false, blocking_files: Some(strings(&["a"])), worktree_path: None, left_behind: None };
        assert_eq!(serde_json::to_value(blocked).unwrap(), serde_json::json!({ "switched": false, "blockingFiles": ["a"] }));
        let (commit, _) = split_commit(&["h", "s", "n", "e", "d", "sum", " body \n"].join("\x1f"));
        let details = serde_json::to_value(CommitDetails { commit, parents: strings(&["p"]) }).unwrap();
        let keys: Vec<&String> = details.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["hash", "shortHash", "authorName", "authorEmail", "date", "summary", "body", "parents"]);
        assert_eq!(details["body"], "body");
    }

    #[test]
    fn blame_dates_are_iso_in_utc_with_milliseconds() {
        assert_eq!(iso_from_unix_seconds("1700000000").unwrap(), "2023-11-14T22:13:20.000Z");
    }

    #[tokio::test]
    async fn reads_the_commit_behind_an_annotated_tag() {
        let dir = repo("history-tag");
        commit_file(&dir.0, "a.txt", "a\n", "one");
        git(&dir.0, &["tag", "-a", "v1", "-m", "release one"]);
        let head = git(&dir.0, &["rev-parse", "HEAD"]);
        assert_eq!(get_commit_details(&dir.0, "v1").await.unwrap().unwrap().commit.hash, head);
        assert_eq!(get_commit_files("v1", &dir.0).await.unwrap()[0].path, "a.txt");
        assert!(get_commit_details(&dir.0, "missing").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_branch_created_from_a_remote_one_does_not_track_it() {
        let dir = repo("history-no-track");
        commit_file(&dir.0, "a.txt", "a\n", "one");
        git(&dir.0, &["remote", "add", "origin", "."]);
        git(&dir.0, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        for (name, checkout) in [("a", false), ("b", true)] {
            create_branch(name, &dir.0, checkout, Some("origin/main")).await.unwrap();
            assert_eq!(git(&dir.0, &["for-each-ref", "--format=%(upstream)", &format!("refs/heads/{name}")]), "");
        }
    }

    #[tokio::test]
    async fn a_reorganization_never_touches_a_file_that_stopped_being_tracked() {
        let dir = repo("history-ignored");
        let repo = &dir.0;
        commit_file(repo, "config.local", "default\n", "base");
        git(repo, &["remote", "add", "origin", "."]);
        git(repo, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        git(repo, &["rm", "-q", "--cached", "config.local"]);
        commit_file(repo, ".gitignore", "config.local\n", "stop tracking");
        commit_file(repo, "b.txt", "b\n", "work");
        fs::write(repo.join("config.local"), "PRIVATE\n").unwrap();

        let info = get_local_rebase_info(repo).await.unwrap();
        assert_eq!(info.blocked, None);
        let plan: Vec<RebaseStep> = info.commits.iter().map(|commit| step(&commit.hash, "pick")).collect();
        let err = run_local_rebase(repo, &plan, info.head.as_deref()).await.unwrap_err();
        assert_eq!(err, msg!("git.rebaseWouldOverwrite", "config.local").into());
        assert_eq!(fs::read_to_string(repo.join("config.local")).unwrap(), "PRIVATE\n");
        assert_eq!(git(repo, &["symbolic-ref", "--short", "HEAD"]), "main");
    }

    #[tokio::test]
    async fn a_detached_head_is_not_listed_as_a_branch() {
        let dir = repo("detached-branches");
        commit_file(&dir.0, "a.txt", "a\n", "a");
        git(&dir.0, &["checkout", "-q", "--detach"]);
        let names: Vec<(String, bool)> = get_branches(&dir.0).await.unwrap().into_iter().map(|b| (b.name, b.is_current)).collect();
        assert_eq!(names, [("main".to_string(), false)]);
    }

    #[tokio::test]
    async fn a_file_renamed_into_a_folder_of_its_own_name_shows_only_its_own_lines() {
        let dir = repo("rename-into-folder");
        let body: String = (1..=30).map(|n| format!("{n}\n")).collect();
        commit_file(&dir.0, "config", &body, "a");
        git(&dir.0, &["mv", "config", "moved"]);
        fs::create_dir(dir.0.join("config")).unwrap();
        git(&dir.0, &["mv", "moved", "config/index.txt"]);
        fs::write(dir.0.join("config/index.txt"), body.replace("\n5\n", "\nfive\n")).unwrap();
        fs::write(dir.0.join("config/other.txt"), "other\n").unwrap();
        git(&dir.0, &["add", "-A"]);
        let own = |diff: String| {
            assert!(diff.contains("rename from config\n") && diff.contains("+five"), "{diff}");
            assert!(!diff.contains("other"), "{diff}");
        };
        own(super::super::repo::get_diff("config/index.txt", &dir.0, true).await.unwrap());
        git(&dir.0, &["commit", "-qm", "rename"]);
        own(get_commit_diff("HEAD", "config/index.txt", &dir.0).await.unwrap());
    }

    #[tokio::test]
    async fn the_file_timeline_keeps_the_real_name_git_quotes() {
        let dir = repo("timeline-quoted");
        commit_file(&dir.0, "a.txt", "1\n", "a");
        fs::write(dir.0.join("a.txt"), "something else\n").unwrap();
        let blob = git(&dir.0, &["hash-object", "-w", "a.txt"]);
        // Into the index only: Windows allows no such name on disk.
        git(&dir.0, &["-c", "core.protectNTFS=false", "update-index", "--add", "--cacheinfo", &format!("100644,{blob},we\"ird.txt")]);
        git(&dir.0, &["commit", "-qm", "quoted"]);
        let timeline = get_file_timeline(&dir.0, "we\"ird.txt", 10).await.unwrap();
        assert_eq!(timeline.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["we\"ird.txt"]);
    }

    #[tokio::test]
    async fn a_renamed_file_shows_only_the_lines_that_changed() {
        let dir = repo("rename-diff");
        let body: String = (1..=30).map(|n| format!("{n}\n")).collect();
        commit_file(&dir.0, "old.txt", &body, "a");
        git(&dir.0, &["mv", "old.txt", "new.txt"]);
        fs::write(dir.0.join("new.txt"), body.replace("\n5\n", "\nfive\n")).unwrap();
        git(&dir.0, &["add", "-A"]);
        let changed = |diff: &str| diff.lines().filter(|l| (l.starts_with('+') || l.starts_with('-')) && !l.starts_with("+++") && !l.starts_with("---")).map(String::from).collect::<Vec<_>>();
        assert_eq!(changed(&super::super::repo::get_diff("new.txt", &dir.0, true).await.unwrap()), ["-5", "+five"]);
        git(&dir.0, &["commit", "-qm", "rename"]);
        assert_eq!(changed(&get_commit_diff("HEAD", "new.txt", &dir.0).await.unwrap()), ["-5", "+five"]);
    }
}
