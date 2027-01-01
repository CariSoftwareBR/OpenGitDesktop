//! The app's settings (`settings.json`) and the AI's (`ai-settings.json`) in
//! the user-data folder.
//!
//! Both are read field by field over the stored JSON, never through a fixed
//! struct: a file written by an older or newer version keeps the fields this
//! one does not know, and a field this one added comes back with its default.

use std::path::Path;

use serde_json::{json, Map, Value};

use crate::app_data::{load_json, read_json, update_json};
use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::identity::sanitize_profiles;
use crate::ipc::{blocking, json, Args};

const FILE_NAME: &str = "settings.json";
const AI_FILE_NAME: &str = "ai-settings.json";

pub const GITIN_LOOKS: [&str; 3] = ["glass", "pearl", "white"];
pub const MAX_CLONE_BASE_FOLDERS: usize = 10;
pub const MAX_PROTECTED_BRANCHES: usize = 30;

/// Every setting and its value on a fresh install. The UI reads the same
/// object (src/shared/generated/constants.ts).
pub fn default_app_settings() -> Value {
    json!({
        "lastRepositoryPath": null,
        "commitAndPush": false,
        "coAuthorProject": false,
        "sensitiveCheck": true,
        "sensitiveCheckMode": "block",
        "colorScheme": "system",
        "language": "system",
        "cloneBaseFolders": [],
        "lastCloneBaseFolder": null,
        "cloneOrganizeByOwner": false,
        "identityProfiles": [],
        "aiProtectedBranches": [],
        "aiConfirmDanger": false,
        "gitinLook": "pearl",
        "gitinColor": null,
        "gitinBodyColor": null,
        "welcomePending": false
    })
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

pub fn is_language_preference(value: &Value) -> bool {
    matches!(value.as_str(), Some("system" | "pt-BR" | "en" | "es"))
}

/// A colour as `#rrggbb` (lower case), or null when it is not one.
pub fn sanitize_hex_color(value: &Value) -> Value {
    match value.as_str() {
        Some(text) if text.len() == 7 && text.starts_with('#') && text[1..].chars().all(|c| c.is_ascii_hexdigit()) => {
            Value::String(text.to_lowercase())
        }
        _ => Value::Null,
    }
}

/// Trimmed, deduplicated (case-sensitive, as Git is), and without names Git
/// would reject outright. `*` only as a trailing prefix wildcard.
pub fn sanitize_branch_list(value: &Value) -> Vec<String> {
    let mut result: Vec<String> = Vec::new();
    for item in value.as_array().into_iter().flatten() {
        let Some(name) = item.as_str().map(str::trim) else { continue };
        let invalid_char = name.chars().any(|c| c.is_whitespace() || "~^:?[\\".contains(c));
        let inner_star = name.chars().rev().skip(1).any(|c| c == '*');
        if name.is_empty() || name.starts_with('-') || invalid_char || inner_star || result.iter().any(|n| n == name) {
            continue;
        }
        result.push(name.to_string());
    }
    result.truncate(MAX_PROTECTED_BRANCHES);
    result
}

fn sanitize_clone_base_folders(value: &Value) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut result = Vec::new();
    for item in value.as_array().into_iter().flatten() {
        let Some(text) = item.as_str().map(str::trim).filter(|t| !t.is_empty()) else { continue };
        let key = text.trim_end_matches(['/', '\\']).to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        result.push(text.to_string());
    }
    result.truncate(MAX_CLONE_BASE_FOLDERS);
    result
}

/// Merged field by field (not just a fallback for a missing file), so a
/// settings.json from before a field existed still gets that field's default.
pub fn normalize_settings(stored: Value) -> Map<String, Value> {
    let defaults = object(default_app_settings());
    let stored = object(stored);
    let pick_bool = |key: &str| stored.get(key).filter(|v| v.is_boolean()).cloned().unwrap_or_else(|| defaults[key].clone());
    let pick_one_of = |key: &str, allowed: &[&str]| {
        stored
            .get(key)
            .filter(|v| v.as_str().is_some_and(|s| allowed.contains(&s)))
            .cloned()
            .unwrap_or_else(|| defaults[key].clone())
    };

    let mut out = defaults.clone();
    for (key, value) in &stored {
        out.insert(key.clone(), value.clone());
    }
    out.insert("colorScheme".into(), pick_one_of("colorScheme", &["dark", "light", "system"]));
    let language = stored.get("language").filter(|v| is_language_preference(v)).cloned();
    out.insert("language".into(), language.unwrap_or_else(|| defaults["language"].clone()));
    out.insert("coAuthorProject".into(), pick_bool("coAuthorProject"));
    out.insert("sensitiveCheck".into(), pick_bool("sensitiveCheck"));
    out.insert("sensitiveCheckMode".into(), pick_one_of("sensitiveCheckMode", &["warn", "block"]));
    out.insert("cloneBaseFolders".into(), json!(sanitize_clone_base_folders(stored.get("cloneBaseFolders").unwrap_or(&Value::Null))));
    let last_clone = stored.get("lastCloneBaseFolder").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty());
    out.insert("lastCloneBaseFolder".into(), json!(last_clone));
    out.insert("cloneOrganizeByOwner".into(), pick_bool("cloneOrganizeByOwner"));
    out.insert("identityProfiles".into(), json!(sanitize_profiles(stored.get("identityProfiles").unwrap_or(&Value::Null))));
    out.insert("aiProtectedBranches".into(), json!(sanitize_branch_list(stored.get("aiProtectedBranches").unwrap_or(&Value::Null))));
    out.insert("aiConfirmDanger".into(), pick_bool("aiConfirmDanger"));
    out.insert("gitinLook".into(), pick_one_of("gitinLook", &GITIN_LOOKS));
    out.insert("gitinColor".into(), sanitize_hex_color(stored.get("gitinColor").unwrap_or(&Value::Null)));
    out.insert("gitinBodyColor".into(), sanitize_hex_color(stored.get("gitinBodyColor").unwrap_or(&Value::Null)));
    out.insert("welcomePending".into(), json!(stored.get("welcomePending") == Some(&Value::Bool(true))));
    out
}

pub fn get_settings(dir: &Path) -> Map<String, Value> {
    load_settings(dir).unwrap_or_else(|_| normalize_settings(default_app_settings()))
}

/// For a rule that must not be skipped because the file could not be read or
/// is not valid JSON.
pub fn load_settings(dir: &Path) -> AppResult<Map<String, Value>> {
    Ok(normalize_settings(load_json(&dir.join(FILE_NAME))?.unwrap_or_else(default_app_settings)))
}

/// Read, merge and write under one lock, so opening a repository
/// (lastRepositoryPath) and a settings change can never clobber each other.
pub fn set_app_settings(dir: &Path, partial: Map<String, Value>) -> AppResult<Map<String, Value>> {
    Ok(update_json(&dir.join(FILE_NAME), |current| {
        let mut next = normalize_settings(current.unwrap_or_else(default_app_settings));
        for (key, value) in partial {
            next.insert(key, value);
        }
        // Again, for the values just given: the answer is what the next read gives.
        normalize_settings(Value::Object(next))
    })?)
}

pub fn set_last_repository_path(dir: &Path, path: Option<String>) -> AppResult<()> {
    // Nobody asked for this write: a file the user broke by hand waits for
    // them to fix it, instead of giving way to the defaults.
    if load_settings(dir).is_err() {
        return Ok(());
    }
    set_app_settings(dir, Map::from_iter([("lastRepositoryPath".to_string(), json!(path))]))?;
    Ok(())
}

/// Only someone with nothing set up yet gets the welcome screen: no settings,
/// no AI settings and no repositories. Runs before anything writes
/// settings.json, or every install would look like an old one.
pub fn mark_fresh_install(dir: &Path) -> AppResult<()> {
    if dir.join(FILE_NAME).exists() || dir.join(AI_FILE_NAME).exists() {
        return Ok(());
    }
    if !crate::recent_repos::list(dir).repos.is_empty() {
        return Ok(());
    }
    set_app_settings(dir, Map::from_iter([("welcomePending".to_string(), json!(true))]))?;
    Ok(())
}

/// Before the app-wide language existed only the AI had one ('pt-BR' | 'en',
/// in ai-settings.json): whoever had picked English keeps English instead of
/// moving to the OS language. Once settings.json has `language` this does
/// nothing.
pub fn migrate_legacy_ai_language(dir: &Path) -> AppResult<()> {
    let app = load_json(&dir.join(FILE_NAME))?.unwrap_or_else(|| json!({}));
    if app.get("language").is_some_and(is_language_preference) {
        return Ok(());
    }
    let ai = read_json(&dir.join(AI_FILE_NAME)).unwrap_or_else(|| json!({}));
    let language = if ai.get("language").and_then(Value::as_str) == Some("en") { "en" } else { "system" };
    set_app_settings(dir, Map::from_iter([("language".to_string(), json!(language))]))?;
    Ok(())
}

// --- AI settings ---------------------------------------------------------
// Provider and model preferences only: API keys are never written here, they
// live in the OS-protected secret store (see credentials.rs).

pub const HARNESS_IDS: [&str; 7] = ["claude-code", "codex", "opencode", "cursor", "grok", "copilot", "antigravity"];
pub const DEFAULT_MAX_DIFF_CHARS: i64 = 6000;
/// Below this a diff is cut to nothing useful.
pub const MIN_MAX_DIFF_CHARS: i64 = 1000;
pub const DEFAULT_INVESTIGATION_CONCURRENCY: i64 = 1;
pub const DEFAULT_INVESTIGATION_CONTEXT_TOKENS: i64 = 32_768;
const REASONING_EFFORT_LEVELS: [&str; 5] = ["off", "low", "medium", "high", "xhigh"];

pub fn is_harness_provider(provider: &str) -> bool {
    HARNESS_IDS.contains(&provider)
}

pub fn system_sampling() -> Value {
    json!({
        "thinking": { "temperature": 0.6, "topP": 0.95, "topK": 20, "minP": 0, "presencePenalty": 0, "repetitionPenalty": 1 },
        "nonThinking": { "temperature": 1, "topP": 0.95, "topK": 20, "minP": 0, "presencePenalty": 1.5, "repetitionPenalty": 1 }
    })
}

pub fn ai_defaults() -> Value {
    json!({
        "activeProvider": "openai",
        "keyProvider": "openai",
        "samplingMode": "system",
        "userSampling": system_sampling(),
        "maxDiffChars": DEFAULT_MAX_DIFF_CHARS,
        "investigationConcurrency": DEFAULT_INVESTIGATION_CONCURRENCY,
        "investigationContextTokens": DEFAULT_INVESTIGATION_CONTEXT_TOKENS,
        "reasoningEffort": "off",
        "providers": {
            "openai": { "model": "gpt-4o-mini", "apiBaseUrl": "https://api.openai.com/v1" },
            "claude": { "model": "claude-sonnet-5", "apiBaseUrl": "https://api.anthropic.com/v1" },
            "openrouter": { "model": "", "apiBaseUrl": "https://openrouter.ai/api/v1" },
            "ollama": { "model": "llama3", "apiBaseUrl": "http://localhost:11434/v1" },
            // No model: LM Studio serves whichever one the user loads.
            "lmstudio": { "model": "", "apiBaseUrl": "http://localhost:1234/v1" },
            // The most common "local server" case; the user puts their own address.
            "local": { "model": "", "apiBaseUrl": "http://localhost:11434/v1" },
            // No model = the harness's own; no URL, it is a local program.
            "claude-code": { "model": "", "apiBaseUrl": "" },
            "codex": { "model": "", "apiBaseUrl": "" },
            "opencode": { "model": "", "apiBaseUrl": "" },
            "cursor": { "model": "", "apiBaseUrl": "" },
            "grok": { "model": "", "apiBaseUrl": "" },
            "copilot": { "model": "", "apiBaseUrl": "" },
            "antigravity": { "model": "", "apiBaseUrl": "" }
        }
    })
}

fn finite(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|n| n.is_finite())
}

pub fn normalize_max_diff_chars(value: Option<&Value>) -> i64 {
    finite(value).map_or(DEFAULT_MAX_DIFF_CHARS, |n| (n.round() as i64).max(MIN_MAX_DIFF_CHARS))
}

pub fn normalize_reasoning_effort(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        // 'max' was the old top level; OpenAI calls it 'xhigh'.
        Some("max") => "xhigh",
        Some(level) => REASONING_EFFORT_LEVELS.iter().find(|l| **l == level).copied().unwrap_or("off"),
        None => "off",
    }
}

pub fn normalize_sampling_mode(value: Option<&Value>) -> &'static str {
    match value.and_then(Value::as_str) {
        Some("user") => "user",
        Some("none") => "none",
        _ => "system",
    }
}

/// Each field kept when it is a finite number, else the system profile's.
pub fn normalize_sampling(value: Option<&Value>) -> Value {
    let system = system_sampling();
    let mut out = Map::new();
    for profile in ["thinking", "nonThinking"] {
        let source = value.and_then(|v| v.get(profile));
        let mut params = Map::new();
        for field in ["temperature", "topP", "topK", "minP", "presencePenalty", "repetitionPenalty"] {
            let picked = source.and_then(|s| s.get(field)).filter(|v| finite(Some(v)).is_some());
            params.insert(field.into(), picked.cloned().unwrap_or_else(|| system[profile][field].clone()));
        }
        out.insert(profile.into(), Value::Object(params));
    }
    Value::Object(out)
}

fn clamp_integer(value: Option<&Value>, min: i64, max: i64, fallback: i64) -> i64 {
    finite(value).map_or(fallback, |n| (n.round() as i64).clamp(min, max))
}

pub fn normalize_ai_settings(stored: Value) -> Map<String, Value> {
    let defaults = object(ai_defaults());
    let stored = object(stored);
    let default_providers = defaults["providers"].as_object().cloned().unwrap_or_default();

    // A provider block saved before a default existed still gets it: an empty
    // or missing model or URL falls back, field by field.
    let truthy = |v: Option<&Value>| match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::Number(n)) if n.as_f64() == Some(0.0) => None,
        Some(other) => Some(other.clone()),
    };
    let mut providers = Map::new();
    for (key, defaults) in &default_providers {
        let saved = stored.get("providers").and_then(|p| p.get(key));
        providers.insert(
            key.clone(),
            json!({
                "model": truthy(saved.and_then(|s| s.get("model"))).unwrap_or_else(|| defaults["model"].clone()),
                "apiBaseUrl": truthy(saved.and_then(|s| s.get("apiBaseUrl"))).unwrap_or_else(|| defaults["apiBaseUrl"].clone()),
            }),
        );
    }

    // An unknown name (hand-edited file, a provider since removed) would leave
    // the whole AI area without a provider.
    let known = |key: &str| stored.get(key).and_then(Value::as_str).filter(|name| default_providers.contains_key(*name));
    let active = known("activeProvider").unwrap_or("openai").to_string();
    // Files from before keyProvider: the active provider when it uses a key.
    let key_provider = match known("keyProvider") {
        Some(name) if !is_harness_provider(name) => name.to_string(),
        _ if is_harness_provider(&active) => "openai".to_string(),
        _ => active.clone(),
    };

    let mut out = defaults.clone();
    for (key, value) in &stored {
        out.insert(key.clone(), value.clone());
    }
    out.insert("samplingMode".into(), json!(normalize_sampling_mode(stored.get("samplingMode"))));
    out.insert("userSampling".into(), normalize_sampling(stored.get("userSampling")));
    out.insert("maxDiffChars".into(), json!(normalize_max_diff_chars(stored.get("maxDiffChars"))));
    out.insert(
        "investigationConcurrency".into(),
        json!(clamp_integer(stored.get("investigationConcurrency"), 0, 8, DEFAULT_INVESTIGATION_CONCURRENCY)),
    );
    out.insert(
        "investigationContextTokens".into(),
        json!(clamp_integer(stored.get("investigationContextTokens"), 32_768, 131_072, DEFAULT_INVESTIGATION_CONTEXT_TOKENS)),
    );
    out.insert("reasoningEffort".into(), json!(normalize_reasoning_effort(stored.get("reasoningEffort"))));
    out.insert("activeProvider".into(), json!(active));
    out.insert("keyProvider".into(), json!(key_provider));
    out.insert("providers".into(), Value::Object(providers));
    out
}

/// An error when the file could not be read: the UI saves these settings
/// whole, and defaults shown in their place would be written over them.
pub fn get_ai_settings(dir: &Path) -> AppResult<Map<String, Value>> {
    let stored = match load_json(&dir.join(AI_FILE_NAME)) {
        Err(err) if err.kind() == std::io::ErrorKind::InvalidData => None,
        stored => stored?,
    };
    Ok(normalize_ai_settings(stored.unwrap_or_else(ai_defaults)))
}

pub fn set_ai_settings(dir: &Path, settings: Value) -> AppResult<()> {
    update_json(&dir.join(AI_FILE_NAME), |_| settings)?;
    Ok(())
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let dir = ctx.user_data.clone();
    let value = match channel {
        "settings:get" => json(blocking(move || get_settings(&dir)).await)?,
        "settings:setLastRepositoryPath" => {
            let path: Option<String> = args.get(0)?;
            json(blocking(move || set_last_repository_path(&dir, path)).await?)?
        }
        "settings:setAppSettings" => {
            let partial: Map<String, Value> = args.get(0)?;
            json(blocking(move || set_app_settings(&dir, partial)).await?)?
        }
        "ai:getSettings" => json(blocking(move || get_ai_settings(&dir)).await?)?,
        "ai:setSettings" => {
            let settings: Value = args.get(0)?;
            json(blocking(move || set_ai_settings(&dir, settings)).await?)?
        }
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn a_missing_file_reads_as_the_defaults() {
        let dir = TempDir::new("settings-defaults");
        assert_eq!(Value::Object(get_settings(&dir.0)), default_app_settings());
    }

    #[test]
    fn keeps_unknown_fields_and_fixes_bad_ones_in_order() {
        let dir = TempDir::new("settings-merge");
        std::fs::write(
            dir.0.join(FILE_NAME),
            r##"{"commitAndPush":true,"futureField":{"a":1},"colorScheme":"neon","gitinColor":"#ABCDEF","gitinBodyColor":"red",
                "aiProtectedBranches":[" main ","main","-x","a b","rel*/x","release/*"],
                "cloneBaseFolders":["C:\\a\\","c:\\A","  ","D:\\b"],"lastCloneBaseFolder":"  ","welcomePending":"yes",
                "identityProfiles":[{"id":"1","name":"Ana","email":"ana@x.com"},{"id":"1","name":"Dup","email":"d@x.com"},{"id":"2","name":"<>","email":"x@y"}]}"##,
        )
        .unwrap();
        let settings = get_settings(&dir.0);
        assert_eq!(settings["commitAndPush"], json!(true));
        assert_eq!(settings["futureField"], json!({ "a": 1 }));
        assert_eq!(settings["colorScheme"], json!("system"));
        assert_eq!(settings["gitinColor"], json!("#abcdef"));
        assert_eq!(settings["gitinBodyColor"], Value::Null);
        assert_eq!(settings["aiProtectedBranches"], json!(["main", "release/*"]));
        assert_eq!(settings["cloneBaseFolders"], json!(["C:\\a\\", "D:\\b"]));
        assert_eq!(settings["lastCloneBaseFolder"], Value::Null);
        assert_eq!(settings["welcomePending"], json!(false));
        assert_eq!(
            settings["identityProfiles"],
            json!([{ "id": "1", "account": null, "folder": null, "name": "Ana", "email": "ana@x.com" }])
        );
        // Defaults first, in their order, then what only the file has.
        let keys: Vec<&String> = settings.keys().collect();
        assert_eq!(keys.first().map(|k| k.as_str()), Some("lastRepositoryPath"));
        assert_eq!(keys.last().map(|k| k.as_str()), Some("futureField"));
    }

    #[test]
    fn updates_merge_and_persist() {
        let dir = TempDir::new("settings-update");
        set_last_repository_path(&dir.0, Some("C:\\repo".into())).unwrap();
        let next = set_app_settings(&dir.0, Map::from_iter([("commitAndPush".to_string(), json!(true))])).unwrap();
        assert_eq!(next["lastRepositoryPath"], json!("C:\\repo"));
        assert_eq!(get_settings(&dir.0)["commitAndPush"], json!(true));
    }

    #[test]
    fn an_invalid_value_is_neither_kept_nor_answered() {
        let dir = TempDir::new("settings-invalid");
        let answered = set_app_settings(&dir.0, Map::from_iter([("colorScheme".to_string(), json!("neon"))])).unwrap();
        assert_eq!(answered["colorScheme"], default_app_settings()["colorScheme"]);
        assert_eq!(answered, get_settings(&dir.0));
        assert_eq!(read_json(&dir.0.join(FILE_NAME)).unwrap()["colorScheme"], answered["colorScheme"]);
    }

    #[test]
    fn welcome_only_for_a_fresh_install() {
        let dir = TempDir::new("settings-fresh");
        mark_fresh_install(&dir.0).unwrap();
        assert_eq!(get_settings(&dir.0)["welcomePending"], json!(true));

        let old = TempDir::new("settings-old");
        std::fs::write(old.0.join(AI_FILE_NAME), "{}").unwrap();
        mark_fresh_install(&old.0).unwrap();
        assert!(read_json(&old.0.join(FILE_NAME)).is_none());
    }

    #[test]
    fn the_old_ai_language_carries_over_once() {
        let dir = TempDir::new("settings-lang");
        std::fs::write(dir.0.join(AI_FILE_NAME), r#"{"language":"en"}"#).unwrap();
        migrate_legacy_ai_language(&dir.0).unwrap();
        assert_eq!(get_settings(&dir.0)["language"], json!("en"));
        set_app_settings(&dir.0, Map::from_iter([("language".to_string(), json!("es"))])).unwrap();
        migrate_legacy_ai_language(&dir.0).unwrap();
        assert_eq!(get_settings(&dir.0)["language"], json!("es"));

        let fresh = TempDir::new("settings-lang-none");
        migrate_legacy_ai_language(&fresh.0).unwrap();
        assert_eq!(get_settings(&fresh.0)["language"], json!("system"));
    }

    #[test]
    fn a_settings_file_broken_by_hand_waits_for_the_user() {
        let dir = TempDir::new("settings-broken");
        let broken = r#"{"language":"es","aiProtectedBranches":["main"],}"#;
        std::fs::write(dir.0.join(FILE_NAME), broken).unwrap();
        assert!(load_settings(&dir.0).is_err());
        assert!(migrate_legacy_ai_language(&dir.0).is_err());
        set_last_repository_path(&dir.0, Some("C:/r".into())).unwrap();
        assert_eq!(std::fs::read_to_string(dir.0.join(FILE_NAME)).unwrap(), broken);
        assert_eq!(get_settings(&dir.0)["language"], json!("system"));
    }

    #[test]
    fn ai_settings_that_cannot_be_read_are_not_shown_as_the_defaults() {
        let dir = TempDir::new("ai-settings-unread");
        std::fs::write(dir.0.join(AI_FILE_NAME), "{,}").unwrap();
        assert_eq!(get_ai_settings(&dir.0).unwrap()["activeProvider"], json!("openai"));
        // A folder in its place: there, and not readable.
        std::fs::remove_file(dir.0.join(AI_FILE_NAME)).unwrap();
        std::fs::create_dir(dir.0.join(AI_FILE_NAME)).unwrap();
        assert!(get_ai_settings(&dir.0).is_err());
    }

    #[test]
    fn ai_settings_fill_in_and_repair() {
        let dir = TempDir::new("ai-settings");
        assert_eq!(get_ai_settings(&dir.0).unwrap()["providers"]["claude"]["model"], json!("claude-sonnet-5"));
        std::fs::write(
            dir.0.join(AI_FILE_NAME),
            r#"{"activeProvider":"codex","keyProvider":"codex","reasoningEffort":"max","maxDiffChars":10.4,
                "investigationConcurrency":99,"samplingMode":"x","userSampling":{"thinking":{"temperature":0.2,"topP":"a"}},
                "providers":{"ollama":{"model":"qwen","apiBaseUrl":""}},"language":"en"}"#,
        )
        .unwrap();
        let ai = get_ai_settings(&dir.0).unwrap();
        assert_eq!(ai["activeProvider"], json!("codex"));
        assert_eq!(ai["keyProvider"], json!("openai"));
        assert_eq!(ai["reasoningEffort"], json!("xhigh"));
        assert_eq!(ai["maxDiffChars"], json!(1000));
        assert_eq!(ai["investigationConcurrency"], json!(8));
        assert_eq!(ai["investigationContextTokens"], json!(32_768));
        assert_eq!(ai["samplingMode"], json!("system"));
        assert_eq!(ai["userSampling"]["thinking"]["temperature"], json!(0.2));
        assert_eq!(ai["userSampling"]["thinking"]["topP"], json!(0.95));
        assert_eq!(ai["providers"]["ollama"], json!({ "model": "qwen", "apiBaseUrl": "http://localhost:11434/v1" }));
        assert_eq!(ai["language"], json!("en"));
    }

    fn ai_from(stored: Value) -> Map<String, Value> {
        normalize_ai_settings(stored)
    }

    #[test]
    fn unknown_providers_fall_back_and_the_key_provider_is_never_a_harness() {
        assert_eq!(ai_from(json!({ "activeProvider": "gemini" }))["activeProvider"], json!("openai"));
        assert_eq!(ai_from(json!({ "activeProvider": "toString" }))["activeProvider"], json!("openai"));
        assert_eq!(ai_from(json!({ "activeProvider": "local" }))["activeProvider"], json!("local"));
        assert_eq!(ai_from(json!({ "activeProvider": "opencode", "keyProvider": "claude" }))["keyProvider"], json!("claude"));
        assert_eq!(ai_from(json!({ "activeProvider": "claude" }))["keyProvider"], json!("claude"));
        assert_eq!(ai_from(json!({ "activeProvider": "codex" }))["keyProvider"], json!("openai"));
        assert_eq!(ai_from(json!({ "activeProvider": "codex", "keyProvider": "opencode" }))["keyProvider"], json!("openai"));
        assert_eq!(ai_from(json!({ "maxDiffChars": 0 }))["maxDiffChars"], json!(MIN_MAX_DIFF_CHARS));
    }
}
