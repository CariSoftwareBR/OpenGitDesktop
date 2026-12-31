//! Files that should not go into a commit: secrets by file name (.env,
//! private keys, credential stores) and by content (provider tokens in the
//! added lines). Findings never carry the secret itself, only where it is and
//! what it looks like, so nothing sensitive crosses IPC or reaches an AI
//! prompt. The UI applies the same rules in src/shared/sensitiveFiles.ts,
//! held together by test/fixtures/sharedRules.json.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

/// Upper bound on findings reported, so a dump of keys can't flood the dialog.
pub const MAX_SENSITIVE_FINDINGS: usize = 50;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(export))]
pub struct SensitiveFinding {
    pub path: String,
    #[cfg_attr(test, ts(type = "'envFile' | 'privateKeyFile' | 'sshKey' | 'keystore' | 'credentialsFile' | 'privateKey' | 'githubToken' | 'gitlabToken' | 'awsKey' | 'openaiKey' | 'anthropicKey' | 'googleKey' | 'slackToken' | 'stripeKey' | 'npmToken' | 'genericSecret'"))]
    pub kind: &'static str,
    /// 1-based line in the new file, for content findings.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub line: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExtraFile {
    pub path: String,
    pub content: String,
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid pattern")
}

// Templates meant to be committed: they document the variables, not the values.
static ENV_TEMPLATE: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)^\.env(\.[^.]+)*\.(example|sample|template|dist|defaults)$"));

type NameRule = (&'static str, fn(&str, &str) -> bool);

static NAME_PATTERNS: LazyLock<[Regex; 9]> = LazyLock::new(|| {
    [
        regex(r"(?i)^\.env(rc)?$"),
        regex(r"(?i)^\.env\..+"),
        regex(r"(?i)^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$"),
        regex(r"(?i)\.(pem|key|ppk)$"),
        regex(r"(?i)\.(p12|pfx|jks|keystore)$"),
        regex(r"(?i)^(\.git-credentials|\.netrc|_netrc|\.htpasswd|\.pgpass)$"),
        regex(r"(?i)^(credentials|secrets?)\.(json|ya?ml|toml|xml)$"),
        regex(r"(?i)^service[-_]?account.*\.json$"),
        // Terraform state holds every resource's secrets in plain text.
        regex(r"(?i)^(terraform\.tfstate(\.backup)?|\.dockercfg)$"),
    ]
});
static CLOUD_CONFIG: LazyLock<Regex> = LazyLock::new(|| regex(r"(?i)(^|/)\.(aws/credentials|kube/config)$"));

const NAME_RULES: [NameRule; 5] = [
    // .envrc: direnv's file, usually a list of `export TOKEN=…`.
    ("envFile", |name, _| (NAME_PATTERNS[0].is_match(name) || NAME_PATTERNS[1].is_match(name)) && !ENV_TEMPLATE.is_match(name)),
    ("sshKey", |name, _| NAME_PATTERNS[2].is_match(name)),
    ("privateKeyFile", |name, _| NAME_PATTERNS[3].is_match(name)),
    ("keystore", |name, _| NAME_PATTERNS[4].is_match(name)),
    ("credentialsFile", |name, path| NAME_PATTERNS[5..9].iter().any(|p| p.is_match(name)) || CLOUD_CONFIG.is_match(path)),
];

// Built from pieces so this file never contains a literal that a secret
// scanner (gitleaks, GitHub push protection, this module) would flag.
static PRIVATE_KEY_HEADER: LazyLock<Regex> = LazyLock::new(|| regex(&format!("-----BEGIN (?:[A-Z0-9]+ )*PRIVATE {}(?: BLOCK)?-----", "KEY")));
static PRIVATE_KEY_FOOTER: LazyLock<Regex> = LazyLock::new(|| regex(&format!("-----END (?:[A-Z0-9]+ )*PRIVATE {}(?: BLOCK)?-----", "KEY")));

// `\b` is ASCII here, as in JavaScript. Order matters: the first matching
// rule names the kind (sk-ant- before sk-).
static CONTENT_RULES: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    let mut rules = vec![("privateKey", PRIVATE_KEY_HEADER.clone())];
    rules.extend(
        [
            ("slackToken", r"(?-u:\b)hooks\.slack\.com/services/[A-Za-z0-9]+/[A-Za-z0-9]+/[A-Za-z0-9]{8,}"),
            // A JWT: base64url header and payload, both JSON objects ("eyJ" = '{"').
            ("genericSecret", r"(?-u:\b)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
            ("githubToken", r"(?-u:\b)(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})(?-u:\b)"),
            ("gitlabToken", r"(?-u:\b)glpat-[A-Za-z0-9_-]{20,}"),
            ("awsKey", r"(?-u:\b)(?:AKIA|ASIA)[0-9A-Z]{16}(?-u:\b)"),
            ("anthropicKey", r"(?-u:\b)sk-ant-[A-Za-z0-9_-]{32,}"),
            ("openaiKey", r"(?-u:\b)sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}"),
            ("googleKey", r"(?-u:\b)AIza[0-9A-Za-z_-]{35}(?-u:\b)"),
            ("slackToken", r"(?-u:\b)xox[abposr]-[0-9A-Za-z-]{10,}"),
            ("stripeKey", r"(?-u:\b)[sr]k_live_[0-9A-Za-z]{24,}"),
            ("npmToken", r"(?-u:\b)npm_[A-Za-z0-9]{36}(?-u:\b)"),
        ]
        .into_iter()
        .map(|(kind, pattern)| (kind, regex(pattern))),
    );
    rules
});

// The value test below drops the usual placeholders so a config template
// doesn't trip these.
static VALUE_RULES: LazyLock<[Regex; 3]> = LazyLock::new(|| {
    [
        // `password = "…"`, `apiKey: '…'`, `CLIENT_SECRET="…"`: a secret-ish
        // name assigned a quoted literal with no spaces.
        regex(r#"(?i)(?:pass(?:word|wd)?|secret|api[_-]?key|access[_-]?key|token|private[_-]?key)["']?\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]"#),
        // `DATABASE_PASSWORD=…`, `export API_TOKEN=…`: the unquoted .env /
        // shell form, the whole line (a diff marker allowed, two in a
        // conflict), so code like `x = y` is not it.
        regex(r#"^[+ -]{0,2}\s*(?:export\s+)?[A-Z0-9_]*(?:PASS(?:WORD|WD)?|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*=([^\s"'`()]{8,})\s*$"#),
        regex(r"(?i)(?-u:\b)Bearer\s+([A-Za-z0-9._~+/-]{16,}=*)"),
    ]
});

// A template or masked value anywhere, or a value that opens with a
// placeholder word: not one that merely contains it ("Real9PasswordExample").
static PLACEHOLDER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?i)^(?:example|changeme|change_me|placeholder|dummy|sample|your[_-])|<|>|\$\{|\{\{|%s|x{4,}|\*{3,}|\.{3}"));

fn looks_like_real_secret(value: &str) -> bool {
    if PLACEHOLDER.is_match(value) {
        return false;
    }
    let mut chars = value.chars();
    if let Some(first) = chars.next() {
        if value.chars().count() > 1 && chars.all(|c| c == first) {
            return false;
        }
    }
    // Real secrets mix letters and digits; words and identifiers rarely do.
    value.chars().any(|c| c.is_ascii_alphabetic()) && value.chars().any(|c| c.is_ascii_digit())
}

/// The name-based kind for a repository path, or None.
pub fn sensitive_file_kind(path: &str) -> Option<&'static str> {
    let normalized = path.replace('\\', "/");
    let name = normalized.rsplit('/').next().unwrap_or(&normalized);
    if name.to_lowercase().ends_with(".pub") {
        return None;
    }
    NAME_RULES.iter().find(|(_, test)| test(name, &normalized)).map(|(kind, _)| *kind)
}

/// The content-based kind found in one line of text, or None.
pub fn sensitive_line_kind(line: &str) -> Option<&'static str> {
    if let Some((kind, _)) = CONTENT_RULES.iter().find(|(_, pattern)| pattern.is_match(line)) {
        return Some(kind);
    }
    VALUE_RULES
        .iter()
        // Every match: a placeholder early in a minified line must not hide a real value after it.
        .flat_map(|rule| rule.captures_iter(line).filter_map(|c| c.get(1)).map(|m| m.as_str()))
        .any(looks_like_real_secret)
        .then_some("genericSecret")
}

/// One finding per (path, kind): the first line is enough to point at it.
#[derive(Default)]
struct FindingSet {
    seen: HashSet<(String, &'static str)>,
    items: Vec<SensitiveFinding>,
}

impl FindingSet {
    fn add(&mut self, path: &str, kind: &'static str, line: Option<usize>) {
        if self.items.len() >= MAX_SENSITIVE_FINDINGS || !self.seen.insert((path.to_string(), kind)) {
            return;
        }
        self.items.push(SensitiveFinding { path: path.to_string(), kind, line });
    }
}

/// `+++ b/path`, possibly C-quoted when the path has special characters.
fn diff_target_path(header: &str) -> Option<String> {
    let mut raw = header.get(4..).unwrap_or_default().trim().to_string();
    if raw == "/dev/null" {
        return None;
    }
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        static ESCAPED: LazyLock<Regex> = LazyLock::new(|| regex(r#"\\(["\\])"#));
        raw = ESCAPED.replace_all(&raw[1..raw.len() - 1], "$1").into_owned();
    }
    Some(raw.strip_prefix("b/").map(str::to_string).unwrap_or(raw))
}

/// What is left of the hunk being read, from its `@@ -a,b +c,d @@`. Inside it
/// `--- x` is a removed line `-- x` (an SQL comment), not a file header.
#[derive(Default)]
struct HunkLines {
    old: usize,
    new: usize,
}

impl HunkLines {
    fn start(header: &str) -> Self {
        static COUNTS: LazyLock<Regex> = LazyLock::new(|| regex(r"^@@ -[0-9]+(?:,([0-9]+))? \+[0-9]+(?:,([0-9]+))? @@"));
        let Some(captures) = COUNTS.captures(header) else { return Self::default() };
        let count = |index: usize| captures.get(index).map_or(1, |m| m.as_str().parse().unwrap_or(0));
        HunkLines { old: count(1), new: count(2) }
    }

    /// Whether `line` is one of the hunk's lines, counting it.
    fn take(&mut self, line: &str) -> bool {
        let (old, new) = match line.as_bytes().first() {
            Some(b'-') => (1, 0),
            Some(b'+') => (0, 1),
            // An editor or a trim may have dropped the lone space of an empty line.
            Some(b' ') | None => (1, 1),
            _ => return false,
        };
        if self.old < old || self.new < new {
            return false;
        }
        self.old -= old;
        self.new -= new;
        true
    }
}

/// Scans a commit's contents: the paths it adds or changes (deletions don't
/// count: removing a .env is the fix) and the unified diff of those changes.
/// Only added lines are read, so a secret being removed is not flagged.
/// `extra_files` are new files whose content is not in the diff (untracked
/// files about to be staged), scanned whole.
pub fn scan_for_sensitive(paths: &[String], diff: &str, extra_files: &[ExtraFile]) -> Vec<SensitiveFinding> {
    static HUNK: LazyLock<Regex> = LazyLock::new(|| regex(r"^@@ -[0-9]+(?:,[0-9]+)? \+([0-9]+)"));
    let mut found = FindingSet::default();
    for path in paths {
        if let Some(kind) = sensitive_file_kind(path) {
            found.add(path, kind, None);
        }
    }

    let mut current: Option<String> = None;
    let mut line_no = 0usize;
    let mut hunk = HunkLines::default();
    for line in diff.split('\n') {
        let in_hunk = hunk.take(line);
        if !in_hunk && line.starts_with("+++ ") {
            current = diff_target_path(line);
            continue;
        }
        if line.starts_with("diff --git ") {
            hunk = HunkLines::default();
            current = None;
            continue;
        }
        if line.starts_with("@@") {
            hunk = HunkLines::start(line);
            line_no = HUNK.captures(line).and_then(|c| c[1].parse().ok()).unwrap_or(0);
            continue;
        }
        let Some(path) = &current else { continue };
        if let Some(added) = line.strip_prefix('+') {
            if let Some(kind) = sensitive_line_kind(added) {
                found.add(path, kind, Some(line_no));
            }
            line_no += 1;
        } else if line.starts_with(' ') {
            line_no += 1;
        }
    }

    for file in extra_files {
        for (index, line) in file.content.split('\n').enumerate() {
            if let Some(kind) = sensitive_line_kind(line) {
                found.add(&file.path, kind, Some(index + 1));
            }
        }
    }
    found.items
}

/// Distinct paths of a finding list, in order.
pub fn finding_paths(findings: &[SensitiveFinding]) -> Vec<String> {
    let mut seen = HashSet::new();
    findings.iter().filter(|f| seen.insert(f.path.clone())).map(|f| f.path.clone()).collect()
}

/// Masks what the sensitive-file check would flag before text leaves for an
/// AI provider: inside a unified diff, every content line of a name-flagged
/// file (.env, keys…) collapses into one placeholder per run; anywhere, a
/// line with a token or secret becomes the placeholder (a diff's +/-/space
/// marker kept), and a PEM private key collapses whole, from its BEGIN line
/// to its END line. Line-based on purpose: the model still sees which files
/// and where changed. Returns the text and how many lines were masked.
pub fn redact_sensitive_text(text: &str, placeholder: &str) -> (String, usize) {
    static DIFF_TARGET: LazyLock<Regex> = LazyLock::new(|| regex(r#"^diff --git (?:"?a/.*?"?) "?b/(.+?)"?$"#));
    static INDENT: LazyLock<Regex> = LazyLock::new(|| regex(r"^[+\- ]?\s*"));
    // A line of a key's body, bare or in a string of code.
    static KEY_BODY: LazyLock<Regex> = LazyLock::new(|| regex(r#"^(?:\s*[0-9]+ \| )?[+\- ]*["'`]?([A-Za-z0-9+/=]{4,})(?:\\n)?["'`]?[\s,;+\\]*$"#));
    // After the ranges git repeats an earlier line of the file, whatever it holds.
    static HUNK_HEADING: LazyLock<Regex> = LazyLock::new(|| regex(r"^(@@+ [-+0-9, ]+ @@+)(.*)$"));
    // `12 | ` in front of each line, as the assistant's read tools show a file.
    static LINE_NUMBER: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*[0-9]+ \| "));
    let mut redacted = 0;
    let mut in_sensitive_file = false;
    let mut last_was_placeholder = false;
    // Inside a PEM private key: its body and END line carry no marker the
    // line rules see, so everything up to the END line goes with BEGIN.
    let mut in_private_key = false;
    let mut hunk = HunkLines::default();
    let mut out: Vec<String> = Vec::new();

    for line in text.split('\n') {
        let in_hunk = hunk.take(line);
        if line.starts_with("diff --git ") {
            hunk = HunkLines::default();
            in_sensitive_file = DIFF_TARGET.captures(line).is_some_and(|c| sensitive_file_kind(&c[1]).is_some());
            in_private_key = false;
            last_was_placeholder = false;
            out.push(line.to_string());
            continue;
        }
        if line.starts_with("+++ ") || line.starts_with("--- ") {
            let header = if line.starts_with("+++ ") { line.to_string() } else { format!("+++ {}", &line[4..]) };
            if diff_target_path(&header).is_some_and(|path| sensitive_file_kind(&path).is_some()) {
                // Even inside a hunk: a patch cut short may go straight to the next file.
                in_sensitive_file = true;
            }
            if !in_hunk {
                out.push(line.to_string());
                continue;
            }
        }
        if line.starts_with("@@") {
            last_was_placeholder = false;
            hunk = HunkLines::start(line);
            let (ranges, heading) = HUNK_HEADING.captures(line).map_or(("@@", line), |c| (c.get(1).unwrap().as_str(), c.get(2).unwrap().as_str()));
            if !heading.trim().is_empty() && (in_sensitive_file || sensitive_line_kind(heading).is_some()) {
                redacted += 1;
                out.push(ranges.to_string());
            } else {
                out.push(line.to_string());
            }
            continue;
        }
        let marker = line.chars().next().filter(|c| matches!(c, '+' | '-' | ' ')).map(String::from).unwrap_or_default();
        let key_line = in_private_key || (PRIVATE_KEY_HEADER.is_match(line) && !PRIVATE_KEY_FOOTER.is_match(line));
        in_private_key = key_line && !PRIVATE_KEY_FOOTER.is_match(line);
        if (in_sensitive_file && !marker.is_empty()) || key_line {
            redacted += 1;
            if !last_was_placeholder {
                out.push(format!("{marker}{placeholder}"));
            }
            last_was_placeholder = true;
            continue;
        }
        // Text that starts inside a key (the context lines of a diff) has only
        // its end: the body is what comes right before.
        if PRIVATE_KEY_FOOTER.is_match(line) && !PRIVATE_KEY_HEADER.is_match(line) {
            let is_body = |line: &String| {
                KEY_BODY.captures(line).is_some_and(|c| c[1].contains(|c: char| c.is_ascii_uppercase() || c == '='))
            };
            while out.last().is_some_and(is_body) {
                out.pop();
                redacted += 1;
            }
            redacted += 1;
            out.push(format!("{marker}{placeholder}"));
            last_was_placeholder = true;
            continue;
        }
        last_was_placeholder = false;
        let (number, content) = line.split_at(LINE_NUMBER.find(line).map_or(0, |m| m.end()));
        if sensitive_line_kind(content).is_some() {
            redacted += 1;
            let indent = INDENT.find(content).map_or("", |m| m.as_str());
            out.push(format!("{number}{indent}{placeholder}"));
            continue;
        }
        out.push(line.to_string());
    }
    (out.join("\n"), redacted)
}
