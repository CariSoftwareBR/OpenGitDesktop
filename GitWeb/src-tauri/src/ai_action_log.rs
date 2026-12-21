//! The assistant's action log (`ai-action-log.json`): every action that would
//! change something, what the user decided and how it ended. Local only, like
//! the rest of the app's data.

use std::path::Path;

use serde_json::{json, Map, Value};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::app_data::{read_json, update_json};
use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::ipc::{blocking, json, Args};

const FILE_NAME: &str = "ai-action-log.json";
pub const MAX_AI_ACTION_LOG: usize = 500;
pub const MAX_AI_ACTION_DETAIL: usize = 600;

fn text(value: Option<&Value>, max: usize) -> Value {
    let Some(trimmed) = value.and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()) else {
        return Value::Null;
    };
    if trimmed.chars().count() > max {
        json!(format!("{}…", trimmed.chars().take(max).collect::<String>()))
    } else {
        json!(trimmed)
    }
}

fn one_of(value: Option<&Value>, allowed: &[&str]) -> Option<Value> {
    value.filter(|v| v.as_str().is_some_and(|s| allowed.contains(&s))).cloned()
}

/// One entry from the UI (or a hand-edited file); None when unusable.
pub fn sanitize_new_entry(value: &Value) -> Option<Map<String, Value>> {
    let raw = value.as_object()?;
    let tool = text(raw.get("tool"), 80);
    let headline = text(raw.get("headline"), 300);
    let severity = one_of(raw.get("severity"), &["write", "danger"])?;
    let decision = one_of(raw.get("decision"), &["approved", "rejected", "blocked"])?;
    if tool.is_null() || headline.is_null() {
        return None;
    }
    let outcome = match decision.as_str() {
        Some("approved") => one_of(raw.get("outcome"), &["completed", "failed"]).unwrap_or(Value::Null),
        _ => Value::Null,
    };
    Some(Map::from_iter([
        ("repoPath".into(), text(raw.get("repoPath"), 1000)),
        ("tool".into(), tool),
        ("headline".into(), headline),
        ("severity".into(), severity),
        ("decision".into(), decision),
        ("outcome".into(), outcome),
        ("detail".into(), text(raw.get("detail"), MAX_AI_ACTION_DETAIL)),
    ]))
}

fn full_entry(id: Value, at: Value, entry: Map<String, Value>) -> Value {
    let mut full = Map::from_iter([("id".to_string(), id), ("at".to_string(), at)]);
    full.extend(entry);
    Value::Object(full)
}

pub fn sanitize_log(value: &Value) -> Vec<Value> {
    let mut result = Vec::new();
    for item in value.as_array().into_iter().flatten() {
        let Some(entry) = sanitize_new_entry(item) else { continue };
        let (Some(id), Some(at)) = (item.get("id").filter(|v| v.is_string()), item.get("at").and_then(Value::as_str)) else {
            continue;
        };
        if OffsetDateTime::parse(at, &Rfc3339).is_err() {
            continue;
        }
        result.push(full_entry(id.clone(), json!(at), entry));
    }
    result.truncate(MAX_AI_ACTION_LOG);
    result
}

/// The time as JavaScript's toISOString writes it.
fn now_iso() -> String {
    let now = OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond()
    )
}

pub fn list(dir: &Path) -> Vec<Value> {
    sanitize_log(&read_json(&dir.join(FILE_NAME)).unwrap_or_else(|| json!([])))
}

/// Newest first, capped: the oldest entries fall off the end.
pub fn record(dir: &Path, input: &Value) -> AppResult<Value> {
    let Some(entry) = sanitize_new_entry(input) else { return Ok(Value::Null) };
    let full = full_entry(json!(crate::recent_repos::new_id()), json!(now_iso()), entry);
    update_json(&dir.join(FILE_NAME), |current| {
        let mut log = vec![full.clone()];
        log.extend(sanitize_log(&current.unwrap_or_else(|| json!([]))));
        log.truncate(MAX_AI_ACTION_LOG);
        log
    })?;
    Ok(full)
}

pub fn clear(dir: &Path) -> AppResult<()> {
    update_json(&dir.join(FILE_NAME), |_| json!([]))?;
    Ok(())
}

pub async fn route(ctx: &Ctx, channel: &str, args: &Args<'_>) -> AppResult<Option<Value>> {
    let dir = ctx.user_data.clone();
    let value = match channel {
        "aiLog:list" => json(blocking(move || list(&dir)).await)?,
        "aiLog:record" => {
            let entry: Value = args.get(0)?;
            blocking(move || record(&dir, &entry)).await?
        }
        "aiLog:clear" => json(blocking(move || clear(&dir)).await?)?,
        _ => return Ok(None),
    };
    Ok(Some(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn base() -> Value {
        json!({ "repoPath": "C:/r", "tool": "push", "headline": "Push main", "severity": "danger",
                "decision": "approved", "outcome": "completed", "detail": "ok" })
    }

    fn with(key: &str, value: Value) -> Value {
        let mut entry = base();
        entry[key] = value;
        entry
    }

    #[test]
    fn accepts_only_complete_entries_and_drops_the_outcome_of_non_approved_ones() {
        assert_eq!(sanitize_new_entry(&base()).unwrap()["outcome"], json!("completed"));
        let rejected = sanitize_new_entry(&with("decision", json!("rejected"))).unwrap();
        assert_eq!((rejected["decision"].clone(), rejected["outcome"].clone()), (json!("rejected"), Value::Null));
        assert!(sanitize_new_entry(&with("severity", json!("read"))).is_none());
        assert!(sanitize_new_entry(&with("decision", json!("maybe"))).is_none());
        assert!(sanitize_new_entry(&Value::Null).is_none());
    }

    #[test]
    fn shortens_long_details() {
        let entry = sanitize_new_entry(&with("detail", json!("x".repeat(5000)))).unwrap();
        let detail = entry["detail"].as_str().unwrap();
        assert!(detail.chars().count() < 700 && detail.ends_with('…'));
    }

    #[test]
    fn keeps_valid_entries_only() {
        let mut bad = base();
        bad["id"] = json!("x");
        bad["at"] = json!("not a date");
        assert!(sanitize_log(&json!([bad, "junk"])).is_empty());
    }

    #[test]
    fn persists_newest_first_caps_and_clears() {
        let dir = TempDir::new("ailog");
        let first = record(&dir.0, &with("headline", json!("first"))).unwrap();
        let second = record(&dir.0, &json!({ "headline": "second", "tool": "push", "severity": "write", "decision": "blocked", "outcome": "completed" })).unwrap();
        assert!(first["id"].as_str().is_some_and(|id| !id.is_empty()));
        assert!(OffsetDateTime::parse(first["at"].as_str().unwrap(), &Rfc3339).is_ok());
        assert_eq!(second["outcome"], Value::Null);
        assert_eq!(record(&dir.0, &json!({ "tool": "" })).unwrap(), Value::Null);
        let headlines: Vec<Value> = list(&dir.0).iter().map(|e| e["headline"].clone()).collect();
        assert_eq!(headlines, [json!("second"), json!("first")]);
        for i in 0..MAX_AI_ACTION_LOG + 5 {
            record(&dir.0, &with("headline", json!(format!("n{i}")))).unwrap();
        }
        let log = list(&dir.0);
        assert_eq!(log.len(), MAX_AI_ACTION_LOG);
        assert_eq!(log[0]["headline"], json!(format!("n{}", MAX_AI_ACTION_LOG + 4)));
        clear(&dir.0).unwrap();
        assert!(list(&dir.0).is_empty());
    }
}
