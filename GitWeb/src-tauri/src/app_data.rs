//! JSON files in the user-data folder (settings, recents…), written atomically
//! and one writer per file at a time, in the formats earlier versions wrote.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

static LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = LazyLock::new(Default::default);

fn lock_for(path: &Path) -> Arc<Mutex<()>> {
    let mut locks = LOCKS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    locks.entry(path.to_path_buf()).or_default().clone()
}

/// The file's JSON, or None when it is missing or unreadable.
pub fn read_json(path: &Path) -> Option<Value> {
    load_json(path).ok().flatten()
}

/// The file's JSON: None when it is missing, an error when it is there and
/// could not be read or (InvalidData) holds no valid JSON.
pub fn load_json(path: &Path) -> io::Result<Option<Value>> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, format!("{}: invalid JSON", path.display()));
    read_bytes(path)?.map(|bytes| parse(&bytes).ok_or_else(invalid)).transpose()
}

fn read_bytes(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match with_retry(|| fs::read(path)) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Some editors save UTF-8 with a BOM, which is not JSON.
fn parse(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice(bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes)).ok()
}

// Windows can briefly refuse a file that antivirus or the search indexer
// opened right after our write; the lock clears within milliseconds.
// Node's codes: a sharing violation is EBUSY there, but has no ErrorKind here.
fn with_retry<T>(action: impl Fn() -> io::Result<T>) -> io::Result<T> {
    const ATTEMPTS: u64 = 5;
    for attempt in 1..=ATTEMPTS {
        match action() {
            Ok(done) => return Ok(done),
            Err(err) if attempt < ATTEMPTS && matches!(crate::fsops::node_code(&err), "EPERM" | "EBUSY" | "EACCES") => {
                std::thread::sleep(Duration::from_millis(50 * attempt));
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!()
}

/// Read, change and write the file under its lock, so two updates can never
/// both start from the same stale copy. A file that can't be read is left as
/// it is; one that holds no valid JSON is kept as `<file>.corrupt`.
pub fn update_json<T: Serialize>(path: &Path, updater: impl FnOnce(Option<Value>) -> T) -> io::Result<T> {
    with_lock(path, || {
        let bytes = read_bytes(path)?;
        let current = bytes.as_deref().and_then(parse);
        if bytes.is_some() && current.is_none() {
            let mut copy = path.as_os_str().to_owned();
            copy.push(".corrupt");
            fs::copy(path, PathBuf::from(copy))?;
        }
        let next = updater(current);
        write_json(path, &next)?;
        Ok(next)
    })
}

/// Writes `value` as indented JSON through a temp file and a rename: a crash
/// mid-write never leaves a truncated file behind. The caller holds the lock.
pub fn write_json<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut temp = path.as_os_str().to_owned();
    temp.push(format!(".{}.tmp", std::process::id()));
    let temp = PathBuf::from(temp);
    let text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    fs::write(&temp, text)?;
    with_retry(|| fs::rename(&temp, path))
}

/// Runs `work` holding `path`'s lock, the one update_json takes: a mutex in
/// this process, and an OS lock on `<file>.lock` for another copy of the app
/// running at the same time.
pub fn with_lock<T>(path: &Path, work: impl FnOnce() -> T) -> T {
    let lock = lock_for(path);
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _os_lock = os_lock(path);
    work()
}

/// Waits for and holds the OS lock until the returned file is dropped. None
/// when the lock file can't be opened (a read-only folder): the write that
/// follows fails on its own then.
fn os_lock(path: &Path) -> Option<fs::File> {
    let mut name = path.as_os_str().to_owned();
    name.push(".lock");
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).ok()?;
    }
    let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(PathBuf::from(name)).ok()?;
    file.lock().ok()?;
    Some(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn invalid_json_is_kept_aside_before_being_replaced_and_a_bom_is_not_invalid() {
        let dir = TempDir::new("app-data-corrupt");
        let path = PathBuf::from(dir.path("settings.json"));
        fs::write(&path, "{\"a\":1,}").unwrap();
        assert_eq!(load_json(&path).unwrap_err().kind(), io::ErrorKind::InvalidData);
        update_json(&path, |current| current.unwrap_or_else(|| serde_json::json!({ "b": 2 }))).unwrap();
        assert_eq!(read_json(&path), Some(serde_json::json!({ "b": 2 })));
        assert_eq!(fs::read_to_string(dir.path("settings.json.corrupt")).unwrap(), "{\"a\":1,}");

        fs::write(&path, b"\xEF\xBB\xBF{\"a\":1}").unwrap();
        assert_eq!(update_json(&path, |current| current.unwrap()).unwrap(), serde_json::json!({ "a": 1 }));
    }

    /// An antivirus or a backup reading the file without sharing it.
    #[cfg(windows)]
    #[test]
    fn a_file_held_by_another_program_is_waited_for_and_never_replaced() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = TempDir::new("app-data-held");
        let path = PathBuf::from(dir.path("settings.json"));
        fs::write(&path, "{\"a\":1}").unwrap();
        let hold = || fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();

        let held = hold();
        assert!(load_json(&path).is_err());
        assert!(update_json(&path, |current| current.unwrap_or(Value::Null)).is_err());
        drop(held);
        assert_eq!(read_json(&path), Some(serde_json::json!({ "a": 1 })));

        let held = hold();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            drop(held);
        });
        assert_eq!(update_json(&path, |current| current.unwrap_or(Value::Null)).unwrap(), serde_json::json!({ "a": 1 }));
        release.join().unwrap();
    }

    #[test]
    fn another_process_waits_for_the_lock_of_a_file_being_updated() {
        let dir = TempDir::new("app-data-lock");
        let path = PathBuf::from(dir.path("secrets.json"));
        with_lock(&path, || {
            // What another process does: open the lock file and try to take it.
            let other = fs::OpenOptions::new().write(true).open(dir.path("secrets.json.lock")).unwrap();
            assert!(matches!(other.try_lock(), Err(fs::TryLockError::WouldBlock)));
        });
        let other = fs::OpenOptions::new().write(true).open(dir.path("secrets.json.lock")).unwrap();
        assert!(other.try_lock().is_ok());
    }
}
