//! The AI providers: HTTP APIs (OpenAI-compatible servers, Claude) and the
//! agent CLIs the user has installed (see harness.rs). Every request leaves
//! from here, after the redaction of secrets (redaction.rs).
//!
//! Requests and replies are the JSON the UI already speaks (src/shared/ai.ts,
//! src/shared/aiChat.ts), so the provider-facing values pass through as they
//! came; the helpers at the bottom give the few JavaScript conversions the
//! TypeScript backend relied on (String(), trim(), truthiness) the same results.

pub mod harness;
pub mod proxy;
pub mod redaction;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::ipc::{blocking, json, Args};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub role: String,
    #[serde(default)]
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    /// Present on assistant turns that requested native tool calls (for multi-turn replay).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCallRequest>>,
}

/// What a provider sent is kept as it came (an id may be missing), as the
/// TypeScript objects were.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct ToolCallRequest {
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub id: Value,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub name: Value,
    #[serde(default)]
    pub arguments: Value,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResponse {
    pub content: String,
    pub tool_calls: Vec<ToolCallRequest>,
}

/// The tool-aware channel's never-rejecting reply: the UI needs the status
/// code to decide whether to retry with the textual tool protocol.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRequestOutcome {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<ChatResponse>,
    /// A string, or a catalog message the UI renders.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<Value>,
}

/// src/shared/ai.ts ResolvedAiConfig. `sampling` and `reasoningEffort` go to
/// the provider as the UI sent them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedAiConfig {
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub api_base_url: String,
    /// None when the mode is "sem padrão": no sampling field goes out.
    #[serde(default)]
    pub sampling: Option<Value>,
    #[serde(default)]
    pub reasoning_effort: Value,
}

impl ResolvedAiConfig {
    /// Whether a reasoning effort goes out ('off' means the field is omitted).
    fn effort(&self) -> Option<&Value> {
        Some(&self.reasoning_effort)
            .filter(|effort| !effort.is_null() && effort.as_str() != Some("off"))
    }
}

/// Why a request failed. `Status` carries the provider's status code so the
/// caller can tell "this feature is not supported" (worth a fallback) apart
/// from any other failure; `Aborted` is the user's stop.
#[derive(Clone, Debug, PartialEq)]
pub enum AiError {
    Status(Value, AppError),
    Aborted,
    Other(AppError),
}

impl From<AppError> for AiError {
    fn from(err: AppError) -> Self {
        AiError::Other(err)
    }
}

impl From<crate::error::Msg> for AiError {
    fn from(msg: crate::error::Msg) -> Self {
        AiError::Other(msg.into())
    }
}

impl AiError {
    pub fn into_app_error(self) -> AppError {
        match self {
            AiError::Status(_, err) | AiError::Other(err) => err,
            AiError::Aborted => crate::msg!("network.cancelled").into(),
        }
    }
}

/// An error as the UI shows it in a reply field: the text, or the message to render.
pub fn error_value(err: AppError) -> Value {
    match err {
        AppError::Msg(msg) => serde_json::to_value(msg).unwrap_or(Value::Null),
        AppError::Raw(text) => Value::String(text),
    }
}

// ---------------------------------------------------------------------------
// From src/shared/aiChat.ts (the UI uses these too).
// ---------------------------------------------------------------------------

/// Tool arguments as the strings the tools compare against (`a.draft ===
/// 'true'`): lists become one item per line, nested objects JSON, null means
/// "not given". Anything but a plain object is no arguments.
pub fn to_tool_arguments(raw: Option<&Value>) -> Value {
    let Some(Value::Object(raw)) = raw else {
        return Value::Object(Map::new());
    };
    let mut args = Map::new();
    for (raw_key, value) in raw {
        let text = match value {
            Value::Null => continue,
            Value::Array(items) => items
                .iter()
                .map(|v| {
                    if v.is_object() || v.is_array() {
                        js_stringify(v)
                    } else {
                        js_string(v)
                    }
                })
                .collect::<Vec<_>>()
                .join("\n"),
            Value::Object(_) => js_stringify(value),
            other => js_string(other),
        };
        // A line break a model put inside the key (see sanitize_tool_json).
        args.insert(js_trim(raw_key).to_string(), Value::String(text));
    }
    Value::Object(args)
}

/// Repairs the JSON quirks models emit instead of losing the whole call to a
/// parse error: raw line breaks and tabs inside a string (illegal in JSON, and
/// sometimes mid-key) become their escapes, so a multi-line body keeps its
/// lines; a trailing comma before } or ] goes.
pub fn sanitize_tool_json(raw: &str) -> String {
    let mut result = String::with_capacity(raw.len());
    let (mut in_string, mut escaped) = (false, false);
    for c in raw.chars() {
        if escaped {
            result.push(c);
            escaped = false;
            continue;
        }
        if in_string && c == '\\' {
            result.push(c);
            escaped = true;
            continue;
        }
        if c == '"' {
            in_string = !in_string;
            result.push(c);
            continue;
        }
        if in_string && matches!(c, '\n' | '\r' | '\t') {
            result.push_str(match c {
                '\n' => "\\n",
                '\r' => "\\r",
                _ => "\\t",
            });
            continue;
        }
        if !in_string && (c == '}' || c == ']') {
            let kept = result.trim_end_matches(is_js_whitespace).len();
            if result[..kept].ends_with(',') {
                result.truncate(kept - 1);
            }
        }
        result.push(c);
    }
    js_trim(&result).to_string()
}

// ---------------------------------------------------------------------------
// JavaScript semantics the TypeScript backend relied on.
// ---------------------------------------------------------------------------

/// JavaScript's whitespace (trim, \s): Unicode spaces and the BOM, not U+0085.
fn is_js_whitespace(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// String.prototype.trim.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

/// A number as JavaScript prints it (5.0 is "5").
fn js_number(n: &serde_json::Number) -> String {
    match n.as_f64() {
        Some(f) if n.is_f64() && f.fract() == 0.0 && f.abs() < 1e21 => format!("{f:.0}"),
        _ => n.to_string(),
    }
}

/// String(value).
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => js_number(n),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JSON.stringify(value), numbers printed as JavaScript does.
pub fn js_stringify(value: &Value) -> String {
    match value {
        Value::Number(n) => js_number(n),
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(js_stringify).collect::<Vec<_>>().join(",")
        ),
        Value::Object(map) => {
            let fields: Vec<String> = map
                .iter()
                .map(|(k, v)| format!("{}:{}", Value::String(k.clone()), js_stringify(v)))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

/// `if (value)`.
pub fn js_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `value ?? fallback` for a field read off parsed JSON.
fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|v| !v.is_null())
}

/// `text.slice(0, max)`, counted in UTF-16 units as JavaScript does.
pub fn utf16_head(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &text[..at];
        }
    }
    text
}

/// `text.slice(-max)`, counted in UTF-16 units.
pub fn utf16_tail(text: &str, max: usize) -> &str {
    let mut units = 0;
    for (at, c) in text.char_indices().rev() {
        units += c.len_utf16();
        if units > max {
            return &text[at + c.len_utf8()..];
        }
    }
    text
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let reply = match channel {
        "ai:sendChatRequest" => {
            let options: Option<Value> = args.get(5)?;
            // keepContent: flows whose answer is written back into the file
            // (conflict resolution, proposed fix): a masked line would end up in it.
            let keep_content = js_truthy(options.as_ref().and_then(|o| o.get("keepContent")));
            let messages = prepared_messages(ctx, args.get(2)?, keep_content, placeholder(args, 6)?);
            let request_id: Option<String> = args.get(4)?;
            let tools: Option<Vec<Value>> = args.get(3)?;
            let sent = proxy::send_chat_request(
                &args.get(0)?,
                &api_key(args)?,
                messages,
                &tools.unwrap_or_default(),
                request_id.as_deref(),
            )
            .await;
            json(sent.map_err(AiError::into_app_error)?)
        }
        "ai:listModels" => json(proxy::list_models(&args.get(0)?, &api_key(args)?).await?),
        "ai:abortChatRequest" => {
            if let Some(request_id) = args.get::<Option<String>>(0)? {
                proxy::abort_chat_request(&request_id);
            }
            json(())
        }
        "ai:detectHarnesses" => json(harness::detect_harnesses().await),
        "ai:sendToolAwareChatRequest" => {
            let messages = prepared_messages(ctx, args.get(2)?, false, placeholder(args, 5)?);
            let request_id: Option<String> = args.get(4)?;
            let tools: Option<Vec<Value>> = args.get(3)?;
            json(
                proxy::send_tool_aware_chat_request(
                    &args.get(0)?,
                    &api_key(args)?,
                    messages,
                    &tools.unwrap_or_default(),
                    request_id.as_deref(),
                )
                .await,
            )
        }
        _ => return Ok(None),
    };
    reply.map(Some)
}

/// What a masked secret is replaced by, in the user's language. The text
/// goes to the provider, not to the UI, so the TypeScript side renders it
/// (ai.sensitiveOmitted) and passes it as the call's last argument.
fn placeholder(args: &Args<'_>, index: usize) -> AppResult<String> {
    args.get::<Option<String>>(index)?.ok_or_else(|| AppError::raw("the AI request needs the redaction placeholder as its last argument"))
}

fn api_key(args: &Args<'_>) -> AppResult<String> {
    Ok(args.get::<Option<String>>(1)?.unwrap_or_default())
}

/// The messages, redacted off the async threads. Handed over unresolved, so the
/// request is registered (and can be stopped) while the redaction runs.
async fn prepared_messages(
    ctx: &Ctx,
    messages: Vec<ChatMessage>,
    keep_content: bool,
    placeholder: String,
) -> Vec<ChatMessage> {
    if keep_content {
        return messages;
    }
    let dir = ctx.user_data.clone();
    blocking(move || redaction::redact_for_ai(&dir, messages, &placeholder)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tool_arguments_become_the_strings_tools_compare_against() {
        let args = to_tool_arguments(Some(
            &json!({ "draft": true, "checkout": false, "pull_request_number": 12 }),
        ));
        assert_eq!(
            args,
            json!({ "draft": "true", "checkout": "false", "pull_request_number": "12" })
        );
    }

    #[test]
    fn tool_arguments_put_list_items_one_per_line_and_drop_null() {
        assert_eq!(
            to_tool_arguments(Some(&json!({ "paths": ["a.ts", "b.ts"], "base": null }))),
            json!({ "paths": "a.ts\nb.ts" })
        );
    }

    #[test]
    fn tool_arguments_keep_strings_and_serialize_nested_objects() {
        assert_eq!(
            to_tool_arguments(Some(&json!({ "title": "x", "meta": { "a": 1 } }))),
            json!({ "title": "x", "meta": "{\"a\":1}" })
        );
    }

    #[test]
    fn anything_but_a_plain_object_is_no_arguments() {
        for raw in [json!(null), json!("x"), json!(["a"])] {
            assert_eq!(to_tool_arguments(Some(&raw)), json!({}));
        }
        assert_eq!(to_tool_arguments(None), json!({}));
    }

    fn parsed(raw: &str) -> Value {
        serde_json::from_str(&sanitize_tool_json(raw)).unwrap()
    }

    #[test]
    fn sanitize_repairs_trailing_commas_and_keeps_raw_line_breaks_inside_strings() {
        assert_eq!(
            parsed(r#"{"tool":"list_branches","args":{},}"#)["tool"],
            json!("list_branches")
        );
        let call = parsed(
            "{\"tool\":\"create_pull_request\",\"args\":{\"body\":\"line1\nline2\tend\",},}",
        );
        assert_eq!(
            to_tool_arguments(call.get("args")),
            json!({ "body": "line1\nline2\tend" })
        );
        // A line break the model put inside a key still names it.
        let call = parsed("{\"\ntool\":\"list_branches\",\"args\":{\"\npath\":\"a.ts\"}}");
        assert_eq!(
            to_tool_arguments(call.get("args")),
            json!({ "path": "a.ts" })
        );
    }

    #[test]
    fn javascript_conversions() {
        assert_eq!(js_string(&json!(5.0)), "5");
        assert_eq!(js_string(&json!(1.5)), "1.5");
        assert_eq!(
            js_stringify(&json!({ "a": [1.0, "x", null, true] })),
            r#"{"a":[1,"x",null,true]}"#
        );
        assert_eq!(js_trim("\u{feff} x \n"), "x");
        assert_eq!(utf16_head("ab😀c", 3), "ab");
        assert_eq!(utf16_tail("ab😀c", 3), "😀c");
        assert_eq!(utf16_tail("abc", 300), "abc");
    }
}
