//! Helpers for the tests.

use std::fs;
use std::path::PathBuf;

/// A fresh folder under the system temp dir, removed when dropped. The path is
/// the one git reports (no 8.3 short names, no symlinked temp dir).
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(label: &str) -> Self {
        let unique = format!("ogd-{label}-{}-{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let dir = std::env::temp_dir().join(unique);
        fs::create_dir_all(&dir).unwrap();
        let real = dunce_canonical(&dir);
        TempDir(real)
    }

    /// `relative` is written with `/`, joined with the native separator.
    pub fn path(&self, relative: &str) -> String {
        relative.split('/').fold(self.0.clone(), |path, part| path.join(part)).to_string_lossy().into_owned()
    }

    /// Creates the folder and returns its path.
    pub fn dir(&self, relative: &str) -> String {
        let path = self.path(relative);
        fs::create_dir_all(&path).unwrap();
        path
    }
}

static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// `link`, a folder link to `real`. On Windows a junction: unlike a symlink, it needs no privilege.
pub fn link_dir(real: &std::path::Path, link: &std::path::Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(real, link).unwrap();
    #[cfg(windows)]
    assert!(std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).args([link, real]).output().unwrap().status.success());
}

/// canonicalize without Windows' `\\?\` prefix, which git does not print.
fn dunce_canonical(path: &std::path::Path) -> PathBuf {
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = real.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => real,
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Runs git synchronously for a test's setup and returns its trimmed stdout;
/// panics with git's stderr when it fails.
pub fn git(cwd: &std::path::Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git").args(args).current_dir(cwd).output().expect("git runs");
    assert!(output.status.success(), "git {}: {}", args.join(" "), String::from_utf8_lossy(&output.stderr));
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// A new repository on `main` with a test identity, so commits work
/// whatever the machine's global config says.
pub fn repo(label: &str) -> TempDir {
    let dir = TempDir::new(label);
    init_repo(&dir.0);
    dir
}

/// `git init -b main` plus the test identity, in a folder that exists.
pub fn init_repo(cwd: &std::path::Path) {
    git(cwd, &["init", "-q", "-b", "main"]);
    git(cwd, &["config", "user.name", "Test"]);
    git(cwd, &["config", "user.email", "test@example.com"]);
    git(cwd, &["config", "commit.gpgsign", "false"]);
}

/// Writes `name` (creating its folders), stages and commits it.
pub fn commit_file(cwd: &std::path::Path, name: &str, content: &str, message: &str) {
    let path = name.split('/').fold(cwd.to_path_buf(), |path, part| path.join(part));
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(&path, content).unwrap();
    git(cwd, &["add", "--", name]);
    git(cwd, &["commit", "-q", "-m", message]);
}
