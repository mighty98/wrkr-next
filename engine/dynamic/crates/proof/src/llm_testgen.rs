//! LLM-Powered Intelligent Test Generation Engine.
//!
//! This module bridges wrkr's context system, memory, style fingerprint,
//! and contract engine with LLM-based test generation. Instead of purely
//! deterministic templates, it builds rich prompts containing:
//!
//! - Full source code + dependency signatures (from wrkr context)
//! - Inferred contracts + proof annotations
//! - Coverage gaps + mutation gaps
//! - Style conventions (naming, framework, assertion patterns)
//! - Jira requirements + acceptance criteria (when available)
//! - Memory of dead-end approaches and past decisions
//!
//! The LLM generates tests that are then validated by the proof engine.

use crate::contract::AnnotatedContract;
use crate::coverage::CoverageReport;
use crate::jira::TicketRequirements;
use crate::llm_provider::{LlmConfig, LlmMessage};
use crate::memory::{ConversationEvent, EventKind, RepoMemory};
use crate::style_fingerprint::StyleFingerprint;
use crate::test_impact::{SurfaceKind, TestableSurface};
use crate::test_quality::MutationGap;
use crate::testgen::GeneratedTest;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Configuration for LLM-assisted test generation.
#[derive(Debug, Clone)]
pub struct LlmTestGenConfig {
    pub llm_config: LlmConfig,
    pub max_context_tokens: usize,
    pub include_contracts: bool,
    pub include_coverage: bool,
    pub include_mutations: bool,
    pub include_requirements: bool,
    pub include_style: bool,
    pub include_memory: bool,
    pub fallback_to_deterministic: bool,
}

impl Default for LlmTestGenConfig {
    fn default() -> Self {
        Self {
            llm_config: LlmConfig::default(),
            max_context_tokens: 8192,
            include_contracts: true,
            include_coverage: true,
            include_mutations: true,
            include_requirements: true,
            include_style: true,
            include_memory: true,
            fallback_to_deterministic: true,
        }
    }
}

/// Full context assembled for test generation.
#[derive(Debug, Clone, Serialize)]
pub struct TestGenContext {
    pub surface: SurfaceSnapshot,
    pub source_code: Option<String>,
    pub dependency_signatures: Vec<DepSignature>,
    pub contracts: Vec<ContractSnapshot>,
    pub coverage_data: Option<CoverageSnapshot>,
    pub mutation_gaps: Vec<MutationSnapshot>,
    pub requirements: Option<RequirementSnapshot>,
    pub style_conventions: StyleSnapshot,
    pub memory_hints: Vec<MemoryHint>,
    pub existing_tests: Vec<ExistingTestInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SurfaceSnapshot {
    pub name: String,
    pub fqn: String,
    pub kind: String,
    pub file_path: String,
    pub line: u32,
    pub language: String,
    pub param_count: u16,
    pub has_error_return: bool,
    pub complexity: u16,
    pub is_public: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DepSignature {
    pub name: String,
    pub signature: String,
    pub is_external: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ContractSnapshot {
    pub preconditions: Vec<String>,
    pub postconditions: Vec<String>,
    pub effects: Vec<String>,
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CoverageSnapshot {
    pub line_coverage: f64,
    pub branch_coverage: f64,
    pub uncovered_lines: Vec<u32>,
    pub untested_branches: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MutationSnapshot {
    pub location: String,
    pub mutation_type: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RequirementSnapshot {
    pub ticket_key: String,
    pub summary: String,
    pub acceptance_criteria: Vec<String>,
    pub test_scenarios: Vec<ScenarioSnapshot>,
    pub edge_cases: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScenarioSnapshot {
    pub name: String,
    pub given: String,
    pub when: String,
    pub then: String,
    pub priority: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct StyleSnapshot {
    pub test_framework: String,
    pub naming_convention: String,
    pub assertion_style: String,
    pub avg_function_size: u32,
    pub error_handling_pattern: String,
    pub test_file_convention: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MemoryHint {
    pub kind: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExistingTestInfo {
    pub file_path: String,
    pub test_names: Vec<String>,
    pub assertion_count: usize,
    pub quality_grade: String,
}

/// Result of LLM-powered test generation.
#[derive(Debug, Clone)]
pub struct LlmTestGenResult {
    pub generated_tests: Vec<GeneratedTest>,
    pub prompt_used: String,
    pub context_tokens: usize,
    pub llm_used: bool,
    pub feedback: Option<TestFeedback>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestFeedback {
    pub tests_generated: usize,
    pub assertions_count: usize,
    pub coverage_gaps_addressed: usize,
    pub mutation_gaps_addressed: usize,
    pub requirements_covered: usize,
    pub quality_score: f64,
    pub suggestions: Vec<String>,
}

/// Build the complete context for LLM-powered test generation.
pub fn build_test_context(
    surface: &TestableSurface,
    source: Option<&str>,
    dep_signatures: &[(String, String, bool)],
    contracts: &[AnnotatedContract],
    coverage: Option<&CoverageReport>,
    mutation_gaps: &[MutationGap],
    requirements: Option<&TicketRequirements>,
    style: &StyleFingerprint,
    memory: &RepoMemory,
    conversation_hints: &[ConversationEvent],
    existing_tests: &[(String, Vec<String>, usize, String)],
    lang: Language,
) -> TestGenContext {
    let surface_snap = SurfaceSnapshot {
        name: surface.name.clone(),
        fqn: surface.fqn.clone(),
        kind: format!("{:?}", surface.kind),
        file_path: surface.file_path.clone(),
        line: surface.line,
        language: format!("{:?}", lang),
        param_count: match &surface.metadata {
            crate::test_impact::SurfaceMetadata::Logic { param_count, .. } => *param_count,
            _ => 0,
        },
        has_error_return: match &surface.metadata {
            crate::test_impact::SurfaceMetadata::Logic { has_error_return, .. } => *has_error_return,
            _ => false,
        },
        complexity: match &surface.metadata {
            crate::test_impact::SurfaceMetadata::Logic { complexity, .. } => *complexity,
            _ => 0,
        },
        is_public: match &surface.metadata {
            crate::test_impact::SurfaceMetadata::Logic { is_public, .. } => *is_public,
            _ => true,
        },
    };

    let dep_snaps: Vec<DepSignature> = dep_signatures.iter()
        .map(|(name, sig, ext)| DepSignature {
            name: name.clone(),
            signature: sig.clone(),
            is_external: *ext,
        })
        .collect();

    let contract_snaps: Vec<ContractSnapshot> = contracts.iter().map(|c| {
        ContractSnapshot {
            preconditions: c.preconditions.iter().map(|p| format!("{:?}", p.condition)).collect(),
            postconditions: c.postconditions.iter().map(|p| format!("{:?}", p.condition)).collect(),
            effects: c.effects.iter().map(|e| format!("{:?}", e.effect)).collect(),
            confidence: match c.preconditions.first().map(|p| p.confidence) {
                Some(crate::contract::ContractConfidence::Verified) => 0.95,
                Some(crate::contract::ContractConfidence::High) => 0.8,
                Some(crate::contract::ContractConfidence::Medium) => 0.6,
                Some(crate::contract::ContractConfidence::Low) => 0.3,
                None => 0.5,
            },
        }
    }).collect();

    let coverage_snap = coverage.map(|c| CoverageSnapshot {
        line_coverage: c.line_coverage as f64,
        branch_coverage: c.branch_coverage as f64,
        uncovered_lines: c.uncovered_lines.clone(),
        untested_branches: vec![],
    });

    let mutation_snaps: Vec<MutationSnapshot> = mutation_gaps.iter().map(|m| {
        MutationSnapshot {
            location: m.location.clone(),
            mutation_type: format!("{:?}", m.mutation_type),
            description: m.description.clone(),
        }
    }).collect();

    let req_snap = requirements.map(|r| RequirementSnapshot {
        ticket_key: r.ticket_key.clone(),
        summary: r.summary.clone(),
        acceptance_criteria: r.acceptance_criteria.clone(),
        test_scenarios: r.test_scenarios.iter().map(|s| ScenarioSnapshot {
            name: s.name.clone(),
            given: s.given.clone(),
            when: s.when.clone(),
            then: s.then.clone(),
            priority: format!("{:?}", s.priority),
        }).collect(),
        edge_cases: r.edge_cases.clone(),
    });

    let style_snap = StyleSnapshot {
        test_framework: style.test_patterns.test_framework.clone(),
        naming_convention: format!("{:?}", style.naming),
        assertion_style: derive_assertion_style(style),
        avg_function_size: style.function_size.median_lines,
        error_handling_pattern: format!("{:?}", style.error_handling),
        test_file_convention: style.test_patterns.test_file_convention.clone(),
    };

    let mut hints = Vec::new();
    for event in conversation_hints {
        let kind = match event.kind {
            EventKind::Decision => "decision",
            EventKind::Deadend => "dead-end",
            EventKind::Preference => "preference",
            EventKind::Insight => "insight",
            _ => continue,
        };
        hints.push(MemoryHint {
            kind: kind.into(),
            content: event.summary.clone(),
        });
    }
    for obs in &memory.observations {
        if obs.confidence >= 0.7 && (obs.key.starts_with("test_") || obs.key.starts_with("style.")) {
            hints.push(MemoryHint {
                kind: "convention".into(),
                content: format!("{}: {}", obs.key, obs.value),
            });
        }
    }

    let existing_snaps: Vec<ExistingTestInfo> = existing_tests.iter().map(|(path, names, count, grade)| {
        ExistingTestInfo {
            file_path: path.clone(),
            test_names: names.clone(),
            assertion_count: *count,
            quality_grade: grade.clone(),
        }
    }).collect();

    TestGenContext {
        surface: surface_snap,
        source_code: source.map(|s| s.to_string()),
        dependency_signatures: dep_snaps,
        contracts: contract_snaps,
        coverage_data: coverage_snap,
        mutation_gaps: mutation_snaps,
        requirements: req_snap,
        style_conventions: style_snap,
        memory_hints: hints,
        existing_tests: existing_snaps,
    }
}

fn derive_assertion_style(style: &StyleFingerprint) -> String {
    let fw = &style.test_patterns.test_framework;
    if fw == "jest" || fw == "vitest" {
        "expect(...).toBe/toEqual/toThrow".into()
    } else if fw == "pytest" {
        "assert / pytest.raises".into()
    } else if fw == "junit" {
        "assertEquals/assertThrows".into()
    } else {
        "assert_eq!/assert!".into()
    }
}

/// Build the LLM prompt from assembled context.
pub fn build_test_prompt(ctx: &TestGenContext) -> String {
    let mut prompt = String::with_capacity(8192);

    prompt.push_str("You are an expert test engineer. Generate comprehensive, high-quality tests for the following code.\n\n");

    prompt.push_str("## Target\n");
    prompt.push_str(&format!("- Function: `{}` ({})\n", ctx.surface.name, ctx.surface.kind));
    prompt.push_str(&format!("- File: `{}` line {}\n", ctx.surface.file_path, ctx.surface.line));
    prompt.push_str(&format!("- Language: {}\n", ctx.surface.language));
    prompt.push_str(&format!("- Parameters: {}, Error return: {}, Complexity: {}\n\n",
        ctx.surface.param_count, ctx.surface.has_error_return, ctx.surface.complexity));

    if let Some(source) = &ctx.source_code {
        prompt.push_str("## Source Code\n```\n");
        let truncated = if source.len() > 3000 { &source[..3000] } else { source };
        prompt.push_str(truncated);
        prompt.push_str("\n```\n\n");
    }

    if !ctx.dependency_signatures.is_empty() {
        prompt.push_str("## Dependencies (signatures)\n");
        for dep in &ctx.dependency_signatures {
            let ext = if dep.is_external { " [external]" } else { "" };
            prompt.push_str(&format!("- `{}`{}: `{}`\n", dep.name, ext, dep.signature));
        }
        prompt.push_str("\n");
    }

    if !ctx.contracts.is_empty() {
        prompt.push_str("## Inferred Contracts (from static analysis)\n");
        for c in &ctx.contracts {
            if !c.preconditions.is_empty() {
                prompt.push_str(&format!("- Preconditions: {}\n", c.preconditions.join(", ")));
            }
            if !c.postconditions.is_empty() {
                prompt.push_str(&format!("- Postconditions: {}\n", c.postconditions.join(", ")));
            }
            if !c.effects.is_empty() {
                prompt.push_str(&format!("- Effects: {}\n", c.effects.join(", ")));
            }
        }
        prompt.push_str("\n");
    }

    if let Some(cov) = &ctx.coverage_data {
        prompt.push_str("## Coverage Data\n");
        prompt.push_str(&format!("- Line coverage: {:.1}%, Branch coverage: {:.1}%\n",
            cov.line_coverage * 100.0, cov.branch_coverage * 100.0));
        if !cov.uncovered_lines.is_empty() {
            let lines: Vec<String> = cov.uncovered_lines.iter().take(20).map(|l| l.to_string()).collect();
            prompt.push_str(&format!("- Uncovered lines: {}\n", lines.join(", ")));
        }
        prompt.push_str("IMPORTANT: Generate tests that specifically target uncovered lines and branches.\n\n");
    }

    if !ctx.mutation_gaps.is_empty() {
        prompt.push_str("## Mutation Gaps (where existing tests would miss bugs)\n");
        for m in ctx.mutation_gaps.iter().take(10) {
            prompt.push_str(&format!("- {} at {}: {}\n", m.mutation_type, m.location, m.description));
        }
        prompt.push_str("IMPORTANT: Generate assertions that would catch these mutations.\n\n");
    }

    if let Some(req) = &ctx.requirements {
        prompt.push_str(&format!("## Requirements ({})\n", req.ticket_key));
        prompt.push_str(&format!("Summary: {}\n", req.summary));
        if !req.acceptance_criteria.is_empty() {
            prompt.push_str("Acceptance Criteria:\n");
            for ac in &req.acceptance_criteria {
                prompt.push_str(&format!("- {}\n", ac));
            }
        }
        if !req.test_scenarios.is_empty() {
            prompt.push_str("Test Scenarios:\n");
            for s in &req.test_scenarios {
                prompt.push_str(&format!("- {}: Given {} When {} Then {}\n",
                    s.name, s.given, s.when, s.then));
            }
        }
        if !req.edge_cases.is_empty() {
            prompt.push_str("Edge Cases:\n");
            for e in &req.edge_cases {
                prompt.push_str(&format!("- {}\n", e));
            }
        }
        prompt.push_str("\n");
    }

    if !ctx.existing_tests.is_empty() {
        prompt.push_str("## Existing Tests (do NOT duplicate)\n");
        for t in &ctx.existing_tests {
            prompt.push_str(&format!("- {} ({} assertions, grade {}): {}\n",
                t.file_path, t.assertion_count, t.quality_grade,
                t.test_names.join(", ")));
        }
        prompt.push_str("\n");
    }

    prompt.push_str("## Style Conventions\n");
    prompt.push_str(&format!("- Test framework: {}\n", ctx.style_conventions.test_framework));
    prompt.push_str(&format!("- Naming: {}\n", ctx.style_conventions.naming_convention));
    prompt.push_str(&format!("- Assertions: {}\n", ctx.style_conventions.assertion_style));
    prompt.push_str(&format!("- Error handling: {}\n", ctx.style_conventions.error_handling_pattern));
    prompt.push_str(&format!("- Test file pattern: {}\n", ctx.style_conventions.test_file_convention));

    if !ctx.memory_hints.is_empty() {
        prompt.push_str("\n## Contextual Hints\n");
        for h in &ctx.memory_hints {
            prompt.push_str(&format!("- [{}] {}\n", h.kind, h.content));
        }
    }

    prompt.push_str("\n## Instructions\n");
    prompt.push_str("1. Generate COMPLETE, RUNNABLE test code (not pseudocode)\n");
    prompt.push_str("2. Every test must have SPECIFIC assertions (no `assert true` or `expect(result).toBeDefined()` alone)\n");
    prompt.push_str("3. Cover: happy path, error paths, boundary values, edge cases, type confusion\n");
    prompt.push_str("4. If contracts exist, verify precondition violations throw/return errors\n");
    prompt.push_str("5. If coverage gaps exist, target uncovered lines specifically\n");
    prompt.push_str("6. If mutation gaps exist, write assertions that would catch those mutations\n");
    prompt.push_str("7. If requirements exist, create one test per acceptance criterion\n");
    prompt.push_str("8. Match the project's naming conventions and test style\n");
    prompt.push_str("9. Do NOT duplicate existing tests\n");
    prompt.push_str("10. Output ONLY the test code, no explanations\n");

    prompt
}

/// Build LLM messages for test generation.
pub fn build_llm_messages(ctx: &TestGenContext) -> Vec<LlmMessage> {
    let system = "You are wrkr's intelligent test generation engine. You generate production-quality test code based on rich context including source code, contracts, coverage data, mutation analysis, requirements, and project conventions. Output ONLY runnable test code.".to_string();
    let user = build_test_prompt(ctx);

    vec![
        LlmMessage { role: "system".into(), content: system },
        LlmMessage { role: "user".into(), content: user },
    ]
}

/// Parse LLM response into generated test files.
pub fn parse_llm_test_response(response: &str, surface: &TestableSurface, lang: Language) -> Vec<GeneratedTest> {
    let code = extract_code_from_response(response);
    if code.is_empty() {
        return Vec::new();
    }

    let base = surface.file_path.rsplit_once('.').map(|(b, _)| b).unwrap_or(&surface.file_path);
    let ext = match lang {
        Language::Rust => "rs",
        Language::Python => "py",
        Language::TypeScript | Language::Tsx => "ts",
        Language::Go => "go",
        Language::Java => "java",
        _ => "txt",
    };
    let test_path = format!("{}_test.{}", base, ext);

    let test_count = count_tests_in_code(&code, lang);

    vec![GeneratedTest {
        file_path: test_path,
        content: code,
        lang,
        test_count: test_count.max(1),
        covers_crashes: false,
    }]
}

fn extract_code_from_response(response: &str) -> String {
    let mut code_blocks = Vec::new();
    let mut in_block = false;
    let mut current = String::new();

    for line in response.lines() {
        if line.starts_with("```") {
            if in_block {
                code_blocks.push(current.clone());
                current.clear();
                in_block = false;
            } else {
                in_block = true;
                current.clear();
            }
        } else if in_block {
            current.push_str(line);
            current.push('\n');
        }
    }
    if in_block && !current.is_empty() {
        code_blocks.push(current);
    }

    if code_blocks.is_empty() {
        response.to_string()
    } else {
        code_blocks.join("\n\n")
    }
}

fn count_tests_in_code(code: &str, _lang: Language) -> usize {
    let rust_tests = code.matches("#[test]").count();
    let python_tests = code.matches("def test_").count();
    let js_it = code.matches("it('").count() + code.matches("it(\"").count();
    let js_test = code.matches("test('").count() + code.matches("test(\"").count();
    let go_tests = code.matches("func Test").count();
    let java_tests = code.matches("@Test").count();

    // Use the highest single-language count to avoid double-counting
    [rust_tests, python_tests, js_it + js_test, go_tests, java_tests]
        .into_iter()
        .max()
        .unwrap_or(0)
}

/// Score the quality of LLM-generated tests against the original context.
pub fn score_generated_tests(code: &str, ctx: &TestGenContext) -> TestFeedback {
    let test_count = count_tests_in_code(code, Language::Rust);
    let assertion_count = code.matches("assert").count()
        + code.matches("expect(").count()
        + code.matches("assertEquals").count()
        + code.matches("assertThrows").count();

    let coverage_addressed = if let Some(cov) = &ctx.coverage_data {
        cov.uncovered_lines.iter()
            .filter(|line| code.contains(&line.to_string()))
            .count()
    } else { 0 };

    let mutation_addressed = ctx.mutation_gaps.iter()
        .filter(|m| {
            let has_relevant_assertion = match m.mutation_type.as_str() {
                "Arithmetic" => code.contains("assert") && (code.contains("+") || code.contains("-") || code.contains("*")),
                "Conditional" => code.contains("boundary") || code.contains("edge"),
                "StringOp" => code.contains("\"\"") || code.contains("''") || code.contains("empty"),
                _ => false,
            };
            has_relevant_assertion
        })
        .count();

    let requirements_covered = ctx.requirements.as_ref().map(|r| {
        r.acceptance_criteria.iter()
            .filter(|ac| {
                let keywords: Vec<&str> = ac.split_whitespace()
                    .filter(|w| w.len() > 3)
                    .take(3)
                    .collect();
                keywords.iter().any(|kw| code.to_lowercase().contains(&kw.to_lowercase()))
            })
            .count()
    }).unwrap_or(0);

    let quality = if test_count > 0 && assertion_count > 0 {
        let assertion_ratio = assertion_count as f64 / test_count as f64;
        let base = (assertion_ratio / 3.0).min(1.0) * 0.4;
        let coverage_bonus = (coverage_addressed as f64 / 10.0).min(1.0) * 0.2;
        let mutation_bonus = (mutation_addressed as f64 / 5.0).min(1.0) * 0.2;
        let req_bonus = (requirements_covered as f64 / 3.0).min(1.0) * 0.2;
        (base + coverage_bonus + mutation_bonus + req_bonus).min(1.0)
    } else {
        0.0
    };

    let mut suggestions = Vec::new();
    if assertion_count < test_count * 2 {
        suggestions.push("Add more specific assertions per test".into());
    }
    if coverage_addressed == 0 && ctx.coverage_data.is_some() {
        suggestions.push("Tests don't target uncovered lines — add line-specific tests".into());
    }
    if mutation_addressed == 0 && !ctx.mutation_gaps.is_empty() {
        suggestions.push("Tests wouldn't catch identified mutations — strengthen assertions".into());
    }

    TestFeedback {
        tests_generated: test_count,
        assertions_count: assertion_count,
        coverage_gaps_addressed: coverage_addressed,
        mutation_gaps_addressed: mutation_addressed,
        requirements_covered,
        quality_score: quality,
        suggestions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_impact::*;
    use crate::signature_parser::{ParamInfo, ParamType};

    fn make_surface() -> TestableSurface {
        TestableSurface {
            hash: 1,
            name: "validate_email".into(),
            fqn: "auth::validate_email".into(),
            kind: SurfaceKind::Function,
            file_path: "src/auth.rs".into(),
            line: 10,
            metadata: SurfaceMetadata::Logic {
                param_count: 1,
                param_types: vec![ParamInfo {
                    name: "email".into(),
                    param_type: ParamType::String,
                    optional: false,
                    has_default: false,
                }],
                has_error_return: true,
                complexity: 5,
                is_public: true,
            },
        }
    }

    #[test]
    fn build_context_includes_all_layers() {
        let surface = make_surface();
        let style = StyleFingerprint::default();
        let memory = RepoMemory::default();
        let ctx = build_test_context(
            &surface, Some("fn validate_email(email: &str) -> Result<bool, Error> { Ok(true) }"),
            &[], &[], None, &[], None, &style, &memory, &[], &[],
            Language::Rust,
        );
        assert_eq!(ctx.surface.name, "validate_email");
        assert!(ctx.source_code.is_some());
    }

    #[test]
    fn prompt_includes_source_and_contracts() {
        let surface = make_surface();
        let style = StyleFingerprint::default();
        let memory = RepoMemory::default();
        let ctx = build_test_context(
            &surface, Some("fn validate_email(email: &str) -> Result<bool, Error> { Ok(true) }"),
            &[("send_email".into(), "fn send_email(to: &str)".into(), false)],
            &[], None, &[], None, &style, &memory, &[], &[],
            Language::Rust,
        );
        let prompt = build_test_prompt(&ctx);
        assert!(prompt.contains("validate_email"), "prompt should contain function name");
        assert!(prompt.contains("send_email"), "prompt should contain dependency");
        assert!(prompt.contains("Source Code"), "prompt should contain source section");
    }

    #[test]
    fn parse_response_extracts_code() {
        let response = "Here are the tests:\n```rust\n#[test]\nfn test_valid() {\n    assert!(validate_email(\"a@b.com\").is_ok());\n}\n```";
        let surface = make_surface();
        let tests = parse_llm_test_response(response, &surface, Language::Rust);
        assert_eq!(tests.len(), 1);
        assert!(tests[0].content.contains("test_valid"));
        assert_eq!(tests[0].test_count, 1);
    }

    #[test]
    fn score_quality_measures_assertions() {
        let code = "#[test]\nfn test_valid() {\n    assert!(validate_email(\"a@b.com\").is_ok());\n    assert_eq!(result, true);\n}\n#[test]\nfn test_invalid() {\n    assert!(validate_email(\"\").is_err());\n}";
        let surface = make_surface();
        let style = StyleFingerprint::default();
        let memory = RepoMemory::default();
        let ctx = build_test_context(&surface, None, &[], &[], None, &[], None, &style, &memory, &[], &[], Language::Rust);
        let feedback = score_generated_tests(code, &ctx);
        assert_eq!(feedback.tests_generated, 2);
        assert!(feedback.assertions_count >= 3);
        assert!(feedback.quality_score > 0.0);
    }
}
