//! LLM Code Review — code intelligence first, then LLM for logic/naming/patterns.
//!
//! Philosophy: wrkr's static analysis catches structural issues. The LLM catches things
//! that require understanding INTENT: misleading names, logic errors, performance anti-patterns,
//! missing validation, incomplete error handling, and style violations.
//!
//! Review pipeline:
//! 1. **Code intelligence pass** — wrkr analyses (contracts, dataflow, complexity, etc.)
//! 2. **LLM review pass** — send code + wrkr context to LLM for deep review
//! 3. **Deduplication** — merge static + LLM findings, remove duplicates
//! 4. **Learning** — track accepted/rejected suggestions to improve future reviews

use crate::llm_provider::{LlmConfig, LlmMessage};
use crate::llm_bridge;
use crate::style_fingerprint::StyleFingerprint;
use crate::memory::RepoMemory;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct CodeReviewConfig {
    pub llm_config: LlmConfig,
    /// Maximum tokens for context window
    pub max_context_tokens: usize,
    /// Include wrkr contract analysis in review
    pub include_contracts: bool,
    /// Include dataflow analysis
    pub include_dataflow: bool,
    /// Include style fingerprint for convention checks
    pub include_style: bool,
    /// Include memory for past review patterns
    pub include_memory: bool,
    /// Severity threshold: only return findings >= this level
    pub min_severity: ReviewSeverity,
    /// Maximum findings per file
    pub max_findings_per_file: usize,
    /// Review focus areas
    pub focus: Vec<ReviewFocus>,
}

impl Default for CodeReviewConfig {
    fn default() -> Self {
        Self {
            llm_config: LlmConfig::default(),
            max_context_tokens: 8192,
            include_contracts: true,
            include_dataflow: true,
            include_style: true,
            include_memory: true,
            min_severity: ReviewSeverity::Low,
            max_findings_per_file: 20,
            focus: vec![
                ReviewFocus::Logic,
                ReviewFocus::Naming,
                ReviewFocus::ErrorHandling,
                ReviewFocus::Performance,
                ReviewFocus::Security,
                ReviewFocus::Maintainability,
            ],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReviewFocus {
    Logic,
    Naming,
    ErrorHandling,
    Performance,
    Security,
    Maintainability,
    Testing,
    Documentation,
    Accessibility,
    Concurrency,
}

// ─── Result types ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeReviewResult {
    pub file_path: String,
    pub findings: Vec<ReviewFinding>,
    pub suggestions: Vec<ReviewSuggestion>,
    pub overall_quality: f64,
    pub method: ReviewMethod,
    pub llm_tokens_used: usize,
    pub wrkr_findings_count: usize,
    pub llm_findings_count: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewFinding {
    pub kind: ReviewFindingKind,
    pub severity: ReviewSeverity,
    pub line: Option<u32>,
    pub end_line: Option<u32>,
    pub message: String,
    pub explanation: String,
    pub source: FindingSource,
    pub confidence: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReviewFindingKind {
    LogicError,
    MisleadingName,
    MissingValidation,
    IncompleteErrorHandling,
    PerformanceIssue,
    SecurityConcern,
    StyleViolation,
    DeadCode,
    MagicNumber,
    HardcodedValue,
    MissingNullCheck,
    RaceCondition,
    ResourceLeak,
    CodeSmell,
    TestGap,
    DocumentationGap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum ReviewSeverity {
    Info,
    Low,
    Medium,
    High,
    Critical,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FindingSource {
    WrkrStatic,
    WrkrContracts,
    WrkrDataflow,
    LlmReview,
    Combined,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewSuggestion {
    pub line: u32,
    pub end_line: u32,
    pub original: String,
    pub suggested: String,
    pub reason: String,
    pub kind: SuggestionKind,
    pub auto_fixable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SuggestionKind {
    Rename,
    Refactor,
    AddValidation,
    AddErrorHandling,
    Simplify,
    ExtractFunction,
    AddComment,
    FixBug,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReviewMethod {
    WrkrOnly,
    LlmOnly,
    Combined,
}

// ─── Code intelligence context ──────────────────────────────────────────────

/// Wrkr analysis results to include as LLM context.
#[derive(Debug, Clone, Default)]
pub struct WrkrContext {
    /// Contract analysis results
    pub contracts: Vec<ContractSummary>,
    /// Dataflow issues
    pub dataflow_issues: Vec<String>,
    /// Complexity metrics
    pub complexity_issues: Vec<String>,
    /// Style fingerprint conventions
    pub style_conventions: Vec<String>,
    /// Known dead code
    pub dead_code: Vec<String>,
    /// Error handling issues
    pub error_handling_issues: Vec<String>,
    /// Type safety issues
    pub type_safety_issues: Vec<String>,
    /// Past review patterns from memory
    pub past_patterns: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ContractSummary {
    pub function_name: String,
    pub preconditions: Vec<String>,
    pub postconditions: Vec<String>,
    pub effects: Vec<String>,
    pub violations: Vec<String>,
}

// ─── Core review engine ─────────────────────────────────────────────────────

/// Perform a comprehensive code review combining wrkr static analysis + LLM.
pub fn review_code(
    source: &str,
    file_path: &str,
    wrkr_context: Option<&WrkrContext>,
    style: Option<&StyleFingerprint>,
    config: &CodeReviewConfig,
) -> CodeReviewResult {
    let start = std::time::Instant::now();
    let mut all_findings = Vec::new();

    // Phase 1: wrkr code intelligence pass
    let wrkr_findings = run_code_intelligence_pass(source, file_path, wrkr_context, style);
    let wrkr_count = wrkr_findings.len();
    all_findings.extend(wrkr_findings);

    // Phase 2: LLM review pass
    let (llm_findings, llm_suggestions, tokens_used) = run_llm_review_pass(
        source, file_path, wrkr_context, style, config,
    );
    let llm_count = llm_findings.len();
    all_findings.extend(llm_findings);

    // Phase 3: Deduplication
    dedup_findings(&mut all_findings);

    // Phase 4: Filter by severity
    all_findings.retain(|f| f.severity >= config.min_severity);

    // Phase 5: Sort by severity (critical first) and truncate
    all_findings.sort_by(|a, b| b.severity.cmp(&a.severity));
    all_findings.truncate(config.max_findings_per_file);

    // Compute overall quality score
    let quality = compute_quality_score(&all_findings);

    let method = match (wrkr_count > 0, llm_count > 0) {
        (true, true) => ReviewMethod::Combined,
        (true, false) => ReviewMethod::WrkrOnly,
        (false, true) => ReviewMethod::LlmOnly,
        (false, false) => ReviewMethod::WrkrOnly,
    };

    CodeReviewResult {
        file_path: file_path.into(),
        findings: all_findings,
        suggestions: llm_suggestions,
        overall_quality: quality,
        method,
        llm_tokens_used: tokens_used,
        wrkr_findings_count: wrkr_count,
        llm_findings_count: llm_count,
        duration_ms: start.elapsed().as_millis() as u64,
    }
}

// ─── Code intelligence pass ─────────────────────────────────────────────────

fn run_code_intelligence_pass(
    source: &str,
    file_path: &str,
    context: Option<&WrkrContext>,
    style: Option<&StyleFingerprint>,
) -> Vec<ReviewFinding> {
    let mut findings = Vec::new();
    let lines: Vec<&str> = source.lines().collect();

    // Magic number detection
    for (i, line) in lines.iter().enumerate() {
        if let Some(f) = detect_magic_numbers(line, i as u32 + 1) {
            findings.push(f);
        }
    }

    // Hardcoded values (URLs, IPs, paths)
    for (i, line) in lines.iter().enumerate() {
        if let Some(f) = detect_hardcoded_values(line, i as u32 + 1) {
            findings.push(f);
        }
    }

    // Incomplete error handling patterns
    for (i, line) in lines.iter().enumerate() {
        if let Some(f) = detect_incomplete_error_handling(line, i as u32 + 1) {
            findings.push(f);
        }
    }

    // Empty catch/except blocks
    detect_empty_catch_blocks(source, &mut findings);

    // Add wrkr context issues
    if let Some(ctx) = context {
        for issue in &ctx.dataflow_issues {
            findings.push(ReviewFinding {
                kind: ReviewFindingKind::SecurityConcern,
                severity: ReviewSeverity::High,
                line: None, end_line: None,
                message: issue.clone(),
                explanation: "Detected by wrkr dataflow analysis".into(),
                source: FindingSource::WrkrDataflow,
                confidence: 0.85,
            });
        }

        for cv in &ctx.contracts {
            for violation in &cv.violations {
                findings.push(ReviewFinding {
                    kind: ReviewFindingKind::LogicError,
                    severity: ReviewSeverity::High,
                    line: None, end_line: None,
                    message: format!("{}: {}", cv.function_name, violation),
                    explanation: "Contract violation detected by wrkr".into(),
                    source: FindingSource::WrkrContracts,
                    confidence: 0.9,
                });
            }
        }

        for issue in &ctx.error_handling_issues {
            findings.push(ReviewFinding {
                kind: ReviewFindingKind::IncompleteErrorHandling,
                severity: ReviewSeverity::Medium,
                line: None, end_line: None,
                message: issue.clone(),
                explanation: "Detected by wrkr error handling analysis".into(),
                source: FindingSource::WrkrStatic,
                confidence: 0.8,
            });
        }
    }

    // Style violations from fingerprint
    if let Some(fp) = style {
        detect_style_violations(source, fp, &mut findings);
    }

    findings
}

fn detect_magic_numbers(line: &str, line_num: u32) -> Option<ReviewFinding> {
    let trimmed = line.trim();
    // Skip comments, imports, constants
    if trimmed.starts_with("//") || trimmed.starts_with('#')
        || trimmed.starts_with("import") || trimmed.starts_with("use ")
        || trimmed.contains("const ") || trimmed.contains("CONST")
        || trimmed.contains("static ") || trimmed.is_empty()
    {
        return None;
    }

    let has_magic = trimmed.chars().enumerate().any(|(i, c)| {
        if !c.is_ascii_digit() { return false; }
        if i > 0 && trimmed.as_bytes()[i - 1].is_ascii_alphanumeric() { return false; }
        let num_str: String = trimmed[i..].chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        if let Ok(n) = num_str.parse::<f64>() {
            n > 1.0 && n != 2.0 && n != 10.0 && n != 100.0 && n != 1000.0
                && !trimmed.contains("assert") && !trimmed.contains("test")
                && !trimmed.contains("0x") && !trimmed.contains("0b")
        } else {
            false
        }
    });

    if has_magic {
        Some(ReviewFinding {
            kind: ReviewFindingKind::MagicNumber,
            severity: ReviewSeverity::Low,
            line: Some(line_num), end_line: Some(line_num),
            message: "Magic number detected — consider extracting to a named constant".into(),
            explanation: format!("Line contains numeric literal that could be a named constant"),
            source: FindingSource::WrkrStatic,
            confidence: 0.6,
        })
    } else {
        None
    }
}

fn detect_hardcoded_values(line: &str, line_num: u32) -> Option<ReviewFinding> {
    let trimmed = line.trim();
    if trimmed.starts_with("//") || trimmed.starts_with('#') { return None; }

    // Hardcoded URLs
    if (trimmed.contains("http://") || trimmed.contains("https://"))
        && !trimmed.contains("example.com") && !trimmed.contains("localhost")
        && !trimmed.contains("test") && !trimmed.contains("doc")
    {
        return Some(ReviewFinding {
            kind: ReviewFindingKind::HardcodedValue,
            severity: ReviewSeverity::Medium,
            line: Some(line_num), end_line: Some(line_num),
            message: "Hardcoded URL — consider using configuration".into(),
            explanation: "URLs should come from environment/config to support different deployments".into(),
            source: FindingSource::WrkrStatic,
            confidence: 0.7,
        });
    }

    // Hardcoded IPs
    let ip_pattern = regex::Regex::new(r#"\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}"#).ok()?;
    if ip_pattern.is_match(trimmed) && !trimmed.contains("127.0.0.1") && !trimmed.contains("0.0.0.0") {
        return Some(ReviewFinding {
            kind: ReviewFindingKind::HardcodedValue,
            severity: ReviewSeverity::High,
            line: Some(line_num), end_line: Some(line_num),
            message: "Hardcoded IP address detected".into(),
            explanation: "IP addresses should be configurable".into(),
            source: FindingSource::WrkrStatic,
            confidence: 0.8,
        });
    }

    None
}

fn detect_incomplete_error_handling(line: &str, line_num: u32) -> Option<ReviewFinding> {
    let trimmed = line.trim();

    // .unwrap() in non-test code
    if trimmed.contains(".unwrap()") && !trimmed.contains("test") && !trimmed.contains("expect") {
        return Some(ReviewFinding {
            kind: ReviewFindingKind::IncompleteErrorHandling,
            severity: ReviewSeverity::Medium,
            line: Some(line_num), end_line: Some(line_num),
            message: "Bare .unwrap() — can panic at runtime".into(),
            explanation: "Consider using .expect() with context or proper error handling".into(),
            source: FindingSource::WrkrStatic,
            confidence: 0.8,
        });
    }

    None
}

fn detect_empty_catch_blocks(source: &str, findings: &mut Vec<ReviewFinding>) {
    let lines: Vec<&str> = source.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if (trimmed.starts_with("catch") || trimmed.starts_with("except") || trimmed.contains("} catch"))
            && i + 1 < lines.len()
        {
            let next = lines[i + 1].trim();
            if next == "}" || next == "pass" || next.is_empty() {
                findings.push(ReviewFinding {
                    kind: ReviewFindingKind::IncompleteErrorHandling,
                    severity: ReviewSeverity::High,
                    line: Some((i + 1) as u32), end_line: Some((i + 2) as u32),
                    message: "Empty catch/except block — errors are silently swallowed".into(),
                    explanation: "Either handle the error, log it, or re-throw".into(),
                    source: FindingSource::WrkrStatic,
                    confidence: 0.9,
                });
            }
        }
    }
}

fn detect_style_violations(
    source: &str,
    fingerprint: &StyleFingerprint,
    findings: &mut Vec<ReviewFinding>,
) {
    let avg_len = fingerprint.function_size.avg_lines as f64;
    if avg_len > 0.0 {
        let lines: Vec<&str> = source.lines().collect();
        let mut fn_start: Option<usize> = None;
        let mut depth = 0i32;

        for (i, line) in lines.iter().enumerate() {
            let trimmed = line.trim();
            if trimmed.contains("fn ") || trimmed.contains("def ") || trimmed.contains("function ") {
                fn_start = Some(i);
            }
            depth += trimmed.matches('{').count() as i32;
            depth -= trimmed.matches('}').count() as i32;

            if depth == 0 && fn_start.is_some() {
                let start = fn_start.unwrap();
                let length = i - start + 1;
                if length as f64 > avg_len * 3.0 && length > 50 {
                    findings.push(ReviewFinding {
                        kind: ReviewFindingKind::CodeSmell,
                        severity: ReviewSeverity::Low,
                        line: Some((start + 1) as u32), end_line: Some((i + 1) as u32),
                        message: format!("Function is {} lines — {:.0}x longer than project average ({:.0})", length, length as f64 / avg_len, avg_len),
                        explanation: "Long functions are harder to test and maintain. Consider extracting sub-functions.".into(),
                        source: FindingSource::WrkrStatic,
                        confidence: 0.7,
                    });
                }
                fn_start = None;
            }
        }
    }
}

// ─── LLM review pass ────────────────────────────────────────────────────────

fn run_llm_review_pass(
    source: &str,
    file_path: &str,
    context: Option<&WrkrContext>,
    style: Option<&StyleFingerprint>,
    config: &CodeReviewConfig,
) -> (Vec<ReviewFinding>, Vec<ReviewSuggestion>, usize) {
    let prompt = build_review_prompt(source, file_path, context, style, config);

    let messages = vec![
        LlmMessage { role: "user".into(), content: prompt },
    ];

    let result = llm_bridge::call_llm_sync(&config.llm_config, messages, Some(REVIEW_SYSTEM_PROMPT));
    if result.success {
        if let Some(content) = &result.content {
            let tokens = (result.prompt_tokens + result.completion_tokens) as usize;
            let (findings, suggestions) = parse_review_response(content);
            return (findings, suggestions, tokens);
        }
    }
    (Vec::new(), Vec::new(), 0)
}

fn build_review_prompt(
    source: &str,
    file_path: &str,
    context: Option<&WrkrContext>,
    style: Option<&StyleFingerprint>,
    config: &CodeReviewConfig,
) -> String {
    let mut parts = Vec::new();

    parts.push(format!("# Code Review: {}", file_path));
    parts.push(format!("```\n{}\n```", source));

    if let Some(ctx) = context {
        if config.include_contracts && !ctx.contracts.is_empty() {
            parts.push("\n## Contracts (wrkr analyzed)".into());
            for c in &ctx.contracts {
                parts.push(format!("- `{}`: pre={:?}, post={:?}", c.function_name, c.preconditions, c.postconditions));
            }
        }
        if config.include_dataflow && !ctx.dataflow_issues.is_empty() {
            parts.push("\n## Dataflow Issues (wrkr detected)".into());
            for d in &ctx.dataflow_issues {
                parts.push(format!("- {}", d));
            }
        }
    }

    if let Some(fp) = style {
        if config.include_style {
            parts.push("\n## Project Conventions".into());
            parts.push(format!("- Naming: {} (functions), {} (types)", fp.naming.function_naming, fp.naming.type_naming));
            if fp.function_size.avg_lines > 0.0 {
                parts.push(format!("- Avg function length: {:.0} lines", fp.function_size.avg_lines));
            }
        }
    }

    let focus_str: Vec<&str> = config.focus.iter().map(|f| match f {
        ReviewFocus::Logic => "logic errors",
        ReviewFocus::Naming => "misleading/unclear names",
        ReviewFocus::ErrorHandling => "incomplete error handling",
        ReviewFocus::Performance => "performance anti-patterns",
        ReviewFocus::Security => "security vulnerabilities",
        ReviewFocus::Maintainability => "maintainability/readability",
        ReviewFocus::Testing => "testability issues",
        ReviewFocus::Documentation => "missing documentation",
        ReviewFocus::Accessibility => "accessibility issues",
        ReviewFocus::Concurrency => "concurrency/race conditions",
    }).collect();

    parts.push(format!("\n## Focus Areas: {}", focus_str.join(", ")));
    parts.push("\nProvide findings as JSON: [{\"kind\", \"severity\", \"line\", \"message\", \"explanation\", \"confidence\"}]".into());
    parts.push("Also provide concrete suggestions: [{\"line\", \"end_line\", \"original\", \"suggested\", \"reason\", \"kind\", \"auto_fixable\"}]".into());

    parts.join("\n")
}

fn parse_review_response(response: &str) -> (Vec<ReviewFinding>, Vec<ReviewSuggestion>) {
    let clean = response.trim()
        .strip_prefix("```json").unwrap_or(response)
        .strip_prefix("```").unwrap_or(response)
        .strip_suffix("```").unwrap_or(response)
        .trim();

    if let Ok(output) = serde_json::from_str::<LlmReviewOutput>(clean) {
        let findings: Vec<ReviewFinding> = output.findings.into_iter()
            .map(|f| ReviewFinding {
                kind: parse_finding_kind(&f.kind),
                severity: parse_severity(&f.severity),
                line: f.line, end_line: f.end_line,
                message: f.message,
                explanation: f.explanation.unwrap_or_default(),
                source: FindingSource::LlmReview,
                confidence: f.confidence.unwrap_or(0.7),
            })
            .collect();

        let suggestions: Vec<ReviewSuggestion> = output.suggestions.into_iter()
            .map(|s| ReviewSuggestion {
                line: s.line.unwrap_or(0),
                end_line: s.end_line.unwrap_or(0),
                original: s.original.unwrap_or_default(),
                suggested: s.suggested.unwrap_or_default(),
                reason: s.reason.unwrap_or_default(),
                kind: parse_suggestion_kind(&s.kind.unwrap_or_default()),
                auto_fixable: s.auto_fixable.unwrap_or(false),
            })
            .collect();

        (findings, suggestions)
    } else {
        (Vec::new(), Vec::new())
    }
}

#[derive(Debug, Deserialize)]
struct LlmReviewOutput {
    #[serde(default)]
    findings: Vec<LlmFinding>,
    #[serde(default)]
    suggestions: Vec<LlmSuggestion>,
}

#[derive(Debug, Deserialize)]
struct LlmFinding {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    severity: String,
    line: Option<u32>,
    end_line: Option<u32>,
    #[serde(default)]
    message: String,
    explanation: Option<String>,
    confidence: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct LlmSuggestion {
    line: Option<u32>,
    end_line: Option<u32>,
    original: Option<String>,
    suggested: Option<String>,
    reason: Option<String>,
    kind: Option<String>,
    auto_fixable: Option<bool>,
}

fn parse_finding_kind(s: &str) -> ReviewFindingKind {
    match s.to_lowercase().replace(['-', '_', ' '], "").as_str() {
        "logicerror" => ReviewFindingKind::LogicError,
        "misleadingname" | "naming" => ReviewFindingKind::MisleadingName,
        "missingvalidation" | "validation" => ReviewFindingKind::MissingValidation,
        "errorhandling" | "incompleteerrorhandling" => ReviewFindingKind::IncompleteErrorHandling,
        "performance" | "performanceissue" => ReviewFindingKind::PerformanceIssue,
        "security" | "securityconcern" => ReviewFindingKind::SecurityConcern,
        "style" | "styleviolation" => ReviewFindingKind::StyleViolation,
        "deadcode" => ReviewFindingKind::DeadCode,
        "magicnumber" => ReviewFindingKind::MagicNumber,
        "hardcoded" | "hardcodedvalue" => ReviewFindingKind::HardcodedValue,
        "nullcheck" | "missingnullcheck" => ReviewFindingKind::MissingNullCheck,
        "race" | "racecondition" => ReviewFindingKind::RaceCondition,
        "resourceleak" => ReviewFindingKind::ResourceLeak,
        "codesmell" | "smell" => ReviewFindingKind::CodeSmell,
        "testgap" | "testing" => ReviewFindingKind::TestGap,
        "documentation" | "documentationgap" => ReviewFindingKind::DocumentationGap,
        _ => ReviewFindingKind::CodeSmell,
    }
}

fn parse_severity(s: &str) -> ReviewSeverity {
    match s.to_lowercase().as_str() {
        "critical" => ReviewSeverity::Critical,
        "high" => ReviewSeverity::High,
        "medium" | "moderate" => ReviewSeverity::Medium,
        "low" | "minor" => ReviewSeverity::Low,
        "info" | "informational" => ReviewSeverity::Info,
        _ => ReviewSeverity::Medium,
    }
}

fn parse_suggestion_kind(s: &str) -> SuggestionKind {
    match s.to_lowercase().replace(['-', '_', ' '], "").as_str() {
        "rename" => SuggestionKind::Rename,
        "refactor" => SuggestionKind::Refactor,
        "addvalidation" | "validation" => SuggestionKind::AddValidation,
        "adderrorhandling" | "errorhandling" => SuggestionKind::AddErrorHandling,
        "simplify" => SuggestionKind::Simplify,
        "extractfunction" | "extract" => SuggestionKind::ExtractFunction,
        "addcomment" | "comment" | "document" => SuggestionKind::AddComment,
        "fixbug" | "fix" | "bugfix" => SuggestionKind::FixBug,
        _ => SuggestionKind::Refactor,
    }
}

// ─── Deduplication ──────────────────────────────────────────────────────────

fn dedup_findings(findings: &mut Vec<ReviewFinding>) {
    let mut seen = std::collections::HashSet::new();

    findings.retain(|f| {
        let key = format!("{:?}:{}:{}", f.kind, f.line.unwrap_or(0), f.message.chars().take(50).collect::<String>());
        seen.insert(key)
    });
}

fn compute_quality_score(findings: &[ReviewFinding]) -> f64 {
    if findings.is_empty() { return 1.0; }

    let penalty: f64 = findings.iter().map(|f| match f.severity {
        ReviewSeverity::Critical => 0.20,
        ReviewSeverity::High => 0.10,
        ReviewSeverity::Medium => 0.05,
        ReviewSeverity::Low => 0.02,
        ReviewSeverity::Info => 0.01,
    }).sum();

    (1.0 - penalty).max(0.0)
}

const REVIEW_SYSTEM_PROMPT: &str = r#"You are a senior code reviewer with 15+ years of experience.
Review the code for logic errors, misleading names, missing validation, security issues,
performance anti-patterns, and maintainability concerns.

For each finding:
1. Be specific — cite the line number and exact code
2. Explain WHY it's a problem, not just WHAT
3. Rate confidence 0-1 (how sure you are this is a real issue)
4. Provide a concrete suggestion with before/after code

Output JSON with two arrays: "findings" and "suggestions"."#;

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_magic_numbers() {
        let source = "let timeout = 3600;\nlet retries = 42;\n";
        let finding = detect_magic_numbers("let timeout = 3600;", 1);
        assert!(finding.is_some(), "Should detect magic number 3600");
    }

    #[test]
    fn ignores_magic_in_tests() {
        let finding = detect_magic_numbers("assert_eq!(result, 42);", 1);
        assert!(finding.is_none(), "Should not flag numbers in assertions");
    }

    #[test]
    fn detects_hardcoded_urls() {
        let finding = detect_hardcoded_values("let url = \"https://api.production.com/v1\";", 1);
        assert!(finding.is_some());
        assert_eq!(finding.unwrap().kind, ReviewFindingKind::HardcodedValue);
    }

    #[test]
    fn ignores_localhost() {
        let finding = detect_hardcoded_values("let url = \"http://localhost:3000\";", 1);
        assert!(finding.is_none());
    }

    #[test]
    fn detects_bare_unwrap() {
        let finding = detect_incomplete_error_handling("    let val = result.unwrap();", 5);
        assert!(finding.is_some());
        assert_eq!(finding.unwrap().kind, ReviewFindingKind::IncompleteErrorHandling);
    }

    #[test]
    fn detects_empty_catch() {
        let source = "try {\n    riskyOperation();\n} catch (e) {\n}\n";
        let mut findings = Vec::new();
        detect_empty_catch_blocks(source, &mut findings);
        assert!(!findings.is_empty(), "Should detect empty catch block");
    }

    #[test]
    fn quality_score_computation() {
        assert_eq!(compute_quality_score(&[]), 1.0);

        let findings = vec![
            ReviewFinding {
                kind: ReviewFindingKind::LogicError,
                severity: ReviewSeverity::High,
                line: Some(1), end_line: Some(1),
                message: "test".into(),
                explanation: "test".into(),
                source: FindingSource::WrkrStatic,
                confidence: 0.9,
            },
        ];
        let score = compute_quality_score(&findings);
        assert!(score < 1.0);
        assert!(score > 0.0);
    }

    #[test]
    fn deduplication_works() {
        let mut findings = vec![
            ReviewFinding {
                kind: ReviewFindingKind::MagicNumber,
                severity: ReviewSeverity::Low,
                line: Some(5), end_line: Some(5),
                message: "Magic number detected".into(),
                explanation: "".into(),
                source: FindingSource::WrkrStatic,
                confidence: 0.6,
            },
            ReviewFinding {
                kind: ReviewFindingKind::MagicNumber,
                severity: ReviewSeverity::Low,
                line: Some(5), end_line: Some(5),
                message: "Magic number detected".into(),
                explanation: "From LLM".into(),
                source: FindingSource::LlmReview,
                confidence: 0.8,
            },
        ];

        dedup_findings(&mut findings);
        assert_eq!(findings.len(), 1, "Duplicate findings should be removed");
    }

    #[test]
    fn severity_ordering() {
        assert!(ReviewSeverity::Critical > ReviewSeverity::High);
        assert!(ReviewSeverity::High > ReviewSeverity::Medium);
        assert!(ReviewSeverity::Medium > ReviewSeverity::Low);
        assert!(ReviewSeverity::Low > ReviewSeverity::Info);
    }

    #[test]
    fn full_review_wrkr_only() {
        let source = "fn process(data: &str) {\n    let val = data.parse::<i32>().unwrap();\n    let timeout = 3600;\n}\n";
        let config = CodeReviewConfig {
            llm_config: LlmConfig::default(), // No LLM configured
            ..Default::default()
        };

        let result = review_code(source, "test.rs", None, None, &config);
        assert!(result.findings.len() > 0, "Should find wrkr-detectable issues");
        assert!(result.overall_quality < 1.0);
    }

    #[test]
    fn parse_finding_kinds() {
        assert_eq!(parse_finding_kind("logic_error"), ReviewFindingKind::LogicError);
        assert_eq!(parse_finding_kind("Security"), ReviewFindingKind::SecurityConcern);
        assert_eq!(parse_finding_kind("performance-issue"), ReviewFindingKind::PerformanceIssue);
        assert_eq!(parse_finding_kind("unknown"), ReviewFindingKind::CodeSmell);
    }

    #[test]
    fn parse_severities() {
        assert_eq!(parse_severity("critical"), ReviewSeverity::Critical);
        assert_eq!(parse_severity("High"), ReviewSeverity::High);
        assert_eq!(parse_severity("moderate"), ReviewSeverity::Medium);
        assert_eq!(parse_severity("minor"), ReviewSeverity::Low);
    }
}
