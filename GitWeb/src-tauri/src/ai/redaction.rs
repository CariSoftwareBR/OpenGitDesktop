//! Every request to an AI provider passes here first. With the sensitive-file
//! check on, secrets in diffs, file excerpts and tool results are masked
//! before they leave the machine: the provider never receives a .env's values
//! or a token, in warn mode included.

use std::path::Path;

use serde_json::Value;

use super::ChatMessage;
use crate::sensitive::redact_sensitive_text;
use crate::settings::get_settings;

/// `placeholder` is ai.sensitiveOmitted in the user's language.
pub fn redact_for_ai(dir: &Path, messages: Vec<ChatMessage>, placeholder: &str) -> Vec<ChatMessage> {
    if get_settings(dir).get("sensitiveCheck") != Some(&Value::Bool(true)) {
        return messages;
    }
    messages
        .into_iter()
        .map(|mut m| {
            if !m.content.is_empty() {
                m.content = redact_sensitive_text(&m.content, placeholder).0;
            }
            // Written by the model, but replayed to whichever provider is active now.
            for call in m.tool_calls.iter_mut().flatten() {
                redact_strings(&mut call.arguments, placeholder);
            }
            m
        })
        .collect()
}

fn redact_strings(value: &mut Value, placeholder: &str) {
    match value {
        Value::String(text) => *text = redact_sensitive_text(text, placeholder).0,
        Value::Object(fields) => fields.values_mut().for_each(|field| redact_strings(field, placeholder)),
        Value::Array(items) => items.iter_mut().for_each(|item| redact_strings(item, placeholder)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use serde_json::{json, Map};

    fn message(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
            ..Default::default()
        }
    }

    fn set(dir: &TempDir, values: Value) {
        let Value::Object(values) = values else {
            unreachable!()
        };
        crate::settings::set_app_settings(&dir.0, Map::from_iter(values)).unwrap();
    }

    #[test]
    fn masks_secrets_only_while_the_check_is_on() {
        let dir = TempDir::new("redact");
        let secret = "+API_KEY=ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let call = crate::ai::ToolCallRequest { arguments: json!({ "path": "a.txt", "content": secret }), ..Default::default() };
        let calling = ChatMessage { tool_calls: Some(vec![call]), ..message("assistant", "") };
        let messages = vec![message("system", ""), message("user", secret), calling];

        set(&dir, json!({ "sensitiveCheck": true }));
        let redacted = redact_for_ai(&dir.0, messages.clone(), "[omitted]");
        assert_eq!(redacted[0].content, "");
        assert!(!redacted[1].content.contains("ghp_"));
        assert!(redacted[1]
            .content
            .contains("[omitted]"));
        let arguments = &redacted[2].tool_calls.as_ref().unwrap()[0].arguments;
        assert_eq!(arguments["path"], "a.txt");
        assert!(!arguments["content"].as_str().unwrap().contains("ghp_"));

        set(&dir, json!({ "sensitiveCheck": false }));
        assert_eq!(redact_for_ai(&dir.0, messages, "[omitted]")[1].content, secret);
    }
}
