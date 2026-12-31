//! HTTP for the backend: the GitHub API, the AI providers (local servers on
//! the LAN included) and the update and diagnostics checks.
//!
//! Every request has a timeout, so a stalled connection can never leave the
//! UI waiting forever, and may be cancelled (the chat's stop button).
//! Redirects are followed only on the same origin: every header rides along,
//! Authorization included, so a redirect anywhere else comes back as the 3xx
//! it is. Failures read as a sentence that says where and what to check.

use std::sync::LazyLock;
use std::time::Duration;

use futures_util::StreamExt;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, LOCATION};
use reqwest::{Method, StatusCode};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::error::{AppError, AppResult, Msg};
use crate::msg;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_REDIRECTS: usize = 5;
/// Far above any API answer (a page of JSON, a chat reply), and a bound on
/// the memory a broken or hostile server can make the app take.
const DEFAULT_MAX_BODY_BYTES: usize = 64 * 1024 * 1024;

pub struct Request {
    pub method: Method,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
}

impl Request {
    pub fn get(url: impl Into<String>) -> Self {
        Request { method: Method::GET, url: url.into(), headers: Vec::new(), body: None }
    }

    pub fn new(method: Method, url: impl Into<String>) -> Self {
        Request { method, url: url.into(), headers: Vec::new(), body: None }
    }

    pub fn header(mut self, name: &str, value: impl Into<String>) -> Self {
        self.headers.push((name.to_string(), value.into()));
        self
    }

    pub fn json_body(mut self, body: &serde_json::Value) -> Self {
        self.body = Some(serde_json::to_vec(body).expect("JSON body"));
        self.header("Content-Type", "application/json")
    }
}

#[derive(Default)]
pub struct Options {
    /// Default 30 s.
    pub timeout: Option<Duration>,
    /// Keep only this many bytes from the end of the body (long CI logs).
    pub keep_last_bytes: Option<usize>,
    /// A longer body is refused; default 64 MiB. Not with keep_last_bytes,
    /// which already bounds what is kept.
    pub max_body_bytes: Option<usize>,
    pub cancel: Option<CancellationToken>,
}

#[derive(Debug)]
pub struct Response {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Response {
    pub fn ok(&self) -> bool {
        self.status.is_success()
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn json(&self) -> AppResult<serde_json::Value> {
        Ok(serde_json::from_slice(&self.body)?)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }
}

/// Whether `target` (absolute, or relative to `base`) stays on `base`'s
/// scheme, host and port: the only place a request's credentials may follow.
pub fn is_same_origin(target: &str, base: &str) -> bool {
    let Ok(base) = Url::parse(base) else { return false };
    let origin = base.origin();
    origin.is_tuple() && base.join(target).is_ok_and(|url| url.origin() == origin)
}

fn client() -> &'static reqwest::Client {
    static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("OpenGitDesktop/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("HTTP client")
    });
    &CLIENT
}

fn origin_label(url: &str) -> String {
    match Url::parse(url) {
        Ok(parsed) => match (parsed.host_str(), parsed.port()) {
            (Some(host), Some(port)) => format!("{}://{host}:{port}", parsed.scheme()),
            (Some(host), None) => format!("{}://{host}", parsed.scheme()),
            _ => url.to_string(),
        },
        Err(_) => url.to_string(),
    }
}

fn is_private_or_local(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else { return false };
    if parsed.scheme() == "http" {
        return true;
    }
    let host = parsed.host_str().unwrap_or_default().trim_matches(['[', ']']).to_lowercase();
    if matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1") || host.ends_with(".local") {
        return true;
    }
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$").unwrap()
    });
    PRIVATE.is_match(&host)
}

/// The kinds of failure the client reports as text, as Node named them.
fn network_code(text: &str) -> Option<&'static str> {
    static CODES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
        [
            (r"(?i)actively refused|connection refused|os error (10061|111|61)\b", "ECONNREFUSED"),
            (r"(?i)dns error|failed to lookup address|no such host|name or service not known|nodename nor servname", "ENOTFOUND"),
            (r"(?i)timed out|os error (10060|110|60)\b", "ETIMEDOUT"),
            (r"(?i)connection reset|forcibly closed|os error (10054|104|54)\b", "ECONNRESET"),
            (r"(?i)certificate|invalidcertificate|unknownissuer", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"),
        ]
        .into_iter()
        .map(|(pattern, code)| (Regex::new(pattern).unwrap(), code))
        .collect()
    });
    CODES.iter().find(|(pattern, _)| pattern.is_match(text)).map(|(_, code)| *code)
}

/// The error and every cause under it, as one line.
fn chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut text = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

/// A failure as a sentence: where, what happened and what to check.
pub fn describe_network_error(text: &str, url: &str) -> AppError {
    let place = msg!("network.where", origin_label(url));
    let hint = if is_private_or_local(url) { msg!("network.localHint") } else { msg!("network.remoteHint") };
    let message: Msg = match network_code(text) {
        Some("ECONNRESET") => msg!("network.connectionReset", place, hint),
        Some("ENOTFOUND") => msg!("network.dnsFailed", place),
        Some("ETIMEDOUT") => msg!("network.timedOut", place),
        Some("ECONNREFUSED") => msg!("network.refused", place),
        Some(_) => msg!("network.certificate", place),
        // The client's own wording for a request that never got an answer.
        None if text.to_lowercase().contains("error sending request") => msg!("network.failedWithCause", place, text, hint),
        None => return AppError::raw(format!("{text} ({})", origin_label(url))),
    };
    message.into()
}

async fn send_once(request: &Request, url: &str, keep_last_bytes: Option<usize>, max_body_bytes: usize) -> AppResult<Response> {
    // Without the URL: its query may be signed, and its words (a repository named
    // "certificate") would be read as the cause. The message names the host.
    let network = |err: reqwest::Error| describe_network_error(&chain(&err.without_url()), url);
    let mut builder = client().request(request.method.clone(), url);
    for (name, value) in &request.headers {
        if let (Ok(name), Ok(value)) = (HeaderName::try_from(name.as_str()), HeaderValue::try_from(value.as_str())) {
            builder = builder.header(name, value);
        }
    }
    if let Some(body) = &request.body {
        builder = builder.body(body.clone());
    }
    let response = builder.send().await.map_err(network)?;
    let (status, headers) = (response.status(), response.headers().clone());
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        body.extend_from_slice(&chunk.map_err(network)?);
        match keep_last_bytes {
            // Long logs: only the tail matters, so the rest is dropped as it streams in.
            Some(keep) if body.len() > keep * 2 => {
                body.drain(..body.len() - keep);
            }
            Some(_) => {}
            None if body.len() > max_body_bytes => {
                return Err(msg!("network.bodyTooLarge", origin_label(url), max_body_bytes / (1024 * 1024)).into());
            }
            None => {}
        }
    }
    if let Some(keep) = keep_last_bytes {
        if body.len() > keep {
            body.drain(..body.len() - keep);
        }
    }
    Ok(Response { status, headers, body })
}

/// Sends `request`, following same-origin redirects the way fetch would.
/// The timeout is for the whole call, every redirect included.
pub async fn fetch(mut request: Request, options: Options) -> AppResult<Response> {
    let timeout = options.timeout.unwrap_or(DEFAULT_TIMEOUT);
    let deadline = tokio::time::Instant::now() + timeout;
    let max_body_bytes = options.max_body_bytes.unwrap_or(DEFAULT_MAX_BODY_BYTES);
    let cancel = options.cancel.unwrap_or_default();
    let mut url = request.url.clone();
    for hops in 0.. {
        let sent = tokio::select! {
            _ = cancel.cancelled() => return Err(msg!("network.cancelled").into()),
            result = tokio::time::timeout_at(deadline, send_once(&request, &url, options.keep_last_bytes, max_body_bytes)) => result,
        };
        let response = match sent {
            Err(_) => return Err(msg!("network.requestTimedOut", origin_label(&url), timeout.as_secs_f64()).into()),
            Ok(result) => result?,
        };
        let redirect = matches!(response.status.as_u16(), 301 | 302 | 303 | 307 | 308);
        let location = response.headers.get(LOCATION).and_then(|v| v.to_str().ok()).map(str::to_string);
        let Some(location) = location.filter(|loc| redirect && hops < MAX_REDIRECTS && is_same_origin(loc, &url)) else {
            return Ok(response);
        };
        let status = response.status.as_u16();
        let method = request.method.clone();
        if (status == 303 && method != Method::GET && method != Method::HEAD) || (matches!(status, 301 | 302) && method == Method::POST) {
            request.method = Method::GET;
            request.body = None;
        }
        url = Url::parse(&url).and_then(|base| base.join(&location)).map(|u| u.to_string()).unwrap_or(location);
    }
    unreachable!()
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// What a test server saw: method, path and the Authorization header.
    #[derive(Clone, Debug, PartialEq)]
    pub struct Seen {
        pub method: String,
        pub path: String,
        pub auth: Option<String>,
        pub body: String,
    }

    /// A one-thread HTTP/1.1 server answering each request with `respond`.
    pub fn serve(respond: impl Fn(&Seen) -> (u16, Vec<(String, String)>, Vec<u8>) + Send + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                if reader.read_line(&mut line).is_err() || line.is_empty() {
                    continue;
                }
                let mut parts = line.split_whitespace();
                let (method, path) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
                let (mut auth, mut length) = (None, 0usize);
                loop {
                    let mut header = String::new();
                    reader.read_line(&mut header).unwrap();
                    let header = header.trim_end();
                    if header.is_empty() {
                        break;
                    }
                    let (name, value) = header.split_once(':').unwrap_or((header, ""));
                    match name.to_ascii_lowercase().as_str() {
                        "authorization" => auth = Some(value.trim().to_string()),
                        "content-length" => length = value.trim().parse().unwrap_or(0),
                        _ => {}
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let seen = Seen { method, path, auth, body: String::from_utf8_lossy(&body).into_owned() };
                let (status, headers, body) = respond(&seen);
                let mut head = format!("HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
                for (name, value) in headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                head.push_str("\r\n");
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
            }
        });
        base
    }

    fn echo(at: &str, seen: &Seen) -> (u16, Vec<(String, String)>, Vec<u8>) {
        let body = serde_json::json!({ "at": at, "method": seen.method, "url": seen.path, "auth": seen.auth });
        (200, vec![("Content-Type".into(), "application/json".into())], body.to_string().into_bytes())
    }

    #[tokio::test]
    async fn reads_a_compressed_answer() {
        const GZIP: &[u8] = &[31, 139, 8, 0, 0, 0, 0, 0, 2, 255, 171, 86, 202, 207, 86, 178, 42, 41, 42, 77, 173, 5, 0, 144, 95, 212, 167, 11, 0, 0, 0];
        let base = serve(|_| (200, vec![("Content-Encoding".into(), "gzip".into())], GZIP.to_vec()));
        assert_eq!(fetch(Request::get(base), Options::default()).await.unwrap().text(), r#"{"ok":true}"#);
    }

    #[test]
    fn same_origin_needs_the_same_scheme_host_and_port() {
        let base = "https://api.github.com/user/repos";
        assert!(is_same_origin("https://api.github.com/user/repos?page=2", base));
        assert!(is_same_origin("/repositories/1", base));
        assert!(!is_same_origin("https://evil.com/user/repos?page=2", base));
        assert!(!is_same_origin("http://api.github.com/user/repos", base));
        assert!(!is_same_origin("https://api.github.com:444/x", base));
        assert!(!is_same_origin("https://api.github.com@evil.com/x", base));
        assert!(!is_same_origin("//evil.com/x", base));
        assert!(!is_same_origin("http://[", base));
    }

    #[tokio::test]
    async fn follows_a_same_origin_redirect_with_the_credentials() {
        let base = serve(|seen| match seen.path.as_str() {
            "/old" => (301, vec![("Location".into(), "/new".into())], vec![]),
            _ => echo("same", seen),
        });
        let response = fetch(Request::get(format!("{base}/old")).header("Authorization", "Bearer SECRET"), Options::default()).await.unwrap();
        assert_eq!(response.json().unwrap(), serde_json::json!({ "at": "same", "method": "GET", "url": "/new", "auth": "Bearer SECRET" }));
    }

    #[tokio::test]
    async fn hands_back_a_cross_origin_redirect_instead_of_taking_the_token_there() {
        let reached = Arc::new(AtomicUsize::new(0));
        let counter = reached.clone();
        let other = serve(move |seen| {
            counter.fetch_add(1, Ordering::SeqCst);
            echo("other", seen)
        });
        let base = serve(move |_| (302, vec![("Location".into(), format!("{other}/steal"))], vec![]));
        let response = fetch(Request::get(format!("{base}/x")).header("Authorization", "Bearer SECRET"), Options::default()).await.unwrap();
        assert_eq!(response.status.as_u16(), 302);
        assert_eq!(reached.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn turns_a_post_into_a_body_less_get_on_303() {
        let base = serve(|seen| match seen.path.as_str() {
            "/create" => (303, vec![("Location".into(), "/done".into())], vec![]),
            _ => echo("same", seen),
        });
        let response = fetch(Request::new(Method::POST, format!("{base}/create")).json_body(&serde_json::json!({})), Options::default()).await.unwrap();
        let body = response.json().unwrap();
        assert_eq!((body["method"].clone(), body["url"].clone()), (serde_json::json!("GET"), serde_json::json!("/done")));
    }

    #[tokio::test]
    async fn stops_after_a_few_hops() {
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let base = serve(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            (307, vec![("Location".into(), "/loop".into())], vec![])
        });
        let response = fetch(Request::get(format!("{base}/loop")), Options::default()).await.unwrap();
        assert_eq!(response.status.as_u16(), 307);
        assert_eq!(hits.load(Ordering::SeqCst), 6);
    }

    #[tokio::test]
    async fn reads_a_204() {
        let base = serve(|_| (204, vec![], vec![]));
        assert_eq!(fetch(Request::new(Method::DELETE, format!("{base}/x")), Options::default()).await.unwrap().status.as_u16(), 204);
    }

    #[tokio::test]
    async fn names_a_refused_connection() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let url = format!("http://127.0.0.1:{port}/x");
        let err = fetch(Request::get(&url), Options::default()).await.unwrap_err();
        assert_eq!(err, msg!("network.refused", msg!("network.where", format!("http://127.0.0.1:{port}"))).into());
    }

    #[tokio::test]
    async fn keeps_only_the_end_of_a_long_body() {
        let base = serve(|_| {
            let mut body: String = (0..200).map(|i| format!("line {i:03} {}\n", "x".repeat(1000))).collect();
            body.push_str("##[error]the end\n");
            (200, vec![], body.into_bytes())
        });
        let options = Options { keep_last_bytes: Some(3000), ..Default::default() };
        let text = fetch(Request::get(format!("{base}/log")), options).await.unwrap().text();
        assert_eq!(text.len(), 3000);
        assert!(text.ends_with("##[error]the end\n") && !text.contains("line 000"));
    }

    #[tokio::test]
    async fn refuses_a_body_past_the_limit_but_not_a_log_s_tail() {
        let base = serve(|_| (200, vec![], vec![b'x'; 5000]));
        let options = Options { max_body_bytes: Some(1000), ..Default::default() };
        let err = fetch(Request::get(format!("{base}/big")), options).await.unwrap_err();
        assert!(matches!(err, AppError::Msg(ref m) if m.key == "network.bodyTooLarge"));
        let options = Options { max_body_bytes: Some(1000), keep_last_bytes: Some(2000), ..Default::default() };
        assert_eq!(fetch(Request::get(format!("{base}/log")), options).await.unwrap().body.len(), 2000);
    }

    #[tokio::test]
    async fn the_timeout_covers_every_redirect_together() {
        // Each hop alone is well within the timeout; four of them are not.
        let base = serve(|seen| {
            std::thread::sleep(Duration::from_millis(200));
            match seen.path.as_str() {
                "/1" => (307, vec![("Location".into(), "/2".into())], vec![]),
                "/2" => (307, vec![("Location".into(), "/3".into())], vec![]),
                "/3" => (307, vec![("Location".into(), "/4".into())], vec![]),
                _ => echo("same", seen),
            }
        });
        let options = Options { timeout: Some(Duration::from_millis(500)), ..Default::default() };
        let err = fetch(Request::get(format!("{base}/1")), options).await.unwrap_err();
        assert!(matches!(err, AppError::Msg(ref m) if m.key == "network.requestTimedOut"));
    }

    #[tokio::test]
    async fn times_out_and_cancels() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/slow", listener.local_addr().unwrap());
        // Accepts and never answers.
        std::thread::spawn(move || {
            let _held: Vec<_> = listener.incoming().take(2).collect();
            std::thread::sleep(Duration::from_secs(5));
        });
        let options = Options { timeout: Some(Duration::from_millis(300)), ..Default::default() };
        let err = fetch(Request::get(&url), options).await.unwrap_err();
        assert!(matches!(err, AppError::Msg(ref m) if m.key == "network.requestTimedOut"));

        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            trigger.cancel();
        });
        let err = fetch(Request::get(&url), Options { cancel: Some(cancel), ..Default::default() }).await.unwrap_err();
        assert_eq!(err, msg!("network.cancelled").into());
    }
}
