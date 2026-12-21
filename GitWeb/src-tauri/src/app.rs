//! The app itself: version, desktop notifications, the folder picker and the
//! updater. Run through the plugins' Rust APIs, so the window needs none of
//! their permissions.

use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::ctx::Ctx;
use crate::error::{AppError, AppResult, Msg};
use crate::ipc::{json, Args};
use crate::msg;

const UPDATE_REPOSITORY: &str = "CariSoftwareBR/OpenGitDesktop";
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(8);
const CHECK_INTERVAL: Duration = Duration::from_secs(10 * 60);

/// What the About view shows, sent on `app:update-status` at every change.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case", rename_all_fields = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub enum UpdateStatus {
    Idle,
    Disabled {
        #[cfg_attr(test, ts(as = "String"))]
        reason: Msg,
    },
    Checking,
    Available { version: String, release_name: Option<String>, release_notes: Option<String> },
    NotAvailable { version: String },
    Downloading { percent: f64, bytes_per_second: f64, transferred: u64, total: u64, version: String, release_notes: Option<String> },
    Downloaded { version: String, release_notes: Option<String> },
    /// A translated message or the updater's own words.
    Error {
        #[cfg_attr(test, ts(as = "String"))]
        message: Value,
    },
}

impl UpdateStatus {
    fn in_progress(&self) -> bool {
        matches!(self, UpdateStatus::Checking | UpdateStatus::Available { .. } | UpdateStatus::Downloading { .. })
    }
}

struct Updater {
    status: UpdateStatus,
    /// The update found by the last check and, once downloaded, its bytes.
    pending: Option<(Update, Option<Vec<u8>>)>,
}

static UPDATER: LazyLock<Mutex<Updater>> = LazyLock::new(|| Mutex::new(Updater { status: UpdateStatus::Idle, pending: None }));

fn updater() -> std::sync::MutexGuard<'static, Updater> {
    UPDATER.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn is_packaged() -> bool {
    !tauri::is_dev()
}

fn broadcast(ctx: &Ctx, status: UpdateStatus) -> UpdateStatus {
    updater().status = status.clone();
    ctx.emit("app:update-status", &status);
    status
}

fn describe_update_error(err: &dyn std::fmt::Display) -> Value {
    let raw = err.to_string();
    let lower = raw.to_lowercase();
    // No release yet, or one published without latest.json.
    if lower.contains("404") || lower.contains("not found") || lower.contains("could not fetch a valid release json") {
        return serde_json::to_value(msg!("updater.releasesUnavailable", UPDATE_REPOSITORY)).expect("a message serializes");
    }
    Value::String(raw)
}

/// Quiet check soon after launch and then every 10 minutes: the app stays
/// open for hours, and a release published meanwhile only showed after a
/// restart. Once one is downloaded there is nothing left to look for.
pub fn start_auto_updater(ctx: Ctx) {
    if !is_packaged() {
        updater().status = UpdateStatus::Disabled { reason: msg!("updater.onlyInstalled") };
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        loop {
            // Skips itself while an update waits to be installed (begin_check).
            check_for_updates(&ctx).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

/// Moves to Checking, unless a check or download is running (its status, not
/// a second racing one) or an update waits to be installed (a new check would
/// replace it, and Install would do nothing): then that status, untouched.
/// One lock for the look and the claim, so the timer and the About button
/// cannot both start.
fn begin_check() -> Option<UpdateStatus> {
    let mut state = updater();
    if state.status.in_progress() || matches!(state.status, UpdateStatus::Downloaded { .. }) {
        return Some(state.status.clone());
    }
    state.status = UpdateStatus::Checking;
    None
}

/// Checks and, when there is a release, downloads it in the background
/// (installing waits for the user). Errors come back as a status.
pub async fn check_for_updates(ctx: &Ctx) -> UpdateStatus {
    if !is_packaged() {
        return broadcast(ctx, UpdateStatus::Disabled { reason: msg!("updater.onlyInstalled") });
    }
    let Some(app) = ctx.app().cloned() else { return updater().status.clone() };
    if let Some(current) = begin_check() {
        return current;
    }
    broadcast(ctx, UpdateStatus::Checking);
    let found = match app.updater() {
        Ok(updater) => updater.check().await,
        Err(err) => Err(err),
    };
    match found {
        Ok(None) => broadcast(ctx, UpdateStatus::NotAvailable { version: app.package_info().version.to_string() }),
        Ok(Some(update)) => {
            let notes = update.body.as_deref().map(str::trim).filter(|notes| !notes.is_empty()).map(str::to_string);
            let version = update.version.clone();
            updater().pending = Some((update.clone(), None));
            let status = broadcast(ctx, UpdateStatus::Available { version: version.clone(), release_name: None, release_notes: notes.clone() });
            let ctx = ctx.clone();
            tauri::async_runtime::spawn(async move { download(&ctx, update, version, notes).await });
            status
        }
        Err(err) => broadcast(ctx, UpdateStatus::Error { message: describe_update_error(&err) }),
    }
}

async fn download(ctx: &Ctx, update: Update, version: String, release_notes: Option<String>) {
    let started = Instant::now();
    let mut transferred = 0u64;
    let progress_ctx = ctx.clone();
    let (progress_version, progress_notes) = (version.clone(), release_notes.clone());
    let downloaded = update
        .download(
            move |chunk, content_length| {
                transferred += chunk as u64;
                let total = content_length.unwrap_or(0);
                let seconds = started.elapsed().as_secs_f64().max(0.001);
                broadcast(&progress_ctx, UpdateStatus::Downloading {
                    percent: if total > 0 { transferred as f64 / total as f64 * 100.0 } else { 0.0 },
                    bytes_per_second: transferred as f64 / seconds,
                    transferred,
                    total,
                    version: progress_version.clone(),
                    release_notes: progress_notes.clone(),
                });
            },
            || {},
        )
        .await;
    match downloaded {
        Ok(bytes) => {
            if let Some((_, slot)) = updater().pending.as_mut() {
                *slot = Some(bytes);
            }
            broadcast(ctx, UpdateStatus::Downloaded { version, release_notes });
        }
        Err(err) => {
            broadcast(ctx, UpdateStatus::Error { message: describe_update_error(&err) });
        }
    }
}

/// Installs the downloaded update. On Windows the installer closes the app
/// itself; elsewhere the app is restarted into the new version.
fn quit_and_install(ctx: &Ctx) {
    let ready = {
        let state = updater();
        match (&state.status, &state.pending) {
            (UpdateStatus::Downloaded { .. }, Some((update, Some(bytes)))) => Some((update.clone(), bytes.clone())),
            _ => None,
        }
    };
    let (Some((update, bytes)), Some(app)) = (ready.filter(|_| is_packaged()), ctx.app().cloned()) else { return };
    match update.install(bytes) {
        Ok(()) => app.restart(),
        Err(err) => {
            broadcast(ctx, UpdateStatus::Error { message: describe_update_error(&err) });
        }
    }
}

/// The OS notification. On desktop the plugin reports no clicks, so the app
/// is not brought forward by one (as before).
fn show_notification(ctx: &Ctx, title: &str, body: &str) {
    let Some(app) = ctx.app() else { return };
    if let Err(err) = app.notification().builder().title(title).body(body).show() {
        eprintln!("Desktop notification failed: {err}");
    }
}

/// The chosen folder, or None when the picker was cancelled.
async fn pick_folder(ctx: &Ctx) -> AppResult<Option<String>> {
    let Some(app) = ctx.app() else { return Ok(None) };
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let mut picker = app.dialog().file();
    if let Some(window) = app.get_webview_window("main") {
        picker = picker.set_parent(&window);
    }
    picker.pick_folder(move |picked| {
        let _ = sender.send(picked);
    });
    let picked = receiver.await.ok().flatten();
    Ok(picked.and_then(|path| path.into_path().ok()).map(|path| path.to_string_lossy().into_owned()))
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let value = match channel {
        "app:getVersion" => json(ctx.app().map(|app| app.package_info().version.to_string()))?,
        "app:showNotification" => {
            let (title, body): (String, String) = (args.get(0)?, args.get(1)?);
            show_notification(ctx, &title, &body);
            Value::Null
        }
        "app:getUpdateStatus" => json(updater().status.clone())?,
        "app:checkForUpdates" => json(check_for_updates(ctx).await)?,
        "app:quitAndInstall" => {
            quit_and_install(ctx);
            Value::Null
        }
        // No page capture in the webview: callers (the chat's dust effect) skip it.
        "app:capturePage" => return Err(AppError::raw("Captura de página indisponível.")),
        "dialog:openDirectory" => json(pick_folder(ctx).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_check_starts_once_and_never_over_a_downloaded_update() {
        let set = |status: UpdateStatus| updater().status = status;
        set(UpdateStatus::Idle);
        assert!(begin_check().is_none());
        assert!(matches!(begin_check(), Some(UpdateStatus::Checking)));
        set(UpdateStatus::Downloaded { version: "9.9.9".into(), release_notes: None });
        assert!(matches!(begin_check(), Some(UpdateStatus::Downloaded { .. })));
        assert!(matches!(updater().status, UpdateStatus::Downloaded { .. }));
        set(UpdateStatus::Error { message: Value::Null });
        assert!(begin_check().is_none());
        set(UpdateStatus::Idle);
    }

    #[test]
    fn statuses_serialize_as_the_ui_reads_them() {
        let status = UpdateStatus::Downloading {
            percent: 50.0,
            bytes_per_second: 10.0,
            transferred: 5,
            total: 10,
            version: "1.2.3".into(),
            release_notes: None,
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({ "state": "downloading", "percent": 50.0, "bytesPerSecond": 10.0, "transferred": 5, "total": 10, "version": "1.2.3", "releaseNotes": null })
        );
        assert_eq!(serde_json::to_value(UpdateStatus::NotAvailable { version: "1".into() }).unwrap(), serde_json::json!({ "state": "not-available", "version": "1" }));
        assert_eq!(
            serde_json::to_value(UpdateStatus::Error { message: Value::String("x".into()) }).unwrap(),
            serde_json::json!({ "state": "error", "message": "x" })
        );
    }

    #[test]
    fn a_missing_release_feed_reads_as_no_release_yet() {
        let missing = serde_json::to_value(msg!("updater.releasesUnavailable", UPDATE_REPOSITORY)).unwrap();
        assert_eq!(describe_update_error(&"HTTP 404 Not Found"), missing);
        assert_eq!(describe_update_error(&"Could not fetch a valid release JSON from the remote"), missing);
        assert_eq!(describe_update_error(&"timeout"), Value::String("timeout".into()));
    }
}
