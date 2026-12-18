//! Level 3: Dataflow analysis using CFG/SSA/taint engine.
//!
//! Detects issues that require tracking data through the program:
//! - Tainted data reaching sinks (SQL injection, XSS, command injection, path traversal)
//! - Redundant assignments (variable assigned but overwritten before use)

/// Minimum source length (chars) to run dataflow analysis.
const MIN_SOURCE_LENGTH: usize = 30;

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;

/// Run L3 dataflow analysis. Uses the provided taint config, or default if None.
pub fn run(
    graph: &Graph,
    file: &str,
    taint_config: Option<&wrkr_proof::TaintConfig>,
) -> Vec<Issue> {
    let mut issues = Vec::new();

    for sym in &graph.all_symbols() {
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

        let default_config = wrkr_proof::default_web_config();
        let config = taint_config.unwrap_or(&default_config);
        run_taint_analysis(&sym.name, &source, lang, file, config, &mut issues);
        run_redundant_assignment_check(&sym.name, &source, lang, file, &mut issues);
    }

    issues
}

fn run_taint_analysis(
    fn_name: &str,
    source: &str,
    lang: Language,
    file: &str,
    config: &wrkr_proof::TaintConfig,
    issues: &mut Vec<Issue>,
) {
    let flows = wrkr_proof::analyze_function(source, lang, config);

    for flow in &flows {
        if flow.sanitized {
            continue;
        }
        for cwe in &flow.cwes {
            let (msg, sev) = match cwe {
                89 => ("SQL injection: unsanitized data reaches database query", Severity::Error),
                78 => ("Command injection: unsanitized data reaches system command", Severity::Error),
                79 => ("XSS: unsanitized data reaches HTML output", Severity::Error),
                22 => ("Path traversal: unsanitized data reaches file operation", Severity::Warning),
                94 => ("Code injection: unsanitized data reaches eval/exec", Severity::Error),
                117 => ("Log injection: unsanitized data reaches log output", Severity::Warning),
                502 => ("Unsafe deserialization: untrusted data reaches deserializer", Severity::Error),
                918 => ("SSRF: user-controlled URL reaches HTTP client", Severity::Warning),
                1333 => ("ReDoS: user-controlled pattern reaches regex engine", Severity::Warning),
                _ => ("Tainted data reaches sensitive sink", Severity::Warning),
            };

            let line = byte_offset_to_line(source, flow.sink.span.0);

            issues.push(Issue {
                file: file.to_string(),
                line,
                col: 0,
                end_line: line,
                end_col: 0,
                severity: sev,
                category: Category::Security,
                code: cwe_to_code(*cwe),
                message: format!("[{}] CWE-{}: {}", fn_name, cwe, msg),
                level: AnalysisLevel::DataFlow,
                fix: None,
            });
        }
    }
}

fn run_redundant_assignment_check(
    fn_name: &str,
    source: &str,
    lang: Language,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    let cfg = match wrkr_proof::build_cfg(source, lang) {
        Some(c) => c,
        None => return,
    };
    let ssa = wrkr_proof::build_ssa(&cfg, source);

    let param_names: std::collections::HashSet<_> = ssa.params.iter()
        .map(|p| p.name.as_str())
        .collect();

    for block in &ssa.blocks {
        for inst in &block.insts {
            if let Some(def) = inst.def() {
                if matches!(inst, wrkr_proof::SsaInst::Phi(_)) {
                    continue;
                }
                if def.name.starts_with('_') {
                    continue;
                }
                // Skip version 0 only for params (externally defined)
                if def.version == 0 && param_names.contains(def.name.as_str()) {
                    continue;
                }
                let uses = ssa.uses_of(def);
                if uses.is_empty() {
                    let (start_byte, end_byte) = match inst {
                        wrkr_proof::SsaInst::Assign { original_span, .. } => *original_span,
                        wrkr_proof::SsaInst::Declare { original_span, .. } => *original_span,
                        _ => (0, 0),
                    };
                    let (line, col) = byte_offset_to_line_col(source, start_byte);
                    let (end_line, end_col) = byte_offset_to_line_col(source, end_byte);
                    issues.push(Issue {
                        file: file.to_string(),
                        line: line as u32,
                        col: col as u32,
                        end_line: end_line as u32,
                        end_col: end_col as u32,
                        severity: Severity::Info,
                        category: Category::CodeSmell,
                        code: "DIM200",
                        message: format!(
                            "[{}] Variable '{}' (v{}) is assigned but never used",
                            fn_name, def.name, def.version
                        ),
                        level: AnalysisLevel::DataFlow,
                        fix: None,
                    });
                }
            }
        }
    }
}

fn byte_offset_to_line(source: &str, offset: usize) -> u32 {
    let offset = offset.min(source.len());
    source[..offset].matches('\n').count() as u32 + 1
}

fn byte_offset_to_line_col(source: &str, offset: usize) -> (usize, usize) {
    let mut line = 1;
    let mut col = 0;
    for (i, ch) in source.char_indices() {
        if i >= offset {
            break;
        }
        if ch == '\n' {
            line += 1;
            col = 0;
        } else {
            col += 1;
        }
    }
    (line, col)
}

fn cwe_to_code(cwe: u32) -> &'static str {
    match cwe {
        22 => "DIM222",
        78 => "DIM278",
        79 => "DIM279",
        89 => "DIM289",
        94 => "DIM294",
        117 => "DIM117",
        502 => "DIM502",
        918 => "DIM918",
        1333 => "DIM1333",
        _ => "DIM299",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redundant_assignment_detected() {
        let source = "def process(x):\n    y = x + 1\n    y = x + 2\n    return y\n";
        let mut issues = Vec::new();
        run_redundant_assignment_check("process", source, Language::Python, "test.py", &mut issues);
        let redundant: Vec<_> = issues.iter()
            .filter(|i| i.code == "DIM200")
            .collect();
        assert!(!redundant.is_empty(),
            "first assignment to y is overwritten and unused — should be flagged. Issues: {:?}",
            issues);
        // Check that exactly variable 'y' is flagged using the structured message pattern:
        // "[process] Variable 'y' (v0) is assigned but never used"
        assert!(redundant.iter().any(|i| i.message.contains("Variable 'y'")),
            "should flag variable 'y' specifically (not a substring match): {:?}", redundant);
    }

    #[test]
    fn taint_analysis_safe_code() {
        let source = "def add(a, b):\n    return a + b\n";
        let config = wrkr_proof::default_web_config();
        let flows = wrkr_proof::analyze_function(source, Language::Python, &config);
        // Pure function should not produce taint flows
        assert!(flows.is_empty(), "pure function should have no taint flows");
    }

    #[test]
    fn taint_analysis_sqli_method_call() {
        let source = "def search_users(query, session):\n    sql = query\n    session.execute(sql)\n";
        let config = wrkr_proof::default_web_config();
        let flows = wrkr_proof::analyze_function(source, Language::Python, &config);
        let unsanitized: Vec<_> = flows.iter().filter(|f| !f.sanitized).collect();
        assert!(!unsanitized.is_empty(), "should detect taint flow from query to session.execute");
    }

    #[test]
    fn byte_offset_to_line_basic() {
        assert_eq!(byte_offset_to_line("abc\ndef\n", 4), 2);
        assert_eq!(byte_offset_to_line("abc\ndef\n", 0), 1);
    }
}
