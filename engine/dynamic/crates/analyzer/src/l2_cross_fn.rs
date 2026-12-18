//! Level 2: Cross-function analysis using the symbol graph.
//!
//! Detects issues that span multiple functions:
//! - Unused public functions (declared but never called)
//! - Circular call chains (A→B→C→A)
//! - Dead parameter (param never used in callee body)

/// Minimum source length (chars) to run dead-parameter check.
const MIN_SOURCE_LENGTH: usize = 20;

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::HashSet;
use tree_sitter::Parser;

pub fn run(graph: &Graph, file: &str) -> Vec<Issue> {
    let mut issues = Vec::new();

    let all_syms = graph.all_symbols();
    check_unused_functions(&all_syms, graph, file, &mut issues);
    check_circular_calls(&all_syms, graph, file, &mut issues);
    check_dead_parameters(&all_syms, graph, file, &mut issues);

    issues
}

/// Public functions that are never referenced in any other symbol's deps.
fn check_unused_functions(
    all_syms: &[wrkr_core::symbol::Symbol],
    graph: &Graph,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    let all_dep_targets: HashSet<u64> = all_syms.iter()
        .flat_map(|s| s.deps())
        .collect();

    for sym in all_syms {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let sym_file = graph.file_path(sym.file_id).unwrap_or_default();
        if sym_file != file {
            continue;
        }
        let name = &sym.name;
        if name.starts_with('_') || name == "main" || name == "init" || name == "setup"
            || name == "new" || name == "default"
        {
            continue;
        }
        if sym.dependents().is_empty() && !all_dep_targets.contains(&sym.hash) {
            issues.push(Issue {
                file: file.to_string(),
                line: sym.start,
                col: 0,
                end_line: sym.start,
                end_col: 0,
                severity: Severity::Info,
                category: Category::CodeSmell,
                code: "DIM100",
                message: format!("Function '{}' appears unused — no call sites found in the graph", name),
                level: AnalysisLevel::CrossFunction,
                fix: None,
            });
        }
    }
}

/// Detect circular call chains using DFS on the call graph.
fn check_circular_calls(
    all_syms: &[wrkr_core::symbol::Symbol],
    graph: &Graph,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    let file_fns: Vec<u64> = all_syms.iter()
        .filter(|s| {
            let sym_file = graph.file_path(s.file_id).unwrap_or_default();
            sym_file == file && matches!(s.kind, Kind::Function | Kind::Method)
        })
        .map(|s| s.hash)
        .collect();

    let mut reported = HashSet::new();
    for &start in &file_fns {
        let mut visited = HashSet::new();
        let mut path = Vec::new();
        if find_cycle(graph, start, &mut visited, &mut path) {
            let cycle_key: Vec<u64> = {
                let mut k = path.clone();
                k.sort();
                k
            };
            if reported.insert(cycle_key) {
                let chain: Vec<String> = path.iter()
                    .filter_map(|h| graph.get(*h).map(|s| s.name.clone()))
                    .collect();
                if !chain.is_empty() {
                    issues.push(Issue {
                        file: file.to_string(),
                        line: 1,
                        col: 0,
                        end_line: 1,
                        end_col: 0,
                        severity: Severity::Warning,
                        category: Category::Bug,
                        code: "DIM101",
                        message: format!("Circular call chain: {}", chain.join(" → ")),
                        level: AnalysisLevel::CrossFunction,
                        fix: None,
                    });
                }
            }
        }
    }
}

fn find_cycle(graph: &Graph, current: u64, visited: &mut HashSet<u64>, path: &mut Vec<u64>) -> bool {
    if path.contains(&current) {
        return true;
    }
    if visited.contains(&current) {
        return false;
    }
    visited.insert(current);
    path.push(current);

    if let Some(sym) = graph.get(current) {
        for dep in sym.deps() {
            if find_cycle(graph, dep, visited, path) {
                return true;
            }
        }
    }

    path.pop();
    false
}

/// Detect parameters that are never used in the function body.
fn check_dead_parameters(
    all_syms: &[wrkr_core::symbol::Symbol],
    graph: &Graph,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    for sym in all_syms {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let sym_file = graph.file_path(sym.file_id).unwrap_or_default();
        if sym_file != file {
            continue;
        }
        let source = sym.source();
        if source.is_empty() || source.len() < MIN_SOURCE_LENGTH {
            continue;
        }
        let lang = match Language::from_path(std::path::Path::new(file)) {
            Some(l) => l,
            None => continue,
        };

        let params = extract_param_names(&source, lang);
        let body = extract_body_text(&source);

        for param in &params {
            if param.starts_with('_') || param == "self" || param == "cls" || param == "this" {
                continue;
            }
            if !body.contains(param.as_str()) {
                issues.push(Issue {
                    file: file.to_string(),
                    line: sym.start,
                    col: 0,
                    end_line: sym.start,
                    end_col: 0,
                    severity: Severity::Warning,
                    category: Category::CodeSmell,
                    code: "DIM102",
                    message: format!("Parameter '{}' in '{}' is never used in the body", param, sym.name),
                    level: AnalysisLevel::CrossFunction,
                    fix: None,
                });
            }
        }
    }
}

fn extract_param_names(source: &str, lang: Language) -> Vec<String> {
    let grammar = lang.grammar();
    let mut parser = Parser::new();
    if parser.set_language(&grammar).is_err() {
        return vec![];
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return vec![];
    };

    let mut params = Vec::new();
    find_params(&tree.root_node(), source, &mut params);
    params
}

fn find_params(node: &tree_sitter::Node, source: &str, params: &mut Vec<String>) {
    let kind = node.kind();
    if kind == "parameters" || kind == "formal_parameters" || kind == "parameter_list" {
        for i in 0..node.named_child_count() {
            if let Some(child) = node.named_child(i as u32) {
                let name_node = child.child_by_field_name("name")
                    .or_else(|| child.child_by_field_name("pattern"))
                    .or_else(|| if child.kind() == "identifier" { Some(child) } else { None });
                if let Some(n) = name_node {
                    let text = &source[n.byte_range()];
                    if !text.is_empty() {
                        params.push(text.to_string());
                    }
                }
            }
        }
        return;
    }
    for i in 0..node.named_child_count() {
        if let Some(child) = node.named_child(i as u32) {
            find_params(&child, source, params);
        }
    }
}

fn extract_body_text(source: &str) -> &str {
    if let Some(idx) = source.find('{') {
        &source[idx..]
    } else if let Some(idx) = source.find(':') {
        &source[idx..]
    } else {
        source
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn param_extraction_python() {
        let params = extract_param_names(
            "def process(data, unused_flag):\n    return data.strip()\n",
            Language::Python,
        );
        assert!(params.contains(&"data".to_string()));
        assert!(params.contains(&"unused_flag".to_string()));
    }

    #[test]
    fn param_extraction_rust() {
        let params = extract_param_names(
            "fn process(data: &str, flag: bool) {\n    println!(\"{}\", data);\n}\n",
            Language::Rust,
        );
        assert!(params.contains(&"data".to_string()));
        assert!(params.contains(&"flag".to_string()));
    }

    #[test]
    fn body_extraction() {
        let body = extract_body_text("fn f(x: i32) { x + 1 }");
        assert!(body.starts_with('{'));
        assert!(body.contains("x + 1"));
    }

    #[test]
    fn empty_graph_no_issues() {
        let graph = Graph::new(64);
        let issues = run(&graph, "test.py");
        assert!(issues.is_empty());
    }
}
