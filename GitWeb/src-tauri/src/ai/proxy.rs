//! Chat requests to the AI providers. Made from the backend rather than the
//! webview, where fetch enforces CORS: a local OpenAI-compatible server that
//! does not answer the preflight request (common for small self-hosted
//! servers) would fail with an opaque "Failed to fetch".

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use regex::Regex;
use reqwest::Method;
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

use super::{
    harness, present, sanitize_tool_json, to_tool_arguments, AiError, ChatMessage,
    ChatRequestOutcome, ChatResponse, ResolvedAiConfig, ToolCallRequest,
};
use crate::error::{AppError, AppResult};
use crate::http::{self, Request};
use crate::js;
use crate::msg;
use crate::settings::is_harness_provider;

// Users routinely paste the full endpoint URL shown in a local server's docs
// (".../v1/chat/completions") instead of the base ("/v1"): a trailing known
// endpoint is stripped so it is not appended twice.
const KNOWN_ENDPOINT_SUFFIXES: [&str; 5] = [
    "/chat/completions",
    "/completions",
    "/embeddings",
    "/models",
    "/messages",
];

// Chat completions are not streamed, so the whole answer has to arrive within
// the timeout: a local model on modest hardware routinely needs minutes. The
// user can always stop earlier; the default 30 s cap is for the quick calls.
const CHAT_TIMEOUT: Duration = Duration::from_secs(10 * 60);

const CLAUDE_MODELS: [&str; 4] = [
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-fable-5",
    "claude-haiku-4-5-20251001",
];

// Models whose provider rejected the sampling fields (official APIs may refuse
// top_k/min_p/repetition_penalty, or temperature together with top_p), keyed
// by provider|URL|model. Later requests to them go out without sampling.
static SAMPLING_UNSUPPORTED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
const UNSUPPORTED_SAMPLING_STATUS_CODES: [u64; 2] = [400, 422];

/// The requests the user can still stop, by the id the UI gave them.
#[derive(Default)]
struct Registry {
    active: HashMap<String, CancellationToken>,
    /// Stops that arrived before their request: each channel call runs on its
    /// own task, so a stop sent right after a request can overtake it. The ids
    /// are unique per request, so a leftover one never stops another request.
    early: VecDeque<String>,
}

const MAX_EARLY_ABORTS: usize = 64;

fn registry() -> MutexGuard<'static, Registry> {
    static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);
    REGISTRY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn abort_chat_request(request_id: &str) {
    let mut registry = registry();
    match registry.active.remove(request_id) {
        Some(token) => token.cancel(),
        None => {
            if registry.early.len() == MAX_EARLY_ABORTS {
                registry.early.pop_front();
            }
            registry.early.push_back(request_id.to_string());
        }
    }
}

/// Registered for as long as the request runs, however it ends (the caller
/// may drop it midway).
struct Registration(Option<String>);

impl Registration {
    fn new(request_id: Option<&str>, token: &CancellationToken) -> Self {
        let Some(id) = request_id.filter(|id| !id.is_empty()) else {
            return Registration(None);
        };
        let mut registry = registry();
        if let Some(at) = registry.early.iter().position(|early| early == id) {
            registry.early.remove(at);
            token.cancel();
        }
        registry.active.insert(id.to_string(), token.clone());
        Registration(Some(id.to_string()))
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Some(id) = &self.0 {
            registry().active.remove(id);
        }
    }
}

fn normalize_base_url(url: &str) -> AppResult<String> {
    let mut trimmed = js::trim(url).trim_end_matches('/').to_string();
    // Plain http stays allowed (Ollama, LM Studio, a server on the LAN); any
    // other scheme, or no URL at all, is a settings mistake.
    let scheme = url::Url::parse(&trimmed)
        .map(|u| u.scheme().to_string())
        .unwrap_or_default();
    if scheme != "http" && scheme != "https" {
        return Err(msg!("ai.invalidBaseUrl", trimmed).into());
    }
    for suffix in KNOWN_ENDPOINT_SUFFIXES {
        let cut = trimmed
            .len()
            .checked_sub(suffix.len())
            .filter(|&cut| trimmed.is_char_boundary(cut));
        if let Some(cut) = cut.filter(|&cut| trimmed[cut..].eq_ignore_ascii_case(suffix)) {
            trimmed.truncate(cut);
            break;
        }
    }
    Ok(trimmed)
}

fn default_base_url(settings: &ResolvedAiConfig) -> AppResult<String> {
    if !js::trim(&settings.api_base_url).is_empty() {
        return normalize_base_url(&settings.api_base_url);
    }
    Ok(match settings.provider.as_str() {
        "openai" => "https://api.openai.com/v1",
        "openrouter" => "https://openrouter.ai/api/v1",
        "ollama" => "http://localhost:11434/v1",
        "lmstudio" => "http://localhost:1234/v1",
        "claude" => "https://api.anthropic.com/v1",
        "local" => return Err(msg!("ai.localBaseUrlRequired").into()),
        other => return Err(AppError::raw(format!("{other} has no base URL"))),
    }
    .to_string())
}

/// <think>...</think> blocks some reasoning models prepend to their answer.
fn strip_think_tags(text: &str) -> String {
    static THINK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?is)<think>.*?</think>").unwrap());
    js::trim(&THINK.replace_all(text, "")).to_string()
}

/// The AI settings' sampling profile, sent as-is to every provider; none
/// ("sem padrão") means none of these fields go out and the server decides.
fn apply_sampling(body: &mut Map<String, Value>, sampling: Option<&Value>) {
    let Some(sampling) = sampling else { return };
    for (field, key) in [
        ("temperature", "temperature"),
        ("top_p", "topP"),
        ("top_k", "topK"),
        ("min_p", "minP"),
        ("presence_penalty", "presencePenalty"),
        ("repetition_penalty", "repetitionPenalty"),
    ] {
        if let Some(value) = sampling.get(key) {
            body.insert(field.into(), value.clone());
        }
    }
}

/// An object with the fields that are present, as JSON.stringify drops the undefined ones.
fn object(fields: impl IntoIterator<Item = (&'static str, Option<Value>)>) -> Value {
    Value::Object(
        fields
            .into_iter()
            .filter_map(|(key, value)| value.map(|v| (key.to_string(), v)))
            .collect(),
    )
}

fn field(value: &Value, key: &str) -> Option<Value> {
    value.get(key).cloned()
}

fn arguments_or_empty(arguments: &Value) -> Value {
    if arguments.is_null() {
        json!({})
    } else {
        arguments.clone()
    }
}

fn has_tool_calls(m: &ChatMessage) -> Option<&Vec<ToolCallRequest>> {
    m.tool_calls.as_ref().filter(|calls| !calls.is_empty())
}

fn to_openai_messages(messages: &[ChatMessage]) -> Vec<Value> {
    messages
        .iter()
        .map(|m| {
            if m.role == "tool" {
                return object([
                    ("role", Some(json!("tool"))),
                    ("tool_call_id", m.tool_call_id.clone().map(Value::from)),
                    ("content", Some(json!(m.content))),
                ]);
            }
            if let (true, Some(calls)) = (m.role == "assistant", has_tool_calls(m)) {
                let calls: Vec<Value> = calls
                    .iter()
                    .map(|tc| {
                        let function = object([
                            ("name", Some(tc.name.clone())),
                            (
                                "arguments",
                                Some(json!(js::stringify(&arguments_or_empty(&tc.arguments)))),
                            ),
                        ]);
                        object([
                            ("id", Some(tc.id.clone())),
                            ("type", Some(json!("function"))),
                            ("function", Some(function)),
                        ])
                    })
                    .collect();
                let content = if m.content.is_empty() {
                    Value::Null
                } else {
                    json!(m.content)
                };
                return json!({ "role": "assistant", "content": content, "tool_calls": calls });
            }
            json!({ "role": m.role, "content": m.content })
        })
        .collect()
}

async fn post(
    url: String,
    headers: Vec<(&str, String)>,
    body: Value,
    cancel: &CancellationToken,
) -> Result<http::Response, AiError> {
    let mut request = Request::new(Method::POST, url).json_body(&body);
    for (name, value) in headers {
        request = request.header(name, value);
    }
    let options = http::Options {
        timeout: Some(CHAT_TIMEOUT),
        cancel: Some(cancel.clone()),
        ..Default::default()
    };
    match http::fetch(request, options).await {
        Ok(response) => Ok(response),
        Err(_) if cancel.is_cancelled() => Err(AiError::Aborted),
        Err(err) => Err(AiError::Other(err)),
    }
}

fn rejected(label: &str, response: &http::Response) -> AiError {
    refused(label, response.status.as_u16(), response)
}

fn refused(label: &str, status: u16, response: &http::Response) -> AiError {
    AiError::Status(
        json!(status),
        AppError::raw(format!(
            "{label} respondeu {status}: {}",
            js::head(&response.text(), 300)
        )),
    )
}

async fn send_openai_compatible(
    settings: &ResolvedAiConfig,
    api_key: &str,
    messages: &[ChatMessage],
    tools: &[Value],
    cancel: &CancellationToken,
) -> Result<ChatResponse, AiError> {
    let base_url = default_base_url(settings)?;
    let mut body = Map::from_iter([
        ("model".to_string(), json!(settings.model)),
        ("messages".to_string(), json!(to_openai_messages(messages))),
    ]);
    apply_sampling(&mut body, settings.sampling.as_ref());
    if !tools.is_empty() {
        let tools: Vec<Value> = tools
            .iter()
            .map(|t| {
                let function = object([
                    ("name", field(t, "name")),
                    ("description", field(t, "description")),
                    ("parameters", field(t, "parameters")),
                ]);
                json!({ "type": "function", "function": function })
            })
            .collect();
        body.insert("tools".into(), json!(tools));
    }
    if let Some(effort) = settings.effort() {
        body.insert("reasoning_effort".into(), effort.clone());
    }

    // Self-hosted OpenAI-compatible servers commonly skip auth entirely: an
    // empty API key is a valid, deliberate configuration.
    let mut headers = Vec::new();
    if !api_key.is_empty() {
        headers.push(("Authorization", format!("Bearer {api_key}")));
    }
    // OpenRouter rejects or silently drops requests that omit these; they are
    // public app identity, not secrets.
    if settings.provider == "openrouter" {
        headers.push((
            "HTTP-Referer",
            "https://github.com/CariSoftwareBR/OpenGitDesktop".to_string(),
        ));
        headers.push(("X-Title", "OpenGitDesktop".to_string()));
    }

    let response = post(
        format!("{base_url}/chat/completions"),
        headers,
        Value::Object(body),
        cancel,
    )
    .await?;
    if !response.ok() {
        return Err(rejected(&settings.provider, &response));
    }

    let json = response.json()?;
    let message = present(json.pointer("/choices/0/message")).cloned();
    // OpenRouter answers 200 when the model behind it fails, with only an error inside.
    if let (None, Some(error)) = (&message, present(json.get("error"))) {
        let code = error.get("code").and_then(Value::as_u64).and_then(|code| u16::try_from(code).ok());
        return Err(refused(&settings.provider, code.unwrap_or(502), &response));
    }
    let message = message.unwrap_or_else(|| json!({}));
    let tool_calls = present(message.get("tool_calls"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|tc| {
            let raw = tc.pointer("/function/arguments");
            // Some OpenAI-compatible servers send an object instead of a JSON string;
            // malformed arguments JSON is a no-arg call.
            let arguments = match raw {
                Some(Value::String(text)) => {
                    let sanitized = sanitize_tool_json(text);
                    let source = if sanitized.is_empty() {
                        "{}"
                    } else {
                        &sanitized
                    };
                    serde_json::from_str::<Value>(source)
                        .map(|parsed| to_tool_arguments(Some(&parsed)))
                        .unwrap_or_else(|_| json!({}))
                }
                other => to_tool_arguments(other),
            };
            ToolCallRequest {
                id: tc.get("id").cloned().unwrap_or_default(),
                name: tc.pointer("/function/name").cloned().unwrap_or_default(),
                arguments,
            }
        })
        .collect();

    let content = present(message.get("content"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    Ok(ChatResponse {
        content: strip_think_tags(content),
        tool_calls,
        truncated: json.pointer("/choices/0/finish_reason").and_then(Value::as_str) == Some("length"),
    })
}

fn to_claude_messages(messages: &[ChatMessage]) -> Vec<Value> {
    let mut conversation: Vec<Value> = Vec::new();
    for m in messages {
        match m.role.as_str() {
            "system" => {}
            "tool" => {
                let tool_result = object([
                    ("type", Some(json!("tool_result"))),
                    ("tool_use_id", m.tool_call_id.clone().map(Value::from)),
                    ("content", Some(json!(m.content))),
                ]);
                // Claude expects tool_result blocks in a user turn: consecutive ones are merged.
                let last = conversation
                    .last_mut()
                    .filter(|last| last["role"] == "user");
                match last
                    .and_then(|last| last.get_mut("content"))
                    .and_then(Value::as_array_mut)
                {
                    Some(blocks) => blocks.push(tool_result),
                    None => conversation.push(json!({ "role": "user", "content": [tool_result] })),
                }
            }
            "assistant" => match has_tool_calls(m) {
                Some(calls) => {
                    let mut blocks = Vec::new();
                    if !js::trim(&m.content).is_empty() {
                        blocks.push(json!({ "type": "text", "text": m.content }));
                    }
                    for tc in calls {
                        blocks.push(object([
                            ("type", Some(json!("tool_use"))),
                            ("id", Some(tc.id.clone())),
                            ("name", Some(tc.name.clone())),
                            ("input", Some(arguments_or_empty(&tc.arguments))),
                        ]));
                    }
                    conversation.push(json!({ "role": "assistant", "content": blocks }));
                }
                None => conversation.push(json!({ "role": "assistant", "content": m.content })),
            },
            _ => conversation.push(json!({ "role": "user", "content": m.content })),
        }
    }
    conversation
}

async fn send_claude(
    settings: &ResolvedAiConfig,
    api_key: &str,
    messages: &[ChatMessage],
    tools: &[Value],
    cancel: &CancellationToken,
) -> Result<ChatResponse, AiError> {
    let base_url = default_base_url(settings)?;
    let system = messages
        .iter()
        .find(|m| m.role == "system")
        .map(|m| json!(m.content));
    let Value::Object(mut body) = object([
        ("model", Some(json!(settings.model))),
        ("max_tokens", Some(json!(4096))),
        ("system", system),
        ("messages", Some(json!(to_claude_messages(messages)))),
    ]) else {
        unreachable!()
    };
    apply_sampling(&mut body, settings.sampling.as_ref());
    if !tools.is_empty() {
        let tools: Vec<Value> = tools
            .iter()
            .map(|t| {
                object([
                    ("name", field(t, "name")),
                    ("description", field(t, "description")),
                    ("input_schema", field(t, "parameters")),
                ])
            })
            .collect();
        body.insert("tools".into(), json!(tools));
    }

    let headers = vec![
        ("x-api-key", api_key.to_string()),
        ("anthropic-version", "2023-06-01".to_string()),
    ];
    let response = post(
        format!("{base_url}/messages"),
        headers,
        Value::Object(body),
        cancel,
    )
    .await?;
    if !response.ok() {
        return Err(rejected("claude", &response));
    }

    let json = response.json()?;
    let blocks: &[Value] = present(json.get("content"))
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let of_type = |kind: &'static str| {
        blocks
            .iter()
            .filter(move |b| b.get("type").and_then(Value::as_str) == Some(kind))
    };
    let content: String = of_type("text")
        .map(|b| present(b.get("text")).map(js::string).unwrap_or_default())
        .collect();
    let tool_calls = of_type("tool_use")
        .map(|b| ToolCallRequest {
            id: present(b.get("id")).cloned().unwrap_or_else(|| json!("")),
            name: present(b.get("name")).cloned().unwrap_or_else(|| json!("")),
            arguments: to_tool_arguments(b.get("input")),
        })
        .collect();
    Ok(ChatResponse {
        content: strip_think_tags(&content),
        tool_calls,
        truncated: json.get("stop_reason").and_then(Value::as_str) == Some("max_tokens"),
    })
}

// A harness has no native tool calling for the app's tools: 501 is one of the
// statuses the chat reads as "use the textual tool protocol" (aiStore.ts), so
// it retries that way, and remembers it, without running the CLI first.
async fn send_harness(
    id: harness::Harness,
    settings: &ResolvedAiConfig,
    messages: &[ChatMessage],
    tools: &[Value],
    cancel: &CancellationToken,
) -> Result<ChatResponse, AiError> {
    if !tools.is_empty() {
        return Err(AiError::Status(
            json!(501),
            msg!("ai.harnessNoNativeTools").into(),
        ));
    }
    match harness::run_harness_chat(id, settings, messages, Some(cancel), CHAT_TIMEOUT).await? {
        harness::HarnessOutcome::Ok(content) => Ok(ChatResponse {
            content: strip_think_tags(&content),
            tool_calls: Vec::new(),
            truncated: false,
        }),
        harness::HarnessOutcome::Failed {
            status_code: Some(status),
            message,
        } => Err(AiError::Status(status, message)),
        harness::HarnessOutcome::Failed {
            status_code: None,
            message,
        } => Err(AiError::Other(message)),
    }
}

/// `messages` may still be on their way (the redaction runs off the async
/// threads): the request is registered first, so a stop in that window keeps
/// it from going out.
pub async fn send_chat_request(
    settings: &ResolvedAiConfig,
    api_key: &str,
    messages: impl Future<Output = Vec<ChatMessage>>,
    tools: &[Value],
    request_id: Option<&str>,
) -> Result<ChatResponse, AiError> {
    let cancel = CancellationToken::new();
    let _registration = Registration::new(request_id, &cancel);

    let chat = tokio::select! {
        chat = messages => chat,
        _ = cancel.cancelled() => return Err(AiError::Aborted),
    };
    if cancel.is_cancelled() {
        return Err(AiError::Aborted);
    }

    if is_harness_provider(&settings.provider) {
        let id = harness::Harness::from_id(&settings.provider).expect("a harness id");
        return send_harness(id, settings, &chat, tools, &cancel).await;
    }

    let key = format!(
        "{}|{}|{}",
        settings.provider, settings.api_base_url, settings.model
    );
    let without_sampling = |config: &ResolvedAiConfig| ResolvedAiConfig {
        sampling: None,
        ..config.clone()
    };
    let unsupported = SAMPLING_UNSUPPORTED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .contains(&key);
    let config = if unsupported {
        without_sampling(settings)
    } else {
        settings.clone()
    };
    let send = |config: ResolvedAiConfig| {
        let (chat, cancel) = (&chat, &cancel);
        async move {
            if config.provider == "claude" {
                send_claude(&config, api_key, chat, tools, cancel).await
            } else {
                send_openai_compatible(&config, api_key, chat, tools, cancel).await
            }
        }
    };

    match send(config.clone()).await {
        Err(AiError::Status(status, _))
            if config.sampling.is_some()
                && status
                    .as_u64()
                    .is_some_and(|s| UNSUPPORTED_SAMPLING_STATUS_CODES.contains(&s)) =>
        {
            // Retry once without sampling. If this also fails, the 400 had another
            // cause (tools, reasoning effort) and that error surfaces to the caller.
            let response = send(without_sampling(&config)).await?;
            SAMPLING_UNSUPPORTED
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(key);
            Ok(response)
        }
        other => other,
    }
}

/// Never fails: the UI decides whether to retry with the textual tool protocol
/// from the status code, which a failed call would not carry.
pub async fn send_tool_aware_chat_request(
    settings: &ResolvedAiConfig,
    api_key: &str,
    messages: impl Future<Output = Vec<ChatMessage>>,
    tools: &[Value],
    request_id: Option<&str>,
) -> ChatRequestOutcome {
    match send_chat_request(settings, api_key, messages, tools, request_id).await {
        Ok(response) => ChatRequestOutcome {
            ok: true,
            response: Some(response),
            ..Default::default()
        },
        Err(AiError::Aborted) => ChatRequestOutcome {
            ok: false,
            error_message: Some(AppError::from(msg!("network.cancelled")).to_value()),
            ..Default::default()
        },
        Err(AiError::Status(status, err)) => ChatRequestOutcome {
            ok: false,
            status_code: Some(status),
            error_message: Some(err.to_value()),
            ..Default::default()
        },
        Err(AiError::Other(err)) => ChatRequestOutcome {
            ok: false,
            error_message: Some(err.to_value()),
            ..Default::default()
        },
    }
}

pub async fn list_models(settings: &ResolvedAiConfig, api_key: &str) -> AppResult<Vec<Value>> {
    if settings.provider == "claude" {
        return Ok(CLAUDE_MODELS.iter().map(|m| json!(m)).collect());
    }
    if let Some(id) = harness::Harness::from_id(&settings.provider) {
        return Ok(harness::list_harness_models(id)
            .await?
            .into_iter()
            .map(Value::from)
            .collect());
    }

    let base_url = default_base_url(settings)?;
    let mut request = Request::get(format!("{base_url}/models"));
    if !api_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {api_key}"));
    }
    let response = http::fetch(request, http::Options::default()).await?;
    if !response.ok() {
        return Err(msg!("ai.listModelsFailed", response.status.as_u16()).into());
    }
    let json = response.json()?;
    let list = present(json.get("data")).or_else(|| present(json.get("models")));
    let mut ids: Vec<Value> = list
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|m| m.get("id").cloned().unwrap_or_default())
        .collect();
    // Array.prototype.sort: by UTF-16 code units of each id as a string, a missing one last.
    ids.sort_by(|a, b| match (a.is_null(), b.is_null()) {
        (false, false) => js::string(a)
            .encode_utf16()
            .cmp(js::string(b).encode_utf16()),
        (a_null, b_null) => a_null.cmp(&b_null),
    });
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::tests::{serve, Seen};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn config(provider: &str, model: &str, api_base_url: &str) -> ResolvedAiConfig {
        ResolvedAiConfig {
            provider: provider.into(),
            model: model.into(),
            api_base_url: api_base_url.into(),
            sampling: None,
            reasoning_effort: json!("off"),
        }
    }

    fn user(content: &str) -> Vec<ChatMessage> {
        vec![ChatMessage {
            role: "user".into(),
            content: content.into(),
            ..Default::default()
        }]
    }

    fn tool() -> Value {
        json!({ "name": "list_branches", "description": "List branches", "parameters": { "type": "object", "properties": {}, "required": [] } })
    }

    #[tokio::test]
    async fn a_harness_answers_native_tools_with_501_without_running_the_cli() {
        let outcome = send_tool_aware_chat_request(
            &config("claude-code", "", ""),
            "",
            async { user("hi") },
            &[tool()],
            None,
        )
        .await;
        assert!(!outcome.ok);
        assert_eq!(outcome.status_code, Some(json!(501)));
    }

    #[tokio::test]
    async fn a_harness_refuses_a_model_name_that_would_read_as_a_flag() {
        let outcome = send_tool_aware_chat_request(
            &config("claude-code", "--dangerously-skip-permissions", ""),
            "",
            async { user("hi") },
            &[],
            None,
        )
        .await;
        assert!(!outcome.ok);
        assert_eq!(outcome.status_code, Some(json!(400)));
    }

    #[tokio::test]
    async fn a_request_stopped_while_its_messages_are_prepared_does_not_go_out() {
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let base = serve(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            (200, vec![], br#"{"content":[]}"#.to_vec())
        });
        let (ready, redacting) = tokio::sync::oneshot::channel::<Vec<ChatMessage>>();
        let settings = config("claude", "m", &base);
        let sending = send_tool_aware_chat_request(
            &settings,
            "key",
            async { redacting.await.unwrap() },
            &[],
            Some("req-stop"),
        );
        let stop = async {
            tokio::task::yield_now().await;
            abort_chat_request("req-stop");
            ready.send(user("hi")).unwrap();
        };
        let (outcome, ()) = tokio::join!(sending, stop);
        assert!(!outcome.ok);
        assert_eq!(
            outcome.error_message,
            Some(AppError::from(msg!("network.cancelled")).to_value())
        );
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_stop_that_overtakes_its_request_still_stops_it() {
        abort_chat_request("req-early");
        let outcome = send_tool_aware_chat_request(
            &config("claude", "m", "http://127.0.0.1:9"),
            "key",
            async { user("hi") },
            &[],
            Some("req-early"),
        )
        .await;
        assert_eq!(
            outcome.error_message,
            Some(AppError::from(msg!("network.cancelled")).to_value())
        );
        assert!(registry().early.iter().all(|id| id != "req-early"));
    }

    #[tokio::test]
    async fn refuses_a_scheme_other_than_http_or_https_before_any_request_goes_out() {
        for url in ["file:///etc/passwd", "localhost:11434/v1", "not a url"] {
            let outcome = send_tool_aware_chat_request(
                &config("local", "m", url),
                "",
                async { user("hi") },
                &[],
                None,
            )
            .await;
            assert!(!outcome.ok);
            assert_eq!(
                outcome.error_message,
                Some(AppError::from(msg!("ai.invalidBaseUrl", url)).to_value())
            );
        }
    }

    #[test]
    fn strips_a_pasted_endpoint_from_the_base_url() {
        assert_eq!(
            normalize_base_url(" http://h:1/v1/Chat/Completions/ ").unwrap(),
            "http://h:1/v1"
        );
        assert_eq!(normalize_base_url("https://h/v1").unwrap(), "https://h/v1");
        assert_eq!(
            default_base_url(&config("local", "", " ")),
            Err(msg!("ai.localBaseUrlRequired").into())
        );
    }

    fn reply(body: Value) -> (u16, Vec<(String, String)>, Vec<u8>) {
        (
            200,
            vec![("Content-Type".into(), "application/json".into())],
            body.to_string().into_bytes(),
        )
    }

    #[tokio::test]
    async fn sends_an_openai_compatible_request_and_reads_its_tool_calls() {
        let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
        let log = seen.clone();
        let base = serve(move |request| {
            log.lock().unwrap().push(request.clone());
            reply(json!({ "choices": [{ "message": {
                "content": "<think>hmm</think> Answer ",
                "tool_calls": [
                    { "id": "c1", "function": { "name": "create_branch", "arguments": "{\"branch_name\":\"x\",\"checkout\":false,}" } },
                    { "id": "c2", "function": { "name": "list_branches", "arguments": { "all": true } } },
                    { "id": "c3", "function": { "name": "read_file", "arguments": "oops" } }
                ]
            } }] }))
        });
        let mut settings = config("openai", "gpt", &format!("{base}/v1/chat/completions"));
        settings.sampling = Some(
            json!({ "temperature": 0.6, "topP": 0.95, "topK": 20, "minP": 0, "presencePenalty": 0, "repetitionPenalty": 1 }),
        );
        settings.reasoning_effort = json!("low");
        let messages = vec![
            ChatMessage {
                role: "system".into(),
                content: "S".into(),
                ..Default::default()
            },
            ChatMessage {
                role: "assistant".into(),
                content: String::new(),
                tool_calls: Some(vec![ToolCallRequest {
                    id: json!("t1"),
                    name: json!("list_branches"),
                    arguments: json!({ "a": "1" }),
                }]),
                ..Default::default()
            },
            ChatMessage {
                role: "tool".into(),
                content: "main".into(),
                tool_call_id: Some("t1".into()),
                ..Default::default()
            },
        ];
        let response = send_chat_request(&settings, "sk", async { messages }, &[tool()], None)
            .await
            .unwrap();

        assert_eq!(response.content, "Answer");
        assert_eq!(
            serde_json::to_value(&response.tool_calls).unwrap(),
            json!([
                { "id": "c1", "name": "create_branch", "arguments": { "branch_name": "x", "checkout": "false" } },
                { "id": "c2", "name": "list_branches", "arguments": { "all": "true" } },
                { "id": "c3", "name": "read_file", "arguments": {} }
            ])
        );
        let request = seen.lock().unwrap()[0].clone();
        assert_eq!(
            (
                request.method.as_str(),
                request.path.as_str(),
                request.auth.as_deref()
            ),
            ("POST", "/v1/chat/completions", Some("Bearer sk"))
        );
        assert_eq!(
            request.body,
            json!({
                "model": "gpt",
                "messages": [
                    { "role": "system", "content": "S" },
                    { "role": "assistant", "content": null, "tool_calls": [{ "id": "t1", "type": "function", "function": { "name": "list_branches", "arguments": "{\"a\":\"1\"}" } }] },
                    { "role": "tool", "tool_call_id": "t1", "content": "main" }
                ],
                "temperature": 0.6, "top_p": 0.95, "top_k": 20, "min_p": 0, "presence_penalty": 0, "repetition_penalty": 1,
                "tools": [{ "type": "function", "function": { "name": "list_branches", "description": "List branches", "parameters": { "type": "object", "properties": {}, "required": [] } } }],
                "reasoning_effort": "low"
            })
            .to_string()
        );
    }

    #[tokio::test]
    async fn sends_a_claude_request_and_merges_tool_results_into_one_user_turn() {
        let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
        let log = seen.clone();
        let base = serve(move |request| {
            log.lock().unwrap().push(request.clone());
            reply(json!({ "content": [
                { "type": "text", "text": "Hel" }, { "type": "text", "text": "lo" },
                { "type": "tool_use", "id": "u1", "name": "read_file", "input": { "path": "a.ts" } }
            ] }))
        });
        let messages = vec![
            ChatMessage {
                role: "system".into(),
                content: "S".into(),
                ..Default::default()
            },
            ChatMessage {
                role: "user".into(),
                content: "Q".into(),
                ..Default::default()
            },
            ChatMessage {
                role: "assistant".into(),
                content: "Looking".into(),
                tool_calls: Some(vec![
                    ToolCallRequest {
                        id: json!("t1"),
                        name: json!("a"),
                        arguments: json!({}),
                    },
                    ToolCallRequest {
                        id: json!("t2"),
                        name: json!("b"),
                        arguments: Value::Null,
                    },
                ]),
                ..Default::default()
            },
            ChatMessage {
                role: "tool".into(),
                content: "r1".into(),
                tool_call_id: Some("t1".into()),
                ..Default::default()
            },
            ChatMessage {
                role: "tool".into(),
                content: "r2".into(),
                tool_call_id: Some("t2".into()),
                ..Default::default()
            },
        ];
        let response = send_chat_request(
            &config("claude", "c", &base),
            "key",
            async { messages },
            &[],
            None,
        )
        .await
        .unwrap();

        assert_eq!(response.content, "Hello");
        assert_eq!(
            serde_json::to_value(&response.tool_calls).unwrap(),
            json!([{ "id": "u1", "name": "read_file", "arguments": { "path": "a.ts" } }])
        );
        let request = seen.lock().unwrap()[0].clone();
        assert_eq!(request.path, "/messages");
        assert_eq!(
            request.body,
            json!({
                "model": "c", "max_tokens": 4096, "system": "S",
                "messages": [
                    { "role": "user", "content": "Q" },
                    { "role": "assistant", "content": [
                        { "type": "text", "text": "Looking" },
                        { "type": "tool_use", "id": "t1", "name": "a", "input": {} },
                        { "type": "tool_use", "id": "t2", "name": "b", "input": {} }
                    ] },
                    { "role": "user", "content": [
                        { "type": "tool_result", "tool_use_id": "t1", "content": "r1" },
                        { "type": "tool_result", "tool_use_id": "t2", "content": "r2" }
                    ] }
                ]
            })
            .to_string()
        );
    }

    #[tokio::test]
    async fn retries_once_without_sampling_and_remembers_the_model() {
        let bodies = Arc::new(Mutex::new(Vec::<Value>::new()));
        let log = bodies.clone();
        let base = serve(move |request| {
            let body: Value = serde_json::from_str(&request.body).unwrap();
            let sampled = body.get("temperature").is_some();
            log.lock().unwrap().push(body);
            if sampled {
                (400, vec![], b"top_k not supported".to_vec())
            } else {
                reply(json!({ "choices": [{ "message": { "content": "ok" } }] }))
            }
        });
        let mut settings = config("ollama", "retry-model", &base);
        settings.sampling = Some(json!({ "temperature": 1 }));
        for _ in 0..2 {
            let response = send_chat_request(&settings, "", async { user("hi") }, &[], None)
                .await
                .unwrap();
            assert_eq!(response.content, "ok");
        }
        let sampled: Vec<bool> = bodies
            .lock()
            .unwrap()
            .iter()
            .map(|b| b.get("temperature").is_some())
            .collect();
        assert_eq!(sampled, [true, false, false]);
    }

    #[tokio::test]
    async fn reports_the_status_and_the_start_of_the_body() {
        let base = serve(|_| (404, vec![], "x".repeat(400).into_bytes()));
        let outcome = send_tool_aware_chat_request(
            &config("lmstudio", "m", &base),
            "",
            async { user("hi") },
            &[],
            None,
        )
        .await;
        assert_eq!(outcome.status_code, Some(json!(404)));
        assert_eq!(
            outcome.error_message,
            Some(json!(format!(
                "lmstudio respondeu 404: {}",
                "x".repeat(300)
            )))
        );
    }

    #[tokio::test]
    async fn an_error_inside_a_200_is_not_an_empty_answer() {
        let ask = |body: &'static str| async move {
            let base = serve(move |_| (200, vec![], body.as_bytes().to_vec()));
            send_tool_aware_chat_request(&config("openrouter", "m", &base), "k", async { user("hi") }, &[], None).await
        };
        let failed = ask(r#"{"error":{"code":429,"message":"Rate limited upstream"}}"#).await;
        assert_eq!(failed.status_code, Some(json!(429)));
        assert!(failed.error_message.unwrap().to_string().contains("Rate limited upstream"));
        // An answer with nothing in it is still an answer.
        assert_eq!(ask(r#"{"choices":[{"message":{"content":""}}],"error":null}"#).await.error_message, None);
    }

    #[tokio::test]
    async fn lists_and_sorts_the_server_models() {
        let base = serve(|seen| {
            assert_eq!(
                (seen.path.as_str(), seen.auth.as_deref()),
                ("/v1/models", Some("Bearer k"))
            );
            reply(json!({ "data": [{ "id": "b" }, { "id": "a" }, { "id": "C" }] }))
        });
        let models = list_models(&config("openai", "", &format!("{base}/v1")), "k")
            .await
            .unwrap();
        assert_eq!(models, [json!("C"), json!("a"), json!("b")]);

        let failing = serve(|_| (401, vec![], vec![]));
        assert_eq!(
            list_models(&config("openai", "", &failing), "").await,
            Err(msg!("ai.listModelsFailed", 401).into())
        );
        assert_eq!(
            list_models(&config("claude", "", ""), "")
                .await
                .unwrap()
                .len(),
            CLAUDE_MODELS.len()
        );
    }
}
