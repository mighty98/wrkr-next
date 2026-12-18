//! Optional `.wrkr.yml` (or `.wrkr.yaml`) at the repo root. Everything has a
//! default; the file is only needed to change behaviour. Only the `security:`
//! section is read here (other wrkr areas read their own sections).
//!
//! ```yaml
//! security:
//!   ignore: [vendor/, "**/generated/**"]
//!   disable_rules: [weak-hash]
//!   min_severity: low        # low | medium | high | critical
//!   fail_on: high            # exit 1 when a finding at/above this is present (default: none)
//!   include_tests: false
//!   dependencies: true
//!   secrets: true
//! ```
//! A small YAML subset is supported (scalars, `[a, b]` lists, `- item` lists).

use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Default, Clone)]
pub struct Config {
    pub ignore: Vec<String>,
    pub disable_rules: Vec<String>,
    pub min_severity: Option<String>,
    pub fail_on: Option<String>,
    pub include_tests: Option<bool>,
    pub dependencies: Option<bool>,
    pub secrets: Option<bool>,
}

pub fn load(root: &Path) -> Config {
    for name in [".wrkr.yml", ".wrkr.yaml"] {
        if let Ok(t) = std::fs::read_to_string(root.join(name)) {
            return parse(&t);
        }
    }
    Config::default()
}

fn scalar(s: &str) -> String {
    let s = s.split(" #").next().unwrap_or(s).trim();
    s.trim_matches('"').trim_matches('\'').to_string()
}

fn list(s: &str) -> Vec<String> {
    let s = s.trim().trim_start_matches('[').trim_end_matches(']');
    s.split(',').map(scalar).filter(|x| !x.is_empty()).collect()
}

pub fn parse(t: &str) -> Config {
    let mut kv: HashMap<String, Vec<String>> = HashMap::new();
    let mut in_sec = false;
    let mut sec_indent = 0usize;
    let mut cur_key: Option<String> = None;
    for raw in t.lines() {
        if raw.trim().is_empty() || raw.trim_start().starts_with('#') {
            continue;
        }
        let indent = raw.len() - raw.trim_start().len();
        let l = raw.trim();
        if indent == 0 {
            in_sec = l.starts_with("security:");
            cur_key = None;
            sec_indent = 0;
            continue;
        }
        if !in_sec {
            continue;
        }
        if sec_indent == 0 {
            sec_indent = indent;
        }
        if let Some(item) = l.strip_prefix("- ") {
            if let Some(k) = &cur_key {
                kv.entry(k.clone()).or_default().push(scalar(item));
            }
            continue;
        }
        if indent == sec_indent {
            if let Some((k, v)) = l.split_once(':') {
                let k = k.trim().to_string();
                let v = v.trim();
                if v.is_empty() {
                    cur_key = Some(k.clone());
                    kv.entry(k).or_default();
                } else if v.starts_with('[') {
                    kv.insert(k, list(v));
                    cur_key = None;
                } else {
                    kv.insert(k, vec![scalar(v)]);
                    cur_key = None;
                }
            }
        }
    }
    let one = |k: &str| kv.get(k).and_then(|v| v.first().cloned());
    let b = |k: &str| one(k).map(|v| matches!(v.as_str(), "true" | "yes" | "on"));
    Config {
        ignore: kv.get("ignore").cloned().unwrap_or_default(),
        disable_rules: kv.get("disable_rules").cloned().unwrap_or_default(),
        min_severity: one("min_severity"),
        fail_on: one("fail_on"),
        include_tests: b("include_tests"),
        dependencies: b("dependencies"),
        secrets: b("secrets"),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_section() {
        let c = super::parse("review:\n  x: 1\nsecurity:\n  ignore:\n    - vendor/\n    - \"gen/**\"\n  disable_rules: [weak-hash, weak-crypto]\n  fail_on: high # comment\n  dependencies: false\n");
        assert_eq!(c.ignore, vec!["vendor/", "gen/**"]);
        assert_eq!(c.disable_rules, vec!["weak-hash", "weak-crypto"]);
        assert_eq!(c.fail_on.as_deref(), Some("high"));
        assert_eq!(c.dependencies, Some(false));
    }
}
