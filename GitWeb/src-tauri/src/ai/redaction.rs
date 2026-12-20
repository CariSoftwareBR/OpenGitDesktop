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
        .map(|m| {
            if m.content.is_empty() {
                m
            } else {
                ChatMessage {
                    content: redact_sensitive_text(&m.content, placeholder).0,
                    ..m
                }
            }
        })
        .collect()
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
        let messages = vec![message("system", ""), message("user", secret)];

        set(&dir, json!({ "sensitiveCheck": true }));
        let redacted = redact_for_ai(&dir.0, messages.clone(), "[omitted]");
        assert_eq!(redacted[0].content, "");
        assert!(!redacted[1].content.contains("ghp_"));
        assert!(redacted[1]
            .content
            .contains("[omitted]"));

        set(&dir, json!({ "sensitiveCheck": false }));
        assert_eq!(redact_for_ai(&dir.0, messages, "[omitted]")[1].content, secret);
    }
}
