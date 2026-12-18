//! SARIF 2.1.0 output format for static analysis results.
//!
//! SARIF (Static Analysis Results Interchange Format) is the standard format
//! for static analysis results that GitHub, Azure DevOps, and other platforms understand.

use crate::dataflow::TaintFlow;
use crate::store::Proof;
use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use serde::Serialize;

/// SARIF 2.1.0 report root.
#[derive(Serialize)]
pub struct SarifReport {
    #[serde(rename = "$schema")]
    pub schema: String,
    pub version: String,
    pub runs: Vec<SarifRun>,
}

/// A single run of the analysis tool.
#[derive(Clone, Serialize)]
pub struct SarifRun {
    pub tool: SarifTool,
    pub results: Vec<SarifResult>,
}

/// Tool metadata.
#[derive(Clone, Serialize)]
pub struct SarifTool {
    pub driver: SarifDriver,
}

/// Tool driver (analyzer) metadata.
#[derive(Clone, Serialize)]
pub struct SarifDriver {
    pub name: String,
    pub version: String,
    #[serde(rename = "informationUri")]
    pub information_uri: String,
    pub rules: Vec<SarifRule>,
}

/// Rule definition.
#[derive(Clone, Serialize)]
pub struct SarifRule {
    pub id: String,
    pub name: String,
    #[serde(rename = "shortDescription")]
    pub short_description: SarifMessage,
    #[serde(rename = "helpUri")]
    pub help_uri: String,
    pub properties: SarifRuleProperties,
}

/// Rule metadata.
#[derive(Clone, Serialize)]
pub struct SarifRuleProperties {
    pub tags: Vec<String>,
    #[serde(rename = "security-severity")]
    pub security_severity: String,
}

/// A single analysis result.
#[derive(Clone, Serialize)]
pub struct SarifResult {
    #[serde(rename = "ruleId")]
    pub rule_id: String,
    pub level: String, // "error", "warning", "note"
    pub message: SarifMessage,
    pub locations: Vec<SarifLocation>,
}

/// Human-readable message.
#[derive(Clone, Serialize)]
pub struct SarifMessage {
    pub text: String,
}

/// Location of the finding.
#[derive(Clone, Serialize)]
pub struct SarifLocation {
    #[serde(rename = "physicalLocation")]
    pub physical_location: SarifPhysicalLocation,
}

/// Physical location (file + region).
#[derive(Clone, Serialize)]
pub struct SarifPhysicalLocation {
    #[serde(rename = "artifactLocation")]
    pub artifact_location: SarifArtifactLocation,
    pub region: SarifRegion,
}

/// Reference to the source file.
#[derive(Clone, Serialize)]
pub struct SarifArtifactLocation {
    pub uri: String,
}

/// Line/column region.
#[derive(Clone, Serialize)]
pub struct SarifRegion {
    #[serde(rename = "startLine")]
    pub start_line: u32,
    #[serde(rename = "startColumn")]
    pub start_column: u32,
}

const WRKR_INFO_URI: &str = "https://github.com/wrkr-ai/wrkr";
const SARIF_SCHEMA: &str = "https://json.schemastore.org/sarif-2.1.0.json";
const SARIF_VERSION: &str = "2.1.0";

/// Convert wrkr issues to a SARIF report.
pub fn from_issues(issues: &[Issue]) -> SarifReport {
    let mut rule_ids = std::collections::HashSet::new();
    let mut rules: Vec<SarifRule> = Vec::new();
    let mut results: Vec<SarifResult> = Vec::new();

    for issue in issues {
        let rule_id = issue.code.to_string();
        if rule_ids.insert(rule_id.clone()) {
            rules.push(SarifRule {
                id: rule_id.clone(),
                name: format!("{}: {}", issue.code, truncate(&issue.message, 60)),
                short_description: SarifMessage {
                    text: issue.message.clone(),
                },
                help_uri: WRKR_INFO_URI.to_string(),
                properties: SarifRuleProperties {
                    tags: vec![
                        format!("{:?}", issue.category),
                        format!("{:?}", issue.level),
                    ],
                    security_severity: severity_to_sarif_score(&issue.severity),
                },
            });
        }

        let level = severity_to_sarif_level(&issue.severity);
        let uri = path_to_uri(&issue.file);

        results.push(SarifResult {
            rule_id: rule_id.clone(),
            level,
            message: SarifMessage {
                text: issue.message.clone(),
            },
            locations: vec![SarifLocation {
                physical_location: SarifPhysicalLocation {
                    artifact_location: SarifArtifactLocation { uri },
                    region: SarifRegion {
                        start_line: issue.line.max(1),
                        start_column: issue.col.max(1),
                    },
                },
            }],
        });
    }

    // Ensure we have at least one rule for empty results
    if rules.is_empty() {
        rules.push(SarifRule {
            id: "WRKR-NO-ISSUES".to_string(),
            name: "No issues".to_string(),
            short_description: SarifMessage {
                text: "No static analysis issues found".to_string(),
            },
            help_uri: WRKR_INFO_URI.to_string(),
            properties: SarifRuleProperties {
                tags: vec!["wrkr".to_string()],
                security_severity: "0.0".to_string(),
            },
        });
    }

    SarifReport {
        schema: SARIF_SCHEMA.to_string(),
        version: SARIF_VERSION.to_string(),
        runs: vec![SarifRun {
            tool: SarifTool {
                driver: SarifDriver {
                    name: "wrkr".to_string(),
                    version: env!("CARGO_PKG_VERSION", "0.1.0").to_string(),
                    information_uri: WRKR_INFO_URI.to_string(),
                    rules,
                },
            },
            results,
        }],
    }
}

/// Convert taint flows to a SARIF report.
/// `file` is the path to the source file.
/// `source` is optional; when provided, byte offsets in flow spans are converted to line/column.
pub fn from_taint_flows(
    flows: &[TaintFlow],
    file: &str,
    source: Option<&str>,
) -> SarifReport {
    let mut rule_ids = std::collections::HashSet::new();
    let mut rules: Vec<SarifRule> = Vec::new();
    let mut results: Vec<SarifResult> = Vec::new();

    for flow in flows {
        let cwe_ids: Vec<String> = flow
            .cwes
            .iter()
            .map(|id| format!("CWE-{}", id))
            .collect();
        let cwe_tag = if cwe_ids.is_empty() {
            "taint-flow".to_string()
        } else {
            cwe_ids.join(", ")
        };
        let rule_id = format!("WRKR-TAINT-{}", cwe_tag.replace(", ", "-"));
        let security_severity = flow
            .cwes
            .first()
            .map(|cwe| cwe_to_severity(*cwe))
            .unwrap_or_else(|| "7.0".to_string());

        if rule_ids.insert(rule_id.clone()) {
            rules.push(SarifRule {
                id: rule_id.clone(),
                name: format!("Taint flow: {} -> {}", flow.source.description, flow.sink.description),
                short_description: SarifMessage {
                    text: format!(
                        "Tainted data flows from {} to {}. CWEs: {}",
                        flow.source.description,
                        flow.sink.description,
                        &cwe_tag
                    ),
                },
                help_uri: WRKR_INFO_URI.to_string(),
                properties: SarifRuleProperties {
                    tags: vec!["security".to_string(), "taint".to_string(), cwe_tag.clone()],
                    security_severity,
                },
            });
        }

        let (line, col) = if let Some(src) = source {
            byte_offset_to_line_col(src, flow.sink.span.0)
        } else {
            (1u32, 1u32)
        };

        let uri = path_to_uri(file);

        results.push(SarifResult {
            rule_id: rule_id.clone(),
            level: "error".to_string(),
            message: SarifMessage {
                text: format!(
                    "Taint flow: {} -> {} (CWEs: {})",
                    flow.source.description,
                    flow.sink.description,
                    cwe_tag
                ),
            },
            locations: vec![SarifLocation {
                physical_location: SarifPhysicalLocation {
                    artifact_location: SarifArtifactLocation { uri },
                    region: SarifRegion {
                        start_line: line.max(1),
                        start_column: col.max(1),
                    },
                },
            }],
        });
    }

    if rules.is_empty() {
        rules.push(SarifRule {
            id: "WRKR-NO-TAINT".to_string(),
            name: "No taint flows".to_string(),
            short_description: SarifMessage {
                text: "No taint flows detected".to_string(),
            },
            help_uri: WRKR_INFO_URI.to_string(),
            properties: SarifRuleProperties {
                tags: vec!["wrkr".to_string(), "taint".to_string()],
                security_severity: "0.0".to_string(),
            },
        });
    }

    SarifReport {
        schema: SARIF_SCHEMA.to_string(),
        version: SARIF_VERSION.to_string(),
        runs: vec![SarifRun {
            tool: SarifTool {
                driver: SarifDriver {
                    name: "wrkr".to_string(),
                    version: env!("CARGO_PKG_VERSION", "0.1.0").to_string(),
                    information_uri: WRKR_INFO_URI.to_string(),
                    rules,
                },
            },
            results,
        }],
    }
}

/// Convert fuzz crashes to wrkr Issues for SARIF inclusion.
pub fn crashes_to_issues(graph: &Graph, crashes: &[Proof]) -> Vec<Issue> {
    let mut issues = Vec::new();
    for proof in crashes {
        if let Some(sym) = graph.get(proof.symbol_hash) {
            let file = graph.file_path(sym.file_id).unwrap_or_else(|| sym.fqn.clone());
            let source = sym.source();
            let (line, col) = if source.is_empty() {
                (1u32, 1u32)
            } else {
                byte_offset_to_line_col(&source, sym.start as usize)
            };
            let (code, cwe_msg) = match &proof.kind {
                crate::store::ProofKind::Vulnerability { cwe } => {
                    ("WRKR-FUZZ-VULN", format!("CWE-{}", cwe))
                }
                crate::store::ProofKind::Crash => ("WRKR-FUZZ-CRASH", "crash".to_string()),
                crate::store::ProofKind::Timeout => ("WRKR-FUZZ-TIMEOUT", "timeout".to_string()),
                crate::store::ProofKind::InvariantViolation => {
                    ("WRKR-FUZZ-INVARIANT", "invariant violation".to_string())
                }
            };
            issues.push(Issue {
                file: file.clone(),
                line,
                col,
                end_line: line,
                end_col: col + 10,
                severity: Severity::Error,
                code,
                message: format!("{}: {}", cwe_msg, proof.message),
                category: Category::Vulnerability,
                level: AnalysisLevel::Proof,
                fix: None,
            });
        }
    }
    issues
}

/// Merge multiple SARIF reports into one (combines runs).
pub fn merge_reports(reports: &[SarifReport]) -> SarifReport {
    let mut all_runs = Vec::new();
    for r in reports {
        all_runs.extend(r.runs.clone());
    }
    SarifReport {
        schema: SARIF_SCHEMA.to_string(),
        version: SARIF_VERSION.to_string(),
        runs: all_runs,
    }
}

/// Serialize a SARIF report to JSON.
pub fn to_json(report: &SarifReport) -> String {
    serde_json::to_string_pretty(report).unwrap_or_else(|_| "{}".to_string())
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_string()
    } else {
        format!("{}...", &s[..max.saturating_sub(3)])
    }
}

fn severity_to_sarif_level(sev: &Severity) -> String {
    match sev {
        Severity::Error => "error".to_string(),
        Severity::Warning => "warning".to_string(),
        Severity::Info | Severity::Hint => "note".to_string(),
    }
}

fn severity_to_sarif_score(sev: &Severity) -> String {
    match sev {
        Severity::Error => "9.0".to_string(),
        Severity::Warning => "7.0".to_string(),
        Severity::Info => "5.0".to_string(),
        Severity::Hint => "3.0".to_string(),
    }
}

fn cwe_to_severity(cwe: u32) -> String {
    // Map well-known CWEs to severity scores
    match cwe {
        89 | 78 | 79 | 22 | 476 => "9.0".to_string(),  // SQLi, cmd inj, XSS, path trav, null deref
        20 | 125 | 190 => "8.0".to_string(),           // Input validation, buffer, integer overflow
        _ => "7.0".to_string(),
    }
}

fn path_to_uri(path: &str) -> String {
    if path.starts_with("file://") {
        path.to_string()
    } else {
        format!("file:///{}", path.replace('\\', "/"))
    }
}

fn byte_offset_to_line_col(source: &str, offset: usize) -> (u32, u32) {
    let mut line = 1u32;
    let mut col = 1u32;
    for (i, c) in source.char_indices() {
        if i >= offset {
            return (line, col);
        }
        if c == '\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    (line, col)
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::issue::{AnalysisLevel, Category};

    fn make_issue(file: &str, line: u32, col: u32, code: &'static str, msg: &str, severity: Severity) -> Issue {
        Issue {
            file: file.to_string(),
            line,
            col,
            end_line: line,
            end_col: col + 10,
            severity,
            code,
            message: msg.to_string(),
            category: Category::Security,
            level: AnalysisLevel::AstPattern,
            fix: None,
        }
    }

    #[test]
    fn from_issues_produces_valid_sarif() {
        let issues = vec![
            make_issue("src/main.rs", 10, 5, "WRKR01", "SQL injection risk", Severity::Error),
            make_issue("src/lib.rs", 3, 1, "WRKR02", "Unused variable", Severity::Warning),
        ];
        let report = from_issues(&issues);
        assert_eq!(report.schema, "https://json.schemastore.org/sarif-2.1.0.json");
        assert_eq!(report.version, "2.1.0");
        assert_eq!(report.runs.len(), 1);
        assert_eq!(report.runs[0].results.len(), 2);
        assert_eq!(report.runs[0].tool.driver.rules.len(), 2);
    }

    #[test]
    fn from_issues_required_fields() {
        let issues = vec![make_issue(
            "test.py",
            1,
            1,
            "WRKR89",
            "SQL injection",
            Severity::Error,
        )];
        let report = from_issues(&issues);
        let json = to_json(&report);
        assert!(json.contains("\"$schema\""));
        assert!(json.contains("\"version\""));
        assert!(json.contains("\"2.1.0\""));
        assert!(json.contains("\"ruleId\""));
        assert!(json.contains("WRKR89"));
    }

    #[test]
    fn from_taint_flows_maps_cwe() {
        use crate::dataflow::{TaintFlow, TaintFlowPoint};
        let flows = vec![TaintFlow {
            source: TaintFlowPoint {
                var: "user_input".to_string(),
                block_id: 0,
                span: (0, 10),
                description: "User input".to_string(),
            },
            sink: TaintFlowPoint {
                var: "eval".to_string(),
                block_id: 1,
                span: (50, 60),
                description: "eval() call".to_string(),
            },
            path: vec![],
            sanitized: false,
            cwes: vec![78, 89], // CWE-78 command injection, CWE-89 SQLi
        }];
        let report = from_taint_flows(&flows, "src/app.js", None);
        assert_eq!(report.schema, "https://json.schemastore.org/sarif-2.1.0.json");
        assert_eq!(report.version, "2.1.0");
        assert_eq!(report.runs[0].results.len(), 1);
        let json = to_json(&report);
        assert!(json.contains("CWE-78"));
        assert!(json.contains("CWE-89"));
    }

    #[test]
    fn from_taint_flows_with_source_computes_line() {
        use crate::dataflow::{TaintFlow, TaintFlowPoint};
        let source = "line1\nline2\nline3_here_is_sink";
        let flows = vec![TaintFlow {
            source: TaintFlowPoint {
                var: "x".to_string(),
                block_id: 0,
                span: (0, 5),
                description: "source".to_string(),
            },
            sink: TaintFlowPoint {
                var: "y".to_string(),
                block_id: 1,
                span: (14, 24), // "line3_here" starts at char 14 (after "line1\nline2\n")
                description: "sink".to_string(),
            },
            path: vec![],
            sanitized: false,
            cwes: vec![79],
        }];
        let report = from_taint_flows(&flows, "x.js", Some(source));
        assert_eq!(report.runs[0].results[0].locations[0].physical_location.region.start_line, 3);
    }

    #[test]
    fn to_json_serializes() {
        let issues = vec![make_issue("a.rs", 1, 1, "WRKR", "test", Severity::Info)];
        let report = from_issues(&issues);
        let json = to_json(&report);
        let parsed: serde_json::Value = serde_json::from_str(&json).expect("valid JSON");
        assert_eq!(parsed["version"], "2.1.0");
        assert_eq!(parsed["$schema"], "https://json.schemastore.org/sarif-2.1.0.json");
    }
}
