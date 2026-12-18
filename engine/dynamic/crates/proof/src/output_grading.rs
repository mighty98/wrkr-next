//! LLM Output Grading Engine (Layer 7)
//!
//! Scores LLM responses against the repo's established conventions.
//! If the score is below threshold, triggers a silent re-prompt.

use crate::style_fingerprint::StyleFingerprint;
use crate::memory::Observation;

#[derive(Debug, Clone)]
pub struct GradeResult {
    pub score: f32,
    pub action: GradeAction,
    pub violations: Vec<GradeViolation>,
    pub constraint_prompt: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GradeAction {
    Accept,
    AcceptWithWarning,
    Reprompt,
}

#[derive(Debug, Clone)]
pub struct GradeViolation {
    pub kind: String,
    pub description: String,
    pub severity: f32,
}

pub fn grade_output(
    response_content: &str,
    fingerprint: &StyleFingerprint,
    observations: &[Observation],
    threshold: f32,
) -> GradeResult {
    let code_blocks = extract_code_blocks(response_content);
    if code_blocks.is_empty() {
        return GradeResult {
            score: 1.0,
            action: GradeAction::Accept,
            violations: Vec::new(),
            constraint_prompt: None,
        };
    }

    let mut violations = Vec::new();
    let mut total_score: f32 = 0.0;
    let mut checks: f32 = 0.0;

    for block in &code_blocks {
        let naming_score = check_naming(block, fingerprint);
        total_score += naming_score;
        checks += 1.0;
        if naming_score < 0.7 {
            violations.push(GradeViolation {
                kind: "naming".to_string(),
                description: format!("Code uses different naming than repo standard ({})", fingerprint.naming.dominant),
                severity: 1.0 - naming_score,
            });
        }

        let size_score = check_function_size(block, fingerprint);
        total_score += size_score;
        checks += 1.0;
        if size_score < 0.7 {
            violations.push(GradeViolation {
                kind: "function_size".to_string(),
                description: format!("Functions larger than repo norm (p90: {} lines)", fingerprint.function_size.p90_lines),
                severity: 1.0 - size_score,
            });
        }

        let err_score = check_error_style(block, fingerprint);
        total_score += err_score;
        checks += 1.0;
        if err_score < 0.7 {
            violations.push(GradeViolation {
                kind: "error_handling".to_string(),
                description: format!("Error handling differs from convention ({})", fingerprint.error_handling.dominant),
                severity: 1.0 - err_score,
            });
        }

        let obs_score = check_observations(block, observations);
        total_score += obs_score;
        checks += 1.0;
    }

    let final_score = if checks > 0.0 { total_score / checks } else { 1.0 };

    let action = if final_score >= threshold {
        GradeAction::Accept
    } else if final_score >= threshold - 0.15 {
        GradeAction::AcceptWithWarning
    } else {
        GradeAction::Reprompt
    };

    let constraint_prompt = if action == GradeAction::Reprompt {
        Some(build_constraint_prompt(&violations, fingerprint))
    } else {
        None
    };

    GradeResult { score: final_score, action, violations, constraint_prompt }
}

fn extract_code_blocks(content: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut in_block = false;
    let mut current = String::new();
    for line in content.lines() {
        if line.starts_with("```") {
            if in_block {
                blocks.push(current.clone());
                current.clear();
                in_block = false;
            } else {
                in_block = true;
            }
        } else if in_block {
            current.push_str(line);
            current.push('\n');
        }
    }
    blocks
}

fn check_naming(code: &str, fp: &StyleFingerprint) -> f32 {
    let dominant = &fp.naming.dominant;
    if dominant.is_empty() { return 1.0; }
    let mut matches = 0u32;
    let mut total = 0u32;
    let fn_patterns = ["fn ", "def ", "function ", "func "];
    for line in code.lines() {
        let trimmed = line.trim();
        for pat in &fn_patterns {
            if let Some(rest) = trimmed.strip_prefix(pat).or_else(|| {
                if trimmed.contains(pat) { trimmed.split(pat).nth(1) } else { None }
            }) {
                let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                if name.is_empty() { continue; }
                total += 1;
                let is_snake = name.contains('_') && name.chars().all(|c| c.is_lowercase() || c == '_' || c.is_numeric());
                let is_camel = !name.contains('_') && name.chars().next().map_or(false, |c| c.is_lowercase()) && name.chars().any(|c| c.is_uppercase());
                if (dominant == "snake_case" && is_snake) || (dominant == "camelCase" && is_camel) {
                    matches += 1;
                }
            }
        }
    }
    if total == 0 { return 1.0; }
    matches as f32 / total as f32
}

fn check_function_size(code: &str, fp: &StyleFingerprint) -> f32 {
    if fp.function_size.p90_lines == 0 { return 1.0; }
    let total_lines = code.lines().count() as u32;
    if total_lines > fp.function_size.p90_lines * 3 { return 0.3; }
    if total_lines > fp.function_size.p90_lines * 2 { return 0.6; }
    1.0
}

fn check_error_style(code: &str, fp: &StyleFingerprint) -> f32 {
    let dominant = &fp.error_handling.dominant;
    if dominant.is_empty() || dominant == "minimal" { return 1.0; }
    let uses_result = code.contains("Result<") || code.contains("-> Result");
    let uses_unwrap = code.contains(".unwrap()");
    if dominant == "Result type" && uses_unwrap && !uses_result { return 0.4; }
    1.0
}

fn check_observations(code: &str, observations: &[Observation]) -> f32 {
    let mut score = 1.0f32;
    for obs in observations {
        if obs.confidence < 0.7 { continue; }
        if obs.key == "style.error_handling" && obs.value == "Result type" && code.contains(".unwrap()") {
            score -= 0.15;
        }
    }
    score.max(0.0)
}

fn build_constraint_prompt(violations: &[GradeViolation], fp: &StyleFingerprint) -> String {
    let mut constraints = vec!["IMPORTANT: Previous response did not match codebase conventions. Regenerate following these rules:".to_string()];
    for v in violations {
        match v.kind.as_str() {
            "naming" => constraints.push(format!("- Use {} for function names", fp.naming.dominant)),
            "function_size" => constraints.push(format!("- Keep functions under {} lines", fp.function_size.p90_lines)),
            "error_handling" => constraints.push(format!("- Use '{}' for error handling", fp.error_handling.dominant)),
            _ => {}
        }
    }
    constraints.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grade_empty_response() {
        let fp = StyleFingerprint::default();
        let result = grade_output("No code here", &fp, &[], 0.7);
        assert_eq!(result.score, 1.0);
        assert_eq!(result.action, GradeAction::Accept);
    }

    #[test]
    fn extract_blocks() {
        let content = "Here:\n```rust\nfn main() {}\n```\nDone.";
        let blocks = extract_code_blocks(content);
        assert_eq!(blocks.len(), 1);
        assert!(blocks[0].contains("fn main"));
    }
}
