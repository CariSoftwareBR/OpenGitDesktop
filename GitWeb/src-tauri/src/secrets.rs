//! What Electron's safeStorage did for `src/main/credentials.ts`: encrypt the
//! stored tokens and keys with a key the OS keeps (Credential Manager,
//! Keychain, Secret Service). Blobs are AES-256-GCM, tagged "ogd1".
//! On Windows the blobs Electron wrote ("v10") still decrypt, so saved
//! logins survive the move. They are left as they are, not stored again under
//! the new key: the Electron build keeps reading them while both are around.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::Serialize;

const SERVICE: &str = "OpenGitDesktop";
const ACCOUNT: &str = "secrets-key";
const TAG: &[u8] = b"ogd1";

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, ACCOUNT).map_err(|err| err.to_string())
}

/// The key, created on first use. One call at a time: two first calls at once
/// would each create and store a key, and whatever the first one encrypted
/// would no longer open.
fn master_key() -> Result<[u8; 32], String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let entry = entry()?;
    match entry.get_secret() {
        Ok(bytes) if bytes.len() == 32 => {
            let mut key = [0u8; 32];
            key.copy_from_slice(&bytes);
            Ok(key)
        }
        Ok(_) => Err("A chave de segredos guardada no sistema está corrompida.".to_string()),
        Err(keyring::Error::NoEntry) => {
            let mut key = [0u8; 32];
            getrandom::getrandom(&mut key).map_err(|err| err.to_string())?;
            entry.set_secret(&key).map_err(|err| err.to_string())?;
            Ok(key)
        }
        Err(err) => Err(err.to_string()),
    }
}

#[tauri::command(async)]
pub fn secrets_available() -> bool {
    available()
}

#[tauri::command(async)]
pub fn secrets_encrypt(plain: String) -> Result<String, String> {
    encrypt(&plain)
}

pub fn available() -> bool {
    master_key().is_ok()
}

/// Returns the blob as base64.
pub fn encrypt(plain: &str) -> Result<String, String> {
    let cipher = Aes256Gcm::new_from_slice(&master_key()?).map_err(|err| err.to_string())?;
    let mut nonce = [0u8; 12];
    getrandom::getrandom(&mut nonce).map_err(|err| err.to_string())?;
    let sealed = cipher.encrypt(Nonce::from_slice(&nonce), plain.as_bytes()).map_err(|err| err.to_string())?;
    let mut blob = Vec::with_capacity(TAG.len() + nonce.len() + sealed.len());
    blob.extend_from_slice(TAG);
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&sealed);
    Ok(B64.encode(blob))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Decrypted {
    result: String,
    should_re_encrypt: bool,
}

#[tauri::command(async)]
pub fn secrets_decrypt(blob: String, user_data: String) -> Result<Decrypted, String> {
    Ok(Decrypted { result: decrypt(&blob, std::path::Path::new(&user_data))?, should_re_encrypt: false })
}

/// Opens a base64 blob: one this app wrote, or (Windows) one Electron wrote,
/// whose key is in `user_data`'s "Local State".
pub fn decrypt(blob: &str, user_data: &std::path::Path) -> Result<String, String> {
    let bytes = B64.decode(blob).map_err(|err| err.to_string())?;
    if let Some(rest) = bytes.strip_prefix(TAG) {
        if rest.len() < 12 {
            return Err("blob truncado".to_string());
        }
        let cipher = Aes256Gcm::new_from_slice(&master_key()?).map_err(|err| err.to_string())?;
        let plain = cipher
            .decrypt(Nonce::from_slice(&rest[..12]), &rest[12..])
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
        if rest.len() < 12 {
            return Err("blob truncado".to_string());
        }
        let key = electron_key(user_data)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|err| err.to_string())?;
        let plain = cipher
            .decrypt(Nonce::from_slice(&rest[..12]), &rest[12..])
            .map_err(|_| "a chave antiga não abre este segredo".to_string())?;
        Ok(String::from_utf8_lossy(&plain).into_owned())
    }
}

#[cfg(not(windows))]
mod legacy {
    pub fn decrypt(_bytes: &[u8], _user_data: &std::path::Path) -> Result<String, String> {
        Err("segredo salvo pela versão Electron: entre de novo para salvá-lo outra vez".to_string())
    }
}
