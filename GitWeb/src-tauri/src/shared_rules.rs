//! Runs `test/fixtures/sharedRules.json`: the rules the UI applies in
//! TypeScript and the backend in Rust must give the same answers
//! (test/sharedRules.test.ts runs the same cases on the TypeScript side).

use serde_json::{json, Value};

fn fixture() -> serde_json::Map<String, Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../test/fixtures/sharedRules.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// `{"join": [...]}` stands for its pieces joined: the fake secrets in the
/// fixture are kept in pieces, so no literal in it looks like a real one.
fn expand_joins(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(expand_joins).collect()),
        Value::Object(object) => match object.get("join") {
            Some(Value::Array(pieces)) if object.len() == 1 => json!(pieces.iter().filter_map(Value::as_str).collect::<String>()),
            _ => Value::Object(object.iter().map(|(k, v)| (k.clone(), expand_joins(v))).collect()),
        },
        other => other.clone(),
    }
}

fn rule(name: &str, input: &Value) -> Value {
    use crate::{ai_rules, identity, remote, sensitive, settings};
    let input = &expand_joins(input);
    let text = || input.as_str().unwrap_or_default();
    match name {
        "isValidEmail" => json!(identity::is_valid_email(text())),
        "isValidName" => json!(identity::is_valid_name(text())),
        "isProtectedBranch" => {
            let patterns: Vec<String> = serde_json::from_value(input[1].clone()).unwrap();
            json!(ai_rules::is_protected_branch(input[0].as_str().unwrap_or_default(), &patterns))
        }
        "sanitizeBranchList" => json!(settings::sanitize_branch_list(input)),
        "sanitizeHexColor" => settings::sanitize_hex_color(input),
        "normalizeMaxDiffChars" => json!(settings::normalize_max_diff_chars(Some(input))),
        "isHarnessProvider" => json!(settings::is_harness_provider(text())),
        "normalizeReasoningEffort" => json!(settings::normalize_reasoning_effort(Some(input))),
        "normalizeSamplingMode" => json!(settings::normalize_sampling_mode(Some(input))),
        "parseGitHubRemote" => json!(remote::parse_github_remote(text())),
        "isValidGitHubHost" => json!(remote::is_valid_github_host(text())),
        "apiBaseForHost" => json!(remote::api_base_for_host(text()).ok()),
        "graphqlUrlForHost" => json!(remote::graphql_url_for_host(text()).ok()),
        "credentialKey" => json!(remote::credential_key(text()).ok()),
        "nextPageUrl" => json!(remote::next_page_url(input.as_str())),
        "parseRemoteUrl" => json!(remote::parse_remote_url(text())),
        "ownerFolders" => json!(remote::owner_folders(text())),
        "isAbsoluteLocalPath" => json!(remote::is_absolute_local_path(text())),
        "isAllowedCloneUrl" => json!(remote::is_allowed_clone_url(text())),
        "sensitiveFileKind" => json!(sensitive::sensitive_file_kind(text())),
        "sensitiveLineKind" => json!(sensitive::sensitive_line_kind(text())),
        "scanForSensitive" => {
            let paths: Vec<String> = serde_json::from_value(input[0].clone()).unwrap();
            let extra: Vec<sensitive::ExtraFile> = serde_json::from_value(input[2].clone()).unwrap();
            json!(sensitive::scan_for_sensitive(&paths, input[1].as_str().unwrap(), &extra))
        }
        "redactSensitiveText" => {
            let (text, redacted) = sensitive::redact_sensitive_text(input[0].as_str().unwrap(), input[1].as_str().unwrap());
            json!({ "text": text, "redacted": redacted })
        }
        other => panic!("no Rust rule for {other}"),
    }
}

#[test]
fn every_case_matches() {
    let mut failures = Vec::new();
    for (name, cases) in fixture().iter().filter(|(name, _)| !name.starts_with('_')) {
        for case in cases.as_array().unwrap() {
            let (input, expected) = (&case[0], &case[1]);
            let actual = rule(name, input);
            if &actual != expected {
                failures.push(format!("{name}({input}) = {actual}, expected {expected}"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
