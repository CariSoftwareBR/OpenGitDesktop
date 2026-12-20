//! Paths as Node's `path` module builds them. The TypeScript backend returned
//! these strings (and stored them, in the recents), so they keep its shape:
//! native separators, `.` and `..` folded lexically, links not followed.

use std::path::{Path, MAIN_SEPARATOR};

use crate::error::AppResult;
use crate::{bail, msg};

pub fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// path.join with win32 or posix rules: the parts joined, then normalized.
pub fn join_with(windows: bool, parts: &[&str]) -> String {
    let sep = if windows { "\\" } else { "/" };
    let joined = parts
        .iter()
        .filter(|p| !p.is_empty())
        .copied()
        .collect::<Vec<_>>()
        .join(sep);
    if joined.is_empty() {
        return ".".into();
    }
    let is_sep = |c: char| c == '/' || (windows && c == '\\');
    let (mut device, mut rest) = (String::new(), joined.as_str());
    let mut absolute = false;
    if windows {
        let unc: Vec<&str> = joined.splitn(5, is_sep).collect();
        let bytes = joined.as_bytes();
        if unc.len() >= 4
            && unc[0].is_empty()
            && unc[1].is_empty()
            && !unc[2].is_empty()
            && !unc[3].is_empty()
        {
            device = format!("\\\\{}\\{}", unc[2], unc[3]);
            rest = unc.get(4).copied().unwrap_or("");
            absolute = true;
        } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            device = joined[..2].to_string();
            rest = &joined[2..];
        }
    }
    absolute |= rest.starts_with(is_sep);
    let mut segments: Vec<&str> = Vec::new();
    for segment in rest.split(is_sep) {
        match segment {
            "" | "." => {}
            ".." if segments.last().is_some_and(|last| *last != "..") => {
                segments.pop();
            }
            ".." if absolute => {}
            other => segments.push(other),
        }
    }
    let mut tail = segments.join(sep);
    if tail.is_empty() && !absolute {
        tail = ".".into();
    } else if !tail.is_empty() && rest.ends_with(is_sep) {
        tail.push_str(sep);
    }
    format!("{device}{}{tail}", if absolute { sep } else { "" })
}

/// `path.join(...parts)`.
pub fn join(parts: &[&str]) -> String {
    join_with(cfg!(windows), parts)
}

/// `path.normalize(path)`: a trailing separator stays.
pub fn normalize(path: &str) -> String {
    join(&[path])
}

/// `path.resolve(base, path)`: absolute, without a trailing separator.
pub fn resolve(base: &str, path: &str) -> String {
    let joined = Path::new(base).join(path);
    let absolute = if joined.is_absolute() {
        joined
    } else {
        std::env::current_dir().unwrap_or_default().join(joined)
    };
    let mut resolved = normalize(&text(&absolute));
    while resolved.ends_with(['/', MAIN_SEPARATOR]) && Path::new(&resolved).parent().is_some() {
        resolved.pop();
    }
    resolved
}

/// `path.dirname` of a resolved path: a root is its own parent.
pub fn dirname(path: &str) -> String {
    Path::new(path)
        .parent()
        .map(text)
        .unwrap_or_else(|| path.to_string())
}

/// `path.basename`.
pub fn basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// One spelling per folder: on Windows, letter case does not make another one.
pub fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.to_lowercase() == b.to_lowercase()
    } else {
        a == b
    }
}

/// `target` is `root` or a path inside it; both resolved.
pub fn is_same_or_inside(root: &str, target: &str) -> bool {
    let (a, b) = if cfg!(windows) {
        (root.to_lowercase(), target.to_lowercase())
    } else {
        (root.to_string(), target.to_string())
    };
    b == a
        || b.starts_with(&if a.ends_with(MAIN_SEPARATOR) {
            a.clone()
        } else {
            format!("{a}{MAIN_SEPARATOR}")
        })
}

/// A repo-relative path, resolved lexically and refused when it leaves the
/// repository root. Links are not followed: see ops' resolve_real_within_repo
/// for paths that are read or written.
pub fn resolve_within_repo(cwd: &str, relative_path: &str) -> AppResult<String> {
    let target = resolve(cwd, relative_path);
    if !is_same_or_inside(&resolve(cwd, ""), &target) {
        bail!(msg!("paths.outsideRepo", relative_path));
    }
    Ok(target)
}

/// The user's home folder, as `os.homedir()` gave it.
pub fn home_dir() -> String {
    std::env::home_dir()
        .map(|home| text(&home))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_as_node_does_on_each_platform() {
        assert_eq!(
            join_with(true, &["C:/tools/", "bin\\..\\x.exe"]),
            r"C:\tools\x.exe"
        );
        assert_eq!(
            join_with(true, &[r"\\server\share", "a"]),
            r"\\server\share\a"
        );
        assert_eq!(
            join_with(false, &["/usr//local/", "bin", "codex"]),
            "/usr/local/bin/codex"
        );
        assert_eq!(join_with(false, &["rel", "../../x"]), "../x");
        assert_eq!(join_with(false, &["a/", ""]), "a/");
    }

    #[test]
    fn resolves_without_a_trailing_separator_and_keeps_roots() {
        let root = if cfg!(windows) { r"C:\" } else { "/" };
        assert_eq!(resolve(root, ""), root);
        assert_eq!(
            resolve(&format!("{root}a{MAIN_SEPARATOR}"), "b/../c/"),
            format!("{root}a{MAIN_SEPARATOR}c")
        );
    }

    #[test]
    fn keeps_repo_paths_inside_the_repository() {
        let cwd = resolve("", "repo");
        assert_eq!(
            resolve_within_repo(&cwd, "a/../b.txt").unwrap(),
            format!("{cwd}{MAIN_SEPARATOR}b.txt")
        );
        assert!(resolve_within_repo(&cwd, ".").is_ok());
        assert!(resolve_within_repo(&cwd, "../repo2/x").is_err());
        assert!(
            is_same_or_inside(&cwd, &format!("{cwd}{MAIN_SEPARATOR}x"))
                && !is_same_or_inside(&cwd, &format!("{cwd}x"))
        );
    }
}
