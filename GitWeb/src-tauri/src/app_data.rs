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
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

// Windows can briefly refuse a rename onto a file that antivirus or the search
// indexer opened right after our write; the lock clears within milliseconds.
// Node's codes: a sharing violation is EBUSY there, but has no ErrorKind here.
fn rename_with_retry(temp: &Path, target: &Path) -> io::Result<()> {
    const ATTEMPTS: u64 = 5;
    for attempt in 1..=ATTEMPTS {
        match fs::rename(temp, target) {
            Ok(()) => return Ok(()),
            Err(err) if attempt < ATTEMPTS && matches!(crate::fsops::node_code(&err), "EPERM" | "EBUSY" | "EACCES") => {
                std::thread::sleep(Duration::from_millis(50 * attempt));
            }
            Err(err) => return Err(err),
        }
    }
    unreachable!()
}

/// Read, change and write the file under its lock, so two updates can never
/// both start from the same stale copy.
pub fn update_json<T: Serialize>(path: &Path, updater: impl FnOnce(Option<Value>) -> T) -> io::Result<T> {
    with_lock(path, || {
        let next = updater(read_json(path));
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
    rename_with_retry(&temp, path)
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
