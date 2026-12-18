//! Jira Connector — fetches tickets, extracts requirements, maps to code changes.
//!
//! Configuration via `.wrkr.toml`:
//! ```toml
//! [jira]
//! base_url = "https://mycompany.atlassian.net"
//! email = "user@company.com"
//! api_token = ""         # or WRKR_JIRA_TOKEN env var
//! project_key = "PROJ"   # default project to query
//! auto_detect = true     # auto-fetch recent tickets on reindex
//! ```

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JiraConfig {
    pub base_url: Option<String>,
    pub email: Option<String>,
    pub api_token: Option<String>,
    #[serde(default)]
    pub project_key: Option<String>,
    #[serde(default = "default_true")]
    pub auto_detect: bool,
    #[serde(default = "default_max_tickets")]
    pub max_recent_tickets: u32,
}

fn default_true() -> bool { true }
fn default_max_tickets() -> u32 { 20 }

impl Default for JiraConfig {
    fn default() -> Self {
        Self {
            base_url: None,
            email: None,
            api_token: None,
            project_key: None,
            auto_detect: true,
            max_recent_tickets: 20,
        }
    }
}

impl JiraConfig {
    pub fn is_configured(&self) -> bool {
        self.base_url.is_some() && (self.api_token.is_some() || std::env::var("WRKR_JIRA_TOKEN").is_ok())
    }

    pub fn resolved_token(&self) -> Option<String> {
        self.api_token.clone()
            .or_else(|| std::env::var("WRKR_JIRA_TOKEN").ok())
    }
}

// ─── Ticket Data Model ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JiraTicket {
    pub key: String,
    pub summary: String,
    pub description: String,
    pub issue_type: TicketType,
    pub status: String,
    pub priority: String,
    pub assignee: Option<String>,
    pub labels: Vec<String>,
    pub acceptance_criteria: Vec<String>,
    pub components: Vec<String>,
    pub subtasks: Vec<String>,
    pub linked_issues: Vec<String>,
    pub story_points: Option<f64>,
    pub created: String,
    pub updated: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TicketType {
    Story,
    Bug,
    Task,
    Epic,
    Subtask,
    Improvement,
    Unknown,
}

impl TicketType {
    pub fn from_str(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "story" | "user story" => Self::Story,
            "bug" | "defect" => Self::Bug,
            "task" => Self::Task,
            "epic" => Self::Epic,
            "sub-task" | "subtask" => Self::Subtask,
            "improvement" | "enhancement" => Self::Improvement,
            _ => Self::Unknown,
        }
    }
}

/// Requirements extracted from a Jira ticket.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TicketRequirements {
    pub ticket_key: String,
    pub ticket_type: TicketType,
    pub summary: String,
    pub functional_requirements: Vec<String>,
    pub acceptance_criteria: Vec<String>,
    pub edge_cases: Vec<String>,
    pub affected_components: Vec<String>,
    pub test_scenarios: Vec<TestScenario>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestScenario {
    pub name: String,
    pub description: String,
    pub given: String,
    pub when: String,
    pub then: String,
    pub priority: ScenarioPriority,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScenarioPriority {
    Critical,
    High,
    Medium,
    Low,
}

// ─── Ticket Fetching ────────────────────────────────────────────────────────

/// Fetch a single Jira ticket by key via the REST API and parse it into our model.
pub fn fetch_jira_ticket(
    base_url: &str,
    email: &str,
    api_token: &str,
    ticket_key: &str,
) -> Result<JiraTicket, String> {
    let url = format!("{}/rest/api/3/issue/{}", base_url.trim_end_matches('/'), ticket_key);

    let client = reqwest::blocking::Client::new();
    let resp = client
        .get(&url)
        .basic_auth(email, Some(api_token))
        .header("Accept", "application/json")
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .map_err(|e| format!("Jira request failed: {e}"))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().unwrap_or_default();
        return Err(format!("Jira API {status} — {text}"));
    }

    let json: serde_json::Value = resp
        .json()
        .map_err(|e| format!("Invalid JSON from Jira: {e}"))?;

    parse_ticket(&json).ok_or_else(|| "Failed to parse Jira ticket fields".to_string())
}

// ─── Ticket Parsing (from Jira REST API JSON) ──────────────────────────────

/// Parse a Jira REST API response into our model.
pub fn parse_ticket(json: &serde_json::Value) -> Option<JiraTicket> {
    let fields = json.get("fields")?;
    let key = json.get("key")?.as_str()?.to_string();

    let summary = fields.get("summary")?.as_str().unwrap_or("").to_string();
    let description = fields.get("description")
        .and_then(|d| extract_text_from_adf(d))
        .unwrap_or_default();

    let issue_type = fields.get("issuetype")
        .and_then(|t| t.get("name"))
        .and_then(|n| n.as_str())
        .map(TicketType::from_str)
        .unwrap_or(TicketType::Unknown);

    let status = fields.get("status")
        .and_then(|s| s.get("name"))
        .and_then(|n| n.as_str())
        .unwrap_or("Unknown").to_string();

    let priority = fields.get("priority")
        .and_then(|p| p.get("name"))
        .and_then(|n| n.as_str())
        .unwrap_or("Medium").to_string();

    let assignee = fields.get("assignee")
        .and_then(|a| a.get("displayName"))
        .and_then(|n| n.as_str())
        .map(String::from);

    let labels = fields.get("labels")
        .and_then(|l| l.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let acceptance_criteria = extract_acceptance_criteria(&description);

    let components = fields.get("components")
        .and_then(|c| c.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.get("name")?.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let subtasks = fields.get("subtasks")
        .and_then(|s| s.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.get("key")?.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let linked = fields.get("issuelinks")
        .and_then(|l| l.as_array())
        .map(|arr| {
            arr.iter().filter_map(|v| {
                v.get("outwardIssue").or_else(|| v.get("inwardIssue"))
                    .and_then(|i| i.get("key")?.as_str().map(String::from))
            }).collect()
        })
        .unwrap_or_default();

    let story_points = fields.get("story_points")
        .or_else(|| fields.get("customfield_10016"))
        .and_then(|sp| sp.as_f64());

    let created = fields.get("created").and_then(|c| c.as_str()).unwrap_or("").to_string();
    let updated = fields.get("updated").and_then(|u| u.as_str()).unwrap_or("").to_string();

    Some(JiraTicket {
        key, summary, description, issue_type, status, priority, assignee,
        labels, acceptance_criteria, components, subtasks, linked_issues: linked,
        story_points, created, updated,
    })
}

/// Extract plain text from Atlassian Document Format (ADF).
fn extract_text_from_adf(adf: &serde_json::Value) -> Option<String> {
    // ADF is a nested tree; extract all text nodes recursively
    if let Some(text) = adf.as_str() {
        return Some(text.to_string());
    }

    let mut parts = Vec::new();
    extract_adf_text_recursive(adf, &mut parts);
    if parts.is_empty() { return None; }
    Some(parts.join("\n"))
}

fn extract_adf_text_recursive(node: &serde_json::Value, parts: &mut Vec<String>) {
    if let Some(text) = node.get("text").and_then(|t| t.as_str()) {
        parts.push(text.to_string());
    }
    if let Some(content) = node.get("content").and_then(|c| c.as_array()) {
        for child in content {
            extract_adf_text_recursive(child, parts);
        }
    }
}

/// Extract acceptance criteria from ticket description.
fn extract_acceptance_criteria(description: &str) -> Vec<String> {
    let mut criteria = Vec::new();
    let mut in_ac_section = false;

    for line in description.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_lowercase();

        if lower.contains("acceptance criteria") || lower.contains("ac:") || lower.contains("definition of done") {
            in_ac_section = true;
            continue;
        }

        if in_ac_section {
            if trimmed.is_empty() && !criteria.is_empty() {
                in_ac_section = false;
                continue;
            }
            if trimmed.starts_with("- ") || trimmed.starts_with("* ") || trimmed.starts_with("• ") {
                criteria.push(trimmed[2..].trim().to_string());
            } else if trimmed.starts_with("Given ") || trimmed.starts_with("When ") || trimmed.starts_with("Then ") {
                criteria.push(trimmed.to_string());
            } else if !trimmed.is_empty() {
                criteria.push(trimmed.to_string());
            }
        }

        // Also detect inline criteria: "AC: ..."
        if lower.starts_with("ac:") || lower.starts_with("ac -") {
            let rest = trimmed[3..].trim().trim_start_matches('-').trim();
            if !rest.is_empty() {
                criteria.push(rest.to_string());
            }
        }
    }

    criteria
}

// ─── Requirements Extraction ────────────────────────────────────────────────

/// Extract structured requirements from a parsed ticket.
pub fn extract_requirements(ticket: &JiraTicket) -> TicketRequirements {
    let mut functional = Vec::new();
    let mut edge_cases = Vec::new();

    // Parse description for requirements
    for line in ticket.description.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() { continue; }
        let lower = trimmed.to_lowercase();

        if lower.contains("edge case") || lower.contains("corner case") || lower.contains("error")
            || lower.contains("invalid") || lower.contains("negative")
        {
            edge_cases.push(trimmed.to_string());
        } else if trimmed.starts_with("- ") || trimmed.starts_with("* ")
            || lower.starts_with("should ") || lower.starts_with("must ")
            || lower.starts_with("shall ") || lower.starts_with("the system")
        {
            functional.push(trimmed.trim_start_matches("- ").trim_start_matches("* ").to_string());
        }
    }

    // Convert acceptance criteria to test scenarios
    let test_scenarios = derive_test_scenarios(&ticket.acceptance_criteria, &ticket.summary);

    TicketRequirements {
        ticket_key: ticket.key.clone(),
        ticket_type: ticket.issue_type,
        summary: ticket.summary.clone(),
        functional_requirements: functional,
        acceptance_criteria: ticket.acceptance_criteria.clone(),
        edge_cases,
        affected_components: ticket.components.clone(),
        test_scenarios,
    }
}

fn derive_test_scenarios(criteria: &[String], summary: &str) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();

    for (i, criterion) in criteria.iter().enumerate() {
        let lower = criterion.to_lowercase();

        // Try to parse Given/When/Then
        if lower.starts_with("given ") {
            let parts = parse_gherkin(criterion);
            scenarios.push(TestScenario {
                name: format!("scenario_{}_from_ac", i + 1),
                description: criterion.clone(),
                given: parts.0,
                when: parts.1,
                then: parts.2,
                priority: ScenarioPriority::High,
            });
        } else {
            scenarios.push(TestScenario {
                name: format!("verify_{}", slugify(criterion)),
                description: criterion.clone(),
                given: format!("the system implements {}", summary),
                when: format!("the user triggers: {}", criterion),
                then: format!("{} is satisfied", criterion),
                priority: if lower.contains("must") || lower.contains("critical") {
                    ScenarioPriority::Critical
                } else {
                    ScenarioPriority::Medium
                },
            });
        }
    }

    scenarios
}

fn parse_gherkin(text: &str) -> (String, String, String) {
    let lower = text.to_lowercase();
    let given_end = lower.find("when ").unwrap_or(lower.len());
    let when_end = lower.find("then ").unwrap_or(lower.len());

    let given = text[..given_end].trim().strip_prefix("Given ").unwrap_or("").trim().to_string();
    let when = if given_end < when_end {
        text[given_end..when_end].trim().strip_prefix("When ").unwrap_or("").trim().to_string()
    } else { String::new() };
    let then = if when_end < text.len() {
        text[when_end..].trim().strip_prefix("Then ").unwrap_or("").trim().to_string()
    } else { String::new() };

    (given, when, then)
}

fn slugify(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect::<String>()
        .split('_')
        .filter(|s| !s.is_empty())
        .take(5)
        .collect::<Vec<_>>()
        .join("_")
}

// ─── Code-Ticket Validation ────────────────────────────────────────────────

/// Result of validating code changes against a Jira ticket.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TicketValidation {
    pub ticket_key: String,
    pub status: ValidationStatus,
    pub coverage: f64,
    pub matched_requirements: Vec<MatchedRequirement>,
    pub unmatched_requirements: Vec<String>,
    pub extra_changes: Vec<String>,
    pub suggested_tests: Vec<TestScenario>,
    pub risk_assessment: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ValidationStatus {
    FullyImplemented,
    PartiallyImplemented,
    NotStarted,
    OverImplemented,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchedRequirement {
    pub requirement: String,
    pub matched_symbols: Vec<String>,
    pub confidence: f64,
}

/// Validate code changes against ticket requirements.
/// `changed_symbols` are function names/signatures that were modified.
/// `changed_files` are file paths that were modified.
pub fn validate_ticket_against_code(
    requirements: &TicketRequirements,
    changed_symbols: &[String],
    changed_files: &[String],
    all_source: &HashMap<String, String>,
) -> TicketValidation {
    let mut matched = Vec::new();
    let mut unmatched = Vec::new();

    for req in &requirements.functional_requirements {
        let req_keywords = extract_keywords(req);
        let mut best_match: Option<(String, f64)> = None;

        for symbol in changed_symbols {
            let sym_keywords = extract_keywords(symbol);
            let overlap = keyword_overlap(&req_keywords, &sym_keywords);
            if overlap > 0.2 {
                if best_match.as_ref().map_or(true, |(_, score)| overlap > *score) {
                    best_match = Some((symbol.clone(), overlap));
                }
            }
        }

        // Also check source code for requirement keywords
        for (file, source) in all_source {
            if !changed_files.contains(file) { continue; }
            let source_lower = source.to_lowercase();
            let keyword_hits: usize = req_keywords.iter()
                .filter(|kw| source_lower.contains(kw.as_str()))
                .count();
            let hit_ratio = if req_keywords.is_empty() { 0.0 }
                else { keyword_hits as f64 / req_keywords.len() as f64 };

            if hit_ratio > 0.3 {
                if best_match.as_ref().map_or(true, |(_, score)| hit_ratio > *score) {
                    best_match = Some((file.clone(), hit_ratio));
                }
            }
        }

        if let Some((sym, confidence)) = best_match {
            matched.push(MatchedRequirement {
                requirement: req.clone(),
                matched_symbols: vec![sym],
                confidence,
            });
        } else {
            unmatched.push(req.clone());
        }
    }

    for ac in &requirements.acceptance_criteria {
        let ac_keywords = extract_keywords(ac);
        let mut found = false;

        for (file, source) in all_source {
            if !changed_files.contains(file) { continue; }
            let source_lower = source.to_lowercase();
            let hits: usize = ac_keywords.iter()
                .filter(|kw| source_lower.contains(kw.as_str()))
                .count();
            if !ac_keywords.is_empty() && (hits as f64 / ac_keywords.len() as f64) > 0.3 {
                found = true;
                break;
            }
        }

        if !found && !ac.is_empty() {
            unmatched.push(format!("AC: {}", ac));
        }
    }

    let total = requirements.functional_requirements.len() + requirements.acceptance_criteria.len();
    let coverage = if total > 0 {
        matched.len() as f64 / total as f64
    } else {
        1.0
    };

    let status = if unmatched.is_empty() && !matched.is_empty() {
        ValidationStatus::FullyImplemented
    } else if matched.is_empty() {
        ValidationStatus::NotStarted
    } else {
        ValidationStatus::PartiallyImplemented
    };

    let risk = if coverage >= 0.9 { "Low" }
        else if coverage >= 0.5 { "Medium" }
        else { "High" };

    TicketValidation {
        ticket_key: requirements.ticket_key.clone(),
        status,
        coverage,
        matched_requirements: matched,
        unmatched_requirements: unmatched,
        extra_changes: Vec::new(),
        suggested_tests: requirements.test_scenarios.clone(),
        risk_assessment: format!("{} risk — {:.0}% of requirements covered", risk, coverage * 100.0),
    }
}

/// Derive concrete assertions from a BDD "then" clause.
fn derive_assertions_from_then(then_clause: &str, lang: &str) -> Vec<String> {
    let mut assertions = Vec::new();
    let lower = then_clause.to_lowercase();

    let patterns: Vec<(&str, &str, &str)> = vec![
        ("return", "expect(result).not.toBeNull()", "assert result is not None, 'Expected return value'"),
        ("error", "expect(() => result).toThrow()", "with pytest.raises(Exception): result"),
        ("status", "expect(response.status).toBeLessThan(400)", "assert response.status_code < 400"),
        ("redirect", "expect(response.status).toBe(302)", "assert response.status_code == 302"),
        ("empty", "expect(result).toEqual([])", "assert result == []"),
        ("not empty", "expect(result.length).toBeGreaterThan(0)", "assert len(result) > 0"),
        ("save", "expect(await db.findById(id)).not.toBeNull()", "assert db.find_by_id(id) is not None, 'Record should be persisted'"),
        ("delete", "expect(await db.findById(id)).toBeNull()", "assert db.find_by_id(id) is None, 'Record should be deleted'"),
        ("email", "expect(mockEmail.send).toHaveBeenCalled()", "mock_email.send.assert_called_once()"),
        ("notification", "expect(mockNotify.send).toHaveBeenCalled()", "mock_notify.send.assert_called_once()"),
        ("valid", "expect(result.isValid).toBe(true)", "assert result.is_valid is True"),
        ("invalid", "expect(result.isValid).toBe(false)", "assert result.is_valid is False"),
        ("401", "expect(response.status).toBe(401)", "assert response.status_code == 401"),
        ("403", "expect(response.status).toBe(403)", "assert response.status_code == 403"),
        ("404", "expect(response.status).toBe(404)", "assert response.status_code == 404"),
        ("create", "expect(result.id).toBeTruthy()", "assert result.id, 'Created entity must have an ID'"),
        ("update", "expect(result.updatedAt).toBeTruthy()", "assert result.updated_at, 'Updated entity must have timestamp'"),
        ("list", "expect(Array.isArray(result)).toBe(true)", "assert isinstance(result, list)"),
        ("count", "expect(typeof result).toBe('number')", "assert isinstance(result, int)"),
        ("token", "expect(typeof result.token).toBe('string')", "assert isinstance(result.token, str)"),
        ("login", "expect(result.token).toBeTruthy()", "assert result.token, 'Login must return auth token'"),
        ("logout", "expect(response.status).toBe(200)", "assert response.status_code == 200"),
    ];

    for (keyword, ts_assert, py_assert) in patterns {
        if lower.contains(keyword) {
            let a = if lang == "ts" { ts_assert } else { py_assert };
            assertions.push(a.to_string());
        }
    }

    if assertions.is_empty() {
        if lang == "ts" {
            assertions.push("expect(result).not.toBeNull()".into());
            assertions.push("expect(result).not.toBeUndefined()".into());
        } else {
            assertions.push("assert result is not None, 'Expected a return value'".into());
        }
    }

    assertions
}

/// Derive a setup + assertion pair for an edge case.
fn derive_edge_case_test(edge_case: &str, target_fn: &str, lang: &str) -> (String, String) {
    let lower = edge_case.to_lowercase();

    if lower.contains("empty") || lower.contains("blank") {
        if lang == "ts" {
            (format!("const result = await {}('');", target_fn),
             format!("expect(result).not.toBeNull(); // empty input must not crash"))
        } else {
            (format!("result = {}('')", target_fn),
             "assert result is not None, 'Empty input must not crash'".into())
        }
    } else if lower.contains("null") || lower.contains("none") || lower.contains("undefined") {
        if lang == "ts" {
            (format!("let threw = false;\n    try {{ await {}(null); }} catch {{ threw = true; }}", target_fn),
             "expect(threw).toBe(true); // null must be rejected".into())
        } else {
            (format!("with pytest.raises((TypeError, ValueError)):\n            {}(None)", target_fn),
             String::new())
        }
    } else if lower.contains("duplicate") {
        if lang == "ts" {
            (format!("const first = await {}(validInput);\n    const second = await {}(validInput);", target_fn, target_fn),
             "expect(first).not.toBeNull();\n    expect(second).not.toBeNull(); // duplicate must be handled gracefully".into())
        } else {
            (format!("first = {}(valid_input)\n        second = {}(valid_input)", target_fn, target_fn),
             "assert first is not None and second is not None, 'Duplicate must be handled gracefully'".into())
        }
    } else if lower.contains("invalid") || lower.contains("malformed") {
        if lang == "ts" {
            (format!("await expect(async () => await {}(invalidInput)).rejects.toThrow();", target_fn),
             String::new())
        } else {
            (format!("with pytest.raises(Exception):\n            {}(invalid_input)", target_fn),
             String::new())
        }
    } else if lower.contains("large") || lower.contains("maximum") || lower.contains("overflow") {
        if lang == "ts" {
            (format!("const result = await {}(Number.MAX_SAFE_INTEGER);", target_fn),
             "expect(typeof result).not.toBe('undefined'); // large value must not cause undefined behavior".into())
        } else {
            (format!("result = {}(2**63 - 1)", target_fn),
             "assert result is not None, 'Large value must be handled without crash'".into())
        }
    } else if lower.contains("concurrent") || lower.contains("simultaneous") {
        if lang == "ts" {
            (format!("const results = await Promise.all([\n      {}(input1),\n      {}(input2),\n    ]);", target_fn, target_fn),
             "expect(results.length).toBe(2);\n    results.forEach(r => expect(r).not.toBeNull());".into())
        } else {
            (format!("import asyncio\n        results = await asyncio.gather({}(input1), {}(input2))", target_fn, target_fn),
             "assert len(results) == 2\nassert all(r is not None for r in results)".into())
        }
    } else {
        if lang == "ts" {
            (format!("const result = await {}(edgeCaseInput);", target_fn),
             format!("expect(result).not.toBeNull(); // edge: {}", edge_case))
        } else {
            (format!("result = {}(edge_case_input)", target_fn),
             format!("assert result is not None, 'Edge case must be handled: {}'", edge_case))
        }
    }
}

fn extract_keywords(text: &str) -> Vec<String> {
    let stop_words = ["the", "a", "an", "is", "are", "was", "were", "be", "been",
        "and", "or", "not", "but", "in", "on", "at", "to", "for", "of", "with",
        "that", "this", "it", "from", "by", "as", "can", "should", "must", "shall",
        "will", "when", "if", "then", "given", "have", "has", "had"];

    text.split(|c: char| !c.is_alphanumeric() && c != '_')
        .map(|w| w.to_lowercase())
        .filter(|w| w.len() >= 3 && !stop_words.contains(&w.as_str()))
        .collect()
}

fn keyword_overlap(a: &[String], b: &[String]) -> f64 {
    if a.is_empty() || b.is_empty() { return 0.0; }
    let hits = a.iter().filter(|kw| b.contains(kw)).count();
    (2.0 * hits as f64) / (a.len() + b.len()) as f64
}

// ─── Ticket-Driven Test Generation ─────────────────────────────────────────

/// Generate test code from ticket requirements + code context.
pub fn generate_ticket_tests(
    requirements: &TicketRequirements,
    lang: wrkr_parser::Language,
    target_function: &str,
    source_context: &str,
) -> String {
    let mut tests = String::new();

    match lang {
        wrkr_parser::Language::TypeScript | wrkr_parser::Language::Tsx => {
            tests.push_str(&format!("// Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str(&format!("describe('{}', () => {{\n", requirements.ticket_key));

            for scenario in &requirements.test_scenarios {
                tests.push_str(&format!("  it('{}', async () => {{\n", scenario.description.replace('\'', "\\'")));
                tests.push_str(&format!("    // Given: {}\n", scenario.given));
                tests.push_str(&format!("    // When: {}\n", scenario.when));
                tests.push_str(&format!("    // Then: {}\n", scenario.then));
                tests.push_str(&format!("    const result = await {}();\n", target_function));
                for assertion in derive_assertions_from_then(&scenario.then, "ts") {
                    tests.push_str(&format!("    {};\n", assertion));
                }
                tests.push_str("  });\n\n");
            }

            for edge in &requirements.edge_cases {
                tests.push_str(&format!("  it('edge case: {}', async () => {{\n", edge.replace('\'', "\\'")));
                let (setup, assertion) = derive_edge_case_test(edge, target_function, "ts");
                tests.push_str(&format!("    {}\n", setup));
                tests.push_str(&format!("    {}\n", assertion));
                tests.push_str("  });\n\n");
            }

            tests.push_str("});\n");
        }
        wrkr_parser::Language::Python => {
            tests.push_str(&format!("# Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str(&format!("import pytest\n\n"));
            tests.push_str(&format!("class Test{}:\n", requirements.ticket_key.replace('-', "")));

            for scenario in &requirements.test_scenarios {
                tests.push_str(&format!("    def test_{}(self):\n", slugify(&scenario.name)));
                tests.push_str(&format!("        \"\"\"{}.\"\"\"\n", scenario.description));
                tests.push_str(&format!("        # Given: {}\n", scenario.given));
                tests.push_str(&format!("        # When: {}\n", scenario.when));
                tests.push_str(&format!("        # Then: {}\n", scenario.then));
                tests.push_str(&format!("        result = {}()\n", target_function));
                for assertion in derive_assertions_from_then(&scenario.then, "py") {
                    tests.push_str(&format!("        {}\n", assertion));
                }
                tests.push_str("\n");
            }
        }
        wrkr_parser::Language::Rust => {
            tests.push_str(&format!("// Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str("#[cfg(test)]\nmod tests {\n    use super::*;\n\n");

            for scenario in &requirements.test_scenarios {
                tests.push_str(&format!("    #[test]\n    fn {}() {{\n", slugify(&scenario.name)));
                tests.push_str(&format!("        // {}\n", scenario.description));
                tests.push_str(&format!("        // Given: {}\n", scenario.given));
                tests.push_str(&format!("        // When: {}\n", scenario.when));
                tests.push_str(&format!("        // Then: {}\n", scenario.then));
                tests.push_str(&format!("        let result = {}();\n", target_function));
                let then_lower = scenario.then.to_lowercase();
                if then_lower.contains("error") || then_lower.contains("fail") {
                    tests.push_str("        assert!(result.is_err());\n");
                } else if then_lower.contains("empty") {
                    tests.push_str("        assert!(result.unwrap().is_empty());\n");
                } else {
                    tests.push_str("        let value = result.expect(\"should succeed\");\n");
                    tests.push_str("        let _ = &value; // verify concrete return\n");
                }
                tests.push_str("    }\n\n");
            }
            tests.push_str("}\n");
        }
        wrkr_parser::Language::Go => {
            tests.push_str(&format!("// Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str("package main\n\nimport \"testing\"\n\n");

            for scenario in &requirements.test_scenarios {
                let fn_name = slugify(&scenario.name);
                let fn_name = if fn_name.is_empty() {
                    "Test".to_string()
                } else {
                    fn_name.chars().next().unwrap().to_uppercase().to_string() + &fn_name[1..]
                };
                tests.push_str(&format!("func Test{}(t *testing.T) {{\n", fn_name));
                tests.push_str(&format!("    // {}\n", scenario.description));
                tests.push_str(&format!("    result := {}()\n", target_function));
                tests.push_str("    if result == nil {\n        t.Fatal(\"expected non-nil result\")\n    }\n");
                tests.push_str("}\n\n");
            }
        }
        wrkr_parser::Language::Java => {
            tests.push_str(&format!("// Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str("import org.junit.jupiter.api.Test;\nimport static org.junit.jupiter.api.Assertions.*;\n\n");
            tests.push_str(&format!("class {}Test {{\n", target_function.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default() + if target_function.len() > 1 { &target_function[1..] } else { "" }));
            for scenario in &requirements.test_scenarios {
                tests.push_str(&format!("    @Test\n    void {}() {{\n", slugify(&scenario.name)));
                tests.push_str(&format!("        // {}\n", scenario.description));
                tests.push_str(&format!("        var result = {}();\n", target_function));
                tests.push_str("        assertNotNull(result);\n    }\n\n");
            }
            tests.push_str("}\n");
        }
        wrkr_parser::Language::Ruby => {
            tests.push_str(&format!("# Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str("require 'minitest/autorun'\n\n");
            tests.push_str(&format!("class Test{} < Minitest::Test\n", target_function.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default() + if target_function.len() > 1 { &target_function[1..] } else { "" }));
            for scenario in &requirements.test_scenarios {
                tests.push_str(&format!("  def test_{}\n", slugify(&scenario.name)));
                tests.push_str(&format!("    # {}\n", scenario.description));
                tests.push_str(&format!("    result = {}\n", target_function));
                tests.push_str("    refute_nil result\n  end\n\n");
            }
            tests.push_str("end\n");
        }
        wrkr_parser::Language::Php => {
            tests.push_str(&format!("<?php\n// Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str("use PHPUnit\\Framework\\TestCase;\n\n");
            tests.push_str(&format!("class {}Test extends TestCase {{\n", target_function.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default() + if target_function.len() > 1 { &target_function[1..] } else { "" }));
            for scenario in &requirements.test_scenarios {
                tests.push_str(&format!("    public function test{}(): void {{\n", slugify(&scenario.name)));
                tests.push_str(&format!("        // {}\n", scenario.description));
                tests.push_str(&format!("        $result = {}();\n", target_function));
                tests.push_str("        $this->assertNotNull($result);\n    }\n\n");
            }
            tests.push_str("}\n");
        }
        _ => {
            tests.push_str(&format!("// Tests for {} — {}\n", requirements.ticket_key, requirements.summary));
            tests.push_str(&format!("// Generated test scaffold for {}\n\n", target_function));
            for scenario in &requirements.test_scenarios {
                tests.push_str(&format!("// Test: {} — {}\n", scenario.name, scenario.description));
                tests.push_str(&format!("//   Given: {}\n", scenario.given));
                tests.push_str(&format!("//   When: {}\n", scenario.when));
                tests.push_str(&format!("//   Then: {}\n\n", scenario.then));
            }
        }
    }

    tests
}

// ─── Blast Radius / Regression Risk ─────────────────────────────────────────

/// Compute the "blast radius" of a set of changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlastRadius {
    pub changed_symbols: usize,
    pub affected_dependents: usize,
    pub affected_files: usize,
    pub risk_score: f64,
    pub risk_level: String,
    pub hotspots: Vec<String>,
}

/// Compute blast radius from changed symbol hashes using the graph.
pub fn compute_blast_radius(
    changed_hashes: &[u64],
    graph: &wrkr_core::graph::Graph,
) -> BlastRadius {
    let mut affected: std::collections::HashSet<u64> = std::collections::HashSet::new();
    let mut affected_files: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut hotspots = Vec::new();

    for &hash in changed_hashes {
        affected.insert(hash);
        if let Some(sym) = graph.get(hash) {
            let file = graph.file_path(sym.file_id).unwrap_or_default();
            affected_files.insert(file);

            // Walk dependents (transitive)
            let mut queue = std::collections::VecDeque::new();
            for dep in sym.dependents() {
                queue.push_back(dep);
            }
            while let Some(dep_hash) = queue.pop_front() {
                if affected.insert(dep_hash) {
                    if let Some(dep_sym) = graph.get(dep_hash) {
                        let dep_file = graph.file_path(dep_sym.file_id).unwrap_or_default();
                        affected_files.insert(dep_file);
                        for dep_dep in dep_sym.dependents() {
                            queue.push_back(dep_dep);
                        }
                    }
                }
            }

            // Hotspot: symbols with many dependents
            if sym.dependents().len() > 5 {
                hotspots.push(format!("{} ({} dependents)", sym.name, sym.dependents().len()));
            }
        }
    }

    let total_symbols = graph.all_symbols().len();
    let risk_ratio = if total_symbols > 0 {
        affected.len() as f64 / total_symbols as f64
    } else { 0.0 };

    let risk_score = (risk_ratio * 100.0).min(100.0);
    let risk_level = if risk_score > 50.0 { "Critical" }
        else if risk_score > 25.0 { "High" }
        else if risk_score > 10.0 { "Medium" }
        else { "Low" };

    BlastRadius {
        changed_symbols: changed_hashes.len(),
        affected_dependents: affected.len() - changed_hashes.len(),
        affected_files: affected_files.len(),
        risk_score,
        risk_level: risk_level.into(),
        hotspots,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_acceptance_criteria() {
        let desc = r#"
As a user, I want to reset my password.

Acceptance Criteria:
- User receives a password reset email
- Reset link expires after 24 hours
- Password must meet complexity requirements
- User is notified of successful reset
"#;
        let ac = extract_acceptance_criteria(desc);
        assert_eq!(ac.len(), 4, "should extract 4 criteria: {:?}", ac);
        assert!(ac[0].contains("password reset email"));
    }

    #[test]
    fn extract_keywords_filters() {
        let keywords = extract_keywords("The user should be able to create a new account");
        assert!(keywords.contains(&"user".to_string()));
        assert!(keywords.contains(&"create".to_string()));
        assert!(keywords.contains(&"account".to_string()));
        assert!(!keywords.contains(&"the".to_string()));
    }

    #[test]
    fn gherkin_parsing() {
        let (g, w, t) = parse_gherkin("Given a logged-in user When they click logout Then they are redirected to login");
        assert!(g.contains("logged-in"));
        assert!(w.contains("click logout"));
        assert!(t.contains("redirected"));
    }

    #[test]
    fn ticket_type_parsing() {
        assert_eq!(TicketType::from_str("Story"), TicketType::Story);
        assert_eq!(TicketType::from_str("Bug"), TicketType::Bug);
        assert_eq!(TicketType::from_str("user story"), TicketType::Story);
        assert_eq!(TicketType::from_str("defect"), TicketType::Bug);
    }

    #[test]
    fn validation_coverage() {
        let reqs = TicketRequirements {
            ticket_key: "PROJ-123".into(),
            ticket_type: TicketType::Story,
            summary: "Add user registration".into(),
            functional_requirements: vec![
                "User can register with email and password".into(),
                "System sends confirmation email".into(),
            ],
            acceptance_criteria: vec![],
            edge_cases: vec![],
            affected_components: vec![],
            test_scenarios: vec![],
        };

        let mut source = HashMap::new();
        source.insert("auth.ts".into(), "function register(email, password) { sendConfirmation(email); }".into());

        let result = validate_ticket_against_code(
            &reqs, &["register".into()], &["auth.ts".into()], &source,
        );
        assert!(result.coverage > 0.0, "should have some coverage: {:.2}", result.coverage);
    }

    #[test]
    fn test_generation_ts() {
        let reqs = TicketRequirements {
            ticket_key: "PROJ-42".into(),
            ticket_type: TicketType::Story,
            summary: "Add login".into(),
            functional_requirements: vec![],
            acceptance_criteria: vec!["User can log in with valid credentials".into()],
            edge_cases: vec!["Invalid password returns 401".into()],
            affected_components: vec![],
            test_scenarios: vec![TestScenario {
                name: "valid_login".into(),
                description: "User logs in successfully".into(),
                given: "valid credentials".into(),
                when: "user submits login form".into(),
                then: "user is authenticated".into(),
                priority: ScenarioPriority::High,
            }],
        };

        let tests = generate_ticket_tests(&reqs, wrkr_parser::Language::TypeScript, "login", "");
        assert!(tests.contains("describe('PROJ-42'"), "should contain test suite: {}", tests);
        assert!(tests.contains("login()"), "should call target function");
    }
}

// ─── Bug Ticket Creation ────────────────────────────────────────────────────

use crate::conductor::{Finding, FindingKind, FindingSeverity};

/// Create a Jira bug ticket from a QA conductor finding.
pub async fn create_bug_ticket(
    config: &JiraConfig,
    finding: &Finding,
) -> Result<String, String> {
    let base_url = config.base_url.as_deref()
        .ok_or("Jira base_url not configured")?;
    let email = config.email.as_deref()
        .ok_or("Jira email not configured")?;
    let token = config.api_token.as_deref()
        .or_else(|| std::env::var("WRKR_JIRA_TOKEN").ok().as_deref().map(|_| ""))
        .ok_or("Jira api_token not configured")?;
    let token = if token.is_empty() {
        std::env::var("WRKR_JIRA_TOKEN").map_err(|_| "WRKR_JIRA_TOKEN not set".to_string())?
    } else {
        token.to_string()
    };
    let project_key = config.project_key.as_deref()
        .ok_or("Jira project_key not configured")?;

    let priority = match finding.severity {
        FindingSeverity::Critical => "Highest",
        FindingSeverity::High => "High",
        FindingSeverity::Medium => "Medium",
        FindingSeverity::Low => "Low",
        FindingSeverity::Info => "Lowest",
    };

    let issue_type = match finding.kind {
        FindingKind::Regression | FindingKind::CodeBug | FindingKind::TestFailure
        | FindingKind::FlakyTest | FindingKind::SecurityIssue => "Bug",
        _ => "Task",
    };

    let summary = format!(
        "[wrkr QA] {} — {}:{}",
        finding.code,
        if finding.file.is_empty() { "project" } else { &finding.file },
        finding.line
    );

    let description = format!(
        "h2. wrkr QA Finding\n\n\
         *Code:* {code}\n\
         *File:* {file}:{line}\n\
         *Severity:* {severity:?}\n\
         *Kind:* {kind:?}\n\n\
         h3. Description\n\n\
         {message}\n\n\
         {evidence}\n\n\
         ----\n\
         _Auto-created by wrkr QA Conductor_",
        code = finding.code,
        file = finding.file,
        line = finding.line,
        severity = finding.severity,
        kind = finding.kind,
        message = finding.message,
        evidence = if finding.evidence.is_empty() { String::new() }
            else { format!("h3. Evidence\n\n{}", finding.evidence.join("\n")) },
    );

    let body = serde_json::json!({
        "fields": {
            "project": { "key": project_key },
            "summary": summary,
            "description": description,
            "issuetype": { "name": issue_type },
            "priority": { "name": priority },
            "labels": ["wrkr", "qa-auto"],
        }
    });

    let client = reqwest::Client::new();
    let url = format!("{}/rest/api/3/issue", base_url);

    let resp = client
        .post(&url)
        .basic_auth(email, Some(&token))
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Jira request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("Jira API {} — {}", status, text));
    }

    let data: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("parse error: {}", e))?;

    let key = data["key"].as_str().unwrap_or("").to_string();
    tracing::info!(jira_key = %key, "Jira bug ticket created from QA finding");
    Ok(key)
}
