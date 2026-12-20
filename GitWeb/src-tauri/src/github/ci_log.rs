//! A GitHub Actions job log is thousands of lines; the model needs the few
//! around the error. Each line starts with an ISO timestamp, steps open with
//! "##[group]", and errors are marked "##[error]". The UI keeps the same
//! rules in src/shared/ciLog.ts. Lengths are JavaScript's (UTF-16 units).

use std::sync::LazyLock;

use regex::Regex;

use crate::js;

/// Whether a log line or annotation only says that a step exited with an error code.
pub fn is_exit_code_notice(text: &str) -> bool {
    text.contains("Process completed with exit code")
}

const LINES_BEFORE: usize = 120;
/// After a real error, what follows it (a stack trace, a test's output) until the runner's own exit line.
const LINES_AFTER: usize = 40;
pub const DEFAULT_MAX_CHARS: usize = 6000;
/// Enough for any job worth reading on screen; a longer log keeps its end, where it failed.
pub const MAX_LOG_CHARS: usize = 400_000;

/// The log's lines without timestamps, colors or group closers; a step's group opens with "▸ ".
fn ci_log_lines(log: &str) -> Vec<String> {
    static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z ?").unwrap());
    // The runner colors its output with escape codes.
    static ANSI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-9;]*[A-Za-z]").unwrap());
    let mut lines: Vec<String> = log
        .split('\n')
        .map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let line = TIMESTAMP.replace(line, "");
            let line = ANSI.replace_all(&line, "");
            match line.strip_prefix("##[group]") {
                Some(rest) => format!("▸ {rest}"),
                None => line.into_owned(),
            }
        })
        .filter(|line| !line.starts_with("##[endgroup]"))
        .collect();
    while lines.last().is_some_and(|line| js::trim(line).is_empty()) {
        lines.pop();
    }
    lines
}

/// The whole log, cleaned for reading; over `max_chars`, its end.
pub fn ci_log_text(log: &str, max_chars: usize) -> String {
    let text = ci_log_lines(log).join("\n");
    let length = js::len(&text);
    if length <= max_chars {
        return text;
    }
    let from = js::byte_at(&text, length - max_chars);
    // indexOf('\n', from) + 1: past the first line break, or the whole text without one.
    let start = text[from..].find('\n').map_or(0, |i| from + i + 1);
    format!("…\n{}", &text[start..])
}

/// The lines leading up to the job's last real error (not the runner's "exit
/// code" line), through the end of the error block, and the lines after it
/// up to the exit line. Without an error marker, the end of the log. Over
/// `max_chars`, the error line is kept with what follows it, and what led to
/// it fills the rest: keeping only the end would leave a long dump's tail and
/// the exit line.
pub fn ci_log_excerpt(log: &str, max_chars: usize) -> String {
    let lines = ci_log_lines(log);
    let errors: Vec<usize> = lines.iter().enumerate().filter(|(_, line)| line.contains("##[error]")).map(|(i, _)| i).collect();
    let real: Vec<usize> = errors.iter().copied().filter(|&i| !is_exit_code_notice(&lines[i])).collect();
    // lines.length - 1 of an empty log is -1, which slices like 0.
    let anchor = real.last().or(errors.last()).copied().unwrap_or(lines.len().saturating_sub(1));
    let start = anchor.saturating_sub(LINES_BEFORE);
    let last = errors.last().copied();
    let ends_on_exit = last.is_some_and(|last| is_exit_code_notice(&lines[last]));
    // A log the runner closed ends on its exit line; one cut short (a killed
    // runner) keeps what came after the error.
    let end = match last {
        None => lines.len(),
        Some(last) if ends_on_exit => last + 1,
        Some(last) => lines.len().min(last + 1 + LINES_AFTER),
    };

    let mut text = lines[start..end].join("\n");
    let mut cut = start > 0;
    let mut cut_after = end < lines.len() && !ends_on_exit;
    if js::len(&text) > max_chars {
        cut = true;
        text = lines[anchor.min(end)..end].join("\n");
        if js::len(&text) > max_chars {
            text = js::head(&text, max_chars).to_string();
            cut_after = true;
        }
        // Whole lines before the error, nearest first, as long as they fit.
        let mut length = js::len(&text);
        for line in lines[start..anchor].iter().rev() {
            let added = js::len(line) + 1;
            if length + added > max_chars {
                break;
            }
            text = format!("{line}\n{text}");
            length += added;
        }
    }
    format!("{}{text}{}", if cut { "…\n" } else { "" }, if cut_after { "\n…" } else { "" })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stamp(line: &str) -> String {
        format!("2026-12-16T13:00:00.1234567Z {line}")
    }

    fn join(lines: Vec<String>) -> String {
        lines.join("\n")
    }

    #[test]
    fn keeps_the_lines_before_the_real_error_without_timestamps_colors_or_group_markers() {
        let mut lines: Vec<String> = (0..300).map(|i| stamp(&format!("setup line {i}"))).collect();
        lines.extend(
            ["##[group]Run npm test", "\x1b[31mFAIL\x1b[0m test/x.test.ts > adds", "##[endgroup]", "##[error]AssertionError: expected 2 to be 3", "##[error]Process completed with exit code 1.", "Post job cleanup."]
                .map(stamp),
        );
        let excerpt = ci_log_excerpt(&join(lines), DEFAULT_MAX_CHARS);
        assert!(excerpt.starts_with("…\n"));
        assert!(excerpt.contains("▸ Run npm test\nFAIL test/x.test.ts > adds\n##[error]AssertionError"));
        assert!(excerpt.ends_with("##[error]Process completed with exit code 1."));
        assert!(!excerpt.contains("2026-12-16T"));
        assert!(!excerpt.contains("setup line 100"));
        assert!(!excerpt.contains("Post job cleanup"));
    }

    #[test]
    fn keeps_what_follows_a_last_real_error_when_the_runner_never_wrote_its_exit_line() {
        let mut lines = vec![stamp("##[error]Unhandled exception"), stamp("   at Main()"), stamp("   at Run()")];
        lines.extend((0..60).map(|i| stamp(&format!("tail {i}"))));
        let excerpt = ci_log_excerpt(&join(lines), DEFAULT_MAX_CHARS);
        assert!(excerpt.contains("##[error]Unhandled exception\n   at Main()\n   at Run()"));
        assert!(excerpt.contains("tail 37"));
        assert!(!excerpt.contains("tail 38"));
        assert!(excerpt.ends_with("\n…"));
    }

    #[test]
    fn keeps_the_error_line_when_what_follows_it_is_longer_than_the_budget() {
        let mut lines: Vec<String> = (0..20).map(|i| stamp(&format!("build {i}"))).collect();
        lines.push(stamp("##[error]Snapshot mismatch in test/view.test.ts"));
        lines.extend((0..40).map(|i| stamp(&format!("- dump {i} {}", "y".repeat(200)))));
        lines.push(stamp("##[error]Process completed with exit code 1."));
        let excerpt = ci_log_excerpt(&join(lines), DEFAULT_MAX_CHARS);
        assert!(excerpt.starts_with("…\n##[error]Snapshot mismatch"));
        assert!(excerpt.ends_with("\n…"));
        assert!(js::len(&excerpt) <= 6000 + 4);
    }

    #[test]
    fn takes_the_end_of_a_log_with_no_error_marker_and_the_end_when_it_is_too_long() {
        assert_eq!(ci_log_excerpt(&join(vec![stamp("a"), stamp("b"), String::new()]), DEFAULT_MAX_CHARS), "a\nb");
        let long = ci_log_excerpt(&(0..50).map(|i| format!("line {i} {}", "x".repeat(40))).collect::<Vec<_>>().join("\n"), 100);
        assert!(long.starts_with("…\n"));
        assert!(long.ends_with(&format!("line 49 {}", "x".repeat(40))));
        assert!(js::len(&long) <= 102);
    }

    #[test]
    fn cleans_the_whole_log_for_reading_and_keeps_whole_lines_from_the_end_when_it_is_too_long() {
        let log = join(vec![stamp("##[group]Run npm ci"), stamp("added 10 packages"), stamp("##[endgroup]"), String::new()]);
        assert_eq!(ci_log_text(&log, MAX_LOG_CHARS), "▸ Run npm ci\nadded 10 packages");
        let long = ci_log_text(&(0..20).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n"), 30);
        assert!(long.starts_with("…\n"));
        assert!(long.ends_with("line 19"));
        assert!(long.split('\n').skip(1).all(|line| Regex::new(r"^line \d+$").unwrap().is_match(line)));
    }
}
