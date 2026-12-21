//! File system calls with Node's semantics and error codes (ENOENT, EEXIST…):
//! the backend ported from TypeScript branches on those codes and returns
//! their messages as they were.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct NodeError {
    code: String,
    message: String,
}

impl NodeError {
    /// Node's error code ("ENOENT", "EBUSY"...), what the TS backend branched on.
    pub fn code(&self) -> &str {
        &self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

pub(crate) fn node_code(err: &io::Error) -> &'static str {
    #[cfg(windows)]
    if let Some(raw) = err.raw_os_error() {
        // The mapping libuv applies, so the codes match what Node reported.
        match raw {
            2 | 3 | 15 | 123 | 161 => return "ENOENT",
            5 => return "EPERM",
            17 => return "EXDEV",
            32 | 33 => return "EBUSY",
            80 | 183 => return "EEXIST",
            145 => return "ENOTEMPTY",
            267 => return "ENOTDIR",
            _ => {}
        }
    }
    #[cfg(unix)]
    if err.raw_os_error() == Some(1) {
        return "EPERM";
    }
    match err.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::DirectoryNotEmpty => "ENOTEMPTY",
        io::ErrorKind::NotADirectory => "ENOTDIR",
        io::ErrorKind::IsADirectory => "EISDIR",
        io::ErrorKind::CrossesDevices => "EXDEV",
        io::ErrorKind::ResourceBusy => "EBUSY",
        io::ErrorKind::InvalidInput | io::ErrorKind::InvalidFilename => "EINVAL",
        _ => "EIO",
    }
}

impl NodeError {
    pub fn from_io(err: &io::Error, syscall: &str, path: &str) -> Self {
        let code = node_code(err);
        NodeError { code: code.to_string(), message: format!("{code}: {err}, {syscall} '{path}'") }
    }

    pub fn other(message: impl Into<String>) -> Self {
        NodeError { code: "EIO".to_string(), message: message.into() }
    }
}

type FsResult<T> = Result<T, NodeError>;

fn wrap<T>(result: io::Result<T>, syscall: &str, path: &str) -> FsResult<T> {
    result.map_err(|err| NodeError::from_io(&err, syscall, path))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatInfo {
    is_file: bool,
    is_directory: bool,
    is_symbolic_link: bool,
    size: u64,
    mtime_ms: f64,
    mode: u32,
    uid: u32,
}

fn stat_info(meta: &fs::Metadata) -> StatInfo {
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    #[cfg(unix)]
    let (mode, uid) = {
        use std::os::unix::fs::MetadataExt;
        (meta.mode(), meta.uid())
    };
    #[cfg(not(unix))]
    let (mode, uid) = (if meta.permissions().readonly() { 0o444 } else { 0o666 }, 0);
    StatInfo {
        is_file: meta.is_file(),
        is_directory: meta.is_dir(),
        is_symbolic_link: meta.file_type().is_symlink(),
        size: meta.len(),
        mtime_ms,
        mode,
        uid,
    }
}

pub fn fs_mkdir(path: String, recursive: bool, mode: Option<u32>) -> FsResult<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(recursive);
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(mode);
    }
    #[cfg(not(unix))]
    let _ = mode;
    wrap(builder.create(&path), "mkdir", &path)
}

/// `rm`: a directory needs `recursive`; `force` makes a missing path a no-op.
pub fn fs_rm(path: String, recursive: bool, force: bool) -> FsResult<()> {
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if force && err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(NodeError::from_io(&err, "lstat", &path)),
    };
    let result = if meta.is_dir() {
        if !recursive {
            return Err(NodeError {
                code: "ERR_FS_EISDIR".to_string(),
                message: format!("Path is a directory: rm returned EISDIR (is a directory) {path}"),
            });
        }
        fs::remove_dir_all(&path)
    } else {
        remove_file_or_dir_link(&path, &meta)
    };
    match result {
        Err(err) if force && err.kind() == io::ErrorKind::NotFound => Ok(()),
        other => wrap(other, "rm", &path),
    }
}

/// A Windows directory symlink or junction is removed with remove_dir.
fn remove_file_or_dir_link(path: &str, meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    if meta.file_type().is_symlink() && fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false) {
        return fs::remove_dir(path);
    }
    let _ = meta;
    match fs::remove_file(path) {
        // Windows refuses to delete a read-only file (git's objects are): clear
        // the flag and try again, as Node does.
        #[cfg(windows)]
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied && meta.permissions().readonly() => {
            let mut permissions = meta.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            permissions.set_readonly(false);
            fs::set_permissions(path, permissions)?;
            fs::remove_file(path)
        }
        other => other,
    }
}

pub fn fs_stat(path: String, follow: bool) -> FsResult<StatInfo> {
    let meta = if follow { fs::metadata(&path) } else { fs::symlink_metadata(&path) };
    let syscall = if follow { "stat" } else { "lstat" };
    Ok(stat_info(&wrap(meta, syscall, &path)?))
}

/// `access`: existence, plus the execute bit when `executable` is asked.
pub fn fs_access(path: String, executable: bool) -> FsResult<()> {
    let meta = wrap(fs::metadata(&path), "access", &path)?;
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(NodeError::from_io(&io::Error::from(io::ErrorKind::PermissionDenied), "access", &path));
        }
    }
    let _ = (meta, executable);
    Ok(())
}

/// Like Node's realpath: no `\\?\` prefix on Windows.
pub fn fs_realpath(path: String) -> FsResult<String> {
    let real = wrap(fs::canonicalize(&path), "realpath", &path)?;
    Ok(strip_verbatim(real))
}

fn strip_verbatim(path: PathBuf) -> String {
    let text = path.to_string_lossy().into_owned();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    text.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(text)
}

/// `mkdtemp`: `prefix` plus six random characters, created atomically.
pub fn fs_mkdtemp(prefix: String) -> FsResult<String> {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    for _ in 0..100 {
        let mut random = [0u8; 6];
        getrandom::getrandom(&mut random).map_err(|err| NodeError::other(err.to_string()))?;
        let suffix: String = random.iter().map(|b| CHARS[*b as usize % CHARS.len()] as char).collect();
        let candidate = format!("{prefix}{suffix}");
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(NodeError::from_io(&err, "mkdtemp", &prefix)),
        }
    }
    Err(NodeError::other(format!("mkdtemp: no free name for {prefix}")))
}

/// Electron's shell.trashItem: the OS recycle bin, not a delete.
pub fn fs_trash(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() && fs::symlink_metadata(&path).is_err() {
        return Err(format!("Failed to move item to trash: {path} does not exist"));
    }
    trash::delete(&path).map_err(|err| err.to_string())
}
