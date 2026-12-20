//! JavaScript's own rules where the TypeScript backend's answers depended on
//! them: what `trim` removes, how a URL part is encoded, how a number prints,
//! string lengths in UTF-16 units and the order `localeCompare` gives.

use std::cmp::Ordering;

fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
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
    url::form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs).finish()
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

/// Where a character sorts in ICU's root collation at base strength (case and
/// accents ignored): spaces, then punctuation and symbols in ICU's order,
/// digits, letters. Close enough for the names GitHub holds (logins, workflow
/// names, ISO dates); scripts past Latin-1 sort by code point after the rest.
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
    let base = match lower {
        'à'..='å' => 'a',
        'ç' => 'c',
        'è'..='ë' => 'e',
        'ì'..='ï' => 'i',
        'ñ' => 'n',
        'ò'..='ö' | 'ø' => 'o',
        'ù'..='ü' => 'u',
        'ý' | 'ÿ' => 'y',
        other => other,
    };
    (3, base as u32)
}

/// `a.localeCompare(b, undefined, { sensitivity: 'base' })`; see [`weight`].
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    a.chars().map(weight).cmp(b.chars().map(weight))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn behaves_as_javascript() {
        assert_eq!(trim("\u{feff} x \n"), "x");
        assert_eq!(encode_uri_component("../a b/ç"), "..%2Fa%20b%2F%C3%A7");
        assert_eq!(search_params([("q", "nfe language:C# is:public"), ("per_page", "5")]), "q=nfe+language%3AC%23+is%3Apublic&per_page=5");
        assert_eq!([number(5.0), number(2.5), number(f64::NAN), number(-0.0)], ["5", "2.5", "NaN", "0"]);
        assert_eq!((len("▸ é"), head("ab▸c", 3), &"ab▸c"[byte_at("ab▸c", 3)..]), (3, "ab▸", "c"));
        let mut names = vec!["zed", "Ana", "ana", "_x", "b-2", "b1", "Érica"];
        names.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(names, ["_x", "Ana", "ana", "b-2", "b1", "Érica", "zed"]);
    }
}
