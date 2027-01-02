mod ai;
mod ai_action_log;
mod ai_rules;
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

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

/// The data folder the Electron builds used, kept so settings, recent repos
/// and saved logins carry over. Electron named it after the old product name.
const USER_DATA_DIR: &str = "GitWeb";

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

/// With NVIDIA's driver, WebKit drawing on the graphics card leaves files open
/// for what it drew and never closes them: at the limit the driver waits
/// forever and the window freezes. Drawn by the processor, they stop piling up.
/// A value the user set stays.
#[cfg(target_os = "linux")]
fn avoid_nvidia_freeze() {
    const CPU_RENDERING: &str = "WEBKIT_SKIA_ENABLE_CPU_RENDERING";
    if std::path::Path::new("/proc/driver/nvidia/version").exists() && std::env::var_os(CPU_RENDERING).is_none() {
        std::env::set_var(CPU_RENDERING, "1");
    }
}

/// Linux starts programs with at most 1024 open files, too close to what a
/// heavy page takes. WebKit's processes inherit the limit set here.
#[cfg(target_os = "linux")]
fn raise_open_files_limit() {
    const WANTED: libc::rlim_t = 65_536;
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: both calls only read or fill the struct they are given.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) != 0 || limit.rlim_cur >= WANTED {
            return;
        }
        limit.rlim_cur = WANTED.min(limit.rlim_max);
        if libc::setrlimit(libc::RLIMIT_NOFILE, &limit) != 0 {
            eprintln!("could not raise the open files limit: {}", std::io::Error::last_os_error());
        }
    }
}

pub fn run() {
    // Before any thread or window: WebKit's processes inherit both.
    #[cfg(target_os = "linux")]
    {
        avoid_nvidia_freeze();
        raise_open_files_limit();
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // The window reaches the backend through this one command, routed by
        // channel (ipc.rs): no generic file, process or HTTP access.
        .invoke_handler(tauri::generate_handler![ipc::ipc])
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
                // Ctrl/Cmd with + and - makes the text larger or smaller.
                .zoom_hotkeys_enabled(true)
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
