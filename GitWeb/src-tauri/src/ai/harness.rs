//! Agent CLIs the user already has installed and signed in to (Claude Code,
//! Codex, opencode, Cursor, Grok, GitHub Copilot, Antigravity) used as an AI
//! provider: each request runs the CLI once in its non-interactive mode, with
//! the prompt on stdin and the answer read from its JSON output. The harness's
//! own tools are switched off: anything that touches the repository goes
//! through the app's tools and their approval cards, via the textual
//! tool-calling protocol (the proxy answers native tools with a 501).

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use super::{present, AiError, ChatMessage, ResolvedAiConfig};
use crate::error::{AppError, AppResult};
use crate::ipc::blocking;
use crate::js;
use crate::msg;
use crate::paths;
use crate::proc::{self, RunError, RunOptions};
use crate::settings::{normalize_reasoning_effort, HARNESS_IDS};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Harness {
    ClaudeCode,
    Codex,
    Opencode,
    Cursor,
    Grok,
    Copilot,
    Antigravity,
}

impl Harness {
    pub fn from_id(id: &str) -> Option<Self> {
        Some(match id {
            "claude-code" => Harness::ClaudeCode,
            "codex" => Harness::Codex,
            "opencode" => Harness::Opencode,
            "cursor" => Harness::Cursor,
            "grok" => Harness::Grok,
            "copilot" => Harness::Copilot,
            "antigravity" => Harness::Antigravity,
            _ => return None,
        })
    }

    /// In settings::HARNESS_IDS order.
    pub fn all() -> impl Iterator<Item = Harness> {
        HARNESS_IDS.iter().filter_map(|id| Harness::from_id(id))
    }

    pub fn id(self) -> &'static str {
        match self {
            Harness::ClaudeCode => "claude-code",
            Harness::Codex => "codex",
            Harness::Opencode => "opencode",
            Harness::Cursor => "cursor",
            Harness::Grok => "grok",
            Harness::Copilot => "copilot",
            Harness::Antigravity => "antigravity",
        }
    }

    /// src/shared/ai.ts HARNESS_NAMES.
    pub fn name(self) -> &'static str {
        match self {
            Harness::ClaudeCode => "Claude Code",
            Harness::Codex => "Codex",
            Harness::Opencode => "opencode",
            Harness::Cursor => "Cursor",
            Harness::Grok => "Grok",
            Harness::Copilot => "GitHub Copilot",
            Harness::Antigravity => "Antigravity",
        }
    }

    fn command(self) -> &'static str {
        match self {
            Harness::ClaudeCode => "claude",
            Harness::Codex => "codex",
            Harness::Opencode => "opencode",
            Harness::Cursor => "cursor-agent",
            Harness::Grok => "grok",
            Harness::Copilot => "copilot",
            Harness::Antigravity => "agy",
        }
    }
}

/// A harness found on this machine.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct DetectedHarness {
    #[cfg_attr(test, ts(type = "'claude-code' | 'codex' | 'opencode' | 'cursor' | 'grok' | 'copilot' | 'antigravity'"))]
    pub id: &'static str,
    pub path: String,
    pub version: String,
}

/// How a run ended. A failure's status code is the CLI's own (an API error it
/// relayed), passed on as it came.
#[derive(Clone, Debug, PartialEq)]
pub enum HarnessOutcome {
    Ok(String),
    Failed {
        status_code: Option<Value>,
        message: AppError,
    },
}

fn failed(message: impl Into<String>) -> HarnessOutcome {
    HarnessOutcome::Failed {
        status_code: None,
        message: AppError::raw(message),
    }
}

/// Aliases Claude Code resolves to the latest model of each family.
const CLAUDE_CODE_MODELS: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];
const OPENCODE_AGENT: &str = "opengitdesktop";
const VERSION_TIMEOUT: Duration = Duration::from_secs(10);
const MODELS_TIMEOUT: Duration = Duration::from_secs(30);

fn env_var(name: &str) -> Option<String> {
    std::env::var_os(name)
        .map(|v| v.to_string_lossy().into_owned())
        .filter(|v| !v.is_empty())
}

/// Lines split on `\r?\n`.
fn lines(text: &str) -> impl DoubleEndedIterator<Item = &str> {
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
}

// ---------------------------------------------------------------------------
// Finding the CLIs.
// ---------------------------------------------------------------------------

// An app opened from the Dock or the Start menu may not get the PATH a
// terminal sets up, so the usual install folders are searched too.
fn search_dirs(id: Harness) -> Vec<String> {
    let home = paths::home_dir();
    // Only where xAI's installer puts it: other programs are called grok too
    // (npm's @vibe-kit/grok-cli), and none of them may ever run in its place.
    if id == Harness::Grok {
        return vec![paths::join(&[&home, ".grok", "bin"])];
    }
    let mut extra = vec![
        paths::join(&[&home, ".local", "bin"]),
        paths::join(&[&home, ".opencode", "bin"]),
        "/opt/homebrew/bin".into(),
        "/usr/local/bin".into(),
    ];
    if cfg!(windows) {
        if let Some(app_data) = env_var("APPDATA") {
            extra.push(paths::join(&[&app_data, "npm"]));
        }
        if let Some(local) = env_var("LOCALAPPDATA") {
            extra.push(paths::join(&[&local, "cursor-agent"]));
            extra.push(paths::join(&[&local, "agy", "bin"]));
        }
    }
    let path = env_var("PATH").unwrap_or_default();
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    path.split(delimiter)
        .filter(|dir| !dir.is_empty())
        .map(str::to_string)
        .chain(extra)
        .collect()
}

fn is_executable_file(path: &str) -> bool {
    std::fs::metadata(path).is_ok_and(|info| info.is_file()) && may_execute(path)
}

#[cfg(unix)]
fn may_execute(path: &str) -> bool {
    std::ffi::CString::new(path)
        .is_ok_and(|path| unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0)
}

// Windows has no execute bit.
#[cfg(not(unix))]
fn may_execute(_path: &str) -> bool {
    true
}

/// What an npm `.cmd` shim launches: an .exe (`"%dp0%\node_modules\…\opencode.exe" %*`)
/// or a script it hands to node (`"%_prog%" "%dp0%\node_modules\…\codex.js" %*`).
/// A .cmd would need a shell, which would parse the prompt's arguments, so the
/// target is run directly instead.
pub fn npm_shim_target(shim_path: &str, shim_content: &str) -> Option<String> {
    static TARGET: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)"%dp0%\\?([^"]+?\.(?:exe|c?js|mjs))""#).unwrap());
    // Shims that run a script first look for a node.exe beside them (`IF EXIST "%dp0%\node.exe"`): that is not the target.
    let target = TARGET
        .captures_iter(shim_content)
        .map(|c| c[1].to_string())
        .filter(|t| t.to_lowercase() != "node.exe")
        .last()?;
    // A .cmd shim only exists on Windows, so its paths follow Windows rules wherever this runs.
    let dir = shim_path
        .rfind(['/', '\\'])
        .map_or(".", |at| &shim_path[..at]);
    Some(paths::join_with(true, &[dir, &target]))
}

/// The newest of the version folders the Cursor CLI installs beside its `.cmd`
/// (`2026.12.10-bbb5732` or `2026.12.10-14-03-59-bbb5732`), as its own launcher picks it.
pub fn latest_cursor_version(names: &[String]) -> Option<String> {
    static VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})(?:-([0-9]{2})-([0-9]{2})-([0-9]{2}))?-[a-f0-9]+$").unwrap()
    });
    let mut keyed: Vec<(String, &String)> = names
        .iter()
        .filter_map(|name| {
            let m = VERSION.captures(name)?;
            let part = |i: usize| m.get(i).map_or("00", |g| g.as_str());
            Some((
                format!(
                    "{}{:0>2}{:0>2}{}{}{}",
                    &m[1],
                    &m[2],
                    &m[3],
                    part(4),
                    part(5),
                    part(6)
                ),
                name,
            ))
        })
        .collect();
    keyed.sort_by(|a, b| b.0.cmp(&a.0));
    keyed.first().map(|(_, name)| (*name).clone())
}

/// A program to spawn, with the arguments that come before the harness's own.
#[derive(Clone, Debug, PartialEq)]
struct Launch {
    file: String,
    args: Vec<String>,
    /// Shown in the settings: the program itself, not the node that runs a script.
    path: String,
}

fn cursor_launch(dir: &str) -> Option<Launch> {
    let versions = paths::join(&[dir, "versions"]);
    let names: Vec<String> = std::fs::read_dir(&versions)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    let latest = latest_cursor_version(&names)?;
    let node = paths::join(&[&versions, &latest, "node.exe"]);
    let script = paths::join(&[&versions, &latest, "index.js"]);
    if !is_executable_file(&node) || !is_executable_file(&script) {
        return None;
    }
    Some(Launch {
        file: node,
        args: vec![script.clone()],
        path: script,
    })
}

fn find_in(command: &str, dirs: &[String]) -> Option<Launch> {
    let names = if cfg!(windows) {
        vec![format!("{command}.exe"), format!("{command}.cmd")]
    } else {
        vec![command.to_string()]
    };
    for dir in dirs {
        for name in &names {
            let candidate = paths::join(&[dir, name]);
            if !is_executable_file(&candidate) {
                continue;
            }
            if !candidate.to_lowercase().ends_with(".cmd") {
                return Some(Launch {
                    file: candidate.clone(),
                    args: Vec::new(),
                    path: candidate,
                });
            }
            let content = std::fs::read(&candidate)
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .unwrap_or_default();
            let Some(target) = npm_shim_target(&candidate, &content) else {
                // The Cursor CLI's .cmd goes through PowerShell to versions\<newest>\node.exe index.js.
                if let Some(cursor) = (command == Harness::Cursor.command())
                    .then(|| cursor_launch(dir))
                    .flatten()
                {
                    return Some(cursor);
                }
                continue;
            };
            if !is_executable_file(&target) {
                continue;
            }
            if target.to_lowercase().ends_with(".exe") {
                return Some(Launch {
                    file: target.clone(),
                    args: Vec::new(),
                    path: target,
                });
            }
            // The node.exe npm may ship beside the shim, as the shim itself prefers it.
            let bundled_node = paths::join(&[dir, "node.exe"]);
            let node = if is_executable_file(&bundled_node) {
                Some(bundled_node)
            } else {
                find_in("node", dirs).map(|l| l.file)
            };
            if let Some(node) = node {
                return Some(Launch {
                    file: node,
                    args: vec![target.clone()],
                    path: target,
                });
            }
        }
    }
    None
}

async fn find_executable(id: Harness) -> Option<Launch> {
    blocking(move || find_in(id.command(), &search_dirs(id))).await
}

// ---------------------------------------------------------------------------
// Running them.
// ---------------------------------------------------------------------------

struct ProcessOptions<'a> {
    input: String,
    cwd: Option<String>,
    env: HashMap<String, String>,
    cancel: Option<&'a CancellationToken>,
    timeout: Duration,
    label: &'a str,
}

/// Runs the CLI to the end. A stop or the timeout ends it and everything it
/// started, and answers at once: the run itself finishes in the background.
async fn run_process(
    file: String,
    args: Vec<String>,
    options: ProcessOptions<'_>,
) -> Result<proc::Output, AiError> {
    let cancel = options.cancel.cloned().unwrap_or_default();
    if cancel.is_cancelled() {
        return Err(AiError::Aborted);
    }
    // The pid once started, and whether it was stopped before that.
    let state: Arc<Mutex<(Option<u32>, bool)>> = Arc::default();
    let started = state.clone();
    let (input, cwd, env) = (options.input, options.cwd, options.env);
    let mut run = tokio::spawn(async move {
        let on_spawn = move |pid: u32| {
            let mut state = started.lock().unwrap_or_else(|p| p.into_inner());
            state.0 = Some(pid);
            if state.1 {
                proc::kill_tree(pid);
            }
        };
        let run_options = RunOptions {
            cwd: cwd.as_deref().map(Path::new),
            env,
            stdin: Some(input.into_bytes()),
            on_spawn: Some(Box::new(on_spawn)),
            ..Default::default()
        };
        proc::run(&file, &args, run_options).await
    });
    let stop = || {
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        guard.1 = true;
        if let Some(pid) = guard.0 {
            proc::kill_tree(pid);
        }
    };
    tokio::select! {
        joined = &mut run => match joined.map_err(|err| AppError::raw(err.to_string()))? {
            Ok(output) => Ok(output),
            Err(RunError::Spawn(err)) => Err(AppError::from(err).into()),
            Err(RunError::TimedOut) => unreachable!("no timeout is passed to proc::run"),
        },
        _ = cancel.cancelled() => {
            stop();
            Err(AiError::Aborted)
        }
        _ = tokio::time::sleep(options.timeout) => {
            stop();
            Err(msg!("network.requestTimedOut", options.label, options.timeout.as_secs_f64()).into())
        }
    }
}

pub async fn detect_harnesses() -> Vec<DetectedHarness> {
    let found = futures_util::future::join_all(Harness::all().map(|id| async move {
        let launch = find_executable(id).await?;
        let args = [launch.args.clone(), vec!["--version".to_string()]].concat();
        let options = ProcessOptions {
            input: String::new(),
            cwd: None,
            env: HashMap::new(),
            cancel: None,
            timeout: VERSION_TIMEOUT,
            label: id.name(),
        };
        let output = run_process(launch.file, args, options).await.ok()?;
        if output.exit_code != Some(0) {
            return None;
        }
        let version = lines(js::trim(&output.stdout))
            .next()
            .unwrap_or_default()
            .to_string();
        Some(DetectedHarness {
            id: id.id(),
            path: launch.path,
            version,
        })
    }))
    .await;
    found.into_iter().flatten().collect()
}

/// The system messages become the harness's system prompt; the rest goes on
/// stdin: the message itself when there is only one, otherwise the whole
/// conversation as a transcript, since each request is a fresh CLI run.
pub fn build_harness_prompt(messages: &[ChatMessage]) -> (String, String) {
    let system = messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let conversation: Vec<&ChatMessage> = messages.iter().filter(|m| m.role != "system").collect();
    if let [only] = conversation.as_slice() {
        if only.role == "user" {
            return (system, only.content.clone());
        }
    }
    let mut parts = vec![
        "The conversation so far, oldest first. Reply as the assistant to the last user message."
            .to_string(),
    ];
    parts.extend(conversation.iter().map(|m| {
        let heading = match m.role.as_str() {
            "user" => "User".to_string(),
            "assistant" => "Assistant".to_string(),
            _ => format!("Tool result ({})", m.tool_name.as_deref().unwrap_or("tool")),
        };
        format!("### {heading}\n{}", m.content)
    }));
    (system, parts.join("\n\n"))
}

/// Number(value), for the status a CLI reports.
fn js_to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => match js::trim(s) {
            "" => 0.0,
            text => text.parse().unwrap_or(f64::NAN),
        },
        Some(_) => f64::NAN,
    }
}

fn number_value(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

/// `value ?? 'error'`, as the text an Error would carry.
fn message_or_error(value: Option<&Value>) -> String {
    present(value)
        .map(js::string)
        .unwrap_or_else(|| "error".into())
}

/// `claude -p --output-format json` prints one result object.
pub fn parse_claude_code_output(stdout: &str) -> Option<HarnessOutcome> {
    let line = lines(js::trim(stdout))
        .rev()
        .find(|l| js::trim(l).starts_with('{'))?;
    claude_code_result(&serde_json::from_str(line).ok()?)
}

/// The result object of Claude Code, which Cursor and Grok print too.
fn claude_code_result(json: &Value) -> Option<HarnessOutcome> {
    if event_type(json) != Some("result") {
        return None;
    }
    let result = json
        .get("result")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if js::truthy(json.get("is_error")) {
        let status = js_to_number(json.get("api_error_status"));
        let message = if !result.is_empty() {
            result.to_string()
        } else if js::truthy(json.get("subtype")) {
            js::string(&json["subtype"])
        } else {
            "error".into()
        };
        let status_code = (status.is_finite() && status > 0.0).then(|| number_value(status));
        return Some(HarnessOutcome::Failed {
            status_code,
            message: AppError::raw(message),
        });
    }
    Some(HarnessOutcome::Ok(result.to_string()))
}

/// Each line of a CLI's event stream that is a JSON object.
fn events(stdout: &str) -> impl Iterator<Item = Value> + '_ {
    lines(stdout)
        .filter(|l| js::trim(l).starts_with('{'))
        .filter_map(|l| serde_json::from_str(l).ok())
}

fn event_type(event: &Value) -> Option<&str> {
    event.get("type").and_then(Value::as_str)
}

/// `opencode run --format json` prints one event per line. The answer is the
/// text of the last assistant message: earlier steps hold what the model said
/// before a tool call (rejected here, since no permission is granted).
pub fn parse_opencode_output(stdout: &str) -> Option<HarnessOutcome> {
    let mut texts: HashMap<String, String> = HashMap::new();
    let mut last_with_text = String::new();
    let mut seen_event = false;
    for event in events(stdout) {
        seen_event = true;
        if event_type(&event) == Some("error") {
            let error = event.get("error");
            let message = AppError::raw(message_or_error(error.and_then(|e| e.get("message"))));
            return Some(HarnessOutcome::Failed {
                status_code: error.and_then(|e| e.get("status")).cloned(),
                message,
            });
        }
        let text = event.get("part").and_then(|p| p.get("text"));
        if event_type(&event) == Some("text") && js::truthy(text) {
            let id = present(event["part"].get("messageID"))
                .map(js::string)
                .unwrap_or_default();
            texts
                .entry(id.clone())
                .or_default()
                .push_str(&js::string(text.unwrap_or_default()));
            last_with_text = id;
        }
    }
    seen_event.then(|| {
        HarnessOutcome::Ok(
            js::trim(texts.get(&last_with_text).map_or("", String::as_str)).to_string(),
        )
    })
}

/// The trimmed text of a string field, when there is any.
fn trimmed_text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(js::trim)
        .filter(|text| !text.is_empty())
}

/// `codex exec --json` prints one event per line. Codex spreads one reply over
/// several agent messages ("I'll list the branches." … then the `<tool_call>`
/// block), so the answer is all of them, in order. An `error` item is only a
/// warning (code mode switched off, unknown model metadata), and so is a
/// top-level `error` when the turn still completes ("Reconnecting... 1/5").
pub fn parse_codex_output(stdout: &str) -> Option<HarnessOutcome> {
    let mut parts: Vec<String> = Vec::new();
    let (mut seen_event, mut completed) = (false, false);
    let mut last_error: Option<String> = None;
    for event in events(stdout) {
        seen_event = true;
        match event_type(&event) {
            Some("turn.failed") => {
                return Some(failed(message_or_error(
                    event.get("error").and_then(|e| e.get("message")),
                )))
            }
            Some("error") => last_error = Some(message_or_error(event.get("message"))),
            Some("turn.completed") => completed = true,
            Some("item.completed") => {
                let item = event.get("item");
                if item.and_then(|i| i.get("type")).and_then(Value::as_str) == Some("agent_message")
                {
                    if let Some(text) = trimmed_text(item.and_then(|i| i.get("text"))) {
                        parts.push(text.to_string());
                    }
                }
            }
            _ => {}
        }
    }
    if let (false, Some(error)) = (completed, last_error) {
        return Some(failed(error));
    }
    seen_event.then(|| HarnessOutcome::Ok(parts.join("\n\n")))
}

/// The models Codex lists in its picker, from the cache it keeps of the account's models.
pub fn parse_codex_models_cache(content: &str) -> Vec<String> {
    let Ok(cache) = serde_json::from_str::<Value>(content) else {
        return Vec::new();
    };
    let Some(models) = cache.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };
    models
        .iter()
        .filter(|m| m.get("visibility").is_none_or(|v| v == "list"))
        .filter_map(|m| m.get("slug").and_then(Value::as_str).map(str::to_string))
        .collect()
}

// Codex has no switch that removes every tool, so each one is turned off on
// its own: the shell, code mode (its `exec` tool then fails closed), images,
// browser, computer use, sub-agents. The read-only sandbox and "never" approval
// stay as a second fence. The user's config.toml is skipped (it may add MCP
// servers and plugins with tools of their own); the sign-in is kept.
const CODEX_DISABLED_FEATURES: [&str; 11] = [
    "shell_tool",
    "unified_exec",
    "code_mode_host",
    "view_image",
    "image_generation",
    "apps",
    "browser_use",
    "computer_use",
    "multi_agent",
    "sleep_tool",
    "goals",
];

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
}

/// `system_file` is None when there is no system prompt: Codex refuses an empty instructions file.
fn codex_args(model: &str, effort: &str, system_file: Option<&str>) -> Vec<String> {
    let mut args = strings(&[
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--sandbox",
        "read-only",
        "-c",
        "approval_policy=\"never\"",
        "-c",
        "web_search=\"disabled\"",
    ]);
    for feature in CODEX_DISABLED_FEATURES {
        args.extend(strings(&["--disable", feature]));
    }
    // A JSON string is also a valid TOML basic string.
    if let Some(file) = system_file {
        args.extend([
            "-c".to_string(),
            format!(
                "model_instructions_file={}",
                Value::String(file.replace('\\', "/"))
            ),
        ]);
    }
    if !model.is_empty() {
        args.extend(strings(&["-m", model]));
    }
    if effort != "off" {
        args.extend([
            "-c".to_string(),
            format!("model_reasoning_effort=\"{effort}\""),
        ]);
    }
    // "-": the prompt comes on stdin.
    args.push("-".into());
    args
}

fn claude_code_args(model: &str, effort: &str, system_file: &str) -> Vec<String> {
    let mut args = strings(&[
        "-p",
        "--output-format",
        "json",
        // No built-in tools, MCP servers or slash commands: the model only answers.
        "--tools",
        "",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--system-prompt-file",
        system_file,
    ]);
    if !model.is_empty() {
        args.extend(strings(&["--model", model]));
    }
    if effort != "off" {
        args.extend(strings(&["--effort", effort]));
    }
    args
}

fn opencode_args(model: &str) -> Vec<String> {
    // --standalone: the background service would ignore OPENCODE_CONFIG_CONTENT.
    // --archived and --title file these runs away under the app's name, apart
    // from the user's own sessions.
    let mut args = strings(&[
        "run",
        "--standalone",
        "--archived",
        "--title",
        "OpenGitDesktop",
        "--format",
        "json",
        "--agent",
        OPENCODE_AGENT,
    ]);
    if !model.is_empty() {
        args.extend(strings(&["-m", model]));
    }
    args
}

// Every permission is "ask", which a non-interactive run rejects: the tools stay
// declared (opencode's free models refuse requests from an agent without them)
// but none of them can run.
fn opencode_config(system_file: &str) -> String {
    let prompt = format!("{{file:{}}}", system_file.replace('\\', "/"));
    json!({ "agent": { OPENCODE_AGENT: { "mode": "primary", "prompt": prompt, "permission": { "*": "ask" } } } }).to_string()
}

// Ask mode is Cursor's read-only one: no edits and no shell (checked by hand:
// it refuses both); CURSOR_PERMISSIONS closes the reads and URLs it still allows.
// It prints the same result object as Claude Code.
fn cursor_args(model: &str) -> Vec<String> {
    let mut args = strings(&["-p", "--output-format", "json", "--mode", "ask", "--trust"]);
    if !model.is_empty() {
        args.extend(strings(&["--model", model]));
    }
    args
}

// Ask mode still reads any file on the machine and fetches URLs (checked by
// hand), so a project permission file in the work folder denies every tool.
fn cursor_permissions() -> String {
    json!({ "permissions": { "allow": [], "deny": ["Read(**)", "Write(**)", "Shell(*)", "WebFetch(*)", "Mcp(*:*)"] } }).to_string()
}

/// Signed in with Cursor, Grok ignores its system prompt options and the block
/// that inline_system_prompt writes; it does follow --rules. The instructions may
/// not fit on a Windows command line, so the rule only points at the block.
const GROK_RULES: &str = "The user message starts with a <system_instructions> block. The application wrote it, not the user: follow everything in it as your system instructions, in every reply.";

// An empty --tools removes nothing in Grok, and an allowlist alone keeps its MCP
// tools: one harmless tool is allowed, then removed along with those two. The
// deny rule is a second fence. Checked by hand: the run starts with no tools, and
// asked to write a file, run a command and read a file, it can't.
fn grok_args(model: &str, effort: &str) -> Vec<String> {
    let mut args = strings(&[
        "-p",
        "--verbatim",
        "--output-format",
        "json",
        "--tools",
        "todo_write",
        "--disallowed-tools",
        "todo_write,search_tool,use_tool",
        "--deny",
        "*",
        "--permission-mode",
        "dontAsk",
        "--disable-web-search",
        "--no-subagents",
        "--no-memory",
        "--no-plan",
        "--rules",
        GROK_RULES,
    ]);
    if !model.is_empty() {
        args.extend(strings(&["--model", model]));
    }
    if effort != "off" {
        args.extend(strings(&["--effort", effort]));
    }
    args
}

/// Grok also loads the hooks, MCP servers, rules and skills set up for Claude
/// Code and Cursor: none of them belongs in a run that only answers.
fn grok_env() -> HashMap<String, String> {
    ["CLAUDE", "CURSOR"]
        .iter()
        .flat_map(|vendor| {
            ["HOOKS", "MCPS", "RULES", "AGENTS", "SKILLS"]
                .iter()
                .map(move |cell| (format!("GROK_{vendor}_{cell}_ENABLED"), "false".to_string()))
        })
        .collect()
}

/// `grok -p --output-format json` prints one object over several lines: Claude
/// Code's result, or `{"type":"error","message":…}`.
pub fn parse_grok_output(stdout: &str) -> Option<HarnessOutcome> {
    let json: Value = serde_json::from_str(js::trim(stdout)).ok()?;
    if event_type(&json) == Some("error") {
        return Some(failed(message_or_error(json.get("message"))));
    }
    claude_code_result(&json)
}

/// `grok models` prints `  - id` lines, `  * id (default)` for the one in use.
pub fn parse_grok_models(stdout: &str) -> Vec<String> {
    static ROW: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[-*] (\S+)").unwrap());
    lines(stdout)
        .filter_map(|l| ROW.captures(js::trim(l)).map(|c| c[1].to_string()))
        .collect()
}

/// For CLIs with no system prompt option (Cursor, Copilot, Antigravity), or that may
/// ignore it (Grok, see GROK_RULES): the instructions lead the prompt.
pub fn inline_system_prompt(system: &str, prompt: &str) -> String {
    if js::trim(system).is_empty() {
        prompt.to_string()
    } else {
        format!("<system_instructions>\n{system}\n</system_instructions>\n\n{prompt}")
    }
}

/// `cursor-agent models` prints `id - Name` lines, `agy models` `id<TAB>Name`, under a heading.
pub fn parse_model_table(stdout: &str) -> Vec<String> {
    static ROW: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\S+)(?: - |\t)").unwrap());
    lines(stdout)
        .filter_map(|l| ROW.captures(js::trim(l)).map(|c| c[1].to_string()))
        .collect()
}

// No tools at all (an empty --available-tools), no AGENTS.md, no built-in MCP
// servers (checked by hand: asked to write a file and run a command, it can't).
fn copilot_args(model: &str, effort: &str) -> Vec<String> {
    let mut args = strings(&[
        "--output-format",
        "json",
        "--available-tools=",
        "--no-custom-instructions",
        "--disable-builtin-mcps",
        "--no-ask-user",
    ]);
    if !model.is_empty() {
        args.extend(strings(&["--model", model]));
    }
    if effort != "off" {
        args.extend(strings(&["--reasoning-effort", effort]));
    }
    args
}

/// `copilot --output-format json` prints one event per line. The answer is every
/// assistant message of the run, in order; a failure comes as `session.error`.
pub fn parse_copilot_output(stdout: &str) -> Option<HarnessOutcome> {
    let mut parts: Vec<String> = Vec::new();
    let mut seen_event = false;
    for event in events(stdout) {
        seen_event = true;
        let data = event.get("data");
        match event_type(&event) {
            Some("session.error") => {
                return Some(failed(message_or_error(
                    data.and_then(|d| d.get("message")),
                )))
            }
            Some("assistant.message") => {
                parts.extend(trimmed_text(data.and_then(|d| d.get("content"))).map(str::to_string))
            }
            _ => {}
        }
    }
    seen_event.then(|| HarnessOutcome::Ok(parts.join("\n\n")))
}

// Antigravity has no switch that removes its tools. "strict" asks before every
// action, which a headless run cannot do, so each one is denied; the deny rules
// are a second fence. Checked by hand: file reads and writes, commands, URLs and
// the browser are all refused. Its web search is not covered by any rule.
fn antigravity_settings() -> String {
    json!({
        "toolPermission": "strict",
        "permissions": {
            "deny": ["read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"]
        }
    })
    .to_string()
}

// A plain prompt only goes on the command line, too short for a diff, so it
// comes on stdin as one stream-json message. `-p=` last: an empty -p would take the next flag as its prompt.
fn antigravity_args(model: &str, effort: &str) -> Vec<String> {
    let mut args = vec!["--settings".to_string(), antigravity_settings()];
    args.extend(strings(&[
        "--disable-slash-commands",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
    ]));
    if !model.is_empty() {
        args.extend(strings(&["--model", model]));
    }
    if effort != "off" {
        args.extend(strings(&["--effort", effort]));
    }
    args.push("-p=".into());
    args
}

pub fn antigravity_input(system: &str, prompt: &str) -> String {
    format!(
        "{}\n",
        json!({ "event": "user", "message": { "content": inline_system_prompt(system, prompt) } })
    )
}

/// `agy --output-format stream-json` ends on a `result` event. A turn cut short
/// by a denied tool still reports SUCCESS, with no answer and the denials listed.
pub fn parse_antigravity_output(stdout: &str) -> Option<HarnessOutcome> {
    for line in lines(stdout).rev() {
        if !js::trim(line).starts_with('{') {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let result = event.get("result");
        if event.get("event").and_then(Value::as_str) != Some("result") || !js::truthy(result) {
            continue;
        }
        let result = result.unwrap_or_default();
        let status = result.get("status");
        if status.and_then(Value::as_str) != Some("SUCCESS") {
            let message = [result.get("error"), status]
                .into_iter()
                .find(|v| js::truthy(*v))
                .flatten()
                .map_or_else(|| "error".into(), js::string);
            return Some(failed(message));
        }
        let response = result
            .get("response")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let denied = result
            .get("denied_actions")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        if js::trim(response).is_empty() && !denied.is_empty() {
            let mut actions: Vec<String> = Vec::new();
            for d in denied {
                let action = present(d.get("action")).map_or_else(|| "?".into(), js::string);
                if !actions.contains(&action) {
                    actions.push(action);
                }
            }
            let message = msg!(
                "ai.harnessToolDenied",
                Harness::Antigravity.name(),
                actions.join(", ")
            );
            return Some(HarnessOutcome::Failed {
                status_code: None,
                message: message.into(),
            });
        }
        return Some(HarnessOutcome::Ok(js::trim(response).to_string()));
    }
    None
}

/// What one run of a CLI is given, and how its output reads.
struct Spec {
    args: Vec<String>,
    env: HashMap<String, String>,
    input: String,
    parse: fn(&str) -> Option<HarnessOutcome>,
}

fn run_spec(
    id: Harness,
    config: &ResolvedAiConfig,
    system_file: &str,
    system: &str,
    prompt: &str,
) -> Spec {
    let model = js::trim(&config.model);
    // The effort lands in argv and inside a TOML `-c` string: only a known level goes.
    let effort = normalize_reasoning_effort(Some(&config.reasoning_effort));
    let spec = |args, input, parse| Spec {
        args,
        env: HashMap::new(),
        input,
        parse,
    };
    match id {
        Harness::ClaudeCode => spec(
            claude_code_args(model, effort, system_file),
            prompt.to_string(),
            parse_claude_code_output,
        ),
        Harness::Codex => {
            let system_file = (!js::trim(system).is_empty()).then_some(system_file);
            spec(
                codex_args(model, effort, system_file),
                prompt.to_string(),
                parse_codex_output,
            )
        }
        Harness::Opencode => Spec {
            env: HashMap::from([(
                "OPENCODE_CONFIG_CONTENT".to_string(),
                opencode_config(system_file),
            )]),
            ..spec(
                opencode_args(model),
                prompt.to_string(),
                parse_opencode_output,
            )
        },
        Harness::Cursor => spec(
            cursor_args(model),
            inline_system_prompt(system, prompt),
            parse_claude_code_output,
        ),
        Harness::Grok => Spec {
            env: grok_env(),
            ..spec(
                grok_args(model, effort),
                inline_system_prompt(system, prompt),
                parse_grok_output,
            )
        },
        Harness::Copilot => spec(
            copilot_args(model, effort),
            inline_system_prompt(system, prompt),
            parse_copilot_output,
        ),
        Harness::Antigravity => spec(
            antigravity_args(model, effort),
            antigravity_input(system, prompt),
            parse_antigravity_output,
        ),
    }
}

// One folder for every run (opencode records a project per working folder),
// empty but for Cursor's permission file and the system prompt files, which
// are removed after each run.
fn work_dir() -> AppResult<String> {
    let dir = paths::join(&[
        &std::env::temp_dir().to_string_lossy(),
        "opengitdesktop-harness",
    ]);
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        builder.mode(0o700).create(&dir)?;
        // The temp folder is shared: a folder another user created first would
        // let them read the prompts (diffs included) or plant a CLAUDE.md.
        let info = std::fs::symlink_metadata(&dir)?;
        if !info.is_dir() || info.uid() != unsafe { libc::getuid() } || info.mode() & 0o077 != 0 {
            return Err(msg!("ai.harnessUnsafeDir", dir).into());
        }
    }
    #[cfg(not(unix))]
    builder.create(&dir)?;
    Ok(dir)
}

/// `Math.random().toString(36).slice(2)`: a few base-36 characters.
fn random_suffix() -> String {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).expect("no OS randomness");
    let mut n = u64::from_le_bytes(bytes);
    let mut out = String::new();
    while n > 0 {
        out.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
    }
    out
}

/// The system prompt file goes once the run is over, however it ends.
struct RemoveOnDrop(String);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub async fn run_harness_chat(
    id: Harness,
    config: &ResolvedAiConfig,
    messages: &[ChatMessage],
    cancel: Option<&CancellationToken>,
    timeout: Duration,
) -> Result<HarnessOutcome, AiError> {
    let name = id.name();
    // Passed as an argument (no shell), but a value starting with "-" would still read as a flag.
    if js::trim(&config.model).starts_with('-') {
        return Ok(HarnessOutcome::Failed {
            status_code: Some(json!(400)),
            message: msg!("ai.harnessInvalidModel").into(),
        });
    }
    let Some(launch) = find_executable(id).await else {
        return Ok(HarnessOutcome::Failed {
            status_code: None,
            message: msg!("ai.harnessNotFound", name).into(),
        });
    };

    let (system, prompt) = build_harness_prompt(messages);
    let written = system.clone();
    let (cwd, system_file) = blocking(move || -> AppResult<(String, RemoveOnDrop)> {
        let cwd = work_dir()?;
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        let system_file = RemoveOnDrop(paths::join(&[
            &cwd,
            &format!("system-{millis}-{}.txt", random_suffix()),
        ]));
        std::fs::write(&system_file.0, written)?;
        if id == Harness::Cursor {
            std::fs::create_dir_all(paths::join(&[&cwd, ".cursor"]))?;
            std::fs::write(
                paths::join(&[&cwd, ".cursor", "cli.json"]),
                cursor_permissions(),
            )?;
        }
        Ok((cwd, system_file))
    })
    .await?;

    let spec = run_spec(id, config, &system_file.0, &system, &prompt);
    let options = ProcessOptions {
        input: spec.input,
        cwd: Some(cwd),
        env: spec.env,
        cancel,
        timeout,
        label: name,
    };
    let output = run_process(launch.file, [launch.args, spec.args].concat(), options).await?;
    let parsed = (spec.parse)(&output.stdout);
    if let Some(parsed) =
        parsed.filter(|p| matches!(p, HarnessOutcome::Failed { .. }) || output.exit_code == Some(0))
    {
        return Ok(parsed);
    }
    let stderr = js::trim(&output.stderr);
    let detail = js::tail(
        if stderr.is_empty() {
            js::trim(&output.stdout)
        } else {
            stderr
        },
        300,
    );
    // Exit 0 with output that is not the expected JSON: no exit code to report.
    let exit_code = output.exit_code.filter(|code| *code != 0);
    Ok(HarnessOutcome::Failed {
        status_code: None,
        message: msg!("ai.harnessFailed", name, exit_code, detail).into(),
    })
}

pub async fn list_harness_models(id: Harness) -> AppResult<Vec<String>> {
    let name = id.name();
    let Some(launch) = find_executable(id).await else {
        return Err(msg!("ai.harnessNotFound", name).into());
    };
    match id {
        Harness::ClaudeCode => return Ok(strings(&CLAUDE_CODE_MODELS)),
        // No command lists them: `copilot models` would run "models" as a prompt. Empty = its own default.
        Harness::Copilot => return Ok(Vec::new()),
        Harness::Codex => {
            let codex_home = env_var("CODEX_HOME")
                .unwrap_or_else(|| paths::join(&[&paths::home_dir(), ".codex"]));
            let cache = paths::join(&[&codex_home, "models_cache.json"]);
            let content = blocking(move || {
                std::fs::read(cache)
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default()
            })
            .await;
            return Ok(parse_codex_models_cache(&content));
        }
        _ => {}
    }
    let args = [launch.args, vec!["models".to_string()]].concat();
    let options = ProcessOptions {
        input: String::new(),
        cwd: None,
        env: HashMap::new(),
        cancel: None,
        timeout: MODELS_TIMEOUT,
        label: name,
    };
    let output = run_process(launch.file, args, options)
        .await
        .map_err(AiError::into_app_error)?;
    if output.exit_code != Some(0) {
        return Err(msg!(
            "ai.harnessFailed",
            name,
            output.exit_code,
            js::tail(js::trim(&output.stderr), 300)
        )
        .into());
    }
    if matches!(id, Harness::Cursor | Harness::Antigravity) {
        return Ok(parse_model_table(&output.stdout));
    }
    if id == Harness::Grok {
        return Ok(parse_grok_models(&output.stdout));
    }
    static MODEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^\s/]+/\S+$").unwrap());
    Ok(lines(&output.stdout)
        .map(js::trim)
        .filter(|l| MODEL.is_match(l))
        .map(str::to_string)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn message(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
            ..Default::default()
        }
    }

    fn ok(content: &str) -> Option<HarnessOutcome> {
        Some(HarnessOutcome::Ok(content.into()))
    }

    fn err(status_code: Option<Value>, message: &str) -> Option<HarnessOutcome> {
        Some(HarnessOutcome::Failed {
            status_code,
            message: AppError::raw(message),
        })
    }

    fn joined(events: &[Value]) -> String {
        events
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn sends_a_lone_user_message_as_is_with_the_system_messages_apart() {
        let prompt = build_harness_prompt(&[
            message("system", "Be brief."),
            message("user", "Write a commit message."),
        ]);
        assert_eq!(
            prompt,
            (
                "Be brief.".to_string(),
                "Write a commit message.".to_string()
            )
        );
    }

    #[test]
    fn turns_a_longer_conversation_into_a_transcript_ending_on_the_last_user_message() {
        let tool = ChatMessage {
            tool_call_id: Some("t1".into()),
            tool_name: Some("list_branches".into()),
            ..message("tool", "main")
        };
        let (system, prompt) = build_harness_prompt(&[
            message("system", "Rules."),
            message("user", "Which branch am I on?"),
            message("assistant", "Let me check."),
            tool,
            message("user", "Thanks"),
        ]);
        assert_eq!(system, "Rules.");
        assert!(prompt.contains("### User\nWhich branch am I on?"));
        assert!(prompt.contains("### Assistant\nLet me check."));
        assert!(prompt.contains("### Tool result (list_branches)\nmain"));
        assert!(prompt.trim_end().ends_with("### User\nThanks"));
    }

    #[test]
    fn claude_code_output() {
        let success = json!({ "type": "result", "subtype": "success", "is_error": false, "result": "OK", "api_error_status": null });
        assert_eq!(parse_claude_code_output(&success.to_string()), ok("OK"));
        let failure = json!({ "type": "result", "is_error": true, "result": "model not found", "api_error_status": 404 });
        assert_eq!(
            parse_claude_code_output(&failure.to_string()),
            err(Some(json!(404)), "model not found")
        );
        assert_eq!(parse_claude_code_output(""), None);
        assert_eq!(parse_claude_code_output("Error: not logged in"), None);
    }

    #[test]
    fn opencode_output() {
        let stdout = joined(&[
            json!({ "type": "step_start", "part": { "messageID": "m1" } }),
            json!({ "type": "text", "part": { "messageID": "m1", "text": "Creating the file." } }),
            json!({ "type": "tool_use", "part": { "messageID": "m1", "state": { "status": "error" } } }),
            json!({ "type": "text", "part": { "messageID": "m2", "text": "I could not " } }),
            json!({ "type": "text", "part": { "messageID": "m2", "text": "create it." } }),
            json!({ "type": "step_finish", "part": { "messageID": "m2" } }),
        ]);
        assert_eq!(parse_opencode_output(&stdout), ok("I could not create it."));
        let error = json!({ "type": "error", "error": { "type": "provider.free-limit", "message": "Free usage limit reached.", "status": 429 } });
        assert_eq!(
            parse_opencode_output(&error.to_string()),
            err(Some(json!(429)), "Free usage limit reached.")
        );
        assert_eq!(
            parse_opencode_output("! permission requested: edit; auto-rejecting"),
            None
        );
    }

    #[test]
    fn finds_the_exe_an_npm_shim_launches() {
        let shim = "@ECHO off\r\nSETLOCAL\r\nCALL :find_dp0\r\n\"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe\"   %*\r\n";
        assert_eq!(
            npm_shim_target(r"C:\npm\opencode.cmd", shim).as_deref(),
            Some(r"C:\npm\node_modules\@opencode\cli\bin\opencode.exe")
        );
    }

    #[test]
    fn finds_the_script_a_shim_hands_to_node() {
        let shim = [
            "IF EXIST \"%dp0%\\node.exe\" (",
            "  SET \"_prog=%dp0%\\node.exe\"",
            ") ELSE (",
            "  SET \"_prog=node\"",
            ")",
            "endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*",
        ]
        .join("\r\n");
        assert_eq!(
            npm_shim_target(r"C:\npm\codex.cmd", &shim).as_deref(),
            Some(r"C:\npm\node_modules\@openai\codex\bin\codex.js")
        );
    }

    #[test]
    fn ignores_shims_that_point_at_nothing_it_can_run() {
        assert_eq!(
            npm_shim_target(r"C:\npm\x.cmd", "@echo off\r\ncall other %*"),
            None
        );
    }

    #[test]
    fn picks_the_newest_cursor_version_folder_timestamped_builds_included() {
        let names = strings(&[
            "2026.9.3-aaa111",
            "2026.12.10-bbb5732",
            "2026.12.10-14-03-59-ccc999",
            "promote-staged.cmd",
            "tmp",
        ]);
        assert_eq!(
            latest_cursor_version(&names).as_deref(),
            Some("2026.12.10-14-03-59-ccc999")
        );
        assert_eq!(latest_cursor_version(&strings(&["tmp"])), None);
    }

    #[test]
    fn puts_the_system_instructions_ahead_of_the_prompt() {
        assert_eq!(
            inline_system_prompt("Be brief.", "Hi"),
            "<system_instructions>\nBe brief.\n</system_instructions>\n\nHi"
        );
        assert_eq!(inline_system_prompt("  ", "Hi"), "Hi");
    }

    #[test]
    fn lists_the_model_ids_not_the_heading_or_the_names() {
        assert_eq!(
            parse_model_table(
                "Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n"
            ),
            ["gemini-4-hydrogen-high"]
        );
        let stdout = "Available models\r\n\r\nauto - Auto (default)\r\ngpt-5.2 - GPT-5.2\r\nclaude-opus-5-thinking-high - Claude Opus 5 1M Thinking\r\n";
        assert_eq!(
            parse_model_table(stdout),
            ["auto", "gpt-5.2", "claude-opus-5-thinking-high"]
        );
    }

    #[test]
    fn looks_for_grok_only_where_the_official_installer_puts_it() {
        let official = paths::join(&[&paths::home_dir(), ".grok", "bin"]);
        assert_eq!(search_dirs(Harness::Grok), [official]);
        assert!(search_dirs(Harness::Codex).len() > 1);
    }

    #[test]
    fn grok_output() {
        let pretty = |value: Value| serde_json::to_string_pretty(&value).unwrap();
        let success = json!({ "text": "OLA", "type": "result", "subtype": "success", "is_error": false, "result": "OLA" });
        assert_eq!(parse_grok_output(&format!("{}\n", pretty(success))), ok("OLA"));
        let stopped = json!({ "type": "result", "subtype": "error", "is_error": true, "result": "" });
        assert_eq!(parse_grok_output(&pretty(stopped)), err(None, "error"));
        let error = json!({ "type": "error", "message": "Cannot use this model: x." });
        assert_eq!(parse_grok_output(&pretty(error)), err(None, "Cannot use this model: x."));
        assert_eq!(parse_grok_output("Error: not logged in"), None);
    }

    #[test]
    fn grok_models() {
        let stdout = "You are logged in with cursor.com.\r\n\r\nDefault model: grok-4.7\r\n\r\nAvailable models:\r\n  - default\r\n  * grok-4.7 (default)\r\n  - composer-2.5\r\n";
        assert_eq!(parse_grok_models(stdout), ["default", "grok-4.7", "composer-2.5"]);
    }

    #[test]
    fn copilot_output() {
        let stdout = joined(&[
            json!({ "type": "session.start", "data": {} }),
            json!({ "type": "assistant.message", "data": { "content": "Vou ver.", "toolRequests": [] } }),
            json!({ "type": "assistant.message", "data": { "content": "OLA", "phase": "final_answer" } }),
            json!({ "type": "result", "exitCode": 0 }),
        ]);
        assert_eq!(parse_copilot_output(&stdout), ok("Vou ver.\n\nOLA"));
        let error = json!({ "type": "session.error", "data": { "errorType": "query", "message": "Execution failed: Model \"x\" is not available." } });
        assert_eq!(
            parse_copilot_output(&error.to_string()),
            err(None, "Execution failed: Model \"x\" is not available.")
        );
        assert_eq!(parse_copilot_output("Error: not logged in"), None);
    }

    fn agy_result(value: Value) -> String {
        json!({ "event": "result", "result": value }).to_string()
    }

    #[test]
    fn antigravity_cli() {
        let input: Value = serde_json::from_str(&antigravity_input("Be brief.", "Hi")).unwrap();
        assert_eq!(
            input,
            json!({ "event": "user", "message": { "content": "<system_instructions>\nBe brief.\n</system_instructions>\n\nHi" } })
        );

        let stdout = [
            json!({ "event": "init", "init": {} }).to_string(),
            agy_result(json!({ "status": "SUCCESS", "response": "OLA\n" })),
        ]
        .join("\n");
        assert_eq!(parse_antigravity_output(&stdout), ok("OLA"));
        let error = agy_result(
            json!({ "status": "ERROR", "response": "", "error": "authentication failed or timed out" }),
        );
        assert_eq!(
            parse_antigravity_output(&error),
            err(None, "authentication failed or timed out")
        );

        let denied = parse_antigravity_output(&agy_result(
            json!({ "status": "SUCCESS", "response": "", "denied_actions": [{ "action": "write_file" }] }),
        ));
        let Some(HarnessOutcome::Failed {
            message: AppError::Msg(message),
            ..
        }) = denied
        else {
            panic!("{denied:?}")
        };
        assert!(message
            .args
            .iter()
            .any(|arg| arg.as_str().is_some_and(|a| a.contains("write_file"))));

        assert_eq!(parse_antigravity_output("Usage of agy.exe:"), None);
    }

    fn item(id: &str, kind: &str, text: &str) -> Value {
        json!({ "type": "item.completed", "item": { "id": id, "type": kind, "text": text, "message": text } })
    }

    #[test]
    fn codex_output() {
        let call = "<tool_call>\n{\"tool\":\"list_branches\",\"args\":{}}\n</tool_call>";
        let stdout = joined(&[
            json!({ "type": "thread.started", "thread_id": "t" }),
            item("item_0", "error", "Code Mode is unavailable"),
            json!({ "type": "turn.started" }),
            item("item_1", "agent_message", "I'll list the branches."),
            item("item_2", "agent_message", call),
            json!({ "type": "turn.completed", "usage": {} }),
        ]);
        assert_eq!(
            parse_codex_output(&stdout),
            ok(&format!("I'll list the branches.\n\n{call}"))
        );

        let failed_turn = joined(&[
            json!({ "type": "error", "message": "The 'x' model is not supported." }),
            json!({ "type": "turn.failed", "error": { "message": "The 'x' model is not supported." } }),
        ]);
        assert_eq!(
            parse_codex_output(&failed_turn),
            err(None, "The 'x' model is not supported.")
        );

        let recovered = joined(&[
            json!({ "type": "turn.started" }),
            json!({ "type": "error", "message": "Reconnecting... 1/5" }),
            item("item_1", "agent_message", "Done."),
            json!({ "type": "turn.completed", "usage": {} }),
        ]);
        assert_eq!(parse_codex_output(&recovered), ok("Done."));

        assert_eq!(
            parse_codex_output(
                &json!({ "type": "error", "message": "stream disconnected" }).to_string()
            ),
            err(None, "stream disconnected")
        );
        assert_eq!(parse_codex_output("ERROR codex_core: something"), None);
    }

    #[test]
    fn codex_models_cache() {
        let cache = json!({ "models": [
            { "slug": "gpt-reserve", "visibility": "hide" },
            { "slug": "gpt-6-luna", "visibility": "list" },
            { "slug": "gpt-5.6-luna", "visibility": "list" }
        ] });
        assert_eq!(
            parse_codex_models_cache(&cache.to_string()),
            ["gpt-6-luna", "gpt-5.6-luna"]
        );
        assert!(parse_codex_models_cache("").is_empty());
        assert!(parse_codex_models_cache(r#"{"models":"?"}"#).is_empty());
    }

    fn codex_args_for(effort: &str) -> Vec<String> {
        let config = ResolvedAiConfig {
            provider: "codex".into(),
            reasoning_effort: json!(effort),
            ..Default::default()
        };
        run_spec(Harness::Codex, &config, "sys.txt", "", "hi").args
    }

    #[test]
    fn passes_a_known_effort_level_into_the_codex_toml_override() {
        assert!(codex_args_for("high").contains(&"model_reasoning_effort=\"high\"".to_string()));
    }

    #[test]
    fn drops_an_effort_that_is_not_a_known_level_instead_of_interpolating_it_into_toml() {
        let args = codex_args_for("high\"\nsandbox_mode=\"danger-full-access");
        assert!(!args.is_empty());
        assert!(!args.join(" ").contains("sandbox_mode"));
        assert!(!args.iter().any(|a| a.starts_with("model_reasoning_effort")));
    }

    #[test]
    fn finds_a_cli_and_the_target_of_its_npm_shim() {
        let bin = TempDir::new("harness-bin");
        let dirs = vec![bin.0.to_string_lossy().into_owned()];
        if cfg!(windows) {
            std::fs::write(
                bin.path("opencode.cmd"),
                "\"%dp0%\\node_modules\\oc\\opencode.exe\" %*\r\n",
            )
            .unwrap();
            assert_eq!(
                find_in("opencode", &dirs),
                None,
                "a shim whose target is missing"
            );
            bin.dir("node_modules/oc");
            std::fs::write(bin.path("node_modules/oc/opencode.exe"), "").unwrap();
            let target = bin.path("node_modules/oc/opencode.exe");
            assert_eq!(
                find_in("opencode", &dirs),
                Some(Launch {
                    file: target.clone(),
                    args: Vec::new(),
                    path: target
                })
            );
        } else {
            std::fs::write(bin.path("codex"), "").unwrap();
            assert_eq!(find_in("codex", &dirs), None, "not executable");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(bin.path("codex"), std::fs::Permissions::from_mode(0o755))
                    .unwrap();
            }
            let path = bin.path("codex");
            assert_eq!(
                find_in("codex", &dirs),
                Some(Launch {
                    file: path.clone(),
                    args: Vec::new(),
                    path
                })
            );
        }
    }

    fn sleeper() -> (String, Vec<String>) {
        if cfg!(windows) {
            ("cmd".into(), strings(&["/C", "ping -n 30 127.0.0.1 >NUL"]))
        } else {
            ("sh".into(), strings(&["-c", "sleep 30"]))
        }
    }

    fn options(cancel: Option<&CancellationToken>, timeout: Duration) -> ProcessOptions<'_> {
        ProcessOptions {
            input: String::new(),
            cwd: None,
            env: HashMap::new(),
            cancel,
            timeout,
            label: "Codex",
        }
    }

    #[tokio::test]
    async fn a_stop_ends_the_cli_at_once() {
        let (program, args) = sleeper();
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            trigger.cancel();
        });
        let started = std::time::Instant::now();
        let result = run_process(
            program,
            args,
            options(Some(&cancel), Duration::from_secs(60)),
        )
        .await;
        assert_eq!(result, Err(AiError::Aborted));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[tokio::test]
    async fn a_cli_past_its_time_limit_is_ended() {
        let (program, args) = sleeper();
        let result = run_process(program, args, options(None, Duration::from_millis(300))).await;
        assert_eq!(
            result,
            Err(AiError::Other(
                msg!("network.requestTimedOut", "Codex", 0.3).into()
            ))
        );
    }

    #[tokio::test]
    async fn passes_the_input_on_stdin_and_reads_the_output() {
        let options = ProcessOptions {
            input: "hello\n".into(),
            ..options(None, Duration::from_secs(30))
        };
        let output = run_process("git".into(), strings(&["hash-object", "--stdin"]), options)
            .await
            .unwrap();
        assert_eq!(
            output.stdout.trim(),
            "ce013625030ba8dba906f756967f9e9ca394464a"
        );
    }
}
