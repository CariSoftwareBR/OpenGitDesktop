//! Every GitHub REST and GraphQL call runs here, so the access token never
//! crosses into the UI: the UI names a host (plus owner/repo) and gets back
//! mapped objects; the token is read from the secret store per call and
//! stays in the backend.

use std::path::PathBuf;
use std::time::Duration;

use reqwest::Method;
use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};

use crate::js;
use crate::credentials::{delete_secret, delete_secret_if, get_secret, save_secret, Cipher, OsCipher};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult, Msg};
use crate::http::{self, is_same_origin, Options, Request};
use crate::ipc::blocking;
use crate::msg;
use crate::remote::{api_base_for_host, credential_key, graphql_url_for_host, next_page_url};

/// A failure, with the HTTP status when GitHub gave one (0 otherwise), so a
/// caller can tell "this token is dead" (401) apart from "GitHub or the
/// network is having a bad day". Only the first justifies throwing the stored
/// credential away.
#[derive(Clone, Debug, PartialEq)]
pub struct ApiError {
    pub status: u16,
    pub error: AppError,
}

pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub fn new(status: u16, error: impl Into<AppError>) -> Self {
        ApiError { status, error: error.into() }
    }

    pub fn is(&self, status: u16) -> bool {
        self.status == status
    }
}

impl From<AppError> for ApiError {
    fn from(error: AppError) -> Self {
        ApiError { status: 0, error }
    }
}

impl From<Msg> for ApiError {
    fn from(msg: Msg) -> Self {
        ApiError { status: 0, error: msg.into() }
    }
}

impl From<ApiError> for AppError {
    fn from(err: ApiError) -> Self {
        err.error
    }
}

/// Several messages joined with " — ". Text joins as text; a catalog message
/// can only be rendered by the UI, so with one among several they go as a
/// list, each still readable.
pub fn join_messages(parts: Vec<Value>) -> Value {
    if parts.len() == 1 {
        return parts.into_iter().next().unwrap_or(Value::Null);
    }
    if parts.iter().all(Value::is_string) {
        return Value::String(parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" — "));
    }
    Value::Array(parts)
}

/// `/repos/{owner}/{repo}`, each part encoded so neither can climb out of it.
pub fn repository_path(owner: &str, repo: &str) -> String {
    format!("/repos/{}/{}", js::encode_uri_component(owner), js::encode_uri_component(repo))
}

/// Decodes `value` into an API shape; a mismatch is reported as it is.
pub fn parse<T: DeserializeOwned>(value: Value) -> ApiResult<T> {
    serde_json::from_value(value).map_err(|err| AppError::raw(err.to_string()).into())
}

/// One host's API and where its token is kept.
pub struct GitHub {
    pub host: String,
    user_data: PathBuf,
    cipher: &'static dyn Cipher,
    /// Tests: a server answering REST at its root and GraphQL at /graphql.
    base: Option<String>,
}

impl GitHub {
    pub fn new(ctx: &Ctx, host: &str) -> Self {
        GitHub { host: host.to_string(), user_data: ctx.user_data.clone(), cipher: &OsCipher, base: None }
    }

    #[cfg(test)]
    pub fn at(base: &str, user_data: &std::path::Path, host: &str) -> Self {
        GitHub { host: host.to_string(), user_data: user_data.to_path_buf(), cipher: &crate::credentials::tests::FakeCipher, base: Some(base.to_string()) }
    }

    pub fn rest_base(&self) -> AppResult<String> {
        match &self.base {
            Some(base) => Ok(base.clone()),
            None => api_base_for_host(&self.host),
        }
    }

    fn graphql_url(&self) -> AppResult<String> {
        match &self.base {
            Some(base) => Ok(format!("{base}/graphql")),
            None => graphql_url_for_host(&self.host),
        }
    }

    /// The stored token; none, or an empty one, is None.
    pub async fn stored_token(&self) -> AppResult<Option<String>> {
        let (dir, cipher, key) = (self.user_data.clone(), self.cipher, credential_key(&self.host)?);
        let token = blocking(move || get_secret(&dir, cipher, &key)).await?;
        Ok(token.filter(|token| !token.is_empty()))
    }

    pub async fn require_token(&self) -> AppResult<String> {
        match self.stored_token().await? {
            Some(token) => Ok(token),
            None => Err(msg!("github.notAuthenticated", self.host).into()),
        }
    }

    pub async fn save_token(&self, token: &str) -> AppResult<()> {
        let (dir, cipher, key, token) = (self.user_data.clone(), self.cipher, credential_key(&self.host)?, token.to_string());
        blocking(move || save_secret(&dir, cipher, &key, &token)).await
    }

    pub async fn delete_token(&self) -> AppResult<()> {
        let (dir, key) = (self.user_data.clone(), credential_key(&self.host)?);
        blocking(move || delete_secret(&dir, &key)).await
    }

    /// Deletes `token` if it is still the stored one: the user may have saved
    /// another while the answer that condemned this one was on its way.
    pub async fn delete_dead_token(&self, token: &str) -> AppResult<()> {
        let (dir, cipher, key, token) = (self.user_data.clone(), self.cipher, credential_key(&self.host)?, token.to_string());
        blocking(move || delete_secret_if(&dir, cipher, &key, &token)).await
    }

    /// One call; a refusal carries GitHub's own reason when it gave one.
    /// Returns the body (null for 204/205) and the next page's address.
    pub async fn send(&self, method: Method, url: &str, token: &str, body: Option<&Value>, timeout: Option<Duration>) -> ApiResult<(Value, Option<String>)> {
        let request = Request::new(method, url)
            .header("Authorization", format!("Bearer {token}"))
            .header("Accept", "application/vnd.github+json")
            // A list re-read right after a write (new comment, created PR)
            // must not come from a cache.
            .header("Cache-Control", "no-cache");
        // Every call says JSON, a GET included.
        let request = match body {
            Some(body) => request.json_body(body),
            None => request.header("Content-Type", "application/json"),
        };
        let response = http::fetch(request, Options { timeout, ..Default::default() }).await?;
        let status = response.status.as_u16();
        if !response.ok() {
            let reason = serde_json::from_slice::<Value>(&response.body).ok().and_then(|body| refusal_reason(&body));
            return Err(match reason {
                Some(reason) => ApiError::new(status, AppError::raw(reason)),
                None => ApiError::new(status, msg!("github.requestRejected", status)),
            });
        }
        let next = next_page_url(response.header("link"));
        if status == 204 || status == 205 {
            return Ok((Value::Null, next));
        }
        Ok((response.json()?, next))
    }

    pub async fn call(&self, method: Method, path: impl AsRef<str>, token: &str, body: Option<&Value>) -> ApiResult<Value> {
        Ok(self.send(method, &format!("{}{}", self.rest_base()?, path.as_ref()), token, body, None).await?.0)
    }

    pub async fn get<T: DeserializeOwned>(&self, path: impl AsRef<str>, token: &str) -> ApiResult<T> {
        parse(self.call(Method::GET, path, token, None).await?)
    }

    pub async fn get_within<T: DeserializeOwned>(&self, path: impl AsRef<str>, token: &str, timeout: Option<Duration>) -> ApiResult<T> {
        let url = format!("{}{}", self.rest_base()?, path.as_ref());
        parse(self.send(Method::GET, &url, token, None, timeout).await?.0)
    }

    /// Follows the `Link: rel="next"` chain up to `max_pages`: one page stops
    /// at 100, so anyone with more (repositories, files in a PR) would lose
    /// the rest. Also says whether GitHub still had a next page past the
    /// last one read: for a list read newest first only as far as it is
    /// useful (a PR list, the notifications).
    pub async fn get_pages<T: DeserializeOwned>(&self, path: impl AsRef<str>, token: &str, max_pages: usize) -> ApiResult<(Vec<T>, bool)> {
        let path = path.as_ref();
        let base = self.rest_base()?;
        let mut items = Vec::new();
        let mut url = Some(format!("{base}{path}"));
        for _ in 0..max_pages {
            let Some(current) = url.take() else { break };
            let (data, next) = self.send(Method::GET, &current, token, None, None).await?;
            items.extend(parse::<Vec<T>>(data)?);
            // The token rides along on every page, so only links that stay on
            // the API host asked for are followed.
            url = next.filter(|next| is_same_origin(next, &base));
        }
        Ok((items, url.is_some()))
    }

    /// The same for a long list, whose `path` has a query already: after the
    /// first page, three at a time. One after another, ten took over ten seconds.
    pub async fn get_pages_in_waves<T: DeserializeOwned>(&self, path: &str, token: &str, max_pages: usize) -> ApiResult<(Vec<T>, bool)> {
        let (mut items, mut more) = self.get_pages::<T>(path, token, 1).await?;
        let mut rest = 2..=max_pages;
        while more {
            let wave: Vec<String> = rest.by_ref().take(3).map(|page| format!("{path}&page={page}")).collect();
            if wave.is_empty() {
                break;
            }
            for (page, next) in futures_util::future::try_join_all(wave.iter().map(|page| self.get_pages::<T>(page, token, 1))).await? {
                more = next;
                items.extend(page);
            }
        }
        Ok((items, more))
    }

    /// The whole list. Past `max_pages` it is an error instead of a list
    /// cut short without saying so.
    pub async fn get_all<T: DeserializeOwned>(&self, path: impl AsRef<str>, token: &str, max_pages: usize) -> ApiResult<Vec<T>> {
        let (items, more) = self.get_pages(path, token, max_pages).await?;
        if more {
            return Err(msg!("github.listTooLong", items.len()).into());
        }
        Ok(items)
    }

    /// A list GitHub wraps in an object with its total (check runs, jobs,
    /// runs, a commit's statuses), 100 at a time up to `max_pages`: the
    /// first page's object with the items of every page read under `key`
    /// and the last page's total.
    pub async fn get_counted_object(&self, path: impl AsRef<str>, key: &str, token: &str, max_pages: u64) -> ApiResult<Map<String, Value>> {
        let path = path.as_ref();
        let mut first: Option<Map<String, Value>> = None;
        let mut items: Vec<Value> = Vec::new();
        let separator = if path.contains('?') { '&' } else { '?' };
        for page in 1..=max_pages {
            let mut found: Map<String, Value> = self.get(&format!("{path}{separator}per_page=100&page={page}"), token).await?;
            let list: Vec<Value> = parse(found.remove(key).filter(|v| !v.is_null()).unwrap_or(json!([])))?;
            let total = found.get("total_count").and_then(Value::as_u64).unwrap_or(0);
            let short = list.len() < 100;
            items.extend(list);
            first.get_or_insert(found).insert("total_count".into(), json!(total));
            if short || items.len() as u64 >= total {
                break;
            }
        }
        let mut found = first.unwrap_or_default();
        found.insert(key.into(), Value::Array(items));
        Ok(found)
    }

    /// The items and GitHub's total of a counted list (get_counted_object):
    /// fewer items than the total when `max_pages` ran out.
    pub async fn get_counted<T: DeserializeOwned>(&self, path: impl AsRef<str>, key: &str, token: &str, max_pages: u64) -> ApiResult<(Vec<T>, u64)> {
        let mut found = self.get_counted_object(path, key, token, max_pages).await?;
        let total = found.get("total_count").and_then(Value::as_u64).unwrap_or(0);
        Ok((parse(found.remove(key).unwrap_or(json!([])))?, total))
    }

    /// The whole counted list. Every page read full and still short of the
    /// total means `max_pages` ran out: an error instead of a list cut short
    /// without saying so.
    pub async fn get_counted_all<T: DeserializeOwned>(&self, path: impl AsRef<str>, key: &str, token: &str, max_pages: u64) -> ApiResult<Vec<T>> {
        let (items, total) = self.get_counted(path, key, token, max_pages).await?;
        let read = items.len() as u64;
        if read == max_pages * 100 && read < total {
            return Err(msg!("github.listTooLong", items.len()).into());
        }
        Ok(items)
    }

    /// GraphQL answers 200 even on failure, with the reasons in `errors`.
    /// `partial` keeps a payload that came next to errors: one repository
    /// the token cannot see is a null node plus an error, and must not drop
    /// everything else. Callers that need a complete answer leave it off.
    pub async fn graphql(&self, token: &str, query: &str, variables: Value, partial: bool) -> ApiResult<Value> {
        let body = json!({ "query": query, "variables": variables });
        let (mut answer, _) = self.send(Method::POST, &self.graphql_url()?, token, Some(&body), None).await?;
        let errors = answer.get("errors").and_then(Value::as_array).cloned().unwrap_or_default();
        let data = answer.get_mut("data").map(Value::take).filter(|v| js::truthy(Some(v)));
        match data {
            Some(data) if errors.is_empty() || partial => Ok(data),
            _ => {
                // Array.join writes a missing message as nothing.
                let joined = errors.iter().map(|e| e.get("message").filter(|m| !m.is_null()).map(js::string).unwrap_or_default()).collect::<Vec<_>>().join(" — ");
                let error = if joined.is_empty() { msg!("github.requestRejected", 200).into() } else { AppError::raw(joined) };
                Err(ApiError::new(200, error))
            }
        }
    }
}

/// GitHub's reason for a refusal: `message` plus `errors`, which come as
/// objects ({ message }) from most endpoints and as bare strings from others
/// (reviews). None keeps the generic "(status)" message.
fn refusal_reason(body: &Value) -> Option<String> {
    let errors = match body.get("errors") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(errors)) => errors.iter().map(|e| if e.is_string() { Some(e) } else { e.get("message") }).collect(),
        // Not a list: reading it failed, and the generic message stays.
        Some(_) => return None,
    };
    let parts: Vec<String> = std::iter::once(body.get("message")).chain(errors).flatten().filter(|v| js::truthy(Some(v))).map(js::string).collect();
    match parts.as_slice() {
        [] => None,
        [only] if only == "Unprocessable Entity" => None,
        _ => Some(parts.join(" — ")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_github_s_reason() {
        assert_eq!(refusal_reason(&json!({ "message": "Validation Failed", "errors": [{ "message": "a" }, "b", null] })), Some("Validation Failed — a — b".into()));
        assert_eq!(refusal_reason(&json!({ "message": "Unprocessable Entity" })), None);
        assert_eq!(refusal_reason(&json!({ "message": "x", "errors": "y" })), None);
        assert_eq!(refusal_reason(&json!({})), None);
    }
}
