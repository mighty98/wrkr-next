//! Finding model shared by every check. This is the stable JSON contract
//! (`schema: "wrkr.security/v1"`) that the CLI prints with `--json`, the
//! GitHub Action posts, the dashboard ingests and the MCP server shells out to.

use serde::{Deserialize, Serialize};

pub const SCHEMA: &str = "wrkr.security/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Low,
    Medium,
    High,
    Critical,
}

impl Severity {
    pub fn weight(self) -> u32 {
        match self {
            Severity::Critical => 100,
            Severity::High => 70,
            Severity::Medium => 40,
            Severity::Low => 15,
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "critical" => Some(Self::Critical),
            "high" => Some(Self::High),
            "medium" => Some(Self::Medium),
            "low" => Some(Self::Low),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Critical => "critical",
            Severity::High => "high",
            Severity::Medium => "medium",
            Severity::Low => "low",
        }
    }
}

/// How sure we are, strongest first.
///
/// - `verified`: the exact string that reaches the sink was rebuilt from the
///   code (constant parts + the attacker's hole) and the attack payload was
///   rendered into it and changes its structure (breaks out of the quoted SQL
///   literal, adds a shell command, climbs out of the directory...). Static
///   proof; nothing is executed against your app.
/// - `reachable`: a data path from attacker-controlled input to the dangerous
///   call exists with no sanitizer on it (for dependencies: the vulnerable
///   package is imported by your code).
/// - `suspected`: a risky pattern without a proven path (weak crypto, a path
///   that passes through code we could not see into, ...).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Confidence {
    Suspected,
    Reachable,
    Verified,
}

impl Confidence {
    pub fn weight(self) -> u32 {
        match self {
            Confidence::Verified => 10,
            Confidence::Reachable => 8,
            Confidence::Suspected => 4,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Confidence::Verified => "verified",
            Confidence::Reachable => "reachable",
            Confidence::Suspected => "suspected",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Taint-tracked or pattern finding in first-party code.
    Code,
    /// Hardcoded credential.
    Secret,
    /// Known-vulnerable dependency (OSV).
    Dependency,
}

/// A stretch of source the engine picked for a reader (the AI triage, a reviewer): the whole
/// function a step sits in, the route's annotations and middleware, the class it belongs to.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Span {
    pub file: String,
    pub start: u32,
    pub end: u32,
    pub why: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Step {
    pub file: String,
    pub line: u32,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DependencyInfo {
    pub ecosystem: String,
    pub package: String,
    pub version: String,
    pub advisory: String,
    pub aliases: Vec<String>,
    pub fixed_in: Option<String>,
    pub manifest: String,
    /// Files that import the package (empty = not imported anywhere we can see).
    pub imported_by: Vec<String>,
    pub dev_only: bool,
    /// Licence expression (SPDX) when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    /// Vulnerable functions named by the advisory.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub vulnerable_functions: Vec<String>,
    /// Where your code calls them (file:line).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub call_sites: Vec<String>,
    /// Other files that bring in the same version: projects whose version `manifest` sets (a Maven
    /// parent, NuGet central versions), or other lock files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub declared_in: Vec<String>,
}

/// Dependencies that were found but not checked, and why.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Unchecked {
    /// The manifest or lock file that names them.
    pub file: String,
    pub ecosystem: String,
    pub reason: String,
    /// The packages concerned; empty when the reason speaks about the whole file.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub packages: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Finding {
    /// Stable fingerprint: same issue on the same code gives the same id across runs
    /// (line moves do not change it), used for "new issues only" on PRs.
    pub id: String,
    pub rule: String,
    pub cwe: Option<u32>,
    pub kind: Kind,
    pub title: String,
    pub severity: Severity,
    pub confidence: Confidence,
    /// 0..1000; severity weight x confidence weight. Findings are sorted by it.
    pub risk: u32,
    pub file: String,
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub snippet: String,
    /// What is wrong, in plain words.
    pub message: String,
    /// Where attacker input enters (taint findings).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<Step>,
    /// Source -> ... -> sink.
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub trace: Vec<Step>,
    /// How an attacker uses it: concrete input and what happens.
    pub attack: String,
    /// How to fix it.
    pub fix: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependency: Option<DependencyInfo>,
    /// Filled by the optional AI triage step (`wrkr security --ai`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai: Option<serde_json::Value>,
    /// The code a reader needs to judge this finding, picked by the engine.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub context: Vec<Span>,
}

impl Report {
    /// Questions the AI answered with a named problem: shown apart from the findings.
    pub fn worth_checking(&self) -> impl Iterator<Item = &Finding> {
        self.questions.iter().filter(|q| q.ai.is_some())
    }
}

impl Finding {
    pub fn compute_risk(&mut self) {
        self.risk = self.severity.weight() * self.confidence.weight();
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Stats {
    pub files_scanned: usize,
    pub functions_analyzed: usize,
    pub dependencies_checked: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Cost {
    /// Static scan is free: no model calls are made by the Rust engine.
    pub usd: f64,
    pub model_calls: u32,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Report {
    pub schema: String,
    pub tool: String,
    pub version: String,
    pub root: String,
    /// "repo" or "diff:<base>"
    pub mode: String,
    pub findings: Vec<Finding>,
    /// Dependency advisories whose package is never imported, dev-only, or otherwise
    /// not reachable from shipped code. Kept out of the main list on purpose.
    pub unreachable: Vec<Finding>,
    /// Good habits whose absence opens nothing by itself (`rules::hardening`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hardening: Vec<Finding>,
    /// Checks only a reader can settle, each with the code it needs: who may use this request
    /// handler, and on whose record? The AI triage answers them and keeps the ones where it names
    /// a problem: a list to check, apart from the findings.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<Finding>,
    /// Findings the optional AI triage judged false positives (kept for audit, not shown by default).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dismissed: Vec<Finding>,
    /// Dependencies found but not checked for known vulnerabilities, and why.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unchecked: Vec<Unchecked>,
    pub stats: Stats,
    pub cost: Cost,
    pub notes: Vec<String>,
    /// What was compared (PR mode); shown in wrkr.report/v1 `target`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Target>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Target {
    pub repo: Option<String>,
    pub base: Option<String>,
    pub head: Option<String>,
    pub pr: Option<String>,
    /// Who ran the AI triage, when it ran: agent | key | endpoint | credits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_source: Option<String>,
    /// Which agent did the triage when ai_source is "agent" (claude, codex, ...).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_agent: Option<String>,
}

pub fn fingerprint(parts: &[&str]) -> String {
    // FNV-1a 64, hex. Stable across platforms and releases.
    let mut h: u64 = 0xcbf29ce484222325;
    for p in parts {
        for b in p.as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= 0xff;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", h)
}
