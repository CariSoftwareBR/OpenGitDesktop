//! Git identity profiles: the name and e-mail commits carry, per account. The
//! rules here are the ones `src/shared/identity.ts` gives the UI; both run
//! over `test/fixtures/sharedRules.json`, so they cannot drift apart.

use serde::Serialize;
use serde_json::Value;

pub const MAX_IDENTITY_PROFILES: usize = 20;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct IdentityProfile {
    pub id: String,
    /// Owner of the origin remote this identity belongs to.
    pub account: Option<String>,
    /// Repositories under this folder use the profile, through includeIf.
    pub folder: Option<String>,
    pub name: String,
    pub email: String,
}

pub fn is_valid_email(email: &str) -> bool {
    let email = email.trim();
    let bad = |c: char| c.is_whitespace() || c == '@' || c == '<' || c == '>';
    match email.split_once('@') {
        Some((local, domain)) => !local.is_empty() && !domain.is_empty() && !local.chars().any(bad) && !domain.chars().any(bad),
        None => false,
    }
}

/// Git rejects a name made only of characters it strips (`<`, `>`, newlines).
pub fn is_valid_name(name: &str) -> bool {
    name.chars().any(|c| !c.is_whitespace() && c != '<' && c != '>') && !name.contains(['<', '>', '\n'])
}

fn clean_text(value: Option<&Value>, max: usize) -> String {
    value.and_then(Value::as_str).map(|text| text.trim().chars().take(max).collect()).unwrap_or_default()
}

/// Drops malformed entries (hand-edited settings, an older shape) instead of
/// breaking the tab.
pub fn sanitize_profiles(value: &Value) -> Vec<IdentityProfile> {
    let mut result: Vec<IdentityProfile> = Vec::new();
    for item in value.as_array().into_iter().flatten().filter(|item| item.is_object()) {
        let id = clean_text(item.get("id"), 64);
        let name = clean_text(item.get("name"), 200);
        let email = clean_text(item.get("email"), 320);
        if id.is_empty() || result.iter().any(|p| p.id == id) || !is_valid_name(&name) || !is_valid_email(&email) {
            continue;
        }
        let optional = |key: &str, max| Some(clean_text(item.get(key), max)).filter(|t| !t.is_empty());
        result.push(IdentityProfile { account: optional("account", 200), folder: optional("folder", 1000), id, name, email });
    }
    result.truncate(MAX_IDENTITY_PROFILES);
    result
}
