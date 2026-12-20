//! (to be filled in: see the module list in git/mod.rs)

use serde_json::Value;

use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::ipc::Args;

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let _ = (ctx, channel, args);
    Ok(None)
}
