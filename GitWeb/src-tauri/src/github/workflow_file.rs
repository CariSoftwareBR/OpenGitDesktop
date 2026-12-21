//! What a GitHub Actions workflow file says: whether it can be run by hand
//! (and the fields it asks for), and whether GitHub would load it at all.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;
use serde_yaml_ng::{Mapping, Value};

use crate::js;
use crate::error::Msg;
use crate::msg;

/// One field the workflow asks for when run by hand (`on.workflow_dispatch.inputs`).
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorkflowDispatchInput {
    pub name: String,
    pub description: Option<String>,
    pub required: bool,
    /// 'string' | 'boolean' | 'choice' | 'number' | 'environment'
    #[serde(rename = "type")]
    pub kind: String,
    pub default: Option<String>,
    pub options: Vec<String>,
}

/// Whether a workflow can be run by hand on a branch, and what it asks for.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct WorkflowDispatchForm {
    pub dispatchable: bool,
    pub inputs: Vec<WorkflowDispatchInput>,
}

/// Whether a workflow file is well formed; `line` is 1-based when known.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
#[serde(untagged)]
pub enum WorkflowCheck {
    Ok {
        #[cfg_attr(test, ts(type = "true"))]
        ok: bool,
    },
    Failed {
        #[cfg_attr(test, ts(type = "false"))]
        ok: bool,
        #[cfg_attr(test, ts(as = "String"))]
        message: Msg,
        line: Option<usize>,
    },
}

fn load(text: &str) -> Result<Value, serde_yaml_ng::Error> {
    let mut value: Value = serde_yaml_ng::from_str(text)?;
    // js-yaml applies `<<` merge keys as it loads.
    value.apply_merge()?;
    Ok(value)
}

/// `String(value)` for what js-yaml would have loaded.
fn js_string(value: &Value) -> String {
    serde_json::to_value(value).map(|value| js::string(&value)).unwrap_or_else(|_| "[object Object]".into())
}

/// The `on:` triggers by name: `on: push`, `on: [push, workflow_dispatch]`
/// and `on: { push: … }` all count.
fn triggers(workflow: &Mapping) -> Mapping {
    match workflow.get("on") {
        Some(Value::String(on)) => Mapping::from_iter([(Value::String(on.clone()), Value::Null)]),
        Some(Value::Sequence(on)) => on.iter().filter(|t| t.is_string()).map(|t| (t.clone(), Value::Null)).collect(),
        Some(Value::Mapping(on)) => on.clone(),
        _ => Mapping::new(),
    }
}

const NOT_DISPATCHABLE: WorkflowDispatchForm = WorkflowDispatchForm { dispatchable: false, inputs: Vec::new() };

/// Whether the workflow can be run by hand, and the fields it asks for. A
/// file that does not parse cannot be.
pub fn parse_workflow_dispatch(text: &str) -> WorkflowDispatchForm {
    let Ok(Value::Mapping(workflow)) = load(text) else { return NOT_DISPATCHABLE };
    let on = triggers(&workflow);
    let Some(dispatch) = on.get("workflow_dispatch") else { return NOT_DISPATCHABLE };
    let declared = dispatch.as_mapping().and_then(|d| d.get("inputs")).and_then(Value::as_mapping).cloned().unwrap_or_default();
    let inputs = declared
        .iter()
        .map(|(name, spec)| {
            let field = spec.as_mapping().cloned().unwrap_or_default();
            let text = |key: &str| field.get(key).and_then(Value::as_str).map(str::to_string);
            WorkflowDispatchInput {
                name: js_string(name),
                description: text("description"),
                required: field.get("required") == Some(&Value::Bool(true)),
                kind: text("type").unwrap_or_else(|| "string".into()),
                default: field.get("default").filter(|v| !v.is_null()).map(js_string),
                options: field.get("options").and_then(Value::as_sequence).map(|o| o.iter().map(js_string).collect()).unwrap_or_default(),
            }
        })
        .collect();
    WorkflowDispatchForm { dispatchable: true, inputs }
}

/// The parser's reason, without the positions it appends (the line is given apart).
fn yaml_reason(err: &serde_yaml_ng::Error) -> String {
    static POSITION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r" at (line \d+ column \d+|position \d+)").unwrap());
    POSITION.replace_all(&err.to_string(), "").into_owned()
}

/// Catches what would stop GitHub from loading the file: bad YAML, or no `on:` or `jobs:`.
pub fn check_workflow_file(text: &str) -> WorkflowCheck {
    let failed = |message: Msg, line: Option<usize>| WorkflowCheck::Failed { ok: false, message, line };
    let workflow = match load(text) {
        Ok(Value::Mapping(workflow)) => workflow,
        Ok(_) => return failed(msg!("github.workflowNotMapping"), None),
        Err(err) => return failed(msg!("github.workflowYamlError", yaml_reason(&err)), err.location().map(|l| l.line())),
    };
    if triggers(&workflow).is_empty() {
        return failed(msg!("github.workflowNoTrigger"), None);
    }
    if !workflow.get("jobs").and_then(Value::as_mapping).is_some_and(|jobs| !jobs.is_empty()) {
        return failed(msg!("github.workflowNoJobs"), None);
    }
    WorkflowCheck::Ok { ok: true }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn project_workflows() -> Vec<(String, String)> {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.github/workflows");
        std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| {
                let path = entry.unwrap().path();
                (path.file_name().unwrap().to_string_lossy().into_owned(), std::fs::read_to_string(&path).unwrap())
            })
            .collect()
    }

    fn input(name: &str, description: Option<&str>, required: bool, kind: &str, default: Option<&str>, options: &[&str]) -> WorkflowDispatchInput {
        WorkflowDispatchInput {
            name: name.into(),
            description: description.map(Into::into),
            required,
            kind: kind.into(),
            default: default.map(Into::into),
            options: options.iter().map(|o| o.to_string()).collect(),
        }
    }

    #[test]
    fn reads_every_trigger_form_and_the_fields_of_a_manual_run() {
        assert_eq!(parse_workflow_dispatch("on: push\njobs: {}"), NOT_DISPATCHABLE);
        assert!(parse_workflow_dispatch("on: [push, workflow_dispatch]\njobs: {}").dispatchable);
        assert_eq!(parse_workflow_dispatch("on:\n  workflow_dispatch:\njobs: {}"), WorkflowDispatchForm { dispatchable: true, inputs: vec![] });
        let form = parse_workflow_dispatch(
            "
on:
  workflow_dispatch:
    inputs:
      level:
        description: Log level
        required: true
        type: choice
        default: warning
        options: [info, warning, debug]
      dry:
        type: boolean
        default: false
      note: {}
jobs: {}
",
        );
        assert_eq!(
            form.inputs,
            vec![
                input("level", Some("Log level"), true, "choice", Some("warning"), &["info", "warning", "debug"]),
                input("dry", None, false, "boolean", Some("false"), &[]),
                input("note", None, false, "string", None, &[]),
            ]
        );
    }

    #[test]
    fn treats_a_file_that_does_not_parse_as_not_runnable_by_hand() {
        assert_eq!(parse_workflow_dispatch("on: [workflow_dispatch\njobs:"), NOT_DISPATCHABLE);
    }

    #[test]
    fn reads_the_project_s_own_workflows() {
        let found: std::collections::HashMap<String, bool> = project_workflows().into_iter().map(|(name, text)| (name, parse_workflow_dispatch(&text).dispatchable)).collect();
        assert!(found["gitweb-build.yml"]);
        assert!(found["codeql.yml"]);
    }

    /// The templates a new workflow starts from, as the UI defines them
    /// (src/renderer/src/lib/workflowTemplates.ts): `id: `…`` literals.
    fn ui_templates() -> Vec<(String, String)> {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/renderer/src/lib/workflowTemplates.ts");
        let source = std::fs::read_to_string(path).unwrap();
        let literal = Regex::new(r"(?m)^  (\w+): `([^`]*)`").unwrap();
        literal.captures_iter(&source).map(|c| (c[1].to_string(), c[2].replace("\\$", "$"))).collect()
    }

    #[test]
    fn accepts_every_template_a_new_workflow_can_start_from_and_each_can_be_run_by_hand() {
        let templates = ui_templates();
        assert_eq!(templates.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["node", "manual", "schedule", "blank"]);
        for (id, text) in &templates {
            assert_eq!((id.as_str(), check_workflow_file(text)), (id.as_str(), WorkflowCheck::Ok { ok: true }));
            assert!(parse_workflow_dispatch(text).dispatchable, "{id}");
        }
        let manual = &templates.iter().find(|(id, _)| id == "manual").unwrap().1;
        assert!(manual.contains("${{ inputs.environment }}"));
        let names: Vec<String> = parse_workflow_dispatch(manual).inputs.into_iter().map(|i| i.name).collect();
        assert_eq!(names, ["environment", "dry-run"]);
    }

    #[test]
    fn accepts_a_well_formed_workflow_like_every_one_in_this_project() {
        for (name, text) in project_workflows() {
            assert_eq!((name.as_str(), check_workflow_file(&text)), (name.as_str(), WorkflowCheck::Ok { ok: true }));
        }
    }

    #[test]
    fn names_the_line_of_a_yaml_error_and_a_missing_on_or_jobs() {
        let WorkflowCheck::Failed { line, message, .. } = check_workflow_file("name: x\non: push\njobs:\n  build:\n    runs-on: [ubuntu\n") else { panic!() };
        assert!(line.unwrap() > 0);
        assert_eq!(message.key, "github.workflowYamlError");
        assert!(!message.args[0].as_str().unwrap().contains(" at line "));
        assert_eq!(check_workflow_file("- a\n- b"), WorkflowCheck::Failed { ok: false, message: msg!("github.workflowNotMapping"), line: None });
        assert_eq!(check_workflow_file("name: x\njobs:\n  a: {}"), WorkflowCheck::Failed { ok: false, message: msg!("github.workflowNoTrigger"), line: None });
        assert_eq!(check_workflow_file("name: x\non: push"), WorkflowCheck::Failed { ok: false, message: msg!("github.workflowNoJobs"), line: None });
    }

    #[test]
    fn serializes_as_the_ui_expects() {
        assert_eq!(serde_json::to_value(check_workflow_file("name: x\non: push")).unwrap()["ok"], false);
        assert_eq!(serde_json::to_value(WorkflowCheck::Ok { ok: true }).unwrap(), serde_json::json!({ "ok": true }));
    }
}
