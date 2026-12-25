//! Keys of a published form, a private key, and the password in an address: what a provider or a
//! standard says itself. Values are never printed: findings carry a masked preview only.
//!
//! Whether any other text is a secret is judged by what it is used for (engine/secrets/judge.js): that
//! takes an AI, which is not shown the text. What the code hands to a call that takes a key is followed
//! in taint.rs. No name and no look of a value decides.
//!
//! The forms stand in engine/secrets/formats.json, which this is built with. What JavaScript finds, or
//! takes out before an AI sees it, comes from the same file (engine/secrets).

use regex::Regex;
use serde::Deserialize;
use std::sync::OnceLock;

#[derive(Deserialize)]
struct Formats {
    known: Vec<Known>,
    /// Keys a provider prints in its own documents, each in pieces.
    documented: Vec<Vec<String>>,
}

#[derive(Deserialize)]
struct Known {
    kind: String,
    re: String,
}

fn formats() -> &'static Formats {
    static F: OnceLock<Formats> = OnceLock::new();
    F.get_or_init(|| serde_json::from_str(include_str!("../../../secrets/formats.json")).unwrap())
}

pub struct SecretHit {
    pub line: u32,
    pub column: u32,
    pub kind: &'static str,
    pub masked: String,
    /// The secret itself, to tell one from another; never shown.
    pub value: String,
}

struct Pat {
    kind: &'static str,
    re: Regex,
}

fn pats() -> &'static Vec<Pat> {
    static P: OnceLock<Vec<Pat>> = OnceLock::new();
    P.get_or_init(|| formats().known.iter().map(|k| Pat { kind: &k.kind, re: Regex::new(&k.re).unwrap() }).collect())
}

/// Not a key: one that a provider's documents show.
fn documented(v: &str) -> bool {
    formats().documented.iter().any(|d| d.concat() == v)
}

/// A private key as its standard writes it (RFC 7468): a first line, lines of base64 alone, a last line. In code each
/// can stand in quotes, with its end written as `\n`. The first line alone is what a program looks for. The same in
/// engine/secrets/index.js.
fn has_block(l: &str, below: &[&str]) -> bool {
    static R: OnceLock<[Regex; 4]> = OnceLock::new();
    let [one, last, block, head] = R.get_or_init(|| {
        [
            r"-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\r|\\n|[A-Za-z0-9+/=\s:,-])*[A-Za-z0-9+/=](?:\\r|\\n)*-----END",
            r"-----END [A-Z ]*PRIVATE KEY-----",
            r#"^[\s"'`+]*[A-Za-z0-9+/]+=*(?:\\r|\\n|[\s"'`+,;])*$"#,
            r#"^[\s"'`+]*(?:[A-Za-z][A-Za-z0-9-]*: .*|(?:\\r|\\n|[\s"'`+,;])*)$"#,
        ]
        .map(|r| Regex::new(r).unwrap())
    });
    if one.is_match(l) {
        return true;
    }
    if last.is_match(l) {
        return false;
    }
    for b in below {
        if last.is_match(b) {
            return false;
        }
        if block.is_match(b) {
            return !b.trim().is_empty() && !head.is_match(b);
        }
        if !head.is_match(b) {
            return false;
        }
    }
    false
}

pub fn mask(v: &str) -> String {
    let keep: String = v.chars().take(4).collect();
    format!("{keep}… ({} chars)", v.chars().count())
}

pub fn scan(text: &str) -> Vec<SecretHit> {
    let mut out = Vec::new();
    let lines: Vec<&str> = text.lines().collect();
    for (i, l) in lines.iter().enumerate() {
        for p in pats() {
            if let Some(c) = p.re.captures(l) {
                let m = c.get(1).unwrap();
                let v = m.as_str();
                let none = if p.kind == "private key" { !has_block(l, &lines[i + 1..]) } else { documented(v) };
                if none {
                    continue;
                }
                out.push(SecretHit { line: i as u32 + 1, column: m.start() as u32 + 1, kind: p.kind, value: v.to_string(), masked: if p.kind == "private key" { "-----BEGIN … PRIVATE KEY-----".into() } else { mask(v) } });
                break;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    /// What JavaScript (engine/secrets) has to find too: the same lines, the same kinds.
    #[test]
    fn both_languages_find_the_same() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../secrets/cases.json")).unwrap();
        for c in cases {
            // (written in pieces, so that no whole secret stands in the file)
            let text: String = c["text"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
            let got: Vec<String> = scan(&text).iter().map(|h| format!("{} {}", h.line, h.kind)).collect();
            let want: Vec<String> = c["finds"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_string()).collect();
            assert_eq!(got, want, "{}", c["name"]);
        }
    }
    #[test]
    fn finds_known_formats_and_masks() {
        // built from parts so no complete key-shaped string sits in the source
        let t = format!("const k = \"{}2E0A8F3B244C9986\";\nconst gh = '{}abcdefghijklmnopqrstuvwxyz0123456789AB';", "AKIA", "ghp_");
        let t = t.as_str();
        let h = scan(t);
        assert_eq!(h.len(), 2);
        assert!(!h[0].masked.contains("2E0A8F3B244C9986"));
    }
    #[test]
    fn what_a_provider_prints_itself_is_no_key() {
        let t = format!("AWS = '{}IOSFODNN7EXAMPLE'\nDB_PASSWORD = \"q8Vt#2LmZr9!xW4p\"", "AKIA");
        assert!(scan(&t).is_empty(), "{:?}", scan(&t).iter().map(|h| h.kind).collect::<Vec<_>>());
    }
}
