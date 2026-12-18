pub mod l1_ast;
pub mod l2_cross_fn;
pub mod l3_dataflow;
pub mod l4_interproc;

use wrkr_core::graph::Graph;
use wrkr_core::issue::Issue;
use wrkr_parser::Language;

/// Run Level 1 (AST pattern) checks on a single file.
pub fn analyze_file(source: &str, lang: Language, file: &str) -> Vec<Issue> {
    let grammar = lang.grammar();
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return Vec::new();
    };
    l1_ast::run(&tree, source, lang, file)
}

/// Run all three levels of analysis on a file (L1 AST + L2 cross-function + L3 dataflow).
/// If `taint_config` is provided, custom taint rules from `.wrkr-rules.toml` are used.
pub fn analyze_file_full(
    source: &str,
    lang: Language,
    file: &str,
    graph: &Graph,
    taint_config: Option<&wrkr_proof::TaintConfig>,
) -> Vec<Issue> {
    let mut issues = analyze_file(source, lang, file);
    issues.extend(l2_cross_fn::run(graph, file));
    issues.extend(l3_dataflow::run(graph, file, taint_config));
    issues
}

/// Run L4 cross-file inter-procedural analysis over the whole graph.
/// This should be called once after all files are indexed, not per-file.
pub fn analyze_interproc(graph: &Graph, root: &std::path::Path) -> Vec<Issue> {
    l4_interproc::run(graph, root)
}

/// Run L4 with a custom taint config (from the adaptive inference engine).
pub fn analyze_interproc_with_config(
    graph: &Graph,
    root: &std::path::Path,
    taint_config: &wrkr_proof::TaintConfig,
) -> Vec<Issue> {
    l4_interproc::run_with_config(graph, root, Some(taint_config))
}
