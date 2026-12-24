//! The secret store (`secrets.json`): GitHub tokens and AI keys, each
//! encrypted with a key the OS keeps (see secrets.rs). Tokens never leave the
//! backend: the UI reaches only the AI keys, under `GitWeb/AI/`.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::app_data::{with_lock, write_json};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::ipc::{blocking, json, Args};
use crate::msg;

const STORE_FILE: &str = "secrets.json";
/// The only keys the UI may read or write; GitHub tokens stay out of its reach.
const RENDERER_SECRET_PREFIX: &str = "GitWeb/AI/";

/// How blobs are sealed: the OS-backed key in the app, a stand-in in tests.
pub trait Cipher: Sync {
    fn available(&self) -> bool;
    fn encrypt(&self, plain: &str) -> Result<String, String>;
    fn decrypt(&self, blob: &str, user_data: &Path) -> Result<String, String>;
}

pub struct OsCipher;

impl Cipher for OsCipher {
    fn available(&self) -> bool {
        crate::secrets::available()
    }
    fn encrypt(&self, plain: &str) -> Result<String, String> {
        crate::secrets::encrypt(plain)
    }
    fn decrypt(&self, blob: &str, user_data: &Path) -> Result<String, String> {
        crate::secrets::decrypt(blob, user_data)
    }
}

fn store_path(dir: &Path) -> PathBuf {
    dir.join(STORE_FILE)
}

// Only a missing file is an empty store. Anything else (unreadable, not a JSON
// object) is an error: read as empty, the next save would wipe every secret.
fn read_store(dir: &Path) -> AppResult<Map<String, Value>> {
    let path = store_path(dir);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(err) => return Err(err.into()),
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(store)) => Ok(store),
        _ => Err(msg!("secrets.storeCorrupt", path.to_string_lossy()).into()),
    }
}

fn require_encryption(cipher: &dyn Cipher) -> AppResult<()> {
    if cipher.available() {
        Ok(())
    } else {
        Err(msg!("secrets.encryptionUnavailable").into())
    }
}

pub fn save_secret(dir: &Path, cipher: &dyn Cipher, key: &str, value: &str) -> AppResult<()> {
    require_encryption(cipher)?;
    let blob = cipher.encrypt(value).map_err(AppError::Raw)?;
    with_lock(&store_path(dir), || {
        let mut store = read_store(dir)?;
        store.insert(key.to_string(), Value::String(blob));
        Ok(write_json(&store_path(dir), &store)?)
    })
}

pub fn get_secret(dir: &Path, cipher: &dyn Cipher, key: &str) -> AppResult<Option<String>> {
    with_lock(&store_path(dir), || open_secret(&read_store(dir)?, dir, cipher, key))
}

fn open_secret(store: &Map<String, Value>, dir: &Path, cipher: &dyn Cipher, key: &str) -> AppResult<Option<String>> {
    let Some(blob) = store.get(key).and_then(Value::as_str).filter(|b| !b.is_empty()) else {
        return Ok(None);
    };
    require_encryption(cipher)?;
    cipher.decrypt(blob, dir).map(Some).map_err(|reason| msg!("secrets.decryptFailed", key, reason).into())
}

pub fn delete_secret(dir: &Path, key: &str) -> AppResult<()> {
    with_lock(&store_path(dir), || {
        let mut store = read_store(dir)?;
        store.remove(key);
        Ok(write_json(&store_path(dir), &store)?)
    })
}

/// Deletes `key` only while it still holds `value`.
pub fn delete_secret_if(dir: &Path, cipher: &dyn Cipher, key: &str, value: &str) -> AppResult<()> {
    with_lock(&store_path(dir), || {
        let mut store = read_store(dir)?;
        if open_secret(&store, dir, cipher, key)?.as_deref() == Some(value) {
            store.remove(key);
            write_json(&store_path(dir), &store)?;
        }
        Ok(())
    })
}

/// A secret the backend itself needs (a GitHub token), read off the async threads.
pub async fn secret(ctx: &Ctx, key: &str) -> AppResult<Option<String>> {
    let (dir, key) = (ctx.user_data.clone(), key.to_string());
    blocking(move || get_secret(&dir, &OsCipher, &key)).await
}

fn renderer_key(key: String) -> AppResult<String> {
    if key.starts_with(RENDERER_SECRET_PREFIX) {
        Ok(key)
    } else {
        Err(AppError::raw(format!("Chave de segredo não permitida: \"{key}\".")))
    }
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let dir = ctx.user_data.clone();
    let value = match channel {
        "secrets:save" => {
            let (key, value): (String, String) = (renderer_key(args.get(0)?)?, args.get(1)?);
            json(blocking(move || save_secret(&dir, &OsCipher, &key, &value)).await?)?
        }
        "secrets:get" => {
            let key = renderer_key(args.get(0)?)?;
            json(blocking(move || get_secret(&dir, &OsCipher, &key)).await?)?
        }
        "secrets:delete" => {
            let key = renderer_key(args.get(0)?)?;
            json(blocking(move || delete_secret(&dir, &key)).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::testing::TempDir;

    /// Reversible stand-in for the OS encryption.
    pub struct FakeCipher;

    impl Cipher for FakeCipher {
        fn available(&self) -> bool {
            true
        }
        fn encrypt(&self, plain: &str) -> Result<String, String> {
            Ok(format!("fake:{plain}"))
        }
        fn decrypt(&self, blob: &str, _user_data: &Path) -> Result<String, String> {
            blob.strip_prefix("fake:").map(str::to_string).ok_or_else(|| "não abre".to_string())
        }
    }

    #[test]
    fn starts_empty_round_trips_and_deletes() {
        let dir = TempDir::new("secrets");
        assert_eq!(get_secret(&dir.0, &FakeCipher, "github.com").unwrap(), None);
        save_secret(&dir.0, &FakeCipher, "github.com", "token-1").unwrap();
        save_secret(&dir.0, &FakeCipher, "GitWeb/AI/openai", "sk").unwrap();
        assert_eq!(get_secret(&dir.0, &FakeCipher, "github.com").unwrap().as_deref(), Some("token-1"));
        delete_secret(&dir.0, "github.com").unwrap();
        assert_eq!(get_secret(&dir.0, &FakeCipher, "github.com").unwrap(), None);
        assert_eq!(get_secret(&dir.0, &FakeCipher, "GitWeb/AI/openai").unwrap().as_deref(), Some("sk"));
    }

    #[test]
    fn deletes_a_dead_secret_but_not_the_one_saved_since() {
        let dir = TempDir::new("secrets-dead");
        save_secret(&dir.0, &FakeCipher, "github.com", "new").unwrap();
        delete_secret_if(&dir.0, &FakeCipher, "github.com", "old").unwrap();
        assert_eq!(get_secret(&dir.0, &FakeCipher, "github.com").unwrap().as_deref(), Some("new"));
        delete_secret_if(&dir.0, &FakeCipher, "github.com", "new").unwrap();
        assert_eq!(get_secret(&dir.0, &FakeCipher, "github.com").unwrap(), None);
    }

    #[test]
    fn refuses_to_save_over_a_corrupted_store() {
        let dir = TempDir::new("secrets-corrupt");
        let corrupt = r#"{"openai": "YmxvYg==", "#;
        std::fs::write(dir.0.join(STORE_FILE), corrupt).unwrap();
        let err = save_secret(&dir.0, &FakeCipher, "github.com", "token-1").unwrap_err();
        assert!(matches!(err, AppError::Msg(ref m) if m.key == "secrets.storeCorrupt"));
        assert_eq!(std::fs::read_to_string(dir.0.join(STORE_FILE)).unwrap(), corrupt);
    }

    #[test]
    fn a_blob_that_does_not_open_names_the_key() {
        let dir = TempDir::new("secrets-bad");
        std::fs::write(dir.0.join(STORE_FILE), r#"{"github.com": "other"}"#).unwrap();
        let err = get_secret(&dir.0, &FakeCipher, "github.com").unwrap_err();
        assert_eq!(err, AppError::Msg(msg!("secrets.decryptFailed", "github.com", "não abre")));
    }

    #[test]
    fn the_ui_reaches_only_ai_keys() {
        assert!(renderer_key("GitWeb/AI/openai".into()).is_ok());
        assert!(renderer_key("GitWeb/GitHub/github.com".into()).is_err());
    }
}
