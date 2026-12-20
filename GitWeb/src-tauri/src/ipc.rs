//! The backend channels already moved from `src/main` to Rust. `ipcRenderer`
//! in `src/main/desktop.ts` sends here every channel that has no TypeScript
//! handler, with the same name and arguments `window.api` uses.

use std::io;
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::recent_repos;

/// The `index`th argument as `T`; a missing one reads as null.
fn arg<T: DeserializeOwned>(args: &[Value], index: usize) -> Result<T, String> {
    T::deserialize(args.get(index).unwrap_or(&Value::Null)).map_err(|err| format!("argument {index}: {err}"))
}

fn reply<T: Serialize>(result: io::Result<T>) -> Result<Value, String> {
    serde_json::to_value(result.map_err(|err| err.to_string())?).map_err(|err| err.to_string())
}

fn route(user_data: &Path, channel: &str, args: &[Value]) -> Result<Value, String> {
    match channel {
        "recentRepos:list" => reply(Ok(recent_repos::list(user_data))),
        "recentRepos:add" => reply(recent_repos::add(user_data, &[arg(args, 0)?])),
        "recentRepos:addMany" => reply(recent_repos::add(user_data, &arg::<Vec<String>>(args, 0)?)),
        "recentRepos:move" => reply(recent_repos::move_repos(user_data, &arg::<Vec<_>>(args, 0)?)),
        "recentRepos:remove" => reply(recent_repos::remove(user_data, &arg::<String>(args, 0)?)),
        "recentRepos:createGroup" => reply(recent_repos::create_group(user_data, &arg::<String>(args, 0)?)),
        "recentRepos:renameGroup" => {
            reply(recent_repos::rename_group(user_data, &arg::<String>(args, 0)?, &arg::<String>(args, 1)?))
        }
        "recentRepos:deleteGroup" => reply(recent_repos::delete_group(user_data, &arg::<String>(args, 0)?)),
        "recentRepos:setRepoGroup" => {
            reply(recent_repos::set_repo_group(user_data, &arg::<String>(args, 0)?, arg(args, 1)?))
        }
        "recentRepos:setGroupCollapsed" => {
            reply(recent_repos::set_group_collapsed(user_data, &arg::<String>(args, 0)?, arg(args, 1)?))
        }
        _ => Err(format!("No handler registered for '{channel}'")),
    }
}

#[tauri::command]
pub async fn ipc(app: AppHandle, channel: String, args: Vec<Value>) -> Result<Value, String> {
    let user_data: PathBuf = crate::user_data_dir(&app)?;
    // The handlers touch the disk: off the async runtime's threads.
    tauri::async_runtime::spawn_blocking(move || route(&user_data, &channel, &args))
        .await
        .map_err(|err| err.to_string())?
}
