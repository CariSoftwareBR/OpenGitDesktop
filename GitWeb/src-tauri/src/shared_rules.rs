//! Runs `test/fixtures/sharedRules.json`: the rules the UI applies in
//! TypeScript and the backend in Rust must give the same answers
//! (test/sharedRules.test.ts runs the same cases on the TypeScript side).

use serde_json::{json, Value};

fn fixture() -> serde_json::Map<String, Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../test/fixtures/sharedRules.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn rule(name: &str, input: &Value) -> Value {
    use crate::{identity, settings};
    let text = || input.as_str().unwrap_or_default();
    match name {
        "isValidEmail" => json!(identity::is_valid_email(text())),
        "isValidName" => json!(identity::is_valid_name(text())),
        "sanitizeBranchList" => json!(settings::sanitize_branch_list(input)),
        "sanitizeHexColor" => settings::sanitize_hex_color(input),
        "normalizeMaxDiffChars" => json!(settings::normalize_max_diff_chars(Some(input))),
        "isHarnessProvider" => json!(settings::is_harness_provider(text())),
        "normalizeReasoningEffort" => json!(settings::normalize_reasoning_effort(Some(input))),
        "normalizeSamplingMode" => json!(settings::normalize_sampling_mode(Some(input))),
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
