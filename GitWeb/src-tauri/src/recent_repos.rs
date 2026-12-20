//! The recent repositories on the initial screen, and the folders (groups)
//! the user files them into. Stored in `recent-repos.json` in the user-data
//! folder.

use std::io;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::app_data::{read_json, update_json};
use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::ipc::{blocking, json, Args};

const FILE_NAME: &str = "recent-repos.json";

// Applies only to repositories with no group: those are history, and history
// rotates. Anything the user filed into a folder is organisation, and is kept
// however old it gets (see prune_and_cap).
const MAX_UNGROUPED: usize = 20;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, export_to = "../../src/shared/generated/"))]
pub struct RepoGroup {
    pub id: String,
    pub name: String,
    pub collapsed: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, export_to = "../../src/shared/generated/"))]
pub struct RecentRepository {
    pub name: String,
    pub path: String,
    /// null = loose, in the "Sem pasta" section.
    pub group_id: Option<String>,
    /// Recomputed on every list(); never persisted.
    pub missing: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export, export_to = "../../src/shared/generated/"))]
pub struct RecentReposData {
    pub groups: Vec<RepoGroup>,
    pub repos: Vec<RecentRepository>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredRepo {
    name: String,
    path: String,
    group_id: Option<String>,
}

/// On-disk shape. v1 was a bare array of repositories.
#[derive(Clone, Debug, Default, Serialize)]
struct StoredFile {
    version: u8,
    groups: Vec<RepoGroup>,
    repos: Vec<StoredRepo>,
}

#[derive(Deserialize)]
pub struct RepoMove {
    pub from: String,
    pub to: String,
}

/// Lexical, like Node's path.resolve: absolute, `.` and `..` folded, no
/// trailing separator, native separators. Links are not followed.
fn canonical_path(path: &str) -> String {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| PathBuf::from(path));
    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().into_owned()
}

fn same_component(a: &Component, b: &Component) -> bool {
    if cfg!(windows) {
        a.as_os_str().to_string_lossy().to_lowercase() == b.as_os_str().to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

/// One spelling per folder: on Windows, letter case does not make another repository.
fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.to_lowercase() == b.to_lowercase()
    } else {
        a == b
    }
}

fn basename(path: &str) -> String {
    Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

/// What follows `base` in `path`, when `path` is `base` itself or inside it.
fn suffix_under(base: &str, path: &str) -> Option<PathBuf> {
    let base: Vec<Component> = Path::new(base).components().collect();
    let path: Vec<Component> = Path::new(path).components().collect();
    if path.len() < base.len() || !base.iter().zip(&path).all(|(a, b)| same_component(a, b)) {
        return None;
    }
    Some(path[base.len()..].iter().collect())
}

/// Keeps the first entry of each folder (the list is most-recent first).
fn dedupe(repos: Vec<StoredRepo>) -> Vec<StoredRepo> {
    let mut kept: Vec<StoredRepo> = Vec::new();
    for repo in repos {
        if !kept.iter().any(|k| same_path(&k.path, &repo.path)) {
            kept.push(repo);
        }
    }
    kept
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Accepts the v1 bare array and the v2 object, so old installs migrate silently.
fn normalize(raw: Option<Value>) -> StoredFile {
    let raw = raw.unwrap_or(Value::Null);
    let stored = |entry: &Value, group_id: Option<String>| {
        let path = text(entry, "path")?;
        Some(StoredRepo {
            name: text(entry, "name").unwrap_or_else(|| basename(&path)),
            path: canonical_path(&path),
            group_id,
        })
    };
    if let Value::Array(entries) = &raw {
        let repos = entries.iter().filter_map(|entry| stored(entry, None)).collect();
        return StoredFile { version: 2, groups: Vec::new(), repos: dedupe(repos) };
    }
    let groups: Vec<RepoGroup> = raw
        .get("groups")
        .and_then(Value::as_array)
        .map(|groups| {
            groups
                .iter()
                .filter_map(|group| {
                    Some(RepoGroup {
                        id: text(group, "id")?,
                        name: text(group, "name")?,
                        collapsed: group.get("collapsed").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let repos = raw
        .get("repos")
        .and_then(Value::as_array)
        .map(|repos| {
            repos
                .iter()
                .filter_map(|entry| {
                    // A group that no longer exists would strand the repo invisibly.
                    let group_id = text(entry, "groupId").filter(|id| groups.iter().any(|g| &g.id == id));
                    stored(entry, group_id)
                })
                .collect()
        })
        .unwrap_or_default();
    StoredFile { version: 2, groups, repos: dedupe(repos) }
}

/// Drops loose repositories that vanished from disk or fell past the cap.
/// Grouped ones survive both: a disconnected external drive must not silently
/// erase how the user organised things; the list shows them as missing.
fn prune_and_cap(mut file: StoredFile) -> StoredFile {
    let mut loose = 0;
    file.repos.retain(|repo| {
        if repo.group_id.is_some() {
            return true;
        }
        let keep = loose < MAX_UNGROUPED && Path::new(&repo.path).exists();
        if keep {
            loose += 1;
        }
        keep
    });
    file
}

fn to_data(file: StoredFile) -> RecentReposData {
    RecentReposData {
        groups: file.groups,
        repos: file
            .repos
            .into_iter()
            .map(|repo| RecentRepository {
                missing: !Path::new(&repo.path).exists(),
                name: repo.name,
                path: repo.path,
                group_id: repo.group_id,
            })
            .collect(),
    }
}

fn mutate(dir: &Path, updater: impl FnOnce(StoredFile) -> StoredFile) -> io::Result<RecentReposData> {
    update_json(&dir.join(FILE_NAME), |raw| prune_and_cap(updater(normalize(raw)))).map(to_data)
}

/// Read-only: prunes for the caller's view but never writes, so a listing does
/// not rewrite the file on every render. A real mutation drops them for good.
pub fn list(dir: &Path) -> RecentReposData {
    to_data(prune_and_cap(normalize(read_json(&dir.join(FILE_NAME)))))
}

pub fn add(dir: &Path, paths: &[String]) -> io::Result<RecentReposData> {
    mutate(dir, |mut file| {
        let incoming: Vec<String> = paths.iter().map(|path| canonical_path(path)).collect();
        // Re-adding a repository must not tear it out of its folder.
        let added: Vec<StoredRepo> = incoming
            .iter()
            .map(|path| StoredRepo {
                name: basename(path),
                path: path.clone(),
                group_id: file.repos.iter().find(|r| same_path(&r.path, path)).and_then(|r| r.group_id.clone()),
            })
            .collect();
        file.repos.retain(|r| !incoming.iter().any(|path| same_path(path, &r.path)));
        file.repos.splice(0..0, added);
        file
    })
}

/// Repositories that changed folder keep their place in the list and in their group.
pub fn move_repos(dir: &Path, moves: &[RepoMove]) -> io::Result<RecentReposData> {
    mutate(dir, |mut file| {
        for repo in &mut file.repos {
            let moved = moves.iter().find_map(|m| {
                let suffix = suffix_under(&canonical_path(&m.from), &repo.path)?;
                Some(canonical_path(&Path::new(&m.to).join(suffix).to_string_lossy()))
            });
            if let Some(path) = moved {
                repo.name = basename(&path);
                repo.path = path;
            }
        }
        file
    })
}

pub fn remove(dir: &Path, path: &str) -> io::Result<RecentReposData> {
    let path = canonical_path(path);
    mutate(dir, |mut file| {
        file.repos.retain(|r| !same_path(&r.path, &path));
        file
    })
}

/// A random UUID v4, as crypto.randomUUID() gives.
pub fn new_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).expect("no OS randomness");
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // UUID version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

pub fn create_group(dir: &Path, name: &str) -> io::Result<RecentReposData> {
    let name = match name.trim() {
        "" => "Nova pasta".to_string(),
        trimmed => trimmed.to_string(),
    };
    mutate(dir, |mut file| {
        file.groups.push(RepoGroup { id: new_id(), name, collapsed: false });
        file
    })
}

pub fn rename_group(dir: &Path, id: &str, name: &str) -> io::Result<RecentReposData> {
    let name = name.trim();
    mutate(dir, |mut file| {
        if let Some(group) = file.groups.iter_mut().find(|g| g.id == id && !name.is_empty()) {
            group.name = name.to_string();
        }
        file
    })
}

/// Deleting a folder never deletes repositories: they fall back to loose.
pub fn delete_group(dir: &Path, id: &str) -> io::Result<RecentReposData> {
    mutate(dir, |mut file| {
        file.groups.retain(|g| g.id != id);
        for repo in &mut file.repos {
            if repo.group_id.as_deref() == Some(id) {
                repo.group_id = None;
            }
        }
        file
    })
}

pub fn set_repo_group(dir: &Path, path: &str, group_id: Option<String>) -> io::Result<RecentReposData> {
    let path = canonical_path(path);
    mutate(dir, |mut file| {
        for repo in &mut file.repos {
            if same_path(&repo.path, &path) {
                repo.group_id = group_id.clone();
            }
        }
        file
    })
}

pub fn set_group_collapsed(dir: &Path, id: &str, collapsed: bool) -> io::Result<RecentReposData> {
    mutate(dir, |mut file| {
        for group in &mut file.groups {
            if group.id == id {
                group.collapsed = collapsed;
            }
        }
        file
    })
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let dir = ctx.user_data.clone();
    let data = match channel {
        "recentRepos:list" => blocking(move || Ok(list(&dir))).await,
        "recentRepos:add" => {
            let path: String = args.get(0)?;
            blocking(move || add(&dir, &[path])).await
        }
        "recentRepos:addMany" => {
            let paths: Vec<String> = args.get(0)?;
            blocking(move || add(&dir, &paths)).await
        }
        "recentRepos:move" => {
            let moves: Vec<RepoMove> = args.get(0)?;
            blocking(move || move_repos(&dir, &moves)).await
        }
        "recentRepos:remove" => {
            let path: String = args.get(0)?;
            blocking(move || remove(&dir, &path)).await
        }
        "recentRepos:createGroup" => {
            let name: String = args.get(0)?;
            blocking(move || create_group(&dir, &name)).await
        }
        "recentRepos:renameGroup" => {
            let (id, name): (String, String) = (args.get(0)?, args.get(1)?);
            blocking(move || rename_group(&dir, &id, &name)).await
        }
        "recentRepos:deleteGroup" => {
            let id: String = args.get(0)?;
            blocking(move || delete_group(&dir, &id)).await
        }
        "recentRepos:setRepoGroup" => {
            let (path, group): (String, Option<String>) = (args.get(0)?, args.get(1)?);
            blocking(move || set_repo_group(&dir, &path, group)).await
        }
        "recentRepos:setGroupCollapsed" => {
            let (id, collapsed): (String, bool) = (args.get(0)?, args.get(1)?);
            blocking(move || set_group_collapsed(&dir, &id, collapsed)).await
        }
        _ => return Ok(None),
    };
    Ok(Some(json(data?)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::fs;

    fn paths(data: &RecentReposData) -> Vec<&str> {
        data.repos.iter().map(|r| r.path.as_str()).collect()
    }

    #[test]
    fn adds_most_recent_first_without_duplicates() {
        let dir = TempDir::new("add");
        let (a, b) = (dir.dir("a"), dir.dir("b"));
        add(&dir.0, std::slice::from_ref(&a)).unwrap();
        add(&dir.0, std::slice::from_ref(&b)).unwrap();
        // Another spelling of the same folder moves it to the top, once.
        let data = add(&dir.0, &[format!("{a}/./")]).unwrap();
        assert_eq!(paths(&data), [a.as_str(), b.as_str()]);
        assert_eq!(data.repos[0].name, "a");
        assert_eq!(list(&dir.0), data);
    }

    #[test]
    fn re_adding_keeps_the_group() {
        let dir = TempDir::new("regroup");
        let a = dir.dir("a");
        add(&dir.0, std::slice::from_ref(&a)).unwrap();
        let group = create_group(&dir.0, "  Work ").unwrap().groups[0].clone();
        assert_eq!(group.name, "Work");
        set_repo_group(&dir.0, &a, Some(group.id.clone())).unwrap();
        let data = add(&dir.0, &[a]).unwrap();
        assert_eq!(data.repos[0].group_id.as_deref(), Some(group.id.as_str()));
    }

    #[test]
    fn drops_vanished_loose_repos_but_keeps_grouped_ones_as_missing() {
        let dir = TempDir::new("prune");
        let (loose, grouped) = (dir.dir("loose"), dir.dir("grouped"));
        add(&dir.0, &[loose.clone(), grouped.clone()]).unwrap();
        let group = create_group(&dir.0, "Work").unwrap().groups[0].id.clone();
        set_repo_group(&dir.0, &grouped, Some(group)).unwrap();
        fs::remove_dir_all(&loose).unwrap();
        fs::remove_dir_all(&grouped).unwrap();
        let data = list(&dir.0);
        assert_eq!(paths(&data), [grouped.as_str()]);
        assert!(data.repos[0].missing);
    }

    #[test]
    fn caps_loose_repos_only() {
        let dir = TempDir::new("cap");
        let grouped = dir.dir("grouped");
        add(&dir.0, std::slice::from_ref(&grouped)).unwrap();
        let group = create_group(&dir.0, "Work").unwrap().groups[0].id.clone();
        set_repo_group(&dir.0, &grouped, Some(group)).unwrap();
        let many: Vec<String> = (0..25).map(|i| dir.dir(&format!("r{i}"))).collect();
        let data = add(&dir.0, &many).unwrap();
        assert_eq!(data.repos.len(), MAX_UNGROUPED + 1);
        assert!(data.repos.iter().any(|r| r.path == grouped));
    }

    #[test]
    fn deleting_a_group_makes_its_repos_loose() {
        let dir = TempDir::new("delete");
        let a = dir.dir("a");
        add(&dir.0, std::slice::from_ref(&a)).unwrap();
        let group = create_group(&dir.0, "Work").unwrap().groups[0].id.clone();
        set_repo_group(&dir.0, &a, Some(group.clone())).unwrap();
        set_group_collapsed(&dir.0, &group, true).unwrap();
        assert!(rename_group(&dir.0, &group, " ").unwrap().groups[0].collapsed);
        let data = delete_group(&dir.0, &group).unwrap();
        assert!(data.groups.is_empty());
        assert_eq!(data.repos[0].group_id, None);
    }

    #[test]
    fn migrates_the_v1_array_and_drops_unknown_groups() {
        let dir = TempDir::new("v1");
        let a = dir.dir("a");
        fs::write(dir.0.join(FILE_NAME), serde_json::json!([{ "path": a }, { "name": "x" }]).to_string()).unwrap();
        assert_eq!(paths(&list(&dir.0)), [a.as_str()]);
        fs::write(
            dir.0.join(FILE_NAME),
            serde_json::json!({ "version": 2, "groups": [], "repos": [{ "path": a, "groupId": "gone" }] }).to_string(),
        )
        .unwrap();
        assert_eq!(list(&dir.0).repos[0].group_id, None);
    }

    #[test]
    fn moves_keep_order_and_group() {
        let dir = TempDir::new("move");
        let (site, api) = (dir.dir("site"), dir.dir("api"));
        add(&dir.0, &[api.clone(), site.clone()]).unwrap();
        let group = create_group(&dir.0, "Work").unwrap().groups[0].id.clone();
        set_repo_group(&dir.0, &site, Some(group.clone())).unwrap();
        let (new_site, new_api) = (dir.dir("acme/site"), dir.dir("acme/api"));
        let data = move_repos(
            &dir.0,
            &[RepoMove { from: site, to: new_site.clone() }, RepoMove { from: api, to: new_api.clone() }],
        )
        .unwrap();
        assert_eq!(paths(&data), [new_api.as_str(), new_site.as_str()]);
        assert_eq!(data.repos[1].group_id.as_deref(), Some(group.as_str()));
        assert!(data.repos.iter().all(|r| !r.missing));
    }

    #[test]
    fn moves_descendants_but_not_sibling_prefixes() {
        let dir = TempDir::new("descend");
        let (site, child, sibling) = (dir.dir("site"), dir.dir("site/nested/child"), dir.dir("site-other"));
        add(&dir.0, &[child, site.clone(), sibling.clone()]).unwrap();
        let target = dir.path("acme/site");
        let moved_child = dir.dir("acme/site/nested/child");
        let data = move_repos(&dir.0, &[RepoMove { from: site, to: target.clone() }]).unwrap();
        assert_eq!(paths(&data), [moved_child.as_str(), target.as_str(), sibling.as_str()]);
        assert_eq!(data.repos[0].name, "child");
    }
}
