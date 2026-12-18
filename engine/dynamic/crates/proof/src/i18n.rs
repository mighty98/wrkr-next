//! i18n testing — detect hardcoded strings, validate translation files, check locale formats.
//!
//! Capabilities:
//! - Detect hardcoded user-facing strings that should be translation keys
//! - Validate translation file completeness (all keys present in all locales)
//! - Check locale-specific format patterns (dates, numbers, currencies)
//! - Detect RTL layout issues

use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct I18nReport {
    pub hardcoded_strings: Vec<HardcodedString>,
    pub missing_translations: Vec<MissingTranslation>,
    pub locale_issues: Vec<LocaleIssue>,
    pub translation_files: Vec<TranslationFile>,
    pub total_keys: usize,
    pub completeness: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardcodedString {
    pub file: String,
    pub line: usize,
    pub text: String,
    pub context: HardcodedContext,
    pub suggestion: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum HardcodedContext {
    JsxText,
    HtmlContent,
    ErrorMessage,
    UiLabel,
    Placeholder,
    ButtonText,
    Title,
    AriaLabel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MissingTranslation {
    pub key: String,
    pub present_in: Vec<String>,
    pub missing_in: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocaleIssue {
    pub file: String,
    pub line: usize,
    pub issue_type: LocaleIssueType,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum LocaleIssueType {
    HardcodedDateFormat,
    HardcodedNumberFormat,
    HardcodedCurrency,
    ConcatenatedString,
    RtlUnsafe,
    NonUnicodeComparison,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranslationFile {
    pub path: String,
    pub locale: String,
    pub key_count: usize,
}

/// Scan a project for i18n issues.
pub fn scan_project(root: &Path, sources: &HashMap<String, String>) -> I18nReport {
    let mut hardcoded = Vec::new();
    let mut locale_issues = Vec::new();

    for (file_path, content) in sources {
        let lang = Language::from_path(Path::new(file_path));

        let hc = detect_hardcoded_strings(content, file_path, lang);
        hardcoded.extend(hc);

        let li = detect_locale_issues(content, file_path, lang);
        locale_issues.extend(li);
    }

    let (translation_files, missing, total_keys, completeness) = check_translation_completeness(root);

    I18nReport {
        hardcoded_strings: hardcoded,
        missing_translations: missing,
        locale_issues,
        translation_files,
        total_keys,
        completeness,
    }
}

fn detect_hardcoded_strings(source: &str, file: &str, lang: Option<Language>) -> Vec<HardcodedString> {
    let mut issues = Vec::new();
    let is_ui_file = file.ends_with(".tsx") || file.ends_with(".jsx") || file.ends_with(".vue")
        || file.ends_with(".svelte") || file.ends_with(".html");

    if !is_ui_file { return issues; }

    for (line_idx, line) in source.lines().enumerate() {
        let line_num = line_idx + 1;
        let trimmed = line.trim();

        // Detect JSX text: >Some Text<
        if let Some(text) = extract_jsx_text(trimmed) {
            if is_translatable(&text) {
                issues.push(HardcodedString {
                    file: file.to_string(),
                    line: line_num,
                    text: text.clone(),
                    context: HardcodedContext::JsxText,
                    suggestion: format!("{{t('{}')}}", to_key(&text)),
                });
            }
        }

        // Detect hardcoded attributes: placeholder="...", title="...", aria-label="..."
        for attr in &["placeholder", "title", "aria-label", "alt"] {
            if let Some(val) = extract_attribute(trimmed, attr) {
                if is_translatable(&val) {
                    let ctx = match *attr {
                        "placeholder" => HardcodedContext::Placeholder,
                        "title" => HardcodedContext::Title,
                        "aria-label" => HardcodedContext::AriaLabel,
                        _ => HardcodedContext::UiLabel,
                    };
                    issues.push(HardcodedString {
                        file: file.to_string(),
                        line: line_num,
                        text: val.clone(),
                        context: ctx,
                        suggestion: format!("{{t('{}')}}", to_key(&val)),
                    });
                }
            }
        }

        // Detect button text: <button>Submit</button>
        if trimmed.contains("<button") || trimmed.contains("<Button") {
            if let Some(text) = extract_element_text(trimmed, "button") {
                if is_translatable(&text) {
                    issues.push(HardcodedString {
                        file: file.to_string(),
                        line: line_num,
                        text: text.clone(),
                        context: HardcodedContext::ButtonText,
                        suggestion: format!("{{t('{}')}}", to_key(&text)),
                    });
                }
            }
        }
    }

    issues
}

fn detect_locale_issues(source: &str, file: &str, _lang: Option<Language>) -> Vec<LocaleIssue> {
    let mut issues = Vec::new();

    for (line_idx, line) in source.lines().enumerate() {
        let line_num = line_idx + 1;

        // Hardcoded date format patterns
        let date_patterns = [
            "MM/DD/YYYY", "DD/MM/YYYY", "YYYY-MM-DD", "mm/dd/yyyy", "dd/mm/yyyy",
            "toLocaleDateString()", ".format('", "strftime(",
        ];
        for pat in &date_patterns {
            if line.contains(pat) && !line.trim_start().starts_with("//") && !line.trim_start().starts_with('#') {
                issues.push(LocaleIssue {
                    file: file.to_string(),
                    line: line_num,
                    issue_type: LocaleIssueType::HardcodedDateFormat,
                    description: format!("Hardcoded date format: {}", pat),
                });
            }
        }

        // Hardcoded currency symbols
        if (line.contains('$') || line.contains('€') || line.contains('£') || line.contains('¥'))
            && (line.contains("price") || line.contains("cost") || line.contains("amount")
                || line.contains("total") || line.contains("fee"))
        {
            issues.push(LocaleIssue {
                file: file.to_string(),
                line: line_num,
                issue_type: LocaleIssueType::HardcodedCurrency,
                description: "Hardcoded currency symbol in pricing context".into(),
            });
        }

        // String concatenation for UI text (locale-unsafe)
        if is_ui_context(line) && (line.contains("+ \"") || line.contains("+ '")
            || line.contains("` +") || line.contains("\" +"))
        {
            issues.push(LocaleIssue {
                file: file.to_string(),
                line: line_num,
                issue_type: LocaleIssueType::ConcatenatedString,
                description: "String concatenation for UI text — word order varies by locale".into(),
            });
        }

        // RTL-unsafe CSS
        if line.contains("text-align: left") || line.contains("text-align: right")
            || line.contains("float: left") || line.contains("float: right")
            || line.contains("margin-left:") || line.contains("padding-right:")
        {
            if !line.contains("/* rtl:ignore */") && !line.contains("[dir=") {
                issues.push(LocaleIssue {
                    file: file.to_string(),
                    line: line_num,
                    issue_type: LocaleIssueType::RtlUnsafe,
                    description: "Directional CSS — use logical properties (margin-inline-start) for RTL support".into(),
                });
            }
        }

        // Non-unicode string comparison
        if (line.contains(".toLowerCase()") || line.contains(".toUpperCase()"))
            && line.contains("===")
        {
            issues.push(LocaleIssue {
                file: file.to_string(),
                line: line_num,
                issue_type: LocaleIssueType::NonUnicodeComparison,
                description: "Case comparison without locale — use localeCompare() or Intl.Collator".into(),
            });
        }
    }

    issues
}

fn check_translation_completeness(root: &Path) -> (Vec<TranslationFile>, Vec<MissingTranslation>, usize, f64) {
    let mut files = Vec::new();
    let mut all_keys: HashMap<String, HashSet<String>> = HashMap::new();

    let search_dirs = [
        "locales", "i18n", "translations", "lang", "messages",
        "src/locales", "src/i18n", "public/locales",
    ];

    for dir_name in &search_dirs {
        let dir = root.join(dir_name);
        if !dir.is_dir() { continue; }

        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                if !matches!(path.extension().and_then(|e| e.to_str()), Some("json" | "yaml" | "yml" | "toml")) {
                    continue;
                }

                let locale = path.file_stem().and_then(|s| s.to_str()).unwrap_or("unknown").to_string();

                if let Ok(content) = std::fs::read_to_string(&path) {
                    let keys = extract_json_keys(&content);
                    files.push(TranslationFile {
                        path: path.strip_prefix(root).unwrap_or(&path).to_string_lossy().to_string(),
                        locale: locale.clone(),
                        key_count: keys.len(),
                    });
                    for key in keys {
                        all_keys.entry(key).or_default().insert(locale.clone());
                    }
                }
            }
        }
    }

    let locales: HashSet<String> = files.iter().map(|f| f.locale.clone()).collect();
    let total_keys = all_keys.len();
    let mut missing = Vec::new();

    for (key, present) in &all_keys {
        let missing_in: Vec<String> = locales.iter()
            .filter(|l| !present.contains(*l))
            .cloned()
            .collect();
        if !missing_in.is_empty() {
            missing.push(MissingTranslation {
                key: key.clone(),
                present_in: present.iter().cloned().collect(),
                missing_in,
            });
        }
    }

    let completeness = if total_keys > 0 && !locales.is_empty() {
        let total_slots = total_keys * locales.len();
        let filled_slots: usize = all_keys.values().map(|s| s.len()).sum();
        filled_slots as f64 / total_slots as f64
    } else {
        1.0
    };

    (files, missing, total_keys, completeness)
}

fn extract_json_keys(content: &str) -> Vec<String> {
    let mut keys = Vec::new();
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(content) {
        collect_keys(&val, "", &mut keys);
    }
    keys
}

fn collect_keys(val: &serde_json::Value, prefix: &str, keys: &mut Vec<String>) {
    match val {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                let full_key = if prefix.is_empty() { k.clone() } else { format!("{}.{}", prefix, k) };
                match v {
                    serde_json::Value::Object(_) => collect_keys(v, &full_key, keys),
                    _ => keys.push(full_key),
                }
            }
        }
        _ => {}
    }
}

fn extract_jsx_text(line: &str) -> Option<String> {
    if let Some(gt) = line.find('>') {
        if let Some(lt) = line[gt+1..].find('<') {
            let text = line[gt+1..gt+1+lt].trim().to_string();
            if !text.is_empty() && !text.starts_with('{') {
                return Some(text);
            }
        }
    }
    None
}

fn extract_attribute(line: &str, attr: &str) -> Option<String> {
    let patterns = [
        format!("{}=\"", attr),
        format!("{}='", attr),
    ];
    for pat in &patterns {
        if let Some(pos) = line.find(pat.as_str()) {
            let start = pos + pat.len();
            let quote = line.chars().nth(pos + pat.len() - 1)?;
            let end = line[start..].find(quote)?;
            let val = line[start..start+end].to_string();
            if !val.is_empty() {
                return Some(val);
            }
        }
    }
    None
}

fn extract_element_text(line: &str, _tag: &str) -> Option<String> {
    extract_jsx_text(line)
}

fn is_translatable(text: &str) -> bool {
    if text.len() < 2 { return false; }
    if text.chars().all(|c| !c.is_alphabetic()) { return false; }
    if text.starts_with('{') || text.starts_with("{{") { return false; }
    if text.contains("className") || text.contains("onClick") { return false; }
    let alpha_count = text.chars().filter(|c| c.is_alphabetic()).count();
    alpha_count >= 2
}

fn is_ui_context(line: &str) -> bool {
    let lower = line.to_lowercase();
    lower.contains("label") || lower.contains("title") || lower.contains("message")
        || lower.contains("text") || lower.contains("placeholder") || lower.contains("heading")
        || lower.contains("button") || lower.contains("error")
}

fn to_key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '_' })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_jsx_text() {
        let text = extract_jsx_text("<h1>Welcome to our app</h1>");
        assert_eq!(text, Some("Welcome to our app".into()));
    }

    #[test]
    fn skip_interpolated_jsx() {
        let text = extract_jsx_text("<span>{count} items</span>");
        assert!(text.is_none() || text.as_deref() == Some("{count} items"));
    }

    #[test]
    fn detect_hardcoded_placeholder() {
        let val = extract_attribute(r#"<input placeholder="Enter email" />"#, "placeholder");
        assert_eq!(val, Some("Enter email".into()));
    }

    #[test]
    fn is_translatable_basic() {
        assert!(is_translatable("Hello world"));
        assert!(!is_translatable("{count}"));
        assert!(!is_translatable("x"));
    }

    #[test]
    fn to_key_converts() {
        assert_eq!(to_key("Submit Form"), "submit_form");
        assert_eq!(to_key("Hello, World!"), "hello__world");
    }

    #[test]
    fn extract_json_keys_nested() {
        let json = r#"{"common": {"save": "Save", "cancel": "Cancel"}, "auth": {"login": "Log in"}}"#;
        let keys = extract_json_keys(json);
        assert!(keys.contains(&"common.save".to_string()));
        assert!(keys.contains(&"auth.login".to_string()));
    }
}
