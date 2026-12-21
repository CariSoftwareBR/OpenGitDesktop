//! JavaScript's own rules where the TypeScript backend's answers depended on
//! them: what `trim` and `\s` take, how a value or a URL part prints, string
//! lengths in UTF-16 units, accent folding and the order `localeCompare` gives.

use std::cmp::Ordering;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

/// JavaScript's whitespace (`trim`, `\s`): Unicode's, without U+0085, plus the BOM.
pub fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// `String.prototype.trim`, which also takes the BOM and leaves U+0085.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

/// `encodeURIComponent`: a value that stays one path segment or one query value.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `new URLSearchParams(pairs).toString()`.
pub fn search_params<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish()
}

/// `String(value)` for a JS number.
pub fn number(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if value == value.trunc() && value.abs() < 1e21 {
        format!("{}", value as i128)
    } else {
        format!("{value}")
    }
}

/// `String(value)`.
pub fn string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => json_number(n),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// `JSON.stringify(value)`, numbers printed as JavaScript does.
pub fn stringify(value: &Value) -> String {
    match value {
        Value::Number(n) => json_number(n),
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(stringify).collect::<Vec<_>>().join(",")
        ),
        Value::Object(map) => {
            let fields: Vec<String> = map
                .iter()
                .map(|(k, v)| format!("{}:{}", Value::String(k.clone()), stringify(v)))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

fn json_number(n: &serde_json::Number) -> String {
    n.as_i64()
        .map(|n| n.to_string())
        .unwrap_or_else(|| number(n.as_f64().unwrap_or(f64::NAN)))
}

/// `if (value)`.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `.length`: UTF-16 code units.
pub fn len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The byte offset of UTF-16 unit `units`, moved forward off a split character.
pub fn byte_at(text: &str, units: usize) -> usize {
    let mut count = 0;
    for (index, c) in text.char_indices() {
        if count >= units {
            return index;
        }
        count += c.len_utf16();
    }
    text.len()
}

/// `text.slice(0, units)`, without the half of a character it would split.
pub fn head(text: &str, units: usize) -> &str {
    let mut count = 0;
    for (index, c) in text.char_indices() {
        count += c.len_utf16();
        if count > units {
            return &text[..index];
        }
    }
    text
}

/// `text.slice(-units)`, without the half of a character it would split.
pub fn tail(text: &str, units: usize) -> &str {
    let mut count = 0;
    for (index, c) in text.char_indices().rev() {
        count += c.len_utf16();
        if count > units {
            return &text[index + c.len_utf8()..];
        }
    }
    text
}

/// `text.normalize('NFD').replace(/\p{M}+/gu, '')`: "Histórico" → "Historico", case kept.
pub fn fold_accents(text: &str) -> String {
    static MARKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{M}+").unwrap());
    let decomposed = icu_normalizer::DecomposingNormalizerBorrowed::new_nfd().normalize(text);
    MARKS.replace_all(&decomposed, "").into_owned()
}

/// Where a character sorts in ICU's root collation at base strength (case and
/// accents ignored): spaces, then punctuation and symbols in ICU's order,
/// digits, letters. Close enough for the names compared here (logins, workflow
/// names, ISO dates, file paths).
fn weight(c: char) -> (u8, u32) {
    const PUNCTUATION: &str = "_-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if c.is_whitespace() {
        return (0, c as u32);
    }
    if let Some(index) = PUNCTUATION.find(c) {
        return (1, index as u32);
    }
    if c.is_ascii_digit() {
        return (2, c as u32);
    }
    let lower = c.to_lowercase().next().unwrap_or(c);
    let base = fold_accents(lower.encode_utf8(&mut [0; 4]))
        .chars()
        .next()
        .unwrap_or(lower);
    (3, base as u32)
}

/// `a.localeCompare(b, undefined, { sensitivity: 'base' })`; see [`weight`].
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    a.chars().map(weight).cmp(b.chars().map(weight))
}

/// `a.localeCompare(b)`: as [`locale_compare`], then accents, then lower case before upper.
pub fn locale_compare_variant(a: &str, b: &str) -> Ordering {
    let case =
        |text: &str| -> Vec<(bool, char)> { text.chars().map(|c| (c.is_uppercase(), c)).collect() };
    locale_compare(a, b)
        .then_with(|| a.to_lowercase().cmp(&b.to_lowercase()))
        .then_with(|| case(a).cmp(&case(b)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn behaves_as_javascript() {
        assert_eq!(trim("\u{feff} x \n"), "x");
        assert_eq!(encode_uri_component("../a b/ç"), "..%2Fa%20b%2F%C3%A7");
        assert_eq!(
            search_params([("q", "nfe language:C# is:public"), ("per_page", "5")]),
            "q=nfe+language%3AC%23+is%3Apublic&per_page=5"
        );
        assert_eq!(
            [number(5.0), number(2.5), number(f64::NAN), number(-0.0)],
            ["5", "2.5", "NaN", "0"]
        );
        assert_eq!(
            (len("▸ é"), head("ab▸c", 3), &"ab▸c"[byte_at("ab▸c", 3)..]),
            (3, "ab▸", "c")
        );
        let mut names = vec!["zed", "Ana", "ana", "_x", "b-2", "b1", "Érica"];
        names.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(names, ["_x", "Ana", "ana", "b-2", "b1", "Érica", "zed"]);
        names.sort_by(|a, b| locale_compare_variant(a, b));
        assert_eq!(names, ["_x", "ana", "Ana", "b-2", "b1", "Érica", "zed"]);
        assert_eq!(
            (fold_accents("Histórico ção"), tail("ab▸c", 2)),
            ("Historico cao".into(), "▸c")
        );
        assert_eq!(
            [
                string(&json!(null)),
                string(&json!(5.0)),
                string(&json!([1, null, "a"])),
                stringify(&json!({"a": [1.0]}))
            ],
            ["null", "5", "1,,a", "{\"a\":[1]}"]
        );
        assert!(!truthy(Some(&json!(""))) && truthy(Some(&json!("0"))) && !truthy(None));
    }
}
