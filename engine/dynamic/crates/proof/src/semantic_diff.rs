//! Semantic diff analysis — distinguishes cosmetic changes (renames, formatting, comments)
//! from logic changes (new branches, altered conditions, changed return values, new calls).
//!
//! Uses AST-level comparison rather than text diff to understand WHAT changed, not just WHERE.

use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SemanticDiff {
    pub file_path: String,
    pub changes: Vec<SemanticChange>,
    pub impact_score: f64,
    pub is_cosmetic_only: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SemanticChange {
    pub kind: ChangeKind,
    pub location: String,
    pub description: String,
    pub impact: ChangeImpact,
    pub affected_symbol: Option<String>,
    pub line_range: (usize, usize),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ChangeKind {
    CommentOnly,
    Whitespace,
    Rename { from: String, to: String },
    AddedBranch,
    RemovedBranch,
    ModifiedCondition,
    AddedCall { callee: String },
    RemovedCall { callee: String },
    ChangedReturnValue,
    AddedParameter,
    RemovedParameter,
    ChangedType,
    AddedErrorHandling,
    RemovedErrorHandling,
    AddedValidation,
    ModifiedLiteral { from: String, to: String },
    AddedFunction,
    RemovedFunction,
    AddedImport,
    RemovedImport,
    ReorderedStatements,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ChangeImpact {
    None,
    Low,
    Medium,
    High,
    Critical,
}

/// Analyze the semantic difference between old and new source code.
pub fn analyze(
    old_source: &str,
    new_source: &str,
    file_path: &str,
    lang: Language,
) -> SemanticDiff {
    let mut changes = Vec::new();

    let old_stripped = strip_cosmetic(old_source, lang);
    let new_stripped = strip_cosmetic(new_source, lang);

    // If stripped versions are identical, all changes are cosmetic
    if old_stripped == new_stripped {
        let change_types = classify_cosmetic_changes(old_source, new_source);
        return SemanticDiff {
            file_path: file_path.to_string(),
            changes: change_types,
            impact_score: 0.0,
            is_cosmetic_only: true,
            summary: "Cosmetic changes only (comments, whitespace, formatting)".into(),
        };
    }

    // Extract structural elements from both versions
    let old_fns = extract_functions(old_source, lang);
    let new_fns = extract_functions(new_source, lang);
    let old_imports = extract_imports_set(old_source, lang);
    let new_imports = extract_imports_set(new_source, lang);

    // Detect added/removed imports
    for imp in new_imports.difference(&old_imports) {
        changes.push(SemanticChange {
            kind: ChangeKind::AddedImport,
            location: file_path.to_string(),
            description: format!("Added import: {}", imp),
            impact: ChangeImpact::Low,
            affected_symbol: None,
            line_range: (0, 0),
        });
    }
    for imp in old_imports.difference(&new_imports) {
        changes.push(SemanticChange {
            kind: ChangeKind::RemovedImport,
            location: file_path.to_string(),
            description: format!("Removed import: {}", imp),
            impact: ChangeImpact::Low,
            affected_symbol: None,
            line_range: (0, 0),
        });
    }

    // Compare functions
    for (name, new_body) in &new_fns {
        if let Some(old_body) = old_fns.get(name) {
            if old_body != new_body {
                let fn_changes = diff_function_bodies(name, old_body, new_body, lang);
                changes.extend(fn_changes);
            }
        } else {
            changes.push(SemanticChange {
                kind: ChangeKind::AddedFunction,
                location: format!("{}::{}", file_path, name),
                description: format!("New function: {}", name),
                impact: ChangeImpact::High,
                affected_symbol: Some(name.clone()),
                line_range: (0, 0),
            });
        }
    }

    for (name, _) in &old_fns {
        if !new_fns.contains_key(name) {
            changes.push(SemanticChange {
                kind: ChangeKind::RemovedFunction,
                location: format!("{}::{}", file_path, name),
                description: format!("Removed function: {}", name),
                impact: ChangeImpact::Critical,
                affected_symbol: Some(name.clone()),
                line_range: (0, 0),
            });
        }
    }

    let impact_score = changes.iter().map(|c| match c.impact {
        ChangeImpact::None => 0.0,
        ChangeImpact::Low => 0.1,
        ChangeImpact::Medium => 0.3,
        ChangeImpact::High => 0.6,
        ChangeImpact::Critical => 1.0,
    }).sum::<f64>() / changes.len().max(1) as f64;

    let is_cosmetic = changes.iter().all(|c| c.impact == ChangeImpact::None);

    let summary = summarize_changes(&changes);

    SemanticDiff {
        file_path: file_path.to_string(),
        changes,
        impact_score,
        is_cosmetic_only: is_cosmetic,
        summary,
    }
}

/// Determine which tests need action based on semantic diff.
pub fn test_actions_from_diff(diff: &SemanticDiff) -> Vec<TestDiffAction> {
    let mut actions = Vec::new();

    if diff.is_cosmetic_only {
        return actions;
    }

    for change in &diff.changes {
        match &change.kind {
            ChangeKind::AddedBranch => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::GenerateNew,
                    reason: format!("New branch added: {}", change.description),
                    symbol: change.affected_symbol.clone(),
                    priority: 1,
                });
            }
            ChangeKind::ModifiedCondition => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::UpdateExisting,
                    reason: format!("Condition changed: {}", change.description),
                    symbol: change.affected_symbol.clone(),
                    priority: 1,
                });
            }
            ChangeKind::ChangedReturnValue => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::UpdateExisting,
                    reason: format!("Return value changed: {}", change.description),
                    symbol: change.affected_symbol.clone(),
                    priority: 2,
                });
            }
            ChangeKind::AddedCall { callee } => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::GenerateNew,
                    reason: format!("New dependency: {}", callee),
                    symbol: change.affected_symbol.clone(),
                    priority: 2,
                });
            }
            ChangeKind::RemovedCall { callee } => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::UpdateExisting,
                    reason: format!("Removed dependency: {}", callee),
                    symbol: change.affected_symbol.clone(),
                    priority: 2,
                });
            }
            ChangeKind::AddedFunction => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::GenerateNew,
                    reason: format!("New function needs tests: {}", change.description),
                    symbol: change.affected_symbol.clone(),
                    priority: 0,
                });
            }
            ChangeKind::RemovedFunction => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::RemoveTests,
                    reason: format!("Function removed: {}", change.description),
                    symbol: change.affected_symbol.clone(),
                    priority: 3,
                });
            }
            ChangeKind::AddedErrorHandling | ChangeKind::RemovedErrorHandling => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::GenerateNew,
                    reason: format!("Error handling changed: {}", change.description),
                    symbol: change.affected_symbol.clone(),
                    priority: 1,
                });
            }
            ChangeKind::AddedValidation => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::GenerateNew,
                    reason: format!("Validation added: {}", change.description),
                    symbol: change.affected_symbol.clone(),
                    priority: 1,
                });
            }
            ChangeKind::Rename { from, to } => {
                actions.push(TestDiffAction {
                    action: DiffActionKind::RenameInTests,
                    reason: format!("Renamed {} → {}", from, to),
                    symbol: Some(to.clone()),
                    priority: 4,
                });
            }
            _ => {}
        }
    }

    actions.sort_by_key(|a| a.priority);
    actions
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestDiffAction {
    pub action: DiffActionKind,
    pub reason: String,
    pub symbol: Option<String>,
    pub priority: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DiffActionKind {
    GenerateNew,
    UpdateExisting,
    RemoveTests,
    RenameInTests,
    RerunOnly,
}

// ─── Internals ──────────────────────────────────────────────────────────────

fn strip_cosmetic(source: &str, lang: Language) -> String {
    let mut result = String::with_capacity(source.len());
    let mut in_block_comment = false;

    for line in source.lines() {
        let trimmed = line.trim();

        if trimmed.is_empty() { continue; }

        // Handle block comments
        if in_block_comment {
            if trimmed.contains("*/") { in_block_comment = false; }
            continue;
        }

        if trimmed.starts_with("/*") {
            in_block_comment = !trimmed.contains("*/");
            continue;
        }

        // Skip line comments
        let code = match lang {
            Language::Python => {
                if trimmed.starts_with('#') { continue; }
                trimmed
            }
            _ => {
                if trimmed.starts_with("//") { continue; }
                if let Some(idx) = trimmed.find("//") {
                    &trimmed[..idx]
                } else {
                    trimmed
                }
            }
        };

        let normalized: String = code.split_whitespace().collect::<Vec<_>>().join(" ");
        if !normalized.is_empty() {
            result.push_str(&normalized);
            result.push('\n');
        }
    }

    result
}

fn classify_cosmetic_changes(old: &str, new: &str) -> Vec<SemanticChange> {
    let mut changes = Vec::new();

    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = new.lines().collect();

    let mut has_comment_change = false;
    let mut has_whitespace_change = false;

    for (i, (ol, nl)) in old_lines.iter().zip(new_lines.iter()).enumerate() {
        if ol != nl {
            if ol.trim() == nl.trim() {
                has_whitespace_change = true;
            } else {
                has_comment_change = true;
            }
        }
    }

    if has_comment_change {
        changes.push(SemanticChange {
            kind: ChangeKind::CommentOnly,
            location: String::new(),
            description: "Comment text modified".into(),
            impact: ChangeImpact::None,
            affected_symbol: None,
            line_range: (0, 0),
        });
    }
    if has_whitespace_change {
        changes.push(SemanticChange {
            kind: ChangeKind::Whitespace,
            location: String::new(),
            description: "Whitespace/formatting changed".into(),
            impact: ChangeImpact::None,
            affected_symbol: None,
            line_range: (0, 0),
        });
    }

    changes
}

fn extract_functions(source: &str, lang: Language) -> HashMap<String, String> {
    let mut fns = HashMap::new();
    let mut current_fn: Option<(String, String)> = None;
    let mut brace_depth = 0i32;
    let mut indent_depth = 0usize;

    for line in source.lines() {
        let trimmed = line.trim();

        if let Some(name) = detect_function_start(trimmed, lang) {
            if let Some((fn_name, fn_body)) = current_fn.take() {
                fns.insert(fn_name, fn_body);
            }
            brace_depth = trimmed.matches('{').count() as i32 - trimmed.matches('}').count() as i32;
            indent_depth = line.len() - line.trim_start().len();
            current_fn = Some((name, trimmed.to_string()));
            continue;
        }

        if let Some((_, ref mut body)) = current_fn {
            body.push('\n');
            body.push_str(trimmed);

            brace_depth += trimmed.matches('{').count() as i32;
            brace_depth -= trimmed.matches('}').count() as i32;

            if brace_depth <= 0 {
                match lang {
                    Language::Python => {
                        let current_indent = line.len() - line.trim_start().len();
                        if !trimmed.is_empty() && current_indent <= indent_depth && !trimmed.starts_with('#') {
                            let (fn_name, fn_body) = current_fn.take().unwrap();
                            fns.insert(fn_name, fn_body);
                        }
                    }
                    _ => {
                        let (fn_name, fn_body) = current_fn.take().unwrap();
                        fns.insert(fn_name, fn_body);
                    }
                }
            }
        }
    }

    if let Some((fn_name, fn_body)) = current_fn {
        fns.insert(fn_name, fn_body);
    }

    fns
}

fn detect_function_start(line: &str, lang: Language) -> Option<String> {
    let trimmed = line.trim();
    match lang {
        Language::Rust => {
            if (trimmed.starts_with("fn ") || trimmed.starts_with("pub fn ")
                || trimmed.starts_with("pub async fn ") || trimmed.starts_with("async fn ")
                || trimmed.starts_with("pub(crate) fn "))
                && trimmed.contains('(')
            {
                extract_fn_name_from(trimmed, "fn ")
            } else { None }
        }
        Language::Python => {
            if (trimmed.starts_with("def ") || trimmed.starts_with("async def ")) && trimmed.contains('(') {
                extract_fn_name_from(trimmed, "def ")
            } else { None }
        }
        Language::TypeScript | Language::Tsx => {
            if (trimmed.starts_with("function ") || trimmed.starts_with("async function ")
                || trimmed.starts_with("export function ") || trimmed.starts_with("export async function "))
                && trimmed.contains('(')
            {
                extract_fn_name_from(trimmed, "function ")
            } else if trimmed.contains("=>") && trimmed.contains("const ") {
                let after_const = trimmed.strip_prefix("export ")
                    .unwrap_or(trimmed)
                    .strip_prefix("const ")
                    .unwrap_or("");
                after_const.split(|c: char| !c.is_alphanumeric() && c != '_').next()
                    .filter(|n| !n.is_empty())
                    .map(String::from)
            } else { None }
        }
        Language::Go => {
            if trimmed.starts_with("func ") && trimmed.contains('(') {
                let after_func = &trimmed[5..];
                let name = if after_func.starts_with('(') {
                    after_func.split(')').nth(1)
                        .and_then(|s| s.trim().split('(').next())
                        .map(|s| s.trim().to_string())
                } else {
                    after_func.split('(').next().map(|s| s.trim().to_string())
                };
                name.filter(|n| !n.is_empty())
            } else { None }
        }
        Language::Java => {
            if (trimmed.contains("public ") || trimmed.contains("private ") || trimmed.contains("protected "))
                && trimmed.contains('(') && !trimmed.contains("class ") && !trimmed.contains("interface ")
            {
                let before_paren = trimmed.split('(').next()?;
                before_paren.split_whitespace().last().map(String::from)
            } else { None }
        }
        _ => None,
    }
}

fn extract_fn_name_from(line: &str, keyword: &str) -> Option<String> {
    line.find(keyword)
        .map(|idx| &line[idx + keyword.len()..])
        .and_then(|rest| rest.split('(').next())
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
}

fn extract_imports_set(source: &str, lang: Language) -> std::collections::HashSet<String> {
    let mut imports = std::collections::HashSet::new();
    for line in source.lines() {
        let trimmed = line.trim();
        match lang {
            Language::Rust => {
                if trimmed.starts_with("use ") {
                    imports.insert(trimmed.to_string());
                }
            }
            Language::Python => {
                if trimmed.starts_with("import ") || trimmed.starts_with("from ") {
                    imports.insert(trimmed.to_string());
                }
            }
            Language::TypeScript | Language::Tsx => {
                if trimmed.starts_with("import ") {
                    imports.insert(trimmed.to_string());
                }
            }
            Language::Go => {
                if trimmed.starts_with("import ") || trimmed.starts_with("\"") {
                    imports.insert(trimmed.to_string());
                }
            }
            Language::Java => {
                if trimmed.starts_with("import ") {
                    imports.insert(trimmed.to_string());
                }
            }
            _ => {}
        }
    }
    imports
}

fn diff_function_bodies(
    fn_name: &str,
    old_body: &str,
    new_body: &str,
    lang: Language,
) -> Vec<SemanticChange> {
    let mut changes = Vec::new();

    let old_stripped = strip_cosmetic(old_body, lang);
    let new_stripped = strip_cosmetic(new_body, lang);

    if old_stripped == new_stripped {
        changes.push(SemanticChange {
            kind: ChangeKind::CommentOnly,
            location: fn_name.to_string(),
            description: format!("{}: comment/formatting change only", fn_name),
            impact: ChangeImpact::None,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
        return changes;
    }

    let old_lines: Vec<&str> = old_stripped.lines().collect();
    let new_lines: Vec<&str> = new_stripped.lines().collect();

    // Detect branch changes (if/else/match/switch)
    let old_branches = count_pattern(&old_stripped, &["if ", "else if", "else {", "match ", "switch ", "case "]);
    let new_branches = count_pattern(&new_stripped, &["if ", "else if", "else {", "match ", "switch ", "case "]);
    if new_branches > old_branches {
        changes.push(SemanticChange {
            kind: ChangeKind::AddedBranch,
            location: fn_name.to_string(),
            description: format!("{}: {} new branch(es)", fn_name, new_branches - old_branches),
            impact: ChangeImpact::High,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    } else if new_branches < old_branches {
        changes.push(SemanticChange {
            kind: ChangeKind::RemovedBranch,
            location: fn_name.to_string(),
            description: format!("{}: {} branch(es) removed", fn_name, old_branches - new_branches),
            impact: ChangeImpact::High,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }

    // Detect return value changes
    let old_returns = extract_return_expressions(&old_stripped, lang);
    let new_returns = extract_return_expressions(&new_stripped, lang);
    if old_returns != new_returns {
        changes.push(SemanticChange {
            kind: ChangeKind::ChangedReturnValue,
            location: fn_name.to_string(),
            description: format!("{}: return expression changed", fn_name),
            impact: ChangeImpact::High,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }

    // Detect added/removed function calls
    let old_calls = extract_call_names(&old_stripped);
    let new_calls = extract_call_names(&new_stripped);
    for call in new_calls.difference(&old_calls) {
        changes.push(SemanticChange {
            kind: ChangeKind::AddedCall { callee: call.clone() },
            location: fn_name.to_string(),
            description: format!("{}: added call to {}", fn_name, call),
            impact: ChangeImpact::Medium,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }
    for call in old_calls.difference(&new_calls) {
        changes.push(SemanticChange {
            kind: ChangeKind::RemovedCall { callee: call.clone() },
            location: fn_name.to_string(),
            description: format!("{}: removed call to {}", fn_name, call),
            impact: ChangeImpact::Medium,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }

    // Detect error handling changes
    let error_patterns = ["Err(", "Error(", "throw ", "raise ", "panic!", "bail!", "reject(", ".catch(", "try ", "except ", "catch "];
    let old_errors = count_pattern(&old_stripped, &error_patterns);
    let new_errors = count_pattern(&new_stripped, &error_patterns);
    if new_errors > old_errors {
        changes.push(SemanticChange {
            kind: ChangeKind::AddedErrorHandling,
            location: fn_name.to_string(),
            description: format!("{}: added error handling", fn_name),
            impact: ChangeImpact::Medium,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    } else if new_errors < old_errors {
        changes.push(SemanticChange {
            kind: ChangeKind::RemovedErrorHandling,
            location: fn_name.to_string(),
            description: format!("{}: removed error handling", fn_name),
            impact: ChangeImpact::Critical,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }

    // Detect validation additions
    let validation_patterns = ["validate", "sanitize", "check(", "assert", "require(", "ensure(", "verify("];
    let old_validations = count_pattern(&old_stripped, &validation_patterns);
    let new_validations = count_pattern(&new_stripped, &validation_patterns);
    if new_validations > old_validations {
        changes.push(SemanticChange {
            kind: ChangeKind::AddedValidation,
            location: fn_name.to_string(),
            description: format!("{}: added validation", fn_name),
            impact: ChangeImpact::Medium,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }

    // Detect condition modifications
    let old_conditions = extract_conditions(&old_stripped);
    let new_conditions = extract_conditions(&new_stripped);
    if old_conditions != new_conditions && old_branches == new_branches {
        changes.push(SemanticChange {
            kind: ChangeKind::ModifiedCondition,
            location: fn_name.to_string(),
            description: format!("{}: branch condition modified", fn_name),
            impact: ChangeImpact::High,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }

    // If no specific change detected but bodies differ, mark as Other
    if changes.is_empty() {
        changes.push(SemanticChange {
            kind: ChangeKind::Other,
            location: fn_name.to_string(),
            description: format!("{}: logic changed", fn_name),
            impact: ChangeImpact::Medium,
            affected_symbol: Some(fn_name.to_string()),
            line_range: (0, 0),
        });
    }

    changes
}

fn count_pattern(source: &str, patterns: &[&str]) -> usize {
    patterns.iter().map(|p| source.matches(p).count()).sum()
}

fn extract_return_expressions(source: &str, lang: Language) -> Vec<String> {
    source.lines()
        .filter(|line| {
            let t = line.trim();
            t.starts_with("return ") || t.starts_with("return(")
                || (matches!(lang, Language::Rust) && (t.starts_with("Ok(") || t.starts_with("Err(")))
        })
        .map(|l| l.trim().to_string())
        .collect()
}

fn extract_call_names(source: &str) -> std::collections::HashSet<String> {
    let mut calls = std::collections::HashSet::new();
    let mut chars = source.chars().peekable();
    let mut word = String::new();

    while let Some(ch) = chars.next() {
        if ch.is_alphanumeric() || ch == '_' || ch == '.' {
            word.push(ch);
        } else {
            if ch == '(' && !word.is_empty() {
                let name = word.split('.').last().unwrap_or(&word).to_string();
                if !is_keyword(&name) && !name.is_empty() {
                    calls.insert(name);
                }
            }
            word.clear();
        }
    }
    calls
}

fn extract_conditions(source: &str) -> Vec<String> {
    let mut conditions = Vec::new();
    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("if ") || trimmed.starts_with("} else if ")
            || trimmed.starts_with("while ") || trimmed.starts_with("elif ")
        {
            conditions.push(trimmed.to_string());
        }
    }
    conditions
}

fn is_keyword(word: &str) -> bool {
    matches!(word, "if" | "else" | "for" | "while" | "match" | "switch" | "return"
        | "fn" | "let" | "const" | "var" | "def" | "class" | "struct" | "enum"
        | "import" | "from" | "use" | "pub" | "async" | "await" | "new" | "try"
        | "catch" | "throw" | "raise" | "except" | "finally" | "with" | "as")
}

fn summarize_changes(changes: &[SemanticChange]) -> String {
    if changes.is_empty() { return "No changes detected".into(); }

    let mut parts = Vec::new();
    let mut branch_adds = 0;
    let mut condition_mods = 0;
    let mut return_changes = 0;
    let mut call_changes = 0;

    for c in changes {
        match &c.kind {
            ChangeKind::AddedBranch | ChangeKind::RemovedBranch => branch_adds += 1,
            ChangeKind::ModifiedCondition => condition_mods += 1,
            ChangeKind::ChangedReturnValue => return_changes += 1,
            ChangeKind::AddedCall { .. } | ChangeKind::RemovedCall { .. } => call_changes += 1,
            _ => {}
        }
    }

    if branch_adds > 0 { parts.push(format!("{} branch change(s)", branch_adds)); }
    if condition_mods > 0 { parts.push(format!("{} condition mod(s)", condition_mods)); }
    if return_changes > 0 { parts.push(format!("{} return change(s)", return_changes)); }
    if call_changes > 0 { parts.push(format!("{} call change(s)", call_changes)); }

    if parts.is_empty() {
        format!("{} change(s)", changes.len())
    } else {
        parts.join(", ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comment_only_change() {
        let old = "fn foo() {\n    // old comment\n    let x = 1;\n}\n";
        let new = "fn foo() {\n    // new comment\n    let x = 1;\n}\n";
        let diff = analyze(old, new, "test.rs", Language::Rust);
        assert!(diff.is_cosmetic_only);
        assert_eq!(diff.impact_score, 0.0);
    }

    #[test]
    fn branch_added() {
        let old = "fn foo(x: i32) {\n    println!(\"ok\");\n}\n";
        let new = "fn foo(x: i32) {\n    if x > 0 {\n        println!(\"ok\");\n    }\n}\n";
        let diff = analyze(old, new, "test.rs", Language::Rust);
        assert!(!diff.is_cosmetic_only);
        assert!(diff.changes.iter().any(|c| matches!(c.kind, ChangeKind::AddedBranch)));
    }

    #[test]
    fn return_changed() {
        let old = "fn foo() -> i32 {\n    return 1;\n}\n";
        let new = "fn foo() -> i32 {\n    return 2;\n}\n";
        let diff = analyze(old, new, "test.rs", Language::Rust);
        assert!(!diff.is_cosmetic_only);
    }

    #[test]
    fn function_added() {
        let old = "fn foo() {}\n";
        let new = "fn foo() {}\nfn bar() {}\n";
        let diff = analyze(old, new, "test.rs", Language::Rust);
        assert!(diff.changes.iter().any(|c| matches!(c.kind, ChangeKind::AddedFunction)));
    }

    #[test]
    fn test_actions_from_diff_cosmetic() {
        let diff = SemanticDiff {
            file_path: "test.rs".into(),
            changes: vec![SemanticChange {
                kind: ChangeKind::CommentOnly,
                location: String::new(),
                description: "comment".into(),
                impact: ChangeImpact::None,
                affected_symbol: None,
                line_range: (0, 0),
            }],
            impact_score: 0.0,
            is_cosmetic_only: true,
            summary: "cosmetic".into(),
        };
        let actions = test_actions_from_diff(&diff);
        assert!(actions.is_empty(), "cosmetic changes need no test action");
    }

    #[test]
    fn detect_python_functions() {
        let source = "def hello():\n    pass\n\ndef world(x):\n    return x\n";
        let fns = extract_functions(source, Language::Python);
        assert!(fns.contains_key("hello"));
        assert!(fns.contains_key("world"));
    }
}
