//! Convert wrkr issues to LSP diagnostics.

use wrkr_core::issue::{Issue, Severity};
use std::path::Path;
use tower_lsp::lsp_types::*;

/// Run analysis on a single file and return issues.
pub fn analyze_single_file(
    file_path: &Path,
    graph: &wrkr_core::Graph,
    taint_config: Option<&wrkr_proof::TaintConfig>,
) -> Vec<Issue> {
    let file_str = match file_path.to_str() {
        Some(s) => s,
        None => return vec![],
    };

    let lang = match wrkr_parser::Language::from_path(file_path) {
        Some(l) => l,
        None => return vec![],
    };

    let source = match std::fs::read_to_string(file_path) {
        Ok(s) => s,
        Err(_) => return vec![],
    };

    wrkr_analyzer::analyze_file_full(
        &source,
        lang,
        file_str,
        graph,
        taint_config,
    )
}

/// Convert an Issue to an LSP Diagnostic.
pub fn issue_to_diagnostic(issue: Issue) -> Diagnostic {
    let severity = match issue.severity {
        Severity::Error => DiagnosticSeverity::ERROR,
        Severity::Warning => DiagnosticSeverity::WARNING,
        Severity::Info => DiagnosticSeverity::INFORMATION,
        Severity::Hint => DiagnosticSeverity::HINT,
    };

    let line = if issue.line > 0 { issue.line - 1 } else { 0 };

    Diagnostic {
        range: Range {
            start: Position { line, character: 0 },
            end: Position { line, character: 200 },
        },
        severity: Some(severity),
        code: Some(NumberOrString::String(issue.code.to_string())),
        code_description: None,
        source: Some("wrkr".to_string()),
        message: issue.message,
        related_information: None,
        tags: None,
        data: Some(serde_json::json!({
            "rule_id": issue.code,
            "file": issue.file,
            "line": issue.line,
        })),
    }
}
