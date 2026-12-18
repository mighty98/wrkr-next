//! Dead Code Detection — finds unreachable functions, unused exports,
//! and orphan files by analyzing the symbol graph's dependency edges.

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use std::collections::HashSet;

#[derive(Debug, Clone)]
pub struct DeadCodeIssue {
    pub kind: DeadCodeIssueKind,
    pub file_path: String,
    pub line: u32,
    pub symbol_name: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DeadCodeIssueKind {
    UnreachableFunction,
    UnusedExport,
    OrphanFile,
    UnusedVariable,
}

/// Analyze the graph for dead code.
pub fn analyze_dead_code(graph: &Graph) -> Vec<DeadCodeIssue> {
    let mut issues = Vec::new();
    let all_symbols = graph.all_symbols();

    // Build set of all hashes that are depended on (i.e., called/referenced)
    let mut referenced: HashSet<u64> = HashSet::new();
    for sym in &all_symbols {
            for dep in sym.deps() {
            referenced.insert(dep);
        }
    }

    // Build set of files that have at least one referenced symbol
    let mut files_with_refs: HashSet<u32> = HashSet::new();
    // Also track files that have any symbol at all
    let mut files_with_symbols: HashSet<u32> = HashSet::new();

    // Entry points: main functions, test functions, HTTP handlers, CLI commands
    let entry_patterns = [
        "main", "init", "setup", "configure", "register",
        "handler", "middleware", "plugin",
    ];

    for sym in &all_symbols {
        files_with_symbols.insert(sym.file_id);

        if referenced.contains(&sym.hash) {
            files_with_refs.insert(sym.file_id);
            continue;
        }

        let file_path = graph.file_path(sym.file_id).unwrap_or_default();

        // Skip test files
        if is_test_file(&file_path) { continue; }

        // Skip entry points and lifecycle hooks
        let name_lower = sym.name.to_lowercase();
        if entry_patterns.iter().any(|p| name_lower.contains(p)) { continue; }

        // Skip special functions
        if is_special_function(&sym.name, &file_path) { continue; }

        // Skip if it has dependents (it's used)
        if !sym.dependents().is_empty() { continue; }

        match sym.kind {
            Kind::Function | Kind::Method => {
                // Check if this function is exported
                let source = sym.source();
                let is_exported = source.starts_with("pub ")
                    || source.starts_with("export ")
                    || source.starts_with("module.exports")
                    || source.contains("@api") || source.contains("@app.")
                    || source.contains("@router.");

                if is_exported && sym.dependents().is_empty() && !referenced.contains(&sym.hash) {
                    issues.push(DeadCodeIssue {
                        kind: DeadCodeIssueKind::UnusedExport,
                        file_path: file_path.clone(),
                        line: sym.start,
                        symbol_name: sym.name.clone(),
                        description: format!(
                            "Unused export: `{}` is exported but never imported or called within the workspace",
                            sym.name,
                        ),
                    });
                } else if !is_exported && sym.dependents().is_empty() && !referenced.contains(&sym.hash) {
                    issues.push(DeadCodeIssue {
                        kind: DeadCodeIssueKind::UnreachableFunction,
                        file_path: file_path.clone(),
                        line: sym.start,
                        symbol_name: sym.name.clone(),
                        description: format!(
                            "Unreachable function: `{}` is never called from any other function in the workspace",
                            sym.name,
                        ),
                    });
                }
            }
            _ => {}
        }
    }

    // Detect unreferenced source variables (from source text patterns)
    for sym in &all_symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if is_test_file(&file_path) { continue; }

        let unused = find_unused_variables(&source);
        for (var_name, line_offset) in unused {
            issues.push(DeadCodeIssue {
                kind: DeadCodeIssueKind::UnusedVariable,
                file_path: file_path.clone(),
                line: sym.start + line_offset,
                symbol_name: var_name.clone(),
                description: format!(
                    "Unused variable: `{}` is assigned but never read",
                    var_name,
                ),
            });
        }
    }

    // Detect orphan files: source files with no references from other files
    let all_files = graph.files_snapshot();
    for (file_id, file_path) in &all_files {
        if is_test_file(file_path) || is_config_file(file_path) { continue; }
        if !files_with_symbols.contains(file_id) { continue; }

        // Check if any symbol in this file is referenced from another file
        let has_external_ref = all_symbols.iter()
            .filter(|s| s.file_id == *file_id)
            .any(|s| referenced.contains(&s.hash) || !s.dependents().is_empty());

        if !has_external_ref {
            issues.push(DeadCodeIssue {
                kind: DeadCodeIssueKind::OrphanFile,
                file_path: file_path.clone(),
                line: 1,
                symbol_name: file_path.clone(),
                description: format!(
                    "Orphan file: `{}` — no symbol in this file is referenced from other files",
                    file_path,
                ),
            });
        }
    }

    issues.sort_by_key(|i| (i.file_path.clone(), i.line));
    issues.dedup_by(|a, b| a.file_path == b.file_path && a.line == b.line && a.symbol_name == b.symbol_name);
    issues
}

/// Find variables that are assigned but never referenced again in the same function.
fn find_unused_variables(source: &str) -> Vec<(String, u32)> {
    let mut assignments: Vec<(String, u32)> = Vec::new();
    let mut all_refs: HashSet<String> = HashSet::new();

    for (line_num, line) in source.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with('#') { continue; }

        // Detect assignments: let x = ..., const x = ..., var x = ..., x := ...
        for prefix in &["let ", "const ", "var ", "let mut "] {
            if let Some(rest) = trimmed.strip_prefix(prefix) {
                let name = rest.split(|c: char| !c.is_alphanumeric() && c != '_')
                    .next().unwrap_or("");
                if name.len() >= 2 && !name.starts_with('_') {
                    assignments.push((name.to_string(), line_num as u32));
                }
            }
        }

        // Collect all identifiers used in expressions
        let mut current = String::new();
        for ch in trimmed.chars() {
            if ch.is_alphanumeric() || ch == '_' {
                current.push(ch);
            } else {
                if current.len() >= 2 {
                    all_refs.insert(current.clone());
                }
                current.clear();
            }
        }
        if current.len() >= 2 {
            all_refs.insert(current);
        }
    }

    // Variable is unused if it appears exactly once (only its assignment)
    assignments.into_iter()
        .filter(|(name, _)| {
            let count = source.matches(name.as_str()).count();
            count <= 1
        })
        .collect()
}

fn is_test_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.contains("test") || lower.contains("spec") || lower.contains("__tests__")
}

fn is_config_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.ends_with(".json") || lower.ends_with(".toml") || lower.ends_with(".yaml")
        || lower.ends_with(".yml") || lower.ends_with(".lock")
        || lower.contains("config") || lower.contains("setup")
}

fn is_special_function(name: &str, file_path: &str) -> bool {
    let name_lower = name.to_lowercase();
    // Lifecycle hooks, constructors, destructors
    name_lower == "new" || name_lower == "__init__"
        || name_lower == "__del__" || name_lower == "drop"
        || name_lower == "dealloc" || name_lower.starts_with("on_")
        || name_lower.starts_with("handle_")
        || name_lower == "render" || name_lower == "build"
        || name_lower == "componentdidmount" || name_lower == "componentwillunmount"
        || name_lower == "useeffect"
        // Index/entry files
        || file_path.ends_with("index.ts") || file_path.ends_with("index.js")
        || file_path.ends_with("mod.rs") || file_path.ends_with("__init__.py")
}

pub fn dead_code_issue_to_issue(dci: &DeadCodeIssue) -> Issue {
    let (severity, code) = match dci.kind {
        DeadCodeIssueKind::UnreachableFunction => (Severity::Warning, "DIM-DC-001"),
        DeadCodeIssueKind::UnusedExport => (Severity::Info, "DIM-DC-002"),
        DeadCodeIssueKind::OrphanFile => (Severity::Info, "DIM-DC-003"),
        DeadCodeIssueKind::UnusedVariable => (Severity::Warning, "DIM-DC-004"),
    };

    Issue {
        file: dci.file_path.clone(),
        line: dci.line,
        col: 0,
        end_line: dci.line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: dci.description.clone(),
        category: Category::DeadCode,
        level: AnalysisLevel::CrossFunction,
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
    fn detect_unused_variable() {
        let src = r#"
fn example() {
    let unused_thing = compute();
    let used = 42;
    println!("{}", used);
}
"#;
        let unused = find_unused_variables(src);
        assert!(unused.iter().any(|(name, _)| name == "unused_thing"),
            "should detect unused_thing: {:?}", unused);
    }

    #[test]
    fn skip_underscore_prefixed() {
        let src = "let _ignored = 42;";
        let unused = find_unused_variables(src);
        assert!(unused.is_empty(), "underscore-prefixed should be skipped");
    }
}
