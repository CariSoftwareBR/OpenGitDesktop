//! The backend's channels. `window.api` (src/preload) calls them by the names
//! the Electron backend used, with the same arguments, through
//! `invokeRust` in `src/tauri/bridge.ts`.
//!
//! Each module answers its own channels with a `route` function returning
//! `Ok(Some(value))` for a channel it owns and `Ok(None)` for any other.

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};

/// A call's arguments, in `window.api` order.
pub struct Args<'a>(pub &'a [Value]);

impl Args<'_> {
    /// The `index`th argument as `T`; a missing one reads as null (an
    /// optional argument the UI left out).
    pub fn get<T: DeserializeOwned>(&self, index: usize) -> AppResult<T> {
        T::deserialize(self.0.get(index).unwrap_or(&Value::Null))
            .map_err(|err| AppError::raw(format!("argument {index}: {err}")))
    }
}

pub type Reply = AppResult<Value>;

/// A handler's result, as the UI receives it.
pub fn json<T: Serialize>(value: T) -> AppResult<Value> {
    Ok(serde_json::to_value(value)?)
}

/// Runs disk-bound work off the async threads.
pub async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    tauri::async_runtime::spawn_blocking(work).await.expect("blocking task panicked")
}

/// The modules with channels, asked in turn.
pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> Reply {
    macro_rules! ask {
        ($($route:path),* $(,)?) => {
            $(if let Some(value) = $route(ctx, channel, args).await? {
                return Ok(value);
            })*
        };
    }
    ask!(crate::recent_repos::route, crate::settings::route, crate::ai_action_log::route, crate::credentials::route, crate::git::route, crate::github::route, crate::ai::route, crate::app::route, crate::diagnostics::route, crate::repo_organize::route);
    Err(AppError::raw(format!("No handler registered for '{channel}'")))
}

#[tauri::command]
pub async fn ipc(app: AppHandle, channel: String, args: Vec<Value>, by_assistant: Option<bool>) -> Reply {
    let ctx = Ctx::new(app.clone(), crate::user_data_dir(&app).map_err(AppError::raw)?);
    let args = Args(&args);
    // The calls of the assistant's tools (window.assistantApi).
    if by_assistant == Some(true) {
        return crate::ai_rules::run_allowed(&ctx, &channel, &args, route(&ctx, &channel, &args)).await;
    }
    route(&ctx, &channel, &args).await
}
