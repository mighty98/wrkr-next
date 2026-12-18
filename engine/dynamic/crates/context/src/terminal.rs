//! Terminal Intelligence — graph-aware interpretation of command output.
//!
//! Unlike RTK (which compresses text mechanically — strip, group, truncate, dedup),
//! this module *understands* terminal output by resolving it against the symbol graph.
//!
//! Given `cargo test` output, it doesn't truncate 262 passing tests to "262 passed".
//! It extracts the 3 failing tests, resolves them to symbols in the graph, includes
//! their source, call chains, annotations (CVEs, taint flows), and returns a semantic
//! digest the LLM can act on immediately.
//!
//! The output is never "compressed text" — it's structured knowledge.

use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Kind, Symbol};
use std::collections::HashMap;

/// Classified terminal output type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputKind {
    TestResult,
    CompileError,
    LintWarning,
    BuildLog,
    DiffOutput,
    DirectoryListing,
    FileContent,
    PackageInstall,
    GenericLog,
    Unknown,
}

/// A single actionable item extracted from terminal output.
#[derive(Debug, Clone)]
pub struct TerminalFinding {
    pub kind: FindingKind,
    pub file: Option<String>,
    pub line: Option<u32>,
    pub symbol_name: Option<String>,
    pub message: String,
    /// Resolved symbol hash from the graph, if matched.
    pub resolved_hash: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FindingKind {
    TestFailure,
    TestPass,
    CompileError,
    CompileWarning,
    LintError,
    LintWarning,
    Deprecation,
    DiffAddition,
    DiffDeletion,
    FileEntry,
    Info,
}

/// The semantic digest: what the terminal told us, resolved against the graph.
#[derive(Debug, Clone)]
pub struct TerminalDigest {
    pub output_kind: OutputKind,
    pub summary_line: String,
    pub findings: Vec<TerminalFinding>,
    /// Symbols from the graph that are relevant to these findings.
    pub resolved_symbols: Vec<ResolvedTerminalSymbol>,
    /// The raw output, truncated to a budget if large.
    pub raw_truncated: Option<String>,
    pub stats: DigestStats,
}

#[derive(Debug, Clone)]
pub struct ResolvedTerminalSymbol {
    pub hash: u64,
    pub name: String,
    pub file: String,
    pub kind: Kind,
    pub signature: String,
    pub call_chain: Vec<String>,
    pub annotations: Vec<String>,
    pub relevance: SymbolRelevance,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SymbolRelevance {
    /// Directly mentioned in output (test name, error location).
    Direct,
    /// Called by or calls a direct symbol (1-hop).
    Neighbor,
}

#[derive(Debug, Clone, Default)]
pub struct DigestStats {
    pub raw_bytes: usize,
    pub digest_bytes: usize,
    pub findings_count: usize,
    pub symbols_resolved: usize,
    pub compression_ratio: f64,
}

/// Interpret terminal output against the symbol graph.
///
/// This is NOT compression. It's interpretation:
/// 1. Classify the output (test results? compile errors? diff?)
/// 2. Extract structured findings (which tests failed? which files errored?)
/// 3. Resolve findings to symbols in the graph
/// 4. Enrich with call chains, annotations, source
/// 5. Return a semantic digest the LLM can act on
pub fn interpret(raw: &str, graph: &Graph, max_output_bytes: usize) -> TerminalDigest {
    let output_kind = classify_output(raw);
    let findings = extract_findings(raw, output_kind);
    let resolved_symbols = resolve_findings(&findings, graph);

    let summary_line = build_summary(&findings, output_kind);
    let digest_text = compile_digest(&summary_line, &findings, &resolved_symbols, max_output_bytes);
    let digest_bytes = digest_text.len();

    TerminalDigest {
        output_kind,
        summary_line,
        findings: findings.clone(),
        resolved_symbols,
        raw_truncated: if raw.len() > max_output_bytes {
            Some(smart_truncate(raw, max_output_bytes / 4))
        } else {
            None
        },
        stats: DigestStats {
            raw_bytes: raw.len(),
            digest_bytes,
            findings_count: findings.len(),
            symbols_resolved: 0, // updated below
            compression_ratio: if raw.is_empty() { 1.0 } else { digest_bytes as f64 / raw.len() as f64 },
        },
    }
}

fn classify_output(raw: &str) -> OutputKind {
    let lower = raw.to_lowercase();
    let first_4k = if lower.len() > 4096 { &lower[..4096] } else { &lower };

    if first_4k.contains("test result:") || first_4k.contains("tests passed")
        || first_4k.contains("failures:") || first_4k.contains("passed;")
        || (first_4k.contains("test ") && first_4k.contains("... ok"))
        || first_4k.contains("jest") || first_4k.contains("pytest")
        || first_4k.contains("vitest") || first_4k.contains("mocha")
    {
        return OutputKind::TestResult;
    }
    if first_4k.contains("error[e") || first_4k.contains("error: could not compile")
        || first_4k.contains("syntaxerror") || first_4k.contains("compileerror")
        || first_4k.contains("typeerror:") || first_4k.contains("referenceerror:")
    {
        return OutputKind::CompileError;
    }
    if first_4k.contains("warning[") || first_4k.contains("eslint")
        || first_4k.contains("clippy") || first_4k.contains("pylint")
        || first_4k.contains("flake8") || first_4k.contains("mypy")
    {
        return OutputKind::LintWarning;
    }
    if first_4k.contains("diff --git") || first_4k.contains("@@") && first_4k.contains("+++") {
        return OutputKind::DiffOutput;
    }
    if first_4k.contains("npm install") || first_4k.contains("pip install")
        || first_4k.contains("cargo add") || first_4k.contains("added ") && first_4k.contains("packages")
    {
        return OutputKind::PackageInstall;
    }
    if first_4k.contains("compiling") || first_4k.contains("building")
        || first_4k.contains("linking") || first_4k.contains("finished")
    {
        return OutputKind::BuildLog;
    }

    OutputKind::Unknown
}

fn extract_findings(raw: &str, kind: OutputKind) -> Vec<TerminalFinding> {
    match kind {
        OutputKind::TestResult => extract_test_findings(raw),
        OutputKind::CompileError => extract_compile_findings(raw),
        OutputKind::LintWarning => extract_lint_findings(raw),
        OutputKind::DiffOutput => extract_diff_findings(raw),
        _ => extract_generic_findings(raw),
    }
}

fn extract_test_findings(raw: &str) -> Vec<TerminalFinding> {
    let mut findings = Vec::new();
    let mut pass_count = 0u32;
    let mut fail_count = 0u32;

    for line in raw.lines() {
        let trimmed = line.trim();

        // Rust: "test module::test_name ... ok" or "... FAILED"
        if trimmed.starts_with("test ") && (trimmed.ends_with("... ok") || trimmed.ends_with("... FAILED")) {
            let failed = trimmed.ends_with("FAILED");
            let name_part = trimmed.strip_prefix("test ").unwrap_or(trimmed);
            let test_name = name_part.split(" ...").next().unwrap_or(name_part).trim();

            if failed {
                fail_count += 1;
                findings.push(TerminalFinding {
                    kind: FindingKind::TestFailure,
                    file: None,
                    line: None,
                    symbol_name: Some(test_name.to_string()),
                    message: format!("FAILED: {}", test_name),
                    resolved_hash: None,
                });
            } else {
                pass_count += 1;
            }
        }

        // Jest/Vitest: "FAIL src/auth.test.ts" or "PASS src/auth.test.ts"
        if (trimmed.starts_with("FAIL ") || trimmed.starts_with("PASS ")) && trimmed.len() > 5 {
            let rest = &trimmed[5..];
            if trimmed.starts_with("FAIL") {
                fail_count += 1;
                findings.push(TerminalFinding {
                    kind: FindingKind::TestFailure,
                    file: Some(rest.trim().to_string()),
                    line: None,
                    symbol_name: None,
                    message: format!("FAILED: {}", rest.trim()),
                    resolved_hash: None,
                });
            } else {
                pass_count += 1;
            }
        }

        // pytest: "FAILED tests/test_auth.py::test_validate_token"
        if trimmed.starts_with("FAILED ") {
            fail_count += 1;
            let rest = trimmed.strip_prefix("FAILED ").unwrap_or(trimmed);
            let (file, func) = if let Some(pos) = rest.find("::") {
                (Some(rest[..pos].to_string()), Some(rest[pos+2..].to_string()))
            } else {
                (Some(rest.to_string()), None)
            };
            findings.push(TerminalFinding {
                kind: FindingKind::TestFailure,
                file,
                line: None,
                symbol_name: func,
                message: format!("FAILED: {}", rest),
                resolved_hash: None,
            });
        }

        // Assertion messages with file:line
        if trimmed.contains("assertion") || trimmed.contains("AssertionError") || trimmed.contains("panicked at") {
            if let Some((file, line_num)) = parse_file_line(trimmed) {
                findings.push(TerminalFinding {
                    kind: FindingKind::TestFailure,
                    file: Some(file),
                    line: Some(line_num),
                    symbol_name: None,
                    message: trimmed.to_string(),
                    resolved_hash: None,
                });
            }
        }
    }

    // Add a summary finding if we only have passes (avoid flooding with 262 pass entries)
    if findings.is_empty() && pass_count > 0 {
        findings.push(TerminalFinding {
            kind: FindingKind::TestPass,
            file: None,
            line: None,
            symbol_name: None,
            message: format!("{} tests passed", pass_count),
            resolved_hash: None,
        });
    } else if pass_count > 0 {
        findings.insert(0, TerminalFinding {
            kind: FindingKind::Info,
            file: None,
            line: None,
            symbol_name: None,
            message: format!("{} passed, {} failed", pass_count, fail_count),
            resolved_hash: None,
        });
    }

    findings
}

fn extract_compile_findings(raw: &str) -> Vec<TerminalFinding> {
    let mut findings = Vec::new();
    let lines: Vec<&str> = raw.lines().collect();
    let mut pending_error: Option<String> = None;
    let mut pending_warning: Option<String> = None;

    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim();

        // Rust: error message is on one line, --> location on the next
        if trimmed.starts_with("error:") || trimmed.starts_with("error[") {
            // Check if this line itself has -->
            if let Some(arrow_pos) = trimmed.find("-->") {
                let location = trimmed[arrow_pos + 3..].trim();
                if let Some((file, line_num)) = parse_file_line(location) {
                    let msg = trimmed[..arrow_pos].trim().to_string();
                    findings.push(TerminalFinding {
                        kind: FindingKind::CompileError,
                        file: Some(file),
                        line: Some(line_num),
                        symbol_name: None,
                        message: msg,
                        resolved_hash: None,
                    });
                    pending_error = None;
                    continue;
                }
            }
            pending_error = Some(trimmed.to_string());
        }

        // --> on its own line (Rust typical format)
        if trimmed.starts_with("-->") {
            if let Some((file, line_num)) = parse_file_line(trimmed) {
                if let Some(msg) = pending_error.take() {
                    findings.push(TerminalFinding {
                        kind: FindingKind::CompileError,
                        file: Some(file),
                        line: Some(line_num),
                        symbol_name: None,
                        message: msg,
                        resolved_hash: None,
                    });
                } else if let Some(msg) = pending_warning.take() {
                    findings.push(TerminalFinding {
                        kind: FindingKind::CompileWarning,
                        file: Some(file),
                        line: Some(line_num),
                        symbol_name: None,
                        message: msg,
                        resolved_hash: None,
                    });
                }
                continue;
            }
        }

        // TypeScript/JS: "src/auth.ts(42,5): error TS2345:"
        if trimmed.contains("): error TS") || trimmed.contains("): error ts") {
            if let Some((file, line_num)) = parse_ts_error_location(trimmed) {
                findings.push(TerminalFinding {
                    kind: FindingKind::CompileError,
                    file: Some(file),
                    line: Some(line_num),
                    symbol_name: None,
                    message: trimmed.to_string(),
                    resolved_hash: None,
                });
            }
        }

        // Warnings
        if trimmed.starts_with("warning:") || trimmed.starts_with("warning[") {
            if let Some(arrow_pos) = trimmed.find("-->") {
                let location = trimmed[arrow_pos + 3..].trim();
                if let Some((file, line_num)) = parse_file_line(location) {
                    let msg = trimmed[..arrow_pos].trim().to_string();
                    findings.push(TerminalFinding {
                        kind: FindingKind::CompileWarning,
                        file: Some(file),
                        line: Some(line_num),
                        symbol_name: None,
                        message: msg,
                        resolved_hash: None,
                    });
                    pending_warning = None;
                    continue;
                }
            }
            pending_warning = Some(trimmed.to_string());
        }

        // If we have a pending error/warning and this line is not --> or a continuation, drop it
        if !trimmed.is_empty() && !trimmed.starts_with("-->") && !trimmed.starts_with("|") && !trimmed.starts_with("=") {
            if i > 0 {
                let prev = lines.get(i.saturating_sub(1)).map(|l| l.trim()).unwrap_or("");
                if !prev.starts_with("error") && !prev.starts_with("warning") {
                    // Not a continuation — pending messages without location stay as-is
                }
            }
        }
    }

    // Flush any pending error without a location
    if let Some(msg) = pending_error {
        findings.push(TerminalFinding {
            kind: FindingKind::CompileError,
            file: None,
            line: None,
            symbol_name: None,
            message: msg,
            resolved_hash: None,
        });
    }

    findings
}

fn extract_lint_findings(raw: &str) -> Vec<TerminalFinding> {
    let mut findings = Vec::new();

    for line in raw.lines() {
        let trimmed = line.trim();
        // ESLint: "src/auth.ts:42:5 error no-unused-vars ..."
        // Clippy: "warning: unused variable --> src/auth.rs:42:5"
        // pylint: "src/auth.py:42:0: W0612: Unused variable"
        if let Some((file, line_num)) = parse_file_line(trimmed) {
            let is_error = trimmed.contains("error") || trimmed.contains("Error");
            findings.push(TerminalFinding {
                kind: if is_error { FindingKind::LintError } else { FindingKind::LintWarning },
                file: Some(file),
                line: Some(line_num),
                symbol_name: None,
                message: trimmed.to_string(),
                resolved_hash: None,
            });
        }
    }

    findings
}

fn extract_diff_findings(raw: &str) -> Vec<TerminalFinding> {
    let mut findings = Vec::new();
    let mut current_file: Option<String> = None;
    let mut additions = 0u32;
    let mut deletions = 0u32;

    for line in raw.lines() {
        if line.starts_with("+++ b/") || line.starts_with("+++ ") {
            if let Some(ref file) = current_file {
                if additions > 0 || deletions > 0 {
                    findings.push(TerminalFinding {
                        kind: FindingKind::Info,
                        file: Some(file.clone()),
                        line: None,
                        symbol_name: None,
                        message: format!("+{} -{}", additions, deletions),
                        resolved_hash: None,
                    });
                }
            }
            let path = line.strip_prefix("+++ b/").or_else(|| line.strip_prefix("+++ ")).unwrap_or(line);
            current_file = Some(path.to_string());
            additions = 0;
            deletions = 0;
        } else if line.starts_with('+') && !line.starts_with("+++") {
            additions += 1;
        } else if line.starts_with('-') && !line.starts_with("---") {
            deletions += 1;
        }
    }

    if let Some(file) = current_file {
        if additions > 0 || deletions > 0 {
            findings.push(TerminalFinding {
                kind: FindingKind::Info,
                file: Some(file),
                line: None,
                symbol_name: None,
                message: format!("+{} -{}", additions, deletions),
                resolved_hash: None,
            });
        }
    }

    findings
}

fn extract_generic_findings(raw: &str) -> Vec<TerminalFinding> {
    let mut findings = Vec::new();

    for line in raw.lines().take(50) {
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }

        if let Some((file, line_num)) = parse_file_line(trimmed) {
            let is_error = trimmed.to_lowercase().contains("error");
            findings.push(TerminalFinding {
                kind: if is_error { FindingKind::CompileError } else { FindingKind::Info },
                file: Some(file),
                line: Some(line_num),
                symbol_name: None,
                message: trimmed.to_string(),
                resolved_hash: None,
            });
        }
    }

    findings
}

/// Resolve findings against the symbol graph.
///
/// For each finding with a file/line or symbol name, look up the graph
/// to find the containing symbol and its neighborhood.
fn resolve_findings(findings: &[TerminalFinding], graph: &Graph) -> Vec<ResolvedTerminalSymbol> {
    let mut resolved = Vec::new();
    let mut seen: std::collections::HashSet<u64> = std::collections::HashSet::new();

    for finding in findings {
        // Try to resolve by symbol name first (test names, function names)
        if let Some(ref name) = finding.symbol_name {
            let short_name = name.rsplit("::").next().unwrap_or(name);
            let matches = graph.resolve(short_name, None);
            for hash in matches.iter().take(2) {
                if seen.insert(*hash) {
                    if let Some(sym) = graph.get(*hash) {
                        resolved.push(symbol_to_resolved(*hash, &sym, graph, SymbolRelevance::Direct));
                    }
                }
            }
        }

        // Try to resolve by file + line
        if let Some(ref file_path) = finding.file {
            let file_id = graph.file_id(file_path)
                .or_else(|| {
                    std::path::Path::new(file_path)
                        .file_name()
                        .and_then(|n| graph.file_id_by_basename(&n.to_string_lossy()))
                });

            if let Some(fid) = file_id {
                let sym_hashes = graph.symbols_in_file(fid);

                if let Some(target_line) = finding.line {
                    // Find the symbol whose span contains this line
                    for hash in &sym_hashes {
                        if let Some(sym) = graph.get(*hash) {
                            if sym.start <= target_line && sym.end >= target_line && seen.insert(*hash) {
                                resolved.push(symbol_to_resolved(*hash, &sym, graph, SymbolRelevance::Direct));
                                break;
                            }
                        }
                    }
                } else {
                    // No line — include file-level symbols (just the first few)
                    for hash in sym_hashes.iter().take(3) {
                        if seen.insert(*hash) {
                            if let Some(sym) = graph.get(*hash) {
                                resolved.push(symbol_to_resolved(*hash, &sym, graph, SymbolRelevance::Direct));
                            }
                        }
                    }
                }
            }
        }
    }

    // For each direct symbol, include 1-hop neighbors (callees/callers)
    let direct_hashes: Vec<u64> = resolved.iter().map(|r| r.hash).collect();
    for hash in &direct_hashes {
        let neighbors = graph.neighborhood(*hash, 1);
        for neighbor_hash in neighbors {
            if neighbor_hash != *hash && seen.insert(neighbor_hash) {
                if let Some(sym) = graph.get(neighbor_hash) {
                    if matches!(sym.kind, Kind::Function | Kind::Method) {
                        resolved.push(symbol_to_resolved(neighbor_hash, &sym, graph, SymbolRelevance::Neighbor));
                    }
                }
            }
        }
    }

    // Cap to avoid blowing up
    resolved.truncate(20);
    resolved
}

fn symbol_to_resolved(hash: u64, sym: &Symbol, graph: &Graph, relevance: SymbolRelevance) -> ResolvedTerminalSymbol {
    let file = graph.file_path(sym.file_id).unwrap_or_default();
    let sig = sym.signature();
    let sig_line = sig.lines().next().unwrap_or(&sym.name).trim().to_string();
    let call_chain = build_call_chain_simple(graph, sym, 3);
    let annotations = sym.annotations.iter().map(|a| format!("{:?}", a)).collect();

    ResolvedTerminalSymbol {
        hash,
        name: sym.name.clone(),
        file,
        kind: sym.kind,
        signature: sig_line,
        call_chain,
        annotations,
        relevance,
    }
}

fn build_call_chain_simple(graph: &Graph, sym: &Symbol, max_depth: usize) -> Vec<String> {
    let mut chain = Vec::new();
    let mut current_hash = None;

    for edge in &sym.incoming {
        if edge.kind == wrkr_core::symbol::EdgeKind::Call {
            current_hash = Some(edge.target);
            break;
        }
    }

    let mut depth = 0;
    while let Some(h) = current_hash {
        if depth >= max_depth { break; }
        if let Some(caller) = graph.get(h) {
            chain.push(caller.name.clone());
            current_hash = caller.incoming.iter()
                .find(|e| e.kind == wrkr_core::symbol::EdgeKind::Call)
                .map(|e| e.target);
        } else {
            break;
        }
        depth += 1;
    }

    chain
}

fn build_summary(findings: &[TerminalFinding], kind: OutputKind) -> String {
    let errors = findings.iter().filter(|f| matches!(f.kind, FindingKind::TestFailure | FindingKind::CompileError | FindingKind::LintError)).count();
    let warnings = findings.iter().filter(|f| matches!(f.kind, FindingKind::CompileWarning | FindingKind::LintWarning)).count();
    let infos = findings.iter().filter(|f| matches!(f.kind, FindingKind::Info | FindingKind::TestPass)).count();

    let kind_label = match kind {
        OutputKind::TestResult => "test",
        OutputKind::CompileError => "compile",
        OutputKind::LintWarning => "lint",
        OutputKind::DiffOutput => "diff",
        OutputKind::BuildLog => "build",
        OutputKind::PackageInstall => "package",
        OutputKind::DirectoryListing => "ls",
        OutputKind::FileContent => "file",
        OutputKind::GenericLog => "log",
        OutputKind::Unknown => "output",
    };

    if errors > 0 {
        format!("{}: {} errors, {} warnings", kind_label, errors, warnings)
    } else if warnings > 0 {
        format!("{}: {} warnings", kind_label, warnings)
    } else {
        format!("{}: {}", kind_label, infos)
    }
}

/// Compile the digest into a structured text block.
///
/// This is what the LLM actually sees. Not compressed text — structured knowledge.
pub fn compile_digest(
    summary: &str,
    findings: &[TerminalFinding],
    symbols: &[ResolvedTerminalSymbol],
    max_bytes: usize,
) -> String {
    let mut out = String::with_capacity(max_bytes.min(32 * 1024));
    let mut used = 0;

    // Summary header
    let header = format!("[terminal:{}]\n\n", summary);
    push(&mut out, &mut used, &header, max_bytes);

    // Errors/failures first (actionable items)
    let errors: Vec<&TerminalFinding> = findings.iter()
        .filter(|f| matches!(f.kind, FindingKind::TestFailure | FindingKind::CompileError | FindingKind::LintError))
        .collect();

    if !errors.is_empty() {
        let section = format!("errors[{}]:\n", errors.len());
        push(&mut out, &mut used, &section, max_bytes);

        for (i, finding) in errors.iter().enumerate().take(15) {
            let loc = match (&finding.file, finding.line) {
                (Some(f), Some(l)) => format!("{}:{}", f, l),
                (Some(f), None) => f.clone(),
                _ => "unknown".to_string(),
            };
            let sym_ref = finding.symbol_name.as_deref().unwrap_or("");
            let row = format!("  {}: {} [{}] {}\n", i + 1, loc, sym_ref, finding.message);
            push(&mut out, &mut used, &row, max_bytes);
        }
    }

    // Resolved symbols with source and annotations
    let direct_symbols: Vec<&ResolvedTerminalSymbol> = symbols.iter()
        .filter(|s| s.relevance == SymbolRelevance::Direct)
        .collect();

    if !direct_symbols.is_empty() {
        let section = format!("\nresolved[{}]{{name,file,signature}}:\n", direct_symbols.len());
        push(&mut out, &mut used, &section, max_bytes);

        for sym in direct_symbols.iter().take(8) {
            let row = format!("  {},{},{}\n", sym.name, sym.file, sym.signature);
            push(&mut out, &mut used, &row, max_bytes);

            if !sym.call_chain.is_empty() {
                let chain = format!("    called_by: {}\n", sym.call_chain.join(" -> "));
                push(&mut out, &mut used, &chain, max_bytes);
            }

            let meaningful_annotations: Vec<&String> = sym.annotations.iter()
                .filter(|a| !a.contains("None") && a.len() > 5)
                .collect();
            if !meaningful_annotations.is_empty() {
                for ann in meaningful_annotations.iter().take(3) {
                    let ann_line = format!("    annotation: {}\n", ann);
                    push(&mut out, &mut used, &ann_line, max_bytes);
                }
            }
        }
    }

    // Neighbor symbols (compact — just names and why they're relevant)
    let neighbors: Vec<&ResolvedTerminalSymbol> = symbols.iter()
        .filter(|s| s.relevance == SymbolRelevance::Neighbor)
        .collect();

    if !neighbors.is_empty() && used < max_bytes {
        let names: Vec<&str> = neighbors.iter().take(10).map(|s| s.name.as_str()).collect();
        let section = format!("\nneighbors[{}]: {}\n", neighbors.len(), names.join(", "));
        push(&mut out, &mut used, &section, max_bytes);
    }

    // Warnings (lower priority)
    let warns: Vec<&TerminalFinding> = findings.iter()
        .filter(|f| matches!(f.kind, FindingKind::CompileWarning | FindingKind::LintWarning))
        .collect();

    if !warns.is_empty() && used < max_bytes {
        let section = format!("\nwarnings[{}]:\n", warns.len());
        push(&mut out, &mut used, &section, max_bytes);
        for (i, w) in warns.iter().enumerate().take(5) {
            let loc = match (&w.file, w.line) {
                (Some(f), Some(l)) => format!("{}:{}", f, l),
                (Some(f), None) => f.clone(),
                _ => "unknown".to_string(),
            };
            let row = format!("  {}: {} {}\n", i + 1, loc, w.message);
            push(&mut out, &mut used, &row, max_bytes);
        }
        if warns.len() > 5 {
            let more = format!("  ... and {} more\n", warns.len() - 5);
            push(&mut out, &mut used, &more, max_bytes);
        }
    }

    out
}

fn push(out: &mut String, used: &mut usize, text: &str, max: usize) {
    if *used + text.len() > max { return; }
    out.push_str(text);
    *used += text.len();
}

fn smart_truncate(raw: &str, max: usize) -> String {
    if raw.len() <= max { return raw.to_string(); }
    let half = max / 2;
    let head: String = raw.lines().take(20).collect::<Vec<_>>().join("\n");
    let tail_start = raw.len().saturating_sub(half);
    let tail: String = raw[tail_start..].lines().collect::<Vec<_>>().join("\n");
    format!("{}\n... ({} bytes omitted) ...\n{}", &head[..head.len().min(half)], raw.len() - max, tail)
}

// ─── Parsers ──────────────────────────────────────────────────────────────

fn parse_file_line(text: &str) -> Option<(String, u32)> {
    // file:line patterns
    // "src/auth.rs:42:5" or "src/auth.rs:42"
    // "--> src/auth.rs:42:5"
    let cleaned = text.trim_start_matches("-->").trim();
    for segment in cleaned.split_whitespace() {
        let parts: Vec<&str> = segment.split(':').collect();
        if parts.len() >= 2 {
            let candidate = parts[0];
            if looks_like_file(candidate) {
                if let Ok(line) = parts[1].parse::<u32>() {
                    return Some((candidate.to_string(), line));
                }
            }
        }
    }
    None
}

fn parse_ts_error_location(text: &str) -> Option<(String, u32)> {
    // "src/auth.ts(42,5): error TS2345:"
    let paren_pos = text.find('(')?;
    let file = &text[..paren_pos];
    if !looks_like_file(file) { return None; }
    let rest = &text[paren_pos + 1..];
    let comma = rest.find(',')?;
    let line: u32 = rest[..comma].parse().ok()?;
    Some((file.to_string(), line))
}

fn looks_like_file(s: &str) -> bool {
    let has_ext = s.contains('.');
    let has_path = s.contains('/') || s.contains('\\');
    let is_short = s.len() < 256;
    let no_spaces = !s.contains(' ');
    (has_ext || has_path) && is_short && no_spaces
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_test_output() {
        let rust_output = "running 5 tests\ntest auth::test_login ... ok\ntest auth::test_validate ... FAILED\n\ntest result: FAILED. 4 passed; 1 failed;";
        assert_eq!(classify_output(rust_output), OutputKind::TestResult);
    }

    #[test]
    fn classify_compile_error() {
        let output = "error[E0308]: mismatched types\n  --> src/auth.rs:42:5";
        assert_eq!(classify_output(output), OutputKind::CompileError);
    }

    #[test]
    fn extract_rust_test_failures() {
        let output = "running 5 tests\ntest auth::test_login ... ok\ntest auth::test_validate ... FAILED\ntest auth::test_refresh ... ok\ntest auth::test_decode ... FAILED\ntest auth::test_sign ... ok\n\ntest result: FAILED. 3 passed; 2 failed;";
        let findings = extract_test_findings(output);

        let failures: Vec<_> = findings.iter().filter(|f| f.kind == FindingKind::TestFailure).collect();
        assert_eq!(failures.len(), 2);
        assert_eq!(failures[0].symbol_name.as_deref(), Some("auth::test_validate"));
        assert_eq!(failures[1].symbol_name.as_deref(), Some("auth::test_decode"));
    }

    #[test]
    fn extract_pytest_failures() {
        let output = "FAILED tests/test_auth.py::test_validate_token\nFAILED tests/test_auth.py::test_refresh\n2 failed, 10 passed";
        let findings = extract_test_findings(output);
        let failures: Vec<_> = findings.iter().filter(|f| f.kind == FindingKind::TestFailure).collect();
        assert_eq!(failures.len(), 2);
        assert_eq!(failures[0].file.as_deref(), Some("tests/test_auth.py"));
        assert_eq!(failures[0].symbol_name.as_deref(), Some("test_validate_token"));
    }

    #[test]
    fn extract_compile_errors_with_location() {
        let output = "error[E0308]: mismatched types\n  --> src/auth.rs:42:5\n  |\n42 |     let x: u32 = \"hello\";\n  |                  ^^^^^^^ expected `u32`, found `&str`";
        let findings = extract_compile_findings(output);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].file.as_deref(), Some("src/auth.rs"));
        assert_eq!(findings[0].line, Some(42));
    }

    #[test]
    fn diff_extraction() {
        let output = "diff --git a/src/auth.rs b/src/auth.rs\n--- a/src/auth.rs\n+++ b/src/auth.rs\n@@ -10,3 +10,5 @@\n+fn new_function() {\n+    println!(\"hello\");\n+}\n-fn old_function() {}";
        let findings = extract_diff_findings(output);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].file.as_deref(), Some("src/auth.rs"));
        assert_eq!(findings[0].message, "+3 -1");
    }

    #[test]
    fn all_pass_is_one_line() {
        let output = "running 50 tests\ntest a ... ok\ntest b ... ok\n\ntest result: ok. 50 passed; 0 failed;";
        let findings = extract_test_findings(output);
        // Should be a single summary, not 50 entries
        assert!(findings.len() <= 2);
        assert!(findings.iter().any(|f| f.kind == FindingKind::TestPass));
    }
}
