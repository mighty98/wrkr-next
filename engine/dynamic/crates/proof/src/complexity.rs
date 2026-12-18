//! Complexity Analysis — measures cyclomatic complexity, cognitive complexity,
//! nesting depth, and function length for every function/method in the graph.
//!
//! Thresholds (configurable):
//! - Cyclomatic complexity > 10 → Warning, > 20 → Error
//! - Cognitive complexity > 15 → Warning, > 30 → Error
//! - Nesting depth > 4 → Warning, > 6 → Error
//! - Function length > 50 lines → Warning, > 100 → Error

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct ComplexityMetrics {
    pub cyclomatic: u32,
    pub cognitive: u32,
    pub max_nesting: u32,
    pub line_count: u32,
    pub param_count: u32,
    pub symbol_name: String,
    pub file_path: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ComplexityIssue {
    pub kind: ComplexityIssueKind,
    pub file_path: String,
    pub line: u32,
    pub symbol_name: String,
    pub value: u32,
    pub threshold: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ComplexityIssueKind {
    HighCyclomaticComplexity,
    HighCognitiveComplexity,
    DeepNesting,
    LongFunction,
    TooManyParams,
}

#[derive(Debug, Clone)]
pub struct ComplexityThresholds {
    pub cyclomatic_warn: u32,
    pub cyclomatic_error: u32,
    pub cognitive_warn: u32,
    pub cognitive_error: u32,
    pub nesting_warn: u32,
    pub nesting_error: u32,
    pub length_warn: u32,
    pub length_error: u32,
    pub params_warn: u32,
    pub params_error: u32,
}

impl Default for ComplexityThresholds {
    fn default() -> Self {
        Self {
            cyclomatic_warn: 10,
            cyclomatic_error: 20,
            cognitive_warn: 15,
            cognitive_error: 30,
            nesting_warn: 4,
            nesting_error: 6,
            length_warn: 50,
            length_error: 100,
            params_warn: 5,
            params_error: 8,
        }
    }
}

/// Compute cyclomatic complexity from source text.
/// CC = 1 + number of decision points (if, else if, for, while, case, &&, ||, catch, ?)
pub fn cyclomatic_complexity(source: &str) -> u32 {
    let mut cc = 1u32;
    let lines: Vec<&str> = source.lines().collect();

    for line in &lines {
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with('#') || trimmed.starts_with("/*") {
            continue;
        }

        let tokens = [
            "if ", "if(", "else if", "elif ", "elsif ",
            "for ", "for(", "foreach", "for_each",
            "while ", "while(",
            "case ", "when ",
            "catch ", "catch(", "except ", "except:",
            "rescue ",
        ];
        for tok in &tokens {
            cc += count_occurrences(trimmed, tok);
        }

        // Logical operators add branches
        cc += count_logical_operators(trimmed);

        // Ternary
        if trimmed.contains('?') && trimmed.contains(':') && !trimmed.contains("::") {
            cc += 1;
        }
    }

    cc
}

/// Compute cognitive complexity: penalizes nesting, increments for breaks in linear flow.
pub fn cognitive_complexity(source: &str) -> u32 {
    let mut score = 0u32;
    let mut nesting = 0u32;

    let flow_breakers = [
        "if ", "if(", "else if", "elif ", "elsif ",
        "for ", "for(", "foreach",
        "while ", "while(",
        "match ", "switch ",
        "try ", "try{",
    ];

    let nesting_starters = [
        "if ", "if(", "for ", "for(", "foreach",
        "while ", "while(", "match ", "switch ", "try ",
    ];

    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') {
            continue;
        }

        let mut is_flow_break = false;
        for fb in &flow_breakers {
            if trimmed.starts_with(fb) || trimmed.contains(&format!(" {}", fb)) {
                score += 1 + nesting;
                is_flow_break = true;
                break;
            }
        }

        // else without if → structural increment only
        if !is_flow_break && (trimmed.starts_with("else ") || trimmed.starts_with("else{") || trimmed == "else") {
            score += 1;
        }

        // Logical operator sequences (&&, ||) add 1 each
        score += count_logical_operators(trimmed);

        // Track nesting
        let mut starts_nest = false;
        for ns in &nesting_starters {
            if trimmed.starts_with(ns) {
                starts_nest = true;
                break;
            }
        }

        let opens = trimmed.chars().filter(|&c| c == '{').count() as u32;
        let closes = trimmed.chars().filter(|&c| c == '}').count() as u32;

        if starts_nest {
            nesting += 1;
        }
        if closes > opens && nesting > 0 {
            nesting = nesting.saturating_sub(closes - opens);
        }
    }

    score
}

/// Compute maximum nesting depth.
pub fn max_nesting_depth(source: &str) -> u32 {
    let mut max_depth = 0u32;
    let mut current_depth = 0u32;

    // Use brace-counting for C-like languages, indent-counting for Python
    let is_indent_based = source.lines().take(10).any(|l| {
        let t = l.trim();
        t.starts_with("def ") || t.starts_with("class ") || (t.ends_with(':') && !t.contains('{'))
    });

    if is_indent_based {
        for line in source.lines() {
            if line.trim().is_empty() || line.trim().starts_with('#') {
                continue;
            }
            let indent = line.len() - line.trim_start().len();
            let depth = (indent / 4) as u32;
            if depth > max_depth {
                max_depth = depth;
            }
        }
    } else {
        for line in source.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("//") || trimmed.starts_with("/*") {
                continue;
            }
            for ch in trimmed.chars() {
                match ch {
                    '{' => {
                        current_depth += 1;
                        if current_depth > max_depth {
                            max_depth = current_depth;
                        }
                    }
                    '}' => {
                        current_depth = current_depth.saturating_sub(1);
                    }
                    _ => {}
                }
            }
        }
    }

    // Subtract 1 for the function body itself
    max_depth.saturating_sub(1)
}

/// Count function parameters from source.
pub fn count_params(source: &str) -> u32 {
    let first_lines: String = source.lines().take(5).collect::<Vec<_>>().join(" ");
    if let Some(paren_start) = first_lines.find('(') {
        let after = &first_lines[paren_start + 1..];
        if let Some(paren_end) = after.find(')') {
            let params = &after[..paren_end].trim();
            if params.is_empty() { return 0; }
            return params.split(',')
                .map(|p| p.trim())
                .filter(|p| !p.is_empty() && !p.starts_with("self") && !p.starts_with("&self")
                    && !p.starts_with("cls") && *p != "this")
                .count() as u32;
        }
    }
    0
}

fn count_occurrences(text: &str, pattern: &str) -> u32 {
    text.matches(pattern).count() as u32
}

fn count_logical_operators(line: &str) -> u32 {
    let mut count = 0u32;
    // Skip strings
    let mut in_string = false;
    let mut string_char = '"';
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        let b = bytes[i];
        if in_string {
            if b == string_char as u8 && (i == 0 || bytes[i - 1] != b'\\') {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' || b == b'`' {
            in_string = true;
            string_char = b as char;
            i += 1;
            continue;
        }
        if i + 1 < len {
            if (b == b'&' && bytes[i + 1] == b'&') || (b == b'|' && bytes[i + 1] == b'|') {
                count += 1;
                i += 2;
                continue;
            }
        }
        i += 1;
    }
    count
}

/// Analyze all functions in the graph and return metrics + issues.
pub fn analyze_complexity(graph: &Graph) -> (Vec<ComplexityMetrics>, Vec<ComplexityIssue>) {
    analyze_complexity_with_thresholds(graph, &ComplexityThresholds::default())
}

pub fn analyze_complexity_with_thresholds(
    graph: &Graph,
    thresholds: &ComplexityThresholds,
) -> (Vec<ComplexityMetrics>, Vec<ComplexityIssue>) {
    let mut all_metrics = Vec::new();
    let mut issues = Vec::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();

        let cc = cyclomatic_complexity(&source);
        let cog = cognitive_complexity(&source);
        let nesting = max_nesting_depth(&source);
        let lines = source.lines().count() as u32;
        let params = count_params(&source);

        let metrics = ComplexityMetrics {
            cyclomatic: cc,
            cognitive: cog,
            max_nesting: nesting,
            line_count: lines,
            param_count: params,
            symbol_name: sym.name.clone(),
            file_path: file_path.clone(),
            line: sym.start,
        };
        all_metrics.push(metrics);

        if cc >= thresholds.cyclomatic_error {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::HighCyclomaticComplexity,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: cc, threshold: thresholds.cyclomatic_error,
            });
        } else if cc >= thresholds.cyclomatic_warn {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::HighCyclomaticComplexity,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: cc, threshold: thresholds.cyclomatic_warn,
            });
        }

        if cog >= thresholds.cognitive_error {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::HighCognitiveComplexity,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: cog, threshold: thresholds.cognitive_error,
            });
        } else if cog >= thresholds.cognitive_warn {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::HighCognitiveComplexity,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: cog, threshold: thresholds.cognitive_warn,
            });
        }

        if nesting >= thresholds.nesting_error {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::DeepNesting,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: nesting, threshold: thresholds.nesting_error,
            });
        } else if nesting >= thresholds.nesting_warn {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::DeepNesting,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: nesting, threshold: thresholds.nesting_warn,
            });
        }

        if lines >= thresholds.length_error {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::LongFunction,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: lines, threshold: thresholds.length_error,
            });
        } else if lines >= thresholds.length_warn {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::LongFunction,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: lines, threshold: thresholds.length_warn,
            });
        }

        if params >= thresholds.params_error {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::TooManyParams,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: params, threshold: thresholds.params_error,
            });
        } else if params >= thresholds.params_warn {
            issues.push(ComplexityIssue {
                kind: ComplexityIssueKind::TooManyParams,
                file_path: file_path.clone(), line: sym.start,
                symbol_name: sym.name.clone(), value: params, threshold: thresholds.params_warn,
            });
        }
    }

    (all_metrics, issues)
}

pub fn complexity_issue_to_issue(ci: &ComplexityIssue) -> Issue {
    let (severity, code) = match ci.kind {
        ComplexityIssueKind::HighCyclomaticComplexity => {
            if ci.value >= 20 { (Severity::Error, "DIM-CX-001") } else { (Severity::Warning, "DIM-CX-001") }
        }
        ComplexityIssueKind::HighCognitiveComplexity => {
            if ci.value >= 30 { (Severity::Error, "DIM-CX-002") } else { (Severity::Warning, "DIM-CX-002") }
        }
        ComplexityIssueKind::DeepNesting => {
            if ci.value >= 6 { (Severity::Error, "DIM-CX-003") } else { (Severity::Warning, "DIM-CX-003") }
        }
        ComplexityIssueKind::LongFunction => {
            if ci.value >= 100 { (Severity::Error, "DIM-CX-004") } else { (Severity::Warning, "DIM-CX-004") }
        }
        ComplexityIssueKind::TooManyParams => {
            if ci.value >= 8 { (Severity::Error, "DIM-CX-005") } else { (Severity::Warning, "DIM-CX-005") }
        }
    };

    Issue {
        file: ci.file_path.clone(),
        line: ci.line,
        col: 0,
        end_line: ci.line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: format!(
            "`{}`: {} is {} (threshold: {})",
            ci.symbol_name,
            match ci.kind {
                ComplexityIssueKind::HighCyclomaticComplexity => "cyclomatic complexity",
                ComplexityIssueKind::HighCognitiveComplexity => "cognitive complexity",
                ComplexityIssueKind::DeepNesting => "nesting depth",
                ComplexityIssueKind::LongFunction => "function length",
                ComplexityIssueKind::TooManyParams => "parameter count",
            },
            ci.value, ci.threshold,
        ),
        category: Category::Complexity,
        level: AnalysisLevel::AstPattern,
        fix: None,
    }
}

fn leak_code(code: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static CODES: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let mut set = CODES.lock();
    if let Some(&existing) = set.get(code) { return existing; }
    let leaked: &'static str = Box::leak(code.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cyclomatic_simple() {
        let src = "fn add(a: i32, b: i32) -> i32 { a + b }";
        assert_eq!(cyclomatic_complexity(src), 1);
    }

    #[test]
    fn cyclomatic_branches() {
        let src = r#"
fn classify(x: i32) -> &str {
    if x > 0 {
        if x > 100 {
            "big"
        } else {
            "small"
        }
    } else if x == 0 {
        "zero"
    } else {
        "negative"
    }
}
"#;
        let cc = cyclomatic_complexity(src);
        assert!(cc >= 3, "should have CC >= 3, got {}", cc);
    }

    #[test]
    fn cognitive_simple() {
        let src = "fn add(a: i32, b: i32) -> i32 { a + b }";
        assert_eq!(cognitive_complexity(src), 0);
    }

    #[test]
    fn nesting_depth() {
        let src = r#"
fn deep() {
    if true {
        for i in 0..10 {
            while x > 0 {
                if y {
                    // deeply nested
                }
            }
        }
    }
}
"#;
        let depth = max_nesting_depth(src);
        assert!(depth >= 3, "should have nesting >= 3, got {}", depth);
    }

    #[test]
    fn param_count() {
        assert_eq!(count_params("fn foo(a: i32, b: i32, c: i32) {"), 3);
        assert_eq!(count_params("def bar(self, x, y):"), 2);
        assert_eq!(count_params("func baz()"), 0);
    }

    #[test]
    fn logical_operator_count() {
        assert_eq!(count_logical_operators("if a && b || c {"), 2);
        assert_eq!(count_logical_operators("let s = \"a && b\";"), 0);
    }
}
