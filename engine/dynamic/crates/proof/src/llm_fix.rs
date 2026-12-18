//! LLM-powered fix generation for complex issues.
//!
//! When template-based fixes (fix_engine.rs) are insufficient,
//! this module uses an LLM to generate contextually-aware patches.

use crate::llm_bridge::{call_llm_sync, LlmCallResult};
use crate::llm_provider::{LlmConfig, LlmMessage};
use wrkr_core::issue::{Issue, IssueFix, FixPatch, Category};
use wrkr_parser::Language;
use std::time::Instant;

/// Generate an LLM-powered fix for an issue.
/// Returns None if the LLM call fails or produces unparseable output.
pub fn generate_llm_fix(
    issue: &Issue,
    source: &str,
    lang: Language,
    config: &LlmConfig,
) -> Option<IssueFix> {
    let _start = Instant::now();

    let lines: Vec<&str> = source.lines().collect();
    let issue_line = issue.line.saturating_sub(1) as usize;

    // Extract context window: 5 lines before, the issue line, 5 lines after
    let ctx_start = issue_line.saturating_sub(5);
    let ctx_end = (issue_line + 6).min(lines.len());
    let context: String = lines[ctx_start..ctx_end]
        .iter()
        .enumerate()
        .map(|(i, l)| format!("{}: {}", ctx_start + i + 1, l))
        .collect::<Vec<_>>()
        .join("\n");

    let prompt = format!(
        "You are a code security and quality expert. Fix the following issue:\n\n\
         File: {file}\n\
         Language: {lang:?}\n\
         Issue: [{code}] {message}\n\
         Category: {category:?}\n\
         Line: {line}\n\n\
         Code context:\n```\n{context}\n```\n\n\
         Provide ONLY the fixed code for the affected lines. \
         Output format:\n\
         DESCRIPTION: <one-line description of the fix>\n\
         OLD:\n```\n<original line(s)>\n```\n\
         NEW:\n```\n<fixed line(s)>\n```\n\
         CONFIDENCE: <0.0-1.0>",
        file = issue.file,
        lang = lang,
        code = issue.code,
        message = issue.message,
        category = issue.category,
        line = issue.line,
        context = context,
    );

    let messages = vec![LlmMessage::user(&prompt)];
    let system = Some("You are a precise code fixer. Output only the fix in the exact format requested. No explanations.");

    let result = call_llm_sync(config, messages, system);

    if !result.success {
        return None;
    }

    let content = result.content?;
    parse_fix_response(&content, issue)
}

fn parse_fix_response(response: &str, issue: &Issue) -> Option<IssueFix> {
    let mut description = String::new();
    let mut old_text = String::new();
    let mut new_text = String::new();
    let mut confidence: f32 = 0.7;

    let mut section = "";
    let mut in_code_block = false;

    for line in response.lines() {
        let trimmed = line.trim();

        if trimmed.starts_with("DESCRIPTION:") {
            description = trimmed.strip_prefix("DESCRIPTION:").unwrap_or("").trim().to_string();
            continue;
        }
        if trimmed.starts_with("CONFIDENCE:") {
            if let Ok(val) = trimmed.strip_prefix("CONFIDENCE:").unwrap_or("").trim().parse::<f32>() {
                confidence = val.clamp(0.0, 1.0);
            }
            continue;
        }
        if trimmed == "OLD:" {
            section = "old";
            continue;
        }
        if trimmed == "NEW:" {
            section = "new";
            continue;
        }
        if trimmed.starts_with("```") {
            in_code_block = !in_code_block;
            continue;
        }

        if in_code_block {
            match section {
                "old" => {
                    if !old_text.is_empty() {
                        old_text.push('\n');
                    }
                    old_text.push_str(line);
                }
                "new" => {
                    if !new_text.is_empty() {
                        new_text.push('\n');
                    }
                    new_text.push_str(line);
                }
                _ => {}
            }
        }
    }

    if description.is_empty() || (old_text.is_empty() && new_text.is_empty()) {
        return None;
    }

    Some(IssueFix {
        description,
        patch: FixPatch {
            file: issue.file.clone(),
            line: issue.line,
            old_text,
            new_text,
        },
        confidence,
        verified: false,
    })
}

/// Try LLM fix first, fall back to template fix.
pub fn generate_fix_with_llm_fallback(
    issue: &Issue,
    source: &str,
    lang: Language,
    llm_config: Option<&LlmConfig>,
) -> Option<IssueFix> {
    // Try template fix first (fast, no API cost)
    let template_fix = crate::fix_engine::generate_fix(issue, source, lang);

    // For high-severity issues without a template fix, try LLM
    if template_fix.is_none() || template_fix.as_ref().map_or(false, |f| f.confidence < 0.6) {
        if let Some(config) = llm_config {
            if !config.is_passthrough() {
                if let Some(llm_fix) = generate_llm_fix(issue, source, lang, config) {
                    return Some(llm_fix);
                }
            }
        }
    }

    template_fix
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::issue::{AnalysisLevel, Severity};

    #[test]
    fn parse_valid_response() {
        let response = "\
DESCRIPTION: Replace innerHTML with textContent to prevent XSS
OLD:
```
el.innerHTML = userInput;
```
NEW:
```
el.textContent = userInput;
```
CONFIDENCE: 0.9";

        let issue = Issue {
            file: "app.tsx".to_string(),
            line: 10,
            col: 0,
            end_line: 10,
            end_col: 0,
            severity: Severity::Error,
            code: "WRKR79",
            message: "XSS via innerHTML".to_string(),
            category: Category::Security,
            level: AnalysisLevel::DataFlow,
            fix: None,
        };

        let fix = parse_fix_response(response, &issue).unwrap();
        assert_eq!(fix.description, "Replace innerHTML with textContent to prevent XSS");
        assert!(fix.patch.new_text.contains("textContent"));
        assert!((fix.confidence - 0.9).abs() < 0.01);
    }

    #[test]
    fn parse_empty_response() {
        let fix = parse_fix_response(
            "",
            &Issue {
                file: String::new(),
                line: 1,
                col: 0,
                end_line: 1,
                end_col: 0,
                severity: Severity::Warning,
                code: "X",
                message: String::new(),
                category: Category::Bug,
                level: AnalysisLevel::AstPattern,
                fix: None,
            },
        );
        assert!(fix.is_none());
    }
}
