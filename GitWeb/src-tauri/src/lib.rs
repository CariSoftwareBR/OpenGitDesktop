mod ai;
mod ai_action_log;
mod app;
mod app_data;
mod credentials;
mod ctx;
mod diagnostics;
mod error;
mod fsops;
mod git;
mod github;
mod http;
mod identity;
mod ipc;
mod js;
mod paths;
mod proc;
mod process;
mod recent_repos;
mod remote;
mod repo_organize;
mod secrets;
mod sensitive;
mod settings;
#[cfg(test)]
mod generated;
#[cfg(test)]
mod shared_rules;
#[cfg(test)]
mod testing;

use std::collections::HashMap;

use serde::Serialize;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

/// The data folder the Electron builds used, kept so settings, recent repos
/// and saved logins carry over. Electron named it after the old product name.
const USER_DATA_DIR: &str = "GitWeb";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Runtime {
    platform: &'static str,
    arch: &'static str,
    pid: u32,
    uid: Option<u32>,
    cwd: String,
    env: HashMap<String, String>,
    home_dir: String,
    temp_dir: String,
    app_data_dir: String,
    user_data_dir: String,
    version: String,
    is_packaged: bool,
}

fn platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

fn path_text(path: std::path::PathBuf) -> String {
    let text = path.to_string_lossy().into_owned();
    // os.tmpdir() has no trailing separator.
    match text.trim_end_matches(['/', '\\']) {
        "" => text,
        trimmed => trimmed.to_string(),
    }
}

#[cfg(unix)]
fn uid() -> Option<u32> {
    Some(unsafe { libc::getuid() })
}

#[cfg(not(unix))]
fn uid() -> Option<u32> {
    None
}

/// Where settings, recents and saved logins live.
pub(crate) fn user_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let app_data = app.path().config_dir().map_err(|err| err.to_string())?;
    // Unpackaged only, as in the Electron build: another profile, say an empty
    // one to go through the welcome screen without touching your own.
    Ok(std::env::var("OGD_USER_DATA_DIR")
        .ok()
        .filter(|dir| tauri::is_dev() && !dir.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| app_data.join(USER_DATA_DIR)))
}

/// Everything the Node-shaped backend reads once at startup: `process`, `os`
/// and Electron's `app.getPath`.
#[tauri::command]
fn runtime_info(app: AppHandle) -> Result<Runtime, String> {
    let paths = app.path();
    let app_data = paths.config_dir().map_err(|err| err.to_string())?;
    let user_data = user_data_dir(&app)?;
    Ok(Runtime {
        platform: platform(),
        arch: arch(),
        pid: std::process::id(),
        uid: uid(),
        cwd: std::env::current_dir().map(path_text).unwrap_or_default(),
        // vars_os: vars() panics on a variable that isn't valid Unicode.
        env: std::env::vars_os()
            .map(|(key, value)| (key.to_string_lossy().into_owned(), value.to_string_lossy().into_owned()))
            .collect(),
        home_dir: paths.home_dir().map(path_text).map_err(|err| err.to_string())?,
        temp_dir: path_text(std::env::temp_dir()),
        app_data_dir: path_text(app_data),
        user_data_dir: path_text(user_data),
        version: app.package_info().version.to_string(),
        is_packaged: !tauri::is_dev(),
    })
}

/// Our own UI: the bundled assets, or the Vite dev server under `tauri dev`.
fn is_app_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost")
                || (tauri::is_dev() && matches!(url.host_str(), Some("localhost") | Some("127.0.0.1")))
        }
        "about" | "data" | "blob" => true,
        _ => false,
    }
}

/// Only http(s) leaves the app, and always in the user's browser.
fn open_externally(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        let _ = app.opener().open_url(url.as_str(), None::<&str>);
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            runtime_info,
            ipc::ipc,
            process::process_spawn,
            process::process_kill,
            fsops::fs_read_file,
            fsops::fs_write_file,
            fsops::fs_mkdir,
            fsops::fs_rename,
            fsops::fs_copy_file,
            fsops::fs_rm,
            fsops::fs_rmdir,
            fsops::fs_readdir,
            fsops::fs_stat,
            fsops::fs_access,
            fsops::fs_realpath,
            fsops::fs_mkdtemp,
            fsops::fs_trash,
            secrets::secrets_available,
            secrets::secrets_encrypt,
            secrets::secrets_decrypt,
        ])
        .setup(|app| {
            // Before the window opens: whether this is a first launch, and the
            // language an older version kept only in the AI settings.
            if let Ok(dir) = user_data_dir(app.handle()) {
                for check in [settings::mark_fresh_install, settings::migrate_legacy_ai_language] {
                    if let Err(err) = check(&dir) {
                        eprintln!("settings check at startup failed: {err}");
                    }
                }
                crate::app::start_auto_updater(ctx::Ctx::new(app.handle().clone(), dir));
            }
            let nav_handle = app.handle().clone();
            let popup_handle = app.handle().clone();
            // The window gets the whole git and credential surface, so it must
            // never show a page we did not ship: links leave for the browser.
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("OpenGitDesktop")
                .inner_size(1280.0, 800.0)
                .min_inner_size(960.0, 600.0)
                .disable_drag_drop_handler()
                .on_navigation(move |url| {
                    if is_app_url(url) {
                        return true;
                    }
                    open_externally(&nav_handle, url);
                    false
                })
                .on_new_window(move |url, _features| {
                    open_externally(&popup_handle, &url);
                    NewWindowResponse::Deny
                })
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building OpenGitDesktop")
        .run(|_, event| {
            if let tauri::RunEvent::Exit = event {
                proc::end_all();
            }
        });
}
