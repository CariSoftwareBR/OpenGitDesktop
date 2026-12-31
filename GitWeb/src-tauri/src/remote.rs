//! What a remote URL says: the GitHub repository behind it (and where its
//! token is kept), the account that owns it on any host, and whether git may
//! be handed it as a clone source. The UI applies the same rules in
//! src/shared/githubRemote.ts and src/shared/remoteOwner.ts, held together by
//! test/fixtures/sharedRules.json.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct RemoteInfo {
    pub host: String,
    pub api_base: String,
    pub owner: String,
    pub repo: String,
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid pattern")
}

/// https://github.com/owner/repo(.git), an Enterprise host, git@host:owner/repo(.git)
/// or ssh://git@host:port/owner/repo(.git).
pub fn parse_github_remote(url: &str) -> Option<RemoteInfo> {
    // `[^/@]+` for the host so `https://user:pass@host/o/r` can't be parsed
    // with the credentials glued onto the host: that would key the token
    // store on a host that doesn't exist.
    static HTTPS: LazyLock<Regex> = LazyLock::new(|| regex(r"^https?://(?:[^/@]*@)?([^/@]+)/([^/]+)/(.+?)(\.git)?/?$"));
    static SSH: LazyLock<Regex> = LazyLock::new(|| regex(r"^git@([^:]+):([^/]+)/(.+?)(\.git)?$"));
    // Without the port: it is SSH's, and the host names the API and the saved token.
    static SSH_URL: LazyLock<Regex> = LazyLock::new(|| regex(r"^ssh://(?:[^/@]*@)?([^/@:]+)(?::[0-9]+)?/([^/]+)/(.+?)(\.git)?/?$"));
    static NAME: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z0-9._-]+$"));
    let captures = HTTPS.captures(url).or_else(|| SSH.captures(url)).or_else(|| SSH_URL.captures(url))?;
    let (raw_host, owner, repo) = (&captures[1], &captures[2], &captures[3]);
    // GitHub's SSH over port 443.
    let raw_host = if raw_host == "ssh.github.com" { "github.com" } else { raw_host };
    // They end up in API paths, where `..` climbs out of /repos/{owner}/{repo}.
    if ![owner, repo].iter().all(|name| NAME.is_match(name) && *name != "." && *name != "..") {
        return None;
    }
    let host = normalize_host(raw_host).ok()?;
    Some(RemoteInfo { api_base: api_base_for_host(&host).ok()?, host, owner: owner.to_string(), repo: repo.to_string() })
}

/// The host is pasted into https://{host}/... with the token attached, so
/// `@`, `/`, `\`, `?` or `#` in it would send that token somewhere else.
pub fn is_valid_github_host(host: &str) -> bool {
    static HOST: LazyLock<Regex> = LazyLock::new(|| regex(r"^[a-z0-9.-]+(:[0-9]+)?$"));
    HOST.is_match(&host.trim().to_lowercase())
}

// A host the user types is checked with a translated message where it comes
// in; reaching this error means a caller skipped that check.
fn normalize_host(host: &str) -> AppResult<String> {
    if !is_valid_github_host(host) {
        return Err(AppError::raw(format!("Host do GitHub inválido: \"{host}\"")));
    }
    Ok(host.trim().to_lowercase())
}

pub fn api_base_for_host(host: &str) -> AppResult<String> {
    let host = normalize_host(host)?;
    Ok(if host == "github.com" { "https://api.github.com".to_string() } else { format!("https://{host}/api/v3") })
}

/// GraphQL lives beside REST on github.com but not under /api/v3 on Enterprise Server.
pub fn graphql_url_for_host(host: &str) -> AppResult<String> {
    let host = normalize_host(host)?;
    Ok(if host == "github.com" { "https://api.github.com/graphql".to_string() } else { format!("https://{host}/api/graphql") })
}

/// Where a host's GitHub token (PAT or OAuth) is kept in the secret store.
pub fn credential_key(host: &str) -> AppResult<String> {
    Ok(format!("GitWeb/GitHub/{}", normalize_host(host)?))
}

/// The rel="next" target of a GitHub `Link` header, or None on the last page.
pub fn next_page_url(link: Option<&str>) -> Option<String> {
    static NEXT: LazyLock<Regex> = LazyLock::new(|| regex(r#"<([^>]+)>\s*;\s*rel="?next"?"#));
    link?.split(',').find_map(|part| NEXT.captures(part).map(|c| c[1].to_string()))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct ParsedRemote {
    pub host: String,
    pub owner: String,
    pub name: String,
}

/// The account behind a remote path. Hosts that put routing in the path get
/// it removed, since the owner decides real folders on disk:
///   Azure DevOps  org/proj/_git/repo, v3/org/proj/repo → org
///   Bitbucket Server  scm/PROJ/repo → PROJ
/// Anything else keeps the whole path, so GitLab subgroups stay `a/b`.
fn owner_of(host: &str, segments: &[&str]) -> String {
    let lower = host.to_lowercase();
    let hostname = lower.split(':').next().unwrap_or_default();
    let is_visual_studio = hostname.ends_with(".visualstudio.com");
    if hostname == "dev.azure.com" || hostname.ends_with(".dev.azure.com") || is_visual_studio {
        if segments[0] == "v3" && segments.len() >= 3 {
            return segments[1].to_string();
        }
        // org.visualstudio.com/[DefaultCollection/]proj/_git/repo has the org in the host.
        if is_visual_studio {
            return hostname.split('.').next().unwrap_or_default().to_string();
        }
        return segments[0].to_string();
    }
    let path = &segments[..segments.len() - 1];
    if path[0] == "scm" && path.len() >= 2 {
        return path[1..].join("/");
    }
    path.join("/")
}

fn parsed_remote(host: &str, path: &str) -> Option<ParsedRemote> {
    static GIT_SUFFIX: LazyLock<Regex> = LazyLock::new(|| regex(r"\.git/?$"));
    let path = GIT_SUFFIX.replace(path, "");
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 {
        return None;
    }
    Some(ParsedRemote { host: host.to_string(), owner: owner_of(host, &segments), name: segments[segments.len() - 1].to_string() })
}

/// Any host, unlike parse_github_remote.
pub fn parse_remote_url(raw: &str) -> Option<ParsedRemote> {
    let url = raw.trim();
    if url.is_empty() {
        return None;
    }
    // scp-like (git@host:owner/repo). A URL with a scheme goes to the URL
    // parser, which is what tells a port from the first path segment.
    static SCP: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z0-9_.-]+@([^:/\s]+)[:/](.+)$"));
    if let Some(captures) = SCP.captures(url) {
        return parsed_remote(&captures[1], &captures[2]);
    }
    let parsed = url::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "https" | "http" | "git" | "ssh" | "git+ssh") {
        return None;
    }
    let host = match (parsed.host_str(), parsed.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        (None, _) => String::new(),
    };
    parsed_remote(&host, parsed.path())
}

/// Owners come from a URL anyone can write, so `git@host:../../x/repo` must
/// not become a path that climbs out of the base folder. GitLab subgroups
/// (`a/b`) are legitimate and become nested folders.
pub fn owner_folders(owner: &str) -> Option<Vec<String>> {
    let segments: Vec<&str> = owner.split('/').filter(|s| !s.is_empty()).collect();
    // A trailing dot also covers `.` and `..`; Windows strips trailing dots and spaces.
    static UNSAFE: LazyLock<Regex> = LazyLock::new(|| regex(r#"[<>:"|?*\\\x00-\x1f]|[. ]$"#));
    if segments.is_empty() || segments.iter().any(|segment| UNSAFE.is_match(segment)) {
        return None;
    }
    Some(segments.into_iter().map(str::to_string).collect())
}

/// A full path on this computer (C:\Git, /home/me, \\server\share), not one
/// relative to wherever the app runs.
pub fn is_absolute_local_path(path: &str) -> bool {
    static ABSOLUTE: LazyLock<Regex> = LazyLock::new(|| regex(r"^([a-zA-Z]:[\\/]|[\\/])"));
    ABSOLUTE.is_match(path)
}

/// Whether git may be handed this as the clone source. An allowlist: a value
/// starting with "-" is parsed as an option (`--upload-pack=<cmd>` runs
/// <cmd>), and transport helpers (`ext::`, `fd::`) hand a shell string to the
/// OS. Local paths stay allowed: cloning a folder is a legitimate workflow.
pub fn is_allowed_clone_url(url: &str) -> bool {
    static SCP_LIKE: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:([^/]|$)"));
    if url.starts_with('-') {
        return false;
    }
    let lower = url.to_lowercase();
    ["https://", "http://", "ssh://", "git+ssh://"].iter().any(|scheme| lower.starts_with(scheme))
        || SCP_LIKE.is_match(url)
        || is_absolute_local_path(url)
}
