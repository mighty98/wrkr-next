//! Test Quality Scoring — assertion strength analysis, coverage quality, and mutation gap detection.
//!
//! Addresses the audit finding that there was NO assertion quality analysis in the proof engine.
//! This module provides:
//! - **Assertion Strength Scorer**: Scores test assertions by semantic strength (AST-based)
//! - **Coverage Quality Scorer**: Evaluates happy path, error paths, boundary values, type confusion
//! - **Mutation-based Gap Detection**: Static analysis to find places mutations would survive

use wrkr_parser::Language;
use regex::Regex;
use std::collections::HashSet;
use tree_sitter::{Node, Parser, Tree};

// ── Data Structures ────────────────────────────────────────────────────────

/// Report of test quality for a single test file.
#[derive(Debug, Clone)]
pub struct TestQualityReport {
    pub file_path: String,
    pub assertion_score: f32,
    pub coverage_quality: f32,
    pub mutation_gaps: Vec<MutationGap>,
    pub grade: char,
}

/// A location in the surface code where a mutation would survive because no test covers it.
#[derive(Debug, Clone)]
pub struct MutationGap {
    pub location: String,
    pub mutation_type: MutationType,
    pub description: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MutationType {
    ArithmeticBoundary,
    ConditionalNegation,
    StringBoundary,
    NullabilityFlip,
    ReturnValueIgnored,
}

// ── AST Parsing Helpers ──────────────────────────────────────────────────────

fn parse_ast(source: &str, lang: Language) -> Option<Tree> {
    let grammar = lang.grammar();
    let mut parser = Parser::new();
    parser.set_language(&grammar).ok()?;
    parser.parse(source.as_bytes(), None)
}

fn node_text<'a>(node: Node<'a>, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}

/// Count top-level arguments in a Rust macro token_tree: `(a, b, c)` → 3.
fn count_rust_macro_args(token_tree: Node, source: &str) -> usize {
    let text = node_text(token_tree, source);
    let inner = text.trim().strip_prefix('(').and_then(|s| s.strip_suffix(')')).unwrap_or(text);
    if inner.trim().is_empty() {
        return 0;
    }
    let mut depth = 0i32;
    let mut count = 1usize;
    for c in inner.chars() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            ',' if depth == 0 => count += 1,
            _ => {}
        }
    }
    count
}

/// Check if a Rust expression (as text) uses .is_ok(), .is_some(), etc.
fn rust_arg_has_existence_method(text: &str) -> bool {
    let t = text.trim();
    t.contains(".is_ok()") || t.contains(".is_err()") || t.contains(".is_some()")
        || t.contains(".is_none()") || t.contains(".unwrap()")
}

/// Check if a Rust expression is a trivial boolean literal.
fn rust_arg_is_trivial_bool(text: &str) -> bool {
    let t = text.trim();
    t == "true" || t == "false" || t.ends_with("(true)") || t.ends_with("(false)")
}

// ── Assertion Strength Scorer (AST-based) ────────────────────────────────────

/// Parse test files with tree-sitter and walk the AST to find assertion nodes.
/// Returns the list of assertion strengths.
/// - 2+ args → comparing values → strength 1.0
/// - 1 arg with method call (.is_ok(), .is_some()) → existence check → 0.7
/// - 1 arg boolean → trivial → 0.3
/// - Error expectation (should_panic, pytest.raises, toThrow) → 0.8
fn score_assertions_ast(source: &str, lang: Language) -> Vec<f32> {
    let tree = match parse_ast(source, lang) {
        Some(t) => t,
        None => return vec![],
    };
    let root = tree.root_node();
    let mut strengths = Vec::new();
    collect_assertion_strengths_ast(&root, source, lang, &mut strengths);
    strengths
}

fn collect_assertion_strengths_ast(
    node: &Node,
    source: &str,
    lang: Language,
    out: &mut Vec<f32>,
) {
    let kind = node.kind();
    match lang {
        Language::Rust => {
            if kind == "macro_invocation" {
                if let Some(macro_node) = node.child_by_field_name("macro") {
                    let name = node_text(macro_node, source);
                    if name.starts_with("assert") {
                        let strength = match name {
                            "assert_eq" | "assert_ne" => 1.0,
                            "assert" => {
                                let full_text = node_text(*node, source);
                                if let Some(tt) = node.child_by_field_name("token_tree") {
                                    let n = count_rust_macro_args(tt, source);
                                    if n >= 2 {
                                        1.0
                                    } else if n == 1 {
                                        if rust_arg_has_existence_method(full_text) {
                                            0.7
                                        } else if rust_arg_is_trivial_bool(full_text) {
                                            0.3
                                        } else {
                                            0.5
                                        }
                                    } else {
                                        0.5
                                    }
                                } else if rust_arg_has_existence_method(full_text) {
                                    0.7
                                } else if rust_arg_is_trivial_bool(full_text) {
                                    0.3
                                } else {
                                    0.5
                                }
                            }
                            _ => 0.5,
                        };
                        out.push(strength);
                    }
                }
            }
            if kind == "attribute_item" {
                if let Some(meta) = node.child_by_field_name("meta") {
                    let text = node_text(meta, source);
                    if text == "should_panic" || text.starts_with("should_panic(") {
                        out.push(0.8);
                    }
                }
            }
        }
        Language::Python => {
            if kind == "assert_statement" {
                let value = node
                    .child_by_field_name("value")
                    .or_else(|| node.named_child(0))
                    .or_else(|| node.named_child(1));
                if let Some(v) = value {
                    if v.kind() != "assert" {
                        let strength = python_assert_strength(v, source);
                        out.push(strength);
                    }
                }
            }
            if kind == "with_clause" {
                if let Some(expr) = node.child_by_field_name("value") {
                    let text = node_text(expr, source);
                    if text.contains("pytest.raises") || text.contains("raises") {
                        out.push(0.8);
                    }
                }
            }
            if kind == "call" {
                if let Some(func) = node.child_by_field_name("function") {
                    let callee = python_call_callee(func, source);
                    let n = count_python_call_args(node);
                    if callee.contains("assertEqual") || callee.contains("assertNotEqual") {
                        out.push(if n >= 2 { 1.0 } else { 0.7 });
                    } else if callee.contains("assertIsNone") || callee.contains("assertIsNotNone") {
                        out.push(0.7);
                    } else if callee.contains("assertTrue") || callee.contains("assertFalse") {
                        out.push(0.3);
                    }
                }
            }
        }
        Language::TypeScript | Language::Tsx => {
            if kind == "call_expression" {
                if let Some(s) = typescript_assertion_strength(node, source) {
                    out.push(s);
                }
            }
        }
        Language::Go => {
            if kind == "call_expression" {
                if let Some(s) = go_assertion_strength(node, source) {
                    out.push(s);
                }
            }
        }
        Language::Java => {
            if kind == "method_invocation" {
                if let Some(s) = java_assertion_strength(node, source) {
                    out.push(s);
                }
            }
        }
        _ => {}
    }
    let mut i = 0;
    while let Some(child) = node.child(i) {
        collect_assertion_strengths_ast(&child, source, lang, out);
        i += 1;
    }
}

fn python_assert_strength(value: Node, source: &str) -> f32 {
    let kind = value.kind();
    let text = node_text(value, source);
    if kind == "comparison" || kind == "comparison_operator" {
        return 1.0;
    }
    if text.contains("==") || text.contains("!=") || text.contains(" in ") {
        return 1.0;
    }
    if kind == "call" {
        let n = count_python_call_args(&value);
        if n >= 2 {
            return 1.0;
        }
        let callee = value
            .child_by_field_name("function")
            .map(|f| python_call_callee(f, source))
            .unwrap_or_default();
        if callee.contains("equal") || callee.contains("Equal") {
            return 1.0;
        }
        if callee.contains("is_ok") || callee.contains("is_some") || callee.contains("is_none") {
            return 0.7;
        }
        return 0.5;
    }
    if text.contains("is not None") || text.contains("is None") || text.contains("is True")
        || text.contains("is False") || text.contains("is not False")
    {
        return 0.7;
    }
    if text.trim() == "True" || text.trim() == "False" {
        return 0.3;
    }
    0.5
}

fn python_call_callee(func: Node, source: &str) -> String {
    let text = node_text(func, source);
    if func.kind() == "attribute" {
        if let Some(attr) = func.child_by_field_name("attribute") {
            return node_text(attr, source).to_string();
        }
    }
    text.to_string()
}

fn count_python_call_args(node: &Node) -> usize {
    node.child_by_field_name("arguments")
        .map(|args| {
            let mut n = 0;
            let mut i = 0;
            while let Some(c) = args.child(i) {
                if c.kind() != "(" && c.kind() != ")" && c.kind() != "," {
                    n += 1;
                }
                i += 1;
            }
            n
        })
        .unwrap_or(0)
}

fn typescript_assertion_strength(node: &Node, source: &str) -> Option<f32> {
    let func = node.child_by_field_name("function")?;
    let text = node_text(func, source);
    if func.kind() == "member_expression" {
        let prop = func.child_by_field_name("property")?;
        let prop_name = node_text(prop, source);
        let obj = func.child_by_field_name("object")?;
        let obj_text = node_text(obj, source);
        if obj_text.starts_with("expect(") || obj.kind() == "call_expression" {
            let n = count_ts_call_args(node);
            let is_error = prop_name == "toThrow" || prop_name == "rejects";
            if is_error {
                return Some(0.8);
            }
            let is_exact = matches!(
                prop_name,
                "toBe" | "toEqual" | "toStrictEqual" | "toBeCloseTo"
            );
            if is_exact && n >= 1 {
                return Some(1.0);
            }
            let is_existence = matches!(
                prop_name,
                "toBeDefined" | "toBeNull" | "toBeTruthy" | "toBeFalsy" | "toBeInstanceOf"
            );
            if is_existence {
                return Some(0.7);
            }
            if prop_name == "toBe" && (text.contains("true") || text.contains("false")) {
                return Some(0.3);
            }
            return Some(0.5);
        }
    }
    if text.starts_with("assert.") || text.starts_with("assert(") {
        let n = count_ts_call_args(node);
        if text.contains("strictEqual") || text.contains("deepEqual") || text.contains("equal") {
            return Some(if n >= 2 { 1.0 } else { 0.7 });
        }
        if text.contains("ok") {
            return Some(0.7);
        }
    }
    None
}

fn count_ts_call_args(node: &Node) -> usize {
    node.child_by_field_name("arguments")
        .map(|args| {
            let mut n = 0;
            let mut i = 0;
            while let Some(c) = args.child(i) {
                if c.kind() != "(" && c.kind() != ")" && c.kind() != "," {
                    n += 1;
                }
                i += 1;
            }
            n
        })
        .unwrap_or(0)
}

fn go_assertion_strength(node: &Node, source: &str) -> Option<f32> {
    let func = node.child_by_field_name("function")?;
    let text = node_text(func, source);
    let n = count_ts_call_args(node);
    if text.contains("Equal") || text.contains("require.Equal") {
        return Some(if n >= 2 { 1.0 } else { 0.7 });
    }
    if text.contains("NotNil") || text.contains("Nil") {
        return Some(0.7);
    }
    if text.contains("True") || text.contains("False") {
        return Some(0.3);
    }
    if text.contains("Error") || text.contains("Fatal") {
        return Some(0.8);
    }
    None
}

fn java_assertion_strength(node: &Node, source: &str) -> Option<f32> {
    let name_node = node.child_by_field_name("name").or_else(|| node.child(1))?;
    let name = node_text(name_node, source);
    if !name.starts_with("assert") {
        return None;
    }
    let n = count_ts_call_args(node);
    if name.contains("Equals") || name.contains("NotEquals") {
        return Some(if n >= 2 { 1.0 } else { 0.7 });
    }
    if name.contains("NotNull") || name.contains("Null") {
        return Some(0.7);
    }
    if name.contains("True") || name.contains("False") {
        return Some(0.3);
    }
    if name.contains("Throws") {
        return Some(0.8);
    }
    Some(0.5)
}

fn compute_assertion_score(source: &str, lang: Language) -> f32 {
    let strengths = score_assertions_ast(source, lang);
    if strengths.is_empty() {
        return 0.0;
    }
    strengths.iter().sum::<f32>() / strengths.len() as f32
}

// ── Coverage Quality Scorer (AST-based) ──────────────────────────────────────

fn has_happy_path_indicators_ast(source: &str, lang: Language) -> bool {
    let tree = match parse_ast(source, lang) {
        Some(t) => t,
        None => return source.to_lowercase().contains("assert") || source.to_lowercase().contains("expect"),
    };
    let root = tree.root_node();
    let mut found = false;
    walk_ast(&root, source, lang, &mut |node, _| {
        let kind = node.kind();
        if kind == "macro_invocation" || kind == "assert_statement" || kind == "call_expression"
            || kind == "method_invocation" || kind == "call"
        {
            let text = node_text(*node, source);
            if text.contains("assert") || text.contains("expect") || text.contains("verify")
                || text.contains("check")
            {
                found = true;
            }
        }
        false
    });
    found || source.to_lowercase().contains("assert") || source.to_lowercase().contains("expect")
}

fn has_error_path_indicators_ast(source: &str, lang: Language) -> bool {
    let tree = match parse_ast(source, lang) {
        Some(t) => t,
        None => return false,
    };
    let root = tree.root_node();
    let mut found = false;
    walk_ast(&root, source, lang, &mut |node, _| {
        let kind = node.kind();
        match lang {
            Language::Rust => {
                if kind == "attribute_item" {
                    let text = node_text(*node, source);
                    if text.contains("should_panic") {
                        found = true;
                    }
                }
                if kind == "macro_invocation" {
                    let text = node_text(*node, source);
                    if text.contains("unwrap_err") || text.contains("expect_err") {
                        found = true;
                    }
                }
                if kind == "call_expression" {
                    let text = node_text(*node, source);
                    if text.contains("is_err") {
                        found = true;
                    }
                }
            }
            Language::Python => {
                if kind == "with_clause" {
                    let text = node_text(*node, source);
                    if text.contains("pytest.raises") || text.contains("raises") {
                        found = true;
                    }
                }
                if kind == "call" {
                    let text = node_text(*node, source);
                    if text.contains("assertRaises") {
                        found = true;
                    }
                }
            }
            Language::TypeScript | Language::Tsx => {
                if kind == "call_expression" {
                    let text = node_text(*node, source);
                    if text.contains("toThrow") || text.contains("rejects") {
                        found = true;
                    }
                }
            }
            Language::Go => {
                if kind == "call_expression" {
                    let text = node_text(*node, source);
                    if text.contains("Error") || text.contains("Fatal") {
                        found = true;
                    }
                }
            }
            Language::Java => {
                if kind == "method_invocation" {
                    let text = node_text(*node, source);
                    if text.contains("assertThrows") || text.contains("expected") {
                        found = true;
                    }
                }
            }
            _ => {}
        }
        false
    });
    found
}

fn has_boundary_value_indicators_ast(source: &str, _lang: Language) -> bool {
    let tree = match parse_ast(source, _lang) {
        Some(t) => t,
        None => return false,
    };
    let root = tree.root_node();
    let mut found = false;
    walk_ast(&root, source, _lang, &mut |node, _| {
        let kind = node.kind();
        if matches!(
            kind,
            "integer_literal" | "float_literal" | "number_literal" | "decimal_integer_literal"
        ) {
            let text = node_text(*node, source);
            if text == "0" || text == "-1" || text.contains("MAX") || text.contains("MIN")
                || text.contains("max") || text.contains("min")
            {
                found = true;
            }
        }
        if kind == "string" || kind == "string_literal" {
            let text = node_text(*node, source);
            if text == "\"\"" || text == "''" || text == "``" {
                found = true;
            }
        }
        false
    });
    found || source.to_lowercase().contains("empty") || source.contains("[]")
}

fn has_type_confusion_indicators_ast(source: &str, lang: Language) -> bool {
    let tree = match parse_ast(source, lang) {
        Some(t) => t,
        None => return false,
    };
    let root = tree.root_node();
    let mut found = false;
    walk_ast(&root, source, lang, &mut |node, _| {
        let kind = node.kind();
        let text = node_text(*node, source);
        if kind == "identifier" || kind == "none" || kind == "null" {
            if text == "None" || text == "null" || text == "undefined" || text == "nil" {
                found = true;
            }
        }
        if kind == "number_literal" || kind == "float_literal" {
            if text.to_uppercase().contains("NAN") || text.to_uppercase().contains("INF") {
                found = true;
            }
        }
        false
    });
    found
}

fn walk_ast<F>(node: &Node, source: &str, lang: Language, f: &mut F)
where
    F: FnMut(&Node, &str) -> bool,
{
    if f(node, source) {
        return;
    }
    let mut i = 0;
    while let Some(child) = node.child(i) {
        walk_ast(&child, source, lang, f);
        i += 1;
    }
}

fn compute_coverage_quality(source: &str, lang: Language) -> f32 {
    let mut score = 0.0f32;
    if has_happy_path_indicators_ast(source, lang) {
        score += 0.3;
    }
    if has_error_path_indicators_ast(source, lang) {
        score += 0.3;
    }
    if has_boundary_value_indicators_ast(source, lang) {
        score += 0.2;
    }
    if has_type_confusion_indicators_ast(source, lang) {
        score += 0.2;
    }
    score
}

// ── Mutation-based Gap Detection (AST-based) ──────────────────────────────────

fn find_arithmetic_in_surface(source: &str, _lang: Language) -> Vec<(String, u32)> {
    let mut locations = Vec::new();
    let arith_re = Regex::new(r"[+\-*/%]").unwrap();
    for (i, line) in source.lines().enumerate() {
        let line_num = (i + 1) as u32;
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with("#") {
            continue;
        }
        if arith_re.is_match(trimmed) {
            locations.push((format!("line {}", line_num), line_num));
        }
    }
    locations
}

fn find_conditionals_in_surface_ast(source: &str, lang: Language) -> Vec<(String, u32)> {
    let tree = match parse_ast(source, lang) {
        Some(t) => t,
        None => return vec![],
    };
    let root = tree.root_node();
    let mut locations = Vec::new();
    walk_ast(&root, source, lang, &mut |node, _| {
        let kind = node.kind();
        let is_conditional = matches!(
            kind,
            "if_statement" | "if_expression" | "match_expression" | "match_block"
                | "switch_statement" | "elif_clause" | "conditional_expression"
        );
        if is_conditional {
            let row = node.start_position().row as u32 + 1;
            locations.push((format!("line {}", row), row));
        }
        false
    });
    locations
}

fn find_string_ops_in_surface_ast(source: &str, lang: Language) -> Vec<(String, u32)> {
    let tree = match parse_ast(source, lang) {
        Some(t) => t,
        None => return vec![],
    };
    let root = tree.root_node();
    let mut locations = Vec::new();
    let str_methods = [
        "len", "trim", "split", "replace", "strip", "format", "to_string",
        "length", "substring", "Split", "SplitN",
    ];
    walk_ast(&root, source, lang, &mut |node, src| {
        let kind = node.kind();
        if kind == "call_expression" || kind == "call" || kind == "method_invocation" {
            let text = node_text(*node, src);
            for m in &str_methods {
                if text.contains(m) {
                    let row = node.start_position().row as u32 + 1;
                    locations.push((format!("line {}", row), row));
                    break;
                }
            }
        }
        if kind == "macro_invocation" {
            let text = node_text(*node, src);
            if text.contains("format!") || text.contains("format_args") {
                let row = node.start_position().row as u32 + 1;
                locations.push((format!("line {}", row), row));
            }
        }
        false
    });
    locations
}

fn find_nullable_in_surface_ast(source: &str, lang: Language) -> Vec<(String, u32)> {
    let tree = match parse_ast(source, lang) {
        Some(t) => t,
        None => return vec![],
    };
    let root = tree.root_node();
    let mut locations = Vec::new();
    let null_patterns: &[&str] = match lang {
        Language::Rust => &["Option", "Some", "None", "Result"],
        Language::Python => &["None", "Optional"],
        Language::TypeScript | Language::Tsx => &["null", "undefined", "?"],
        Language::Go => &["nil"],
        Language::Java => &["null", "Optional"],
        _ => &["null", "None"],
    };
    walk_ast(&root, source, lang, &mut |node, src| {
        let text = node_text(*node, src);
        for pat in null_patterns {
            if text.contains(pat) {
                let row = node.start_position().row as u32 + 1;
                locations.push((format!("line {}", row), row));
                break;
            }
        }
        false
    });
    locations
}

fn tests_exercise_boundaries(test_sources: &[&str], lang: Language) -> bool {
    for src in test_sources {
        if has_boundary_value_indicators_ast(src, lang) {
            return true;
        }
    }
    false
}

fn tests_exercise_both_branches(test_sources: &[&str], lang: Language) -> bool {
    for src in test_sources {
        if has_error_path_indicators_ast(src, lang) {
            return true;
        }
    }
    false
}

fn tests_exercise_string_boundaries_ast(test_sources: &[&str], lang: Language) -> bool {
    for src in test_sources {
        let tree = match parse_ast(src, lang) {
            Some(t) => t,
            None => continue,
        };
        let root = tree.root_node();
        let mut found = false;
        walk_ast(&root, src, lang, &mut |node, source| {
            let kind = node.kind();
            if kind == "string" || kind == "string_literal" {
                let text = node_text(*node, source);
                if text == "\"\"" || text == "''" {
                    found = true;
                }
            }
            let text = node_text(*node, source);
            if text.to_lowercase().contains("empty") || text.to_lowercase().contains("unicode")
                || text.to_lowercase().contains("long")
            {
                found = true;
            }
            false
        });
        if found {
            return true;
        }
    }
    false
}

fn tests_exercise_nullability_ast(test_sources: &[&str], lang: Language) -> bool {
    for src in test_sources {
        if has_type_confusion_indicators_ast(src, lang) {
            return true;
        }
        let tree = match parse_ast(src, lang) {
            Some(t) => t,
            None => continue,
        };
        let root = tree.root_node();
        let mut found = false;
        walk_ast(&root, src, lang, &mut |node, source| {
            let text = node_text(*node, source);
            if text == "None" || text == "null" || text == "undefined" || text == "nil" {
                found = true;
            }
            false
        });
        if found {
            return true;
        }
    }
    false
}

fn tests_assert_return_value(test_sources: &[&str], lang: Language) -> bool {
    for src in test_sources {
        let strengths = score_assertions_ast(src, lang);
        if strengths.iter().any(|&s| s >= 0.7) {
            return true;
        }
    }
    false
}

/// Static mutation analysis: find places where a mutation would survive.
fn analyze_mutation_gaps_inner(
    surface_source: &str,
    test_sources: &[&str],
    lang: Language,
) -> Vec<MutationGap> {
    let mut gaps = Vec::new();

    let arith_locs = find_arithmetic_in_surface(surface_source, lang);
    if !tests_exercise_boundaries(test_sources, lang) && !arith_locs.is_empty() {
        for (loc, _) in arith_locs {
            gaps.push(MutationGap {
                location: loc.clone(),
                mutation_type: MutationType::ArithmeticBoundary,
                description: "Arithmetic ops present; no test exercises boundary values (0, -1, max)"
                    .to_string(),
            });
        }
    }

    let cond_locs = find_conditionals_in_surface_ast(surface_source, lang);
    if !tests_exercise_both_branches(test_sources, lang) && !cond_locs.is_empty() {
        for (loc, _) in cond_locs {
            gaps.push(MutationGap {
                location: loc,
                mutation_type: MutationType::ConditionalNegation,
                description: "Conditional present; no test exercises error/alternative branch"
                    .to_string(),
            });
        }
    }

    let str_locs = find_string_ops_in_surface_ast(surface_source, lang);
    if !tests_exercise_string_boundaries_ast(test_sources, lang) && !str_locs.is_empty() {
        for (loc, _) in str_locs {
            gaps.push(MutationGap {
                location: loc,
                mutation_type: MutationType::StringBoundary,
                description: "String ops present; no test uses empty/long/unicode strings"
                    .to_string(),
            });
        }
    }

    let null_locs = find_nullable_in_surface_ast(surface_source, lang);
    if !tests_exercise_nullability_ast(test_sources, lang) && !null_locs.is_empty() {
        for (loc, _) in null_locs {
            gaps.push(MutationGap {
                location: loc,
                mutation_type: MutationType::NullabilityFlip,
                description: "Nullable type present; no test passes null/None/undefined".to_string(),
            });
        }
    }

    if !tests_assert_return_value(test_sources, lang)
        && !surface_source.lines().all(|l| l.trim().is_empty())
    {
        gaps.push(MutationGap {
            location: "surface".to_string(),
            mutation_type: MutationType::ReturnValueIgnored,
            description: "Tests may not assert on return values; mutations to return could survive"
                .to_string(),
        });
    }

    let mut seen = HashSet::new();
    let mut unique = Vec::new();
    for g in gaps {
        let key = (g.location.clone(), g.mutation_type);
        if seen.insert(key) {
            unique.push(g);
        }
    }
    unique
}

/// Static mutation analysis: find places where a mutation would survive.
pub fn analyze_mutation_gaps(
    surface_source: &str,
    test_sources: &[&str],
    lang: Language,
) -> Vec<MutationGap> {
    analyze_mutation_gaps_inner(surface_source, test_sources, lang)
}

// ── Public API ───────────────────────────────────────────────────────────────

/// Score test quality for a single test file. Produces assertion score, coverage
/// quality, and mutation gaps (empty when no surface provided).
pub fn score_test_quality(test_source: &str, lang: Language) -> TestQualityReport {
    score_test_quality_with_file_path(test_source, lang, "unknown")
}

fn score_test_quality_with_file_path(
    test_source: &str,
    lang: Language,
    file_path: &str,
) -> TestQualityReport {
    let assertion_score = compute_assertion_score(test_source, lang);
    let coverage_quality = compute_coverage_quality(test_source, lang);
    let mutation_gaps = Vec::new();
    let grade = grade_from_scores(assertion_score, coverage_quality, mutation_gaps.len());
    TestQualityReport {
        file_path: file_path.to_string(),
        assertion_score,
        coverage_quality,
        mutation_gaps,
        grade,
    }
}

/// Produce a full quality report including mutation gaps when surface is provided.
pub fn score_test_quality_with_surface(
    test_source: &str,
    surface_source: &str,
    lang: Language,
    file_path: &str,
) -> TestQualityReport {
    let assertion_score = compute_assertion_score(test_source, lang);
    let coverage_quality = compute_coverage_quality(test_source, lang);
    let test_refs: Vec<&str> = vec![test_source];
    let mutation_gaps = analyze_mutation_gaps_inner(surface_source, &test_refs, lang);
    let grade = grade_from_scores(assertion_score, coverage_quality, mutation_gaps.len());
    TestQualityReport {
        file_path: file_path.to_string(),
        assertion_score,
        coverage_quality,
        mutation_gaps,
        grade,
    }
}

/// Compute grade from assertion score, coverage quality, and mutation gap count.
pub fn grade_from_scores(assertion: f32, coverage: f32, mutation_gap_count: usize) -> char {
    let gap_penalty = (mutation_gap_count as f32 * 0.1).min(0.3);
    let combined = (assertion * 0.5 + coverage * 0.5) - gap_penalty;
    if combined >= 0.9 {
        'A'
    } else if combined >= 0.75 {
        'B'
    } else if combined >= 0.6 {
        'C'
    } else if combined >= 0.4 {
        'D'
    } else {
        'F'
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn assertion_strength_exact_match_rust() {
        let src = r#"
#[test]
fn test_add() {
    assert_eq!(add(2, 3), 5);
}
"#;
        let score = compute_assertion_score(src, Language::Rust);
        assert!(score >= 0.95, "assert_eq! should score ~1.0, got {}", score);
    }

    #[test]
    fn assertion_strength_existence_rust() {
        let src = r#"
#[test]
fn test_result() {
    let r = foo();
    assert!(r.is_ok());
}
"#;
        let score = compute_assertion_score(src, Language::Rust);
        assert!(score >= 0.6, "is_ok assertion should score ~0.7, got {}", score);
    }

    #[test]
    fn assertion_strength_trivial_rust() {
        let src = r#"
#[test]
fn test_smoke() {
    assert!(true);
}
"#;
        let score = compute_assertion_score(src, Language::Rust);
        assert!(score <= 0.5, "trivial assert should score ~0.3, got {}", score);
    }

    #[test]
    fn assertion_strength_no_assertions() {
        let src = r#"
#[test]
fn test_smoke() {
    let _ = foo();
}
"#;
        let score = compute_assertion_score(src, Language::Rust);
        assert_eq!(score, 0.0);
    }

    #[test]
    fn assertion_strength_typescript_exact() {
        let src = r#"
it('adds numbers', () => {
    expect(add(2, 3)).toBe(5);
});
"#;
        let score = compute_assertion_score(src, Language::TypeScript);
        assert!(score >= 0.95);
    }

    #[test]
    fn assertion_strength_python_exact() {
        let src = r#"
def test_add():
    assert add(2, 3) == 5
"#;
        let score = compute_assertion_score(src, Language::Python);
        assert!(score >= 0.95);
    }

    #[test]
    fn coverage_quality_happy_path() {
        let src = "assert_eq!(foo(), 42);";
        let q = compute_coverage_quality(src, Language::Rust);
        assert!(q >= 0.3);
    }

    #[test]
    fn coverage_quality_error_path_rust() {
        let src = r#"
#[test]
#[should_panic]
fn test_panic() { bad(); }
"#;
        let q = compute_coverage_quality(src, Language::Rust);
        assert!(q >= 0.3, "should_panic indicates error path coverage");
    }

    #[test]
    fn coverage_quality_boundary_python() {
        let src = r#"
def test_boundary():
    assert process(0) == 0
    assert process("") == ""
"#;
        let q = compute_coverage_quality(src, Language::Python);
        assert!(q >= 0.5);
    }

    #[test]
    fn mutation_gaps_arithmetic() {
        let surface = "fn add(a: i32, b: i32) -> i32 { a + b }";
        let tests = ["fn test() { let _ = add(1, 2); }"];
        let gaps = analyze_mutation_gaps(surface, &tests, Language::Rust);
        let arith: Vec<_> = gaps
            .iter()
            .filter(|g| g.mutation_type == MutationType::ArithmeticBoundary)
            .collect();
        assert!(
            !arith.is_empty()
                || gaps
                    .iter()
                    .any(|g| g.mutation_type == MutationType::ReturnValueIgnored),
            "arithmetic or return-value gap expected"
        );
    }

    #[test]
    fn mutation_gaps_conditional() {
        let surface = r#"
fn classify(x: i32) -> &str {
    if x > 0 { "pos" } else { "neg" }
}
"#;
        let tests = ["fn test() { assert_eq!(classify(1), \"pos\"); }"];
        let gaps = analyze_mutation_gaps(surface, &tests, Language::Rust);
        let cond: Vec<_> = gaps
            .iter()
            .filter(|g| g.mutation_type == MutationType::ConditionalNegation)
            .collect();
        assert!(
            !cond.is_empty(),
            "conditional branch not covered should yield gap"
        );
    }

    #[test]
    fn grade_from_scores_a() {
        assert_eq!(grade_from_scores(1.0, 1.0, 0), 'A');
    }

    #[test]
    fn grade_from_scores_f() {
        assert_eq!(grade_from_scores(0.0, 0.0, 5), 'F');
    }

    #[test]
    fn grade_from_scores_gaps_penalty() {
        let a = grade_from_scores(0.9, 0.9, 0);
        let b = grade_from_scores(0.9, 0.9, 3);
        assert_eq!(a, 'A');
        assert!(b != 'A', "3 mutation gaps should reduce grade from A");
    }

    #[test]
    fn score_test_quality_api() {
        let src = r#"
#[test]
fn test_foo() {
    assert_eq!(foo(1, 2), 3);
}
"#;
        let report = score_test_quality(src, Language::Rust);
        assert_eq!(report.file_path, "unknown");
        assert!(report.assertion_score >= 0.9);
        assert!(
            matches!(report.grade, 'A' | 'B' | 'C'),
            "grade should reflect assertion strength"
        );
    }
}
