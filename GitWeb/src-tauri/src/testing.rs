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
