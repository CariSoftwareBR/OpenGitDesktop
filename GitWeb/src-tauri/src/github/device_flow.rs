//! Sign-in with GitHub's OAuth Device Flow. The UI gets the code to show and
//! an opaque id to poll or cancel with; the device_code (the credential that
//! redeems the access token) stays here, and so does the token: on success
//! it is stored and only the account is returned.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::client::{GitHub};
use crate::js;
use super::repos::{fetch_user, GitHubUser};
use crate::error::{AppError, AppResult};
use crate::http::{self, Options, Request};
use crate::msg;

/// Where github.com's OAuth endpoints live. Device Flow only works against
/// github.com: GitHub Enterprise Server would need its own OAuth App
/// registered on that instance, so Enterprise keeps using a Personal Access
/// Token.
pub const LOGIN_ORIGIN: &str = "https://github.com";

/// OAuth Apps need no client secret for the Device Flow, so the client_id is
/// not sensitive.
fn client_id() -> &'static str {
    static ID: LazyLock<String> =
        LazyLock::new(|| std::env::var("GITWEB_GITHUB_OAUTH_CLIENT_ID").ok().filter(|id| !id.is_empty()).unwrap_or_else(|| "Ov23litzZ3NEb1SdgDBr".into()));
    &ID
}

/// `repo` covers repository git and API access. `workflow` is required by
/// GitHub to create or update files under `.github/workflows/`: without it,
/// a push touching Actions YAML is rejected.
const DEVICE_FLOW_SCOPE: &str = "repo workflow";

/// Public facts about the OAuth App, so the UI can say what it is about to
/// ask for and where to take the access away afterwards.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct OAuthAppInfo {
    pub client_id: String,
    pub scopes: Vec<String>,
    /// GitHub page where the user can revoke this app's access.
    pub revoke_url: String,
}

/// Logging out only deletes the local token: the grant lives on GitHub, and
/// revoking it needs a client secret this app deliberately does not have. So
/// the UI links to the page where it can be revoked.
pub fn get_oauth_app_info() -> OAuthAppInfo {
    OAuthAppInfo {
        client_id: client_id().to_string(),
        scopes: DEVICE_FLOW_SCOPE.split(' ').map(str::to_string).collect(),
        revoke_url: format!("https://github.com/settings/connections/applications/{}", client_id()),
    }
}

#[derive(Clone)]
struct PendingFlow {
    host: String,
    device_code: String,
    /// Seconds between polls.
    interval: f64,
    /// None: the answer gave no usable lifetime, so the flow is already over.
    expires_at: Option<Instant>,
    cancel: CancellationToken,
}

/// Dropped as soon as a flow reaches a terminal state.
static PENDING: LazyLock<Mutex<HashMap<String, PendingFlow>>> = LazyLock::new(Default::default);

fn pending() -> std::sync::MutexGuard<'static, HashMap<String, PendingFlow>> {
    PENDING.lock().unwrap_or_else(|p| p.into_inner())
}

/// JavaScript's `Number(value)`; a missing value is NaN.
fn js_number_of(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::String(s)) => match js::trim(s) {
            "" => 0.0,
            text => text.parse().unwrap_or(f64::NAN),
        },
        Some(_) => f64::NAN,
    }
}

/// A random version-4 UUID: the flow's id is all the UI holds.
fn random_uuid() -> AppResult<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|err| AppError::raw(err.to_string()))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

fn json_request(url: String, body: Value) -> Request {
    Request::new(reqwest::Method::POST, url).header("Accept", "application/json").json_body(&body)
}

/// What the UI may know about a flow in progress: the code, the link, and the id.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DeviceFlowStart {
    pub flow_id: String,
    pub user_code: String,
    pub verification_uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub verification_uri_complete: Option<String>,
}

pub async fn start_device_flow(host: &str, origin: &str) -> AppResult<DeviceFlowStart> {
    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct DeviceCode {
        device_code: String,
        user_code: String,
        verification_uri: String,
        verification_uri_complete: Option<String>,
    }
    if host != "github.com" {
        return Err(msg!("github.deviceFlowGithubOnly").into());
    }
    let request = json_request(format!("{origin}/login/device/code"), json!({ "client_id": client_id(), "scope": DEVICE_FLOW_SCOPE }));
    let response = http::fetch(request, Options::default()).await?;
    if !response.ok() {
        return Err(msg!("github.deviceFlowStartFailed", response.status.as_u16()).into());
    }
    let answer = response.json()?;
    let code: DeviceCode = serde_json::from_value(answer.clone())?;
    // RFC 8628 makes the interval optional, with 5 s as the default.
    let interval = match js_number_of(answer.get("interval")) {
        n if n.is_nan() || n == 0.0 => 5.0,
        n => n,
    }
    .max(1.0);
    let lifetime = js_number_of(answer.get("expires_in")) * 1000.0;
    let expires_at = lifetime.is_finite().then(|| Instant::now() + Duration::from_millis(lifetime.max(0.0) as u64));
    let flow_id = random_uuid()?;
    let flow = PendingFlow { host: host.to_string(), device_code: code.device_code, interval, expires_at, cancel: CancellationToken::new() };
    pending().insert(flow_id.clone(), flow);
    Ok(DeviceFlowStart { flow_id, user_code: code.user_code, verification_uri: code.verification_uri, verification_uri_complete: code.verification_uri_complete })
}

/// No token here by design: on success it is already stored, and the UI
/// gets only the account.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DeviceFlowPollResult {
    #[cfg_attr(test, ts(type = "'success' | 'expired' | 'denied' | 'cancelled' | 'error'"))]
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub user: Option<GitHubUser>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional, as = "Option<String>"))]
    pub error_message: Option<Value>,
}

impl DeviceFlowPollResult {
    fn status(status: &'static str) -> Self {
        DeviceFlowPollResult { status, user: None, error_message: None }
    }

    fn error(message: Value) -> Self {
        DeviceFlowPollResult { status: "error", user: None, error_message: Some(message) }
    }
}

/// Polls without an answer in a row (offline, GitHub's 5xx) before giving up:
/// the code on screen stays good meanwhile.
const MAX_FAILED_POLLS: u32 = 5;

struct PollFailure {
    error: AppError,
    /// Another poll may well work.
    transient: bool,
}

async fn poll_once(origin: &str, device_code: &str, cancel: &CancellationToken) -> Result<Value, PollFailure> {
    let body = json!({ "client_id": client_id(), "device_code": device_code, "grant_type": "urn:ietf:params:oauth:grant-type:device_code" });
    let response = http::fetch(json_request(format!("{origin}/login/oauth/access_token"), body), Options { cancel: Some(cancel.clone()), ..Default::default() })
        .await
        .map_err(|error| PollFailure { error, transient: true })?;
    if !response.ok() {
        let text = response.text();
        let error = msg!("github.deviceFlowPollFailed", response.status.as_u16(), js::head(&text, 200)).into();
        return Err(PollFailure { error, transient: response.status.is_server_error() });
    }
    response.json().map_err(|error| PollFailure { error, transient: false })
}

/// Polls until the flow reaches a terminal state (success, expired, denied,
/// cancelled, or an unrecoverable error): the UI awaits one call instead of
/// asking on every tick. `github` gives the API of the flow's host.
pub async fn poll_device_flow(flow_id: &str, origin: &str, github: impl FnOnce(&str) -> GitHub) -> DeviceFlowPollResult {
    let Some(flow) = pending().get(flow_id).cloned() else {
        return DeviceFlowPollResult::error(serde_json::to_value(msg!("github.loginExpired")).unwrap_or(Value::Null));
    };
    let gh = github(&flow.host);
    let outcome = poll_until_done(&flow, origin, &gh).await;
    pending().remove(flow_id);
    match outcome {
        Ok(result) => result,
        Err(_) if flow.cancel.is_cancelled() => DeviceFlowPollResult::status("cancelled"),
        Err(err) => DeviceFlowPollResult::error(err.to_value()),
    }
}

async fn poll_until_done(flow: &PendingFlow, origin: &str, gh: &GitHub) -> AppResult<DeviceFlowPollResult> {
    let mut interval = flow.interval;
    let mut failed_polls = 0;
    while flow.expires_at.is_some_and(|at| Instant::now() < at) {
        let wait = Duration::from_secs_f64(if interval > 0.0 { interval } else { 0.0 });
        tokio::select! {
            _ = flow.cancel.cancelled() => return Err(msg!("network.cancelled").into()),
            _ = tokio::time::sleep(wait) => {}
        }
        let result = match poll_once(origin, &flow.device_code, &flow.cancel).await {
            Ok(result) => result,
            Err(failure) => {
                failed_polls += 1;
                if !failure.transient || failed_polls >= MAX_FAILED_POLLS {
                    return Err(failure.error);
                }
                continue;
            }
        };
        failed_polls = 0;
        if let Some(token) = result.get("access_token").filter(|t| js::truthy(Some(t))).map(js::string) {
            // The code is spent by now: giving up on one bad answer would mean signing in all over again.
            let user = loop {
                match fetch_user(gh, &token).await {
                    Ok(user) => break user,
                    Err(err) => {
                        failed_polls += 1;
                        if (err.status != 0 && err.status < 500) || failed_polls >= MAX_FAILED_POLLS {
                            return Err(err.into());
                        }
                    }
                }
                tokio::select! {
                    _ = flow.cancel.cancelled() => return Err(msg!("network.cancelled").into()),
                    _ = tokio::time::sleep(wait) => {}
                }
            };
            // Closed meanwhile: the UI shows nobody signed in, so nobody is.
            if flow.cancel.is_cancelled() {
                return Err(msg!("network.cancelled").into());
            }
            gh.save_token(&token).await?;
            return Ok(DeviceFlowPollResult { status: "success", user: Some(user), error_message: None });
        }
        let error = result.get("error").filter(|e| !e.is_null());
        match error.and_then(Value::as_str) {
            Some("authorization_pending") => continue,
            Some("slow_down") => {
                interval = match result.get("interval").filter(|i| !i.is_null()) {
                    Some(given) => js_number_of(Some(given)),
                    None => interval + 5.0,
                };
                continue;
            }
            Some("expired_token") => return Ok(DeviceFlowPollResult::status("expired")),
            Some("access_denied") => return Ok(DeviceFlowPollResult::status("denied")),
            _ => {
                let described = [result.get("error_description"), error].into_iter().flatten().find(|v| js::truthy(Some(v))).map(|v| Value::String(js::string(v)));
                let message = described.unwrap_or_else(|| serde_json::to_value(msg!("github.unknownError")).unwrap_or(Value::Null));
                return Ok(DeviceFlowPollResult::error(message));
            }
        }
    }
    Ok(DeviceFlowPollResult::status("expired"))
}

pub fn cancel_device_flow(flow_id: &str) {
    if let Some(flow) = pending().get(flow_id) {
        flow.cancel.cancel();
    }
}
