//! What Electron's safeStorage did for the saved credentials (crate::credentials): encrypt the
//! stored tokens and keys with a key the OS keeps (Credential Manager,
//! Keychain, Secret Service). Blobs are AES-256-GCM, tagged "ogd1".
//! On Windows, Linux and macOS the blobs Electron wrote still decrypt, so
//! saved logins survive the move. They are left as they are, not stored again under
//! the new key: the Electron build keeps reading them while both are around.

use aes_gcm::aead::consts::U12;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use keyring_core::api::CredentialStoreApi;

#[cfg(target_os = "macos")]
use apple_native_keyring_store::keychain::Store;
#[cfg(target_os = "linux")]
use dbus_secret_service_keyring_store::Store;
#[cfg(windows)]
use windows_native_keyring_store::Store;

const SERVICE: &str = "OpenGitDesktop";
const ACCOUNT: &str = "secrets-key";
const TAG: &[u8] = b"ogd1";

fn entry(service: &str, account: &str) -> keyring_core::Result<keyring_core::Entry> {
    Store::new()?.build(service, account, None)
}

/// The key, created on first use. One call at a time: two first calls at once
/// would each create and store a key, and whatever the first one encrypted
/// would no longer open.
fn master_key() -> Result<[u8; 32], String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = entry(SERVICE, ACCOUNT).map_err(|err| err.to_string())?;
    match entry.get_secret() {
        Ok(bytes) if bytes.len() == 32 => {
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            Ok(key)
        }
        Ok(_) => Err("A chave de segredos guardada no sistema está corrompida.".to_string()),
        Err(keyring_core::Error::NoEntry) => {
            let mut key = [0u8; 32];
            getrandom::fill(&mut key).map_err(|err| err.to_string())?;
            entry.set_secret(&key).map_err(|err| err.to_string())?;
            Ok(key)
        }
        Err(err) => Err(err.to_string()),
    }
}

pub fn available() -> bool {
    master_key().is_ok()
}

/// Returns the blob as base64.
pub fn encrypt(plain: &str) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(&master_key()?).map_err(|err| err.to_string())?;
    let mut nonce = [0u8; 12];
    getrandom::fill(&mut nonce).map_err(|err| err.to_string())?;
    let sealed = cipher.encrypt(&Nonce::from(nonce), plain.as_bytes()).map_err(|err| err.to_string())?;
    let mut blob = Vec::with_capacity(TAG.len() + nonce.len() + sealed.len());
    blob.extend_from_slice(TAG);
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&sealed);
    Ok(B64.encode(blob))
}

fn split_nonce(bytes: &[u8]) -> Result<(Nonce<U12>, &[u8]), String> {
    let (nonce, sealed) = bytes.split_first_chunk::<12>().ok_or("blob truncado")?;
    Ok(((*nonce).into(), sealed))
}

/// Opens a base64 blob: one this app wrote, or one Electron wrote (Windows:
/// key in `user_data`'s "Local State"; Linux and macOS: password in the keyring).
pub fn decrypt(blob: &str, user_data: &std::path::Path) -> Result<String, String> {
    let bytes = B64.decode(blob).map_err(|err| err.to_string())?;
    if let Some(rest) = bytes.strip_prefix(TAG) {
        let (nonce, sealed) = split_nonce(rest)?;
        let cipher = Aes256Gcm::new_from_slice(&master_key()?).map_err(|err| err.to_string())?;
        let plain = cipher
            .decrypt(&nonce, sealed)
            .map_err(|_| "a chave do sistema não abre este segredo".to_string())?;
        return Ok(String::from_utf8_lossy(&plain).into_owned());
    }
    legacy::decrypt(&bytes, user_data)
}

#[cfg(windows)]
mod legacy {
    //! Chromium's os_crypt on Windows: "v10" + 12-byte nonce + AES-256-GCM,
    //! with the key in "Local State", itself sealed with DPAPI.
    use super::*;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    fn dpapi_unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe {
            CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut output)
        };
        if ok == 0 {
            return Err("o Windows recusou abrir a chave antiga (DPAPI)".to_string());
        }
        let plain = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
        unsafe { LocalFree(output.pbData as _) };
        Ok(plain)
    }

    fn electron_key(user_data: &std::path::Path) -> Result<Vec<u8>, String> {
        let path = user_data.join("Local State");
        let text = std::fs::read_to_string(&path).map_err(|_| "Local State do Electron não encontrado".to_string())?;
        let json: serde_json::Value = serde_json::from_str(&text).map_err(|err| err.to_string())?;
        let encoded = json["os_crypt"]["encrypted_key"].as_str().ok_or("Local State sem os_crypt.encrypted_key")?;
        let sealed = B64.decode(encoded).map_err(|err| err.to_string())?;
        let sealed = sealed.strip_prefix(b"DPAPI").ok_or("chave antiga em formato desconhecido")?;
        dpapi_unprotect(sealed)
    }

    pub fn decrypt(bytes: &[u8], user_data: &std::path::Path) -> Result<String, String> {
        let rest = bytes.strip_prefix(b"v10").ok_or("segredo em formato desconhecido")?;
        let (nonce, sealed) = split_nonce(rest)?;
        let key = electron_key(user_data)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|err| err.to_string())?;
        let plain = cipher
            .decrypt(&nonce, sealed)
            .map_err(|_| "a chave antiga não abre este segredo".to_string())?;
        Ok(String::from_utf8_lossy(&plain).into_owned())
    }
}

/// What Electron's safeStorage wrote on Linux and macOS: Chromium's AES-128-CBC
/// (IV of 16 spaces, PKCS#7), keyed by PBKDF2-HMAC-SHA1 (salt "saltysalt") of
/// a password Electron kept in the OS keyring.
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod chromium_cbc {
    use aes_gcm::aes::Aes128;
    use cbc::cipher::block_padding::Pkcs7;
    use cbc::cipher::{BlockModeDecrypt, KeyIvInit};
    use hmac::{Hmac, KeyInit, Mac};
    use sha1::Sha1;

    /// The name Electron filed its keyring password under: package.json's name.
    pub const ELECTRON_APP: &str = "opengitdesktop";

    /// The blob without its version tag, opened with the keyring password.
    pub fn open(sealed: &[u8], password: &[u8], rounds: u32) -> Result<String, String> {
        // PBKDF2 for a 16-byte key: a single block (index 1), cut from SHA-1's 20 bytes.
        let mac = Hmac::<Sha1>::new_from_slice(password).map_err(|err| err.to_string())?;
        let mut block = mac.clone().chain_update(b"saltysalt\x00\x00\x00\x01").finalize().into_bytes();
        let mut key = block;
        for _ in 1..rounds {
            block = mac.clone().chain_update(block).finalize().into_bytes();
            key.iter_mut().zip(block).for_each(|(k, b)| *k ^= b);
        }
        let mut buf = sealed.to_vec();
        let plain = cbc::Decryptor::<Aes128>::new_from_slices(&key[..16], &[b' '; 16])
            .map_err(|err| err.to_string())?
            .decrypt_padded::<Pkcs7>(&mut buf)
            .map_err(|_| "a chave antiga não abre este segredo".to_string())?;
        Ok(String::from_utf8_lossy(plain).into_owned())
    }
}

#[cfg(target_os = "linux")]
mod legacy {
    //! "v11": the password is in the Secret Service, one PBKDF2 round.
    use std::collections::HashMap;

    use dbus_secret_service::{EncryptionType, SecretService};

    use super::chromium_cbc::{open, ELECTRON_APP};

    fn electron_password() -> Result<Vec<u8>, String> {
        let service = SecretService::connect(EncryptionType::Dh).map_err(|err| err.to_string())?;
        let attributes =
            HashMap::from([("xdg:schema", "chrome_libsecret_os_crypt_password_v2"), ("application", ELECTRON_APP)]);
        let found = service.search_items(attributes).map_err(|err| err.to_string())?;
        let item = found
            .unlocked
            .first()
            .or(found.locked.first())
            .ok_or("a senha da versão Electron não está no chaveiro")?;
        item.ensure_unlocked().map_err(|err| err.to_string())?;
        item.get_secret().map_err(|err| err.to_string())
    }

    pub fn decrypt(bytes: &[u8], _user_data: &std::path::Path) -> Result<String, String> {
        let sealed = bytes.strip_prefix(b"v11").ok_or("segredo em formato desconhecido")?;
        open(sealed, &electron_password()?, 1)
    }
}

#[cfg(target_os = "macos")]
mod legacy {
    //! "v10": the password is in the Keychain ("<app> Safe Storage", account
    //! "<app>"), 1003 PBKDF2 rounds.
    use super::chromium_cbc::{open, ELECTRON_APP};

    pub fn decrypt(bytes: &[u8], _user_data: &std::path::Path) -> Result<String, String> {
        let sealed = bytes.strip_prefix(b"v10").ok_or("segredo em formato desconhecido")?;
        let password = super::entry(&format!("{ELECTRON_APP} Safe Storage"), ELECTRON_APP)
            .and_then(|entry| entry.get_secret())
            .map_err(|err| match err {
                keyring_core::Error::NoEntry => "a senha da versão Electron não está no Keychain".to_string(),
                err => err.to_string(),
            })?;
        open(sealed, &password, 1003)
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use base64::Engine;

    use super::chromium_cbc::open;
    use super::B64;

    // Written as Electron's safeStorage does, with "senha-do-chaveiro" as the keyring password.
    #[test]
    fn opens_a_blob_electron_wrote_on_linux() {
        let blob = B64.decode("djExsbTZnvTCtR6NGkPzUx3ZyLOxQWhS+LcrAr4ode9VjAU=").unwrap();
        let sealed = blob.strip_prefix(b"v11").unwrap();
        assert_eq!(open(sealed, b"senha-do-chaveiro", 1).as_deref(), Ok("gho_token-de-exemplo"));
        assert!(open(sealed, b"outra-senha", 1).is_err());
    }

    // Same, on macOS, with "senha-do-keychain" as the Keychain password.
    #[test]
    fn opens_a_blob_electron_wrote_on_macos() {
        let blob = B64.decode("djEwEb8yDPusVPo0zM4qc1viu/li2lB20FJgEphQ20jjYiY=").unwrap();
        let sealed = blob.strip_prefix(b"v10").unwrap();
        assert_eq!(open(sealed, b"senha-do-keychain", 1003).as_deref(), Ok("gho_token-de-exemplo"));
        assert!(open(sealed, b"senha-do-keychain", 1).is_err());
    }
}
