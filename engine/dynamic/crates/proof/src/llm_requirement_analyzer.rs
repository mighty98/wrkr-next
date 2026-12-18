//! LLM Requirement Analyzer — extracts ALL testable scenarios from Jira + Confluence + Figma.
//!
//! Unlike the deterministic `extract_requirements` in `jira.rs` which uses regex/keyword matching,
//! this module sends the full requirement text to an LLM and asks it to enumerate:
//! 1. Every testable scenario (happy path, error path, edge case, boundary)
//! 2. Implicit requirements (things the ticket assumes but doesn't state)
//! 3. Negative test cases (what should NOT happen)
//! 4. Cross-feature interactions (how this change affects other features)
//! 5. Performance/security/a11y implications
//!
//! Falls back to deterministic extraction when LLM is unavailable.

use crate::jira::{TicketRequirements, TestScenario, ScenarioPriority};
use crate::confluence::ExtractedSpec;
use crate::llm_provider::{LlmConfig, LlmMessage};
use crate::llm_bridge;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct AnalyzerConfig {
    pub llm_config: LlmConfig,
    pub max_context_tokens: usize,
    /// Include Figma design notes if available
    pub include_figma: bool,
    /// Include Confluence specs
    pub include_confluence: bool,
    /// Extract negative test cases
    pub extract_negative_cases: bool,
    /// Extract cross-feature interactions
    pub extract_interactions: bool,
    /// Minimum confidence to include a scenario
    pub min_confidence: f64,
}

impl Default for AnalyzerConfig {
    fn default() -> Self {
        Self {
            llm_config: LlmConfig::default(),
            max_context_tokens: 8192,
            include_figma: true,
            include_confluence: true,
            extract_negative_cases: true,
            extract_interactions: true,
            min_confidence: 0.5,
        }
    }
}

// ─── Output types ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequirementAnalysis {
    /// Source ticket/page
    pub source_key: String,
    pub source_type: RequirementSource,
    /// Extracted testable scenarios — far more than deterministic extraction
    pub scenarios: Vec<AnalyzedScenario>,
    /// Implicit requirements the LLM inferred
    pub implicit_requirements: Vec<String>,
    /// Negative test cases
    pub negative_cases: Vec<AnalyzedScenario>,
    /// Cross-feature interaction risks
    pub interaction_risks: Vec<InteractionRisk>,
    /// Non-functional requirements detected
    pub nfr: NonFunctionalRequirements,
    /// Analysis metadata
    pub method: AnalysisMethod,
    pub confidence: f64,
    pub llm_tokens_used: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalyzedScenario {
    pub name: String,
    pub description: String,
    pub category: ScenarioCategory,
    pub priority: ScenarioPriority,
    pub preconditions: Vec<String>,
    pub steps: Vec<String>,
    pub expected_outcome: String,
    pub test_data: Vec<TestDataHint>,
    pub confidence: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScenarioCategory {
    HappyPath,
    ErrorPath,
    EdgeCase,
    Boundary,
    Security,
    Performance,
    Accessibility,
    DataValidation,
    Integration,
    Negative,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestDataHint {
    pub field: String,
    pub valid_values: Vec<String>,
    pub invalid_values: Vec<String>,
    pub boundary_values: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractionRisk {
    pub feature: String,
    pub risk: String,
    pub suggested_test: String,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NonFunctionalRequirements {
    pub performance: Vec<String>,
    pub security: Vec<String>,
    pub accessibility: Vec<String>,
    pub scalability: Vec<String>,
    pub reliability: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RequirementSource {
    Jira,
    Confluence,
    Figma,
    Combined,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AnalysisMethod {
    Llm,
    Deterministic,
    Hybrid,
}

// ─── Core analysis ──────────────────────────────────────────────────────────

/// Analyze requirements using LLM for deep scenario extraction.
/// Falls back to deterministic extraction if LLM is unavailable.
pub fn analyze_requirements_llm(
    requirements: &TicketRequirements,
    confluence_specs: Option<&[ExtractedSpec]>,
    figma_notes: Option<&[String]>,
    config: &AnalyzerConfig,
) -> RequirementAnalysis {
    let prompt = build_analysis_prompt(requirements, confluence_specs, figma_notes, config);

    let messages = vec![
        LlmMessage {
            role: "user".into(),
            content: prompt,
        },
    ];

    let llm_result = llm_bridge::call_llm_sync(
        &config.llm_config,
        messages,
        Some(SYSTEM_PROMPT),
    );

    if llm_result.success {
        if let Some(content) = &llm_result.content {
            let mut analysis = parse_llm_analysis(content, requirements);
            analysis.method = AnalysisMethod::Llm;
            analysis.llm_tokens_used = (llm_result.prompt_tokens + llm_result.completion_tokens) as usize;
            return analysis;
        }
    }
    deterministic_analysis(requirements, confluence_specs, figma_notes)
}

fn build_analysis_prompt(
    requirements: &TicketRequirements,
    confluence_specs: Option<&[ExtractedSpec]>,
    figma_notes: Option<&[String]>,
    config: &AnalyzerConfig,
) -> String {
    let mut parts = Vec::new();

    parts.push(format!("# Ticket: {} — {}", requirements.ticket_key, requirements.summary));
    parts.push(format!("Type: {:?}", requirements.ticket_type));

    if !requirements.functional_requirements.is_empty() {
        parts.push("\n## Functional Requirements".into());
        for (i, req) in requirements.functional_requirements.iter().enumerate() {
            parts.push(format!("{}. {}", i + 1, req));
        }
    }

    if !requirements.acceptance_criteria.is_empty() {
        parts.push("\n## Acceptance Criteria".into());
        for ac in &requirements.acceptance_criteria {
            parts.push(format!("- {}", ac));
        }
    }

    if !requirements.edge_cases.is_empty() {
        parts.push("\n## Known Edge Cases".into());
        for ec in &requirements.edge_cases {
            parts.push(format!("- {}", ec));
        }
    }

    if config.include_confluence {
        if let Some(specs) = confluence_specs {
            for spec in specs {
                parts.push(format!("\n## Confluence: {}", spec.page_title));
                for req in &spec.requirements {
                    parts.push(format!("- [{}] {}", req.priority, req.text));
                }
            }
        }
    }

    if config.include_figma {
        if let Some(notes) = figma_notes {
            parts.push("\n## Design Notes (Figma)".into());
            for note in notes {
                parts.push(format!("- {}", note));
            }
        }
    }

    parts.push("\n## Task".into());
    parts.push("Extract ALL testable scenarios from the above. For each scenario, provide:".into());
    parts.push("1. Name (short, descriptive)".into());
    parts.push("2. Category: HappyPath | ErrorPath | EdgeCase | Boundary | Security | Performance | Accessibility | DataValidation | Integration | Negative".into());
    parts.push("3. Priority: Critical | High | Medium | Low".into());
    parts.push("4. Preconditions".into());
    parts.push("5. Steps".into());
    parts.push("6. Expected outcome".into());
    parts.push("7. Test data hints (valid, invalid, boundary values)".into());
    parts.push("\nAlso extract:".into());
    parts.push("- Implicit requirements (things assumed but not stated)".into());
    parts.push("- Cross-feature interaction risks".into());
    parts.push("- Non-functional requirements (perf, security, a11y, scalability, reliability)".into());
    parts.push("\nOutput as JSON.".into());

    parts.join("\n")
}

/// Parse LLM response into structured analysis.
fn parse_llm_analysis(response: &str, reqs: &TicketRequirements) -> RequirementAnalysis {
    // Try parsing as JSON first
    let clean = response.trim()
        .strip_prefix("```json").unwrap_or(response)
        .strip_prefix("```").unwrap_or(response)
        .strip_suffix("```").unwrap_or(response)
        .trim();

    if let Ok(parsed) = serde_json::from_str::<LlmAnalysisOutput>(clean) {
        return convert_llm_output(parsed, reqs);
    }

    // Fallback: extract scenarios from freeform text
    let scenarios = extract_scenarios_from_text(response);
    RequirementAnalysis {
        source_key: reqs.ticket_key.clone(),
        source_type: RequirementSource::Jira,
        scenarios,
        implicit_requirements: Vec::new(),
        negative_cases: Vec::new(),
        interaction_risks: Vec::new(),
        nfr: NonFunctionalRequirements::default(),
        method: AnalysisMethod::Hybrid,
        confidence: 0.6,
        llm_tokens_used: 0,
    }
}

/// Deterministic fallback when LLM is unavailable.
pub fn deterministic_analysis(
    requirements: &TicketRequirements,
    confluence_specs: Option<&[ExtractedSpec]>,
    figma_notes: Option<&[String]>,
) -> RequirementAnalysis {
    let mut scenarios = Vec::new();

    // Convert each requirement into a happy-path scenario
    for (i, req) in requirements.functional_requirements.iter().enumerate() {
        scenarios.push(AnalyzedScenario {
            name: format!("Happy path: {}", truncate(req, 60)),
            description: req.clone(),
            category: ScenarioCategory::HappyPath,
            priority: if i < 3 { ScenarioPriority::Critical } else { ScenarioPriority::High },
            preconditions: Vec::new(),
            steps: vec![format!("Verify: {}", req)],
            expected_outcome: "Requirement satisfied".into(),
            test_data: Vec::new(),
            confidence: 0.8,
        });
    }

    // Convert acceptance criteria into test scenarios
    for ac in &requirements.acceptance_criteria {
        scenarios.push(AnalyzedScenario {
            name: format!("AC: {}", truncate(ac, 60)),
            description: ac.clone(),
            category: ScenarioCategory::HappyPath,
            priority: ScenarioPriority::High,
            preconditions: Vec::new(),
            steps: vec![format!("Verify acceptance: {}", ac)],
            expected_outcome: "Criteria met".into(),
            test_data: Vec::new(),
            confidence: 0.7,
        });
    }

    // Generate negative cases from requirements
    let negative_cases: Vec<_> = requirements.functional_requirements.iter()
        .filter_map(|req| {
            let lower = req.to_lowercase();
            if lower.contains("must") || lower.contains("should") || lower.contains("shall") {
                Some(AnalyzedScenario {
                    name: format!("Negative: NOT {}", truncate(req, 50)),
                    description: format!("Verify system behaves correctly when '{}' is violated", req),
                    category: ScenarioCategory::Negative,
                    priority: ScenarioPriority::Medium,
                    preconditions: Vec::new(),
                    steps: vec![format!("Violate: {}", req)],
                    expected_outcome: "Graceful error handling".into(),
                    test_data: Vec::new(),
                    confidence: 0.5,
                })
            } else {
                None
            }
        })
        .collect();

    // Add Confluence requirements
    if let Some(specs) = confluence_specs {
        for spec in specs {
            for req in &spec.requirements {
                scenarios.push(AnalyzedScenario {
                    name: format!("Spec: {}", truncate(&req.text, 60)),
                    description: req.text.clone(),
                    category: ScenarioCategory::HappyPath,
                    priority: ScenarioPriority::High,
                    preconditions: Vec::new(),
                    steps: vec![format!("Verify spec: {}", req.text)],
                    expected_outcome: "Spec requirement met".into(),
                    test_data: Vec::new(),
                    confidence: 0.7,
                });
            }
        }
    }

    // Detect NFRs from keywords
    let mut nfr = NonFunctionalRequirements::default();
    let all_text: String = requirements.functional_requirements.join(" ")
        + " " + &requirements.acceptance_criteria.join(" ");
    let lower = all_text.to_lowercase();

    if lower.contains("fast") || lower.contains("latency") || lower.contains("performance") || lower.contains("ms") {
        nfr.performance.push("Performance requirement detected in text".into());
    }
    if lower.contains("secure") || lower.contains("auth") || lower.contains("encrypt") || lower.contains("xss") {
        nfr.security.push("Security requirement detected in text".into());
    }
    if lower.contains("accessible") || lower.contains("a11y") || lower.contains("screen reader") || lower.contains("aria") {
        nfr.accessibility.push("Accessibility requirement detected in text".into());
    }

    RequirementAnalysis {
        source_key: requirements.ticket_key.clone(),
        source_type: if confluence_specs.is_some() { RequirementSource::Combined } else { RequirementSource::Jira },
        scenarios,
        implicit_requirements: Vec::new(),
        negative_cases,
        interaction_risks: Vec::new(),
        nfr,
        method: AnalysisMethod::Deterministic,
        confidence: 0.7,
        llm_tokens_used: 0,
    }
}

// ─── LLM output parsing ────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct LlmAnalysisOutput {
    #[serde(default)]
    scenarios: Vec<LlmScenario>,
    #[serde(default)]
    implicit_requirements: Vec<String>,
    #[serde(default)]
    interaction_risks: Vec<LlmInteraction>,
    #[serde(default)]
    nfr: Option<LlmNfr>,
}

#[derive(Debug, Deserialize)]
struct LlmScenario {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    priority: String,
    #[serde(default)]
    preconditions: Vec<String>,
    #[serde(default)]
    steps: Vec<String>,
    #[serde(default)]
    expected_outcome: String,
    #[serde(default)]
    test_data: Vec<LlmTestData>,
}

#[derive(Debug, Deserialize)]
struct LlmTestData {
    #[serde(default)]
    field: String,
    #[serde(default)]
    valid: Vec<String>,
    #[serde(default)]
    invalid: Vec<String>,
    #[serde(default)]
    boundary: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct LlmInteraction {
    #[serde(default)]
    feature: String,
    #[serde(default)]
    risk: String,
    #[serde(default)]
    suggested_test: String,
    #[serde(default)]
    severity: String,
}

#[derive(Debug, Deserialize, Default)]
struct LlmNfr {
    #[serde(default)]
    performance: Vec<String>,
    #[serde(default)]
    security: Vec<String>,
    #[serde(default)]
    accessibility: Vec<String>,
    #[serde(default)]
    scalability: Vec<String>,
    #[serde(default)]
    reliability: Vec<String>,
}

fn convert_llm_output(output: LlmAnalysisOutput, reqs: &TicketRequirements) -> RequirementAnalysis {
    let (mut scenarios, mut negative) = (Vec::new(), Vec::new());

    for s in output.scenarios {
        let category = parse_category(&s.category);
        let priority = parse_priority(&s.priority);
        let test_data: Vec<TestDataHint> = s.test_data.into_iter()
            .map(|td| TestDataHint {
                field: td.field,
                valid_values: td.valid,
                invalid_values: td.invalid,
                boundary_values: td.boundary,
            })
            .collect();

        let scenario = AnalyzedScenario {
            name: s.name,
            description: s.description,
            category,
            priority,
            preconditions: s.preconditions,
            steps: s.steps,
            expected_outcome: s.expected_outcome,
            test_data,
            confidence: 0.85,
        };

        if category == ScenarioCategory::Negative {
            negative.push(scenario);
        } else {
            scenarios.push(scenario);
        }
    }

    let interaction_risks: Vec<InteractionRisk> = output.interaction_risks.into_iter()
        .map(|i| InteractionRisk {
            feature: i.feature,
            risk: i.risk,
            suggested_test: i.suggested_test,
            severity: i.severity,
        })
        .collect();

    let nfr = output.nfr.map_or_else(NonFunctionalRequirements::default, |n| NonFunctionalRequirements {
        performance: n.performance,
        security: n.security,
        accessibility: n.accessibility,
        scalability: n.scalability,
        reliability: n.reliability,
    });

    RequirementAnalysis {
        source_key: reqs.ticket_key.clone(),
        source_type: RequirementSource::Jira,
        scenarios,
        implicit_requirements: output.implicit_requirements,
        negative_cases: negative,
        interaction_risks,
        nfr,
        method: AnalysisMethod::Llm,
        confidence: 0.85,
        llm_tokens_used: 0,
    }
}

fn parse_category(s: &str) -> ScenarioCategory {
    match s.to_lowercase().replace(['-', '_', ' '], "").as_str() {
        "happypath" => ScenarioCategory::HappyPath,
        "errorpath" => ScenarioCategory::ErrorPath,
        "edgecase" => ScenarioCategory::EdgeCase,
        "boundary" => ScenarioCategory::Boundary,
        "security" => ScenarioCategory::Security,
        "performance" => ScenarioCategory::Performance,
        "accessibility" => ScenarioCategory::Accessibility,
        "datavalidation" => ScenarioCategory::DataValidation,
        "integration" => ScenarioCategory::Integration,
        "negative" => ScenarioCategory::Negative,
        _ => ScenarioCategory::HappyPath,
    }
}

fn parse_priority(s: &str) -> ScenarioPriority {
    match s.to_lowercase().as_str() {
        "critical" => ScenarioPriority::Critical,
        "high" => ScenarioPriority::High,
        "medium" => ScenarioPriority::Medium,
        "low" => ScenarioPriority::Low,
        _ => ScenarioPriority::Medium,
    }
}

fn extract_scenarios_from_text(text: &str) -> Vec<AnalyzedScenario> {
    let mut scenarios = Vec::new();
    let mut current_name = String::new();
    let mut current_steps = Vec::new();

    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("##") || trimmed.starts_with("**") {
            if !current_name.is_empty() {
                scenarios.push(AnalyzedScenario {
                    name: current_name.clone(),
                    description: current_steps.join("; "),
                    category: ScenarioCategory::HappyPath,
                    priority: ScenarioPriority::Medium,
                    preconditions: Vec::new(),
                    steps: current_steps.clone(),
                    expected_outcome: String::new(),
                    test_data: Vec::new(),
                    confidence: 0.5,
                });
                current_steps.clear();
            }
            current_name = trimmed.trim_start_matches('#').trim_start_matches('*').trim().to_string();
        } else if trimmed.starts_with('-') || trimmed.starts_with('*') {
            current_steps.push(trimmed.trim_start_matches(['-', '*', ' ']).to_string());
        }
    }

    if !current_name.is_empty() {
        scenarios.push(AnalyzedScenario {
            name: current_name,
            description: current_steps.join("; "),
            category: ScenarioCategory::HappyPath,
            priority: ScenarioPriority::Medium,
            preconditions: Vec::new(),
            steps: current_steps,
            expected_outcome: String::new(),
            test_data: Vec::new(),
            confidence: 0.5,
        });
    }

    scenarios
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max { s.to_string() } else { format!("{}...", &s[..max]) }
}

const SYSTEM_PROMPT: &str = r#"You are a senior QA engineer performing exhaustive requirement analysis.
Given a ticket, spec, or design document, your job is to extract EVERY testable scenario.
Be thorough: include happy paths, error paths, edge cases, boundary conditions, security implications,
performance concerns, accessibility requirements, data validation rules, and cross-feature interactions.
Output structured JSON matching this schema:
{
  "scenarios": [{ "name", "description", "category", "priority", "preconditions", "steps", "expected_outcome", "test_data": [{ "field", "valid", "invalid", "boundary" }] }],
  "implicit_requirements": ["..."],
  "interaction_risks": [{ "feature", "risk", "suggested_test", "severity" }],
  "nfr": { "performance": [], "security": [], "accessibility": [], "scalability": [], "reliability": [] }
}"#;

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jira::TicketType;

    fn make_requirements() -> TicketRequirements {
        TicketRequirements {
            ticket_key: "PROJ-42".into(),
            ticket_type: TicketType::Story,
            summary: "User login with MFA".into(),
            functional_requirements: vec![
                "User must be able to login with email and password".into(),
                "System should send MFA code to registered phone".into(),
                "User must enter valid MFA code within 5 minutes".into(),
                "After 3 failed MFA attempts, account should be locked".into(),
            ],
            acceptance_criteria: vec![
                "Login page loads in < 2 seconds".into(),
                "MFA code is 6 digits".into(),
                "Locked account shows clear error message".into(),
            ],
            edge_cases: vec![
                "User with no phone number registered".into(),
            ],
            affected_components: vec!["auth".into()],
            test_scenarios: Vec::new(),
        }
    }

    #[test]
    fn deterministic_extracts_scenarios() {
        let reqs = make_requirements();
        let analysis = deterministic_analysis(&reqs, None, None);

        assert!(analysis.scenarios.len() >= 7, "Should extract at least 7 scenarios, got {}", analysis.scenarios.len());
        assert_eq!(analysis.method, AnalysisMethod::Deterministic);
        assert_eq!(analysis.source_key, "PROJ-42");
    }

    #[test]
    fn deterministic_extracts_negative_cases() {
        let reqs = make_requirements();
        let analysis = deterministic_analysis(&reqs, None, None);

        assert!(!analysis.negative_cases.is_empty(), "Should extract negative cases from 'must'/'should' requirements");
        assert!(analysis.negative_cases.iter().all(|n| n.category == ScenarioCategory::Negative));
    }

    #[test]
    fn deterministic_detects_nfr() {
        let mut reqs = make_requirements();
        // Add explicit NFR keywords to functional requirements
        reqs.functional_requirements.push("System must encrypt all auth tokens at rest".into());
        let analysis = deterministic_analysis(&reqs, None, None);

        assert!(!analysis.nfr.security.is_empty(),
            "Should detect security NFR from 'encrypt' keyword");
    }

    #[test]
    fn parse_category_variants() {
        assert_eq!(parse_category("HappyPath"), ScenarioCategory::HappyPath);
        assert_eq!(parse_category("happy_path"), ScenarioCategory::HappyPath);
        assert_eq!(parse_category("error-path"), ScenarioCategory::ErrorPath);
        assert_eq!(parse_category("BOUNDARY"), ScenarioCategory::Boundary);
        assert_eq!(parse_category("unknown"), ScenarioCategory::HappyPath);
    }

    #[test]
    fn extract_scenarios_from_freeform() {
        let text = r#"
## Login with valid credentials
- Navigate to login page
- Enter email and password
- Click submit
- Verify redirect to dashboard

## Login with invalid password
- Navigate to login page
- Enter email and wrong password
- Click submit
- Verify error message shown
"#;
        let scenarios = extract_scenarios_from_text(text);
        assert_eq!(scenarios.len(), 2);
        assert!(scenarios[0].name.contains("Login with valid"));
        assert!(scenarios[1].name.contains("Login with invalid"));
    }

    #[test]
    fn combined_source_with_confluence() {
        let reqs = make_requirements();
        let spec = ExtractedSpec {
            page_id: "12345".into(),
            page_title: "Auth Spec".into(),
            spec_type: crate::confluence::SpecType::FunctionalSpec,
            requirements: vec![
                crate::confluence::SpecRequirement {
                    id: "REQ-1".into(),
                    text: "OAuth2 flow must complete in < 10s".into(),
                    priority: "High".into(),
                    category: crate::confluence::RequirementCategory::Functional,
                    linked_jira_keys: vec!["PROJ-42".into()],
                },
            ],
            acceptance_criteria: Vec::new(),
            edge_cases: Vec::new(),
            test_scenarios: Vec::new(),
            data_models: Vec::new(),
            api_contracts: Vec::new(),
        };

        let analysis = deterministic_analysis(&reqs, Some(&[spec]), None);
        assert_eq!(analysis.source_type, RequirementSource::Combined);
        assert!(analysis.scenarios.iter().any(|s| s.name.contains("OAuth2")));
    }

    #[test]
    fn analysis_has_valid_confidence() {
        let reqs = make_requirements();
        let analysis = deterministic_analysis(&reqs, None, None);

        for scenario in &analysis.scenarios {
            assert!(scenario.confidence >= 0.0 && scenario.confidence <= 1.0);
        }
        assert!(analysis.confidence >= 0.0 && analysis.confidence <= 1.0);
    }
}
