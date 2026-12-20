//! Every request to an AI provider passes here first. With the sensitive-file
//! check on, secrets in diffs, file excerpts and tool results are masked
//! before they leave the machine: the provider never receives a .env's values
//! or a token, in warn mode included.

use std::path::Path;

use serde_json::Value;

use super::ChatMessage;
use crate::sensitive::redact_sensitive_text;
use crate::settings::get_settings;

pub fn redact_for_ai(dir: &Path, messages: Vec<ChatMessage>) -> Vec<ChatMessage> {
    let settings = get_settings(dir);
    if settings.get("sensitiveCheck") != Some(&Value::Bool(true)) {
        return messages;
    }
    let placeholder = omitted_placeholder(&main_locale(settings.get("language")));
    messages
        .into_iter()
        .map(|m| {
            if m.content.is_empty() {
                m
            } else {
                ChatMessage {
                    content: redact_sensitive_text(&m.content, &placeholder).0,
                    ..m
                }
            }
        })
        .collect()
}

/// The language the backend's messages are in: the one picked in Settings,
/// or the first supported one in the OS list (src/shared/i18n/locales.ts).
fn main_locale(preference: Option<&Value>) -> String {
    match preference.and_then(Value::as_str) {
        Some(locale @ ("pt-BR" | "en" | "es")) => locale.to_string(),
        _ => resolve_locale(sys_locale::get_locales()).to_string(),
    }
}

/// Any Portuguese variant is pt-BR, any Spanish one es; neither falls back to English.
fn resolve_locale(tags: impl IntoIterator<Item = String>) -> &'static str {
    for tag in tags {
        match tag.to_lowercase().split(['-', '_']).next() {
            Some("pt") => return "pt-BR",
            Some("es") => return "es",
            Some("en") => return "en",
            _ => {}
        }
    }
    "en"
}

/// The placeholder goes into the text sent to the provider, so it cannot be a
/// message the UI renders: it is read from the catalog itself
/// (`ai.sensitiveOmitted` in each language's section), keeping the wording in
/// one place.
fn omitted_placeholder(locale: &str) -> String {
    const CATALOG: &str = include_str!("../../../src/shared/i18n/messages/main.ts");
    const KEY: &str = "sensitiveOmitted: '";
    let section = match locale {
        "pt-BR" => "\nconst ptBR",
        "es" => "\nconst es:",
        _ => "\nconst en:",
    };
    CATALOG
        .find(section)
        .and_then(|start| CATALOG[start..].find(KEY).map(|at| start + at + KEY.len()))
        .and_then(|at| CATALOG[at..].split('\'').next())
        .expect("ai.sensitiveOmitted in the catalog")
        .to_string()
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
    fn reads_the_placeholder_of_each_language_from_the_catalog() {
        assert_eq!(
            omitted_placeholder("pt-BR"),
            "[conteúdo sensível omitido pelo OpenGitDesktop]"
        );
        assert_eq!(
            omitted_placeholder("en"),
            "[sensitive content omitted by OpenGitDesktop]"
        );
        assert_eq!(
            omitted_placeholder("es"),
            "[contenido sensible omitido por OpenGitDesktop]"
        );
    }

    #[test]
    fn picks_the_first_supported_os_language() {
        assert_eq!(
            resolve_locale(["de-DE".to_string(), "pt-PT".to_string(), "en".to_string()]),
            "pt-BR"
        );
        assert_eq!(resolve_locale(["es_MX".to_string()]), "es");
        assert_eq!(resolve_locale(["fr".to_string()]), "en");
        assert_eq!(main_locale(Some(&json!("es"))), "es");
    }

    #[test]
    fn masks_secrets_only_while_the_check_is_on() {
        let dir = TempDir::new("redact");
        let secret = "+API_KEY=ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        let messages = vec![message("system", ""), message("user", secret)];

        set(&dir, json!({ "sensitiveCheck": true, "language": "en" }));
        let redacted = redact_for_ai(&dir.0, messages.clone());
        assert_eq!(redacted[0].content, "");
        assert!(!redacted[1].content.contains("ghp_"));
        assert!(redacted[1]
            .content
            .contains("[sensitive content omitted by OpenGitDesktop]"));

        set(&dir, json!({ "sensitiveCheck": false }));
        assert_eq!(redact_for_ai(&dir.0, messages)[1].content, secret);
    }
}
