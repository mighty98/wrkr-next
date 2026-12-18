//! Confluence connector — fetches pages, extracts requirements, specs, and test scenarios
//! from Atlassian Confluence Cloud and Data Center instances.
//!
//! Supports: page content (storage format → plain text), child pages, search,
//! and structured requirement extraction from wiki markup.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConfluenceConfig {
    pub base_url: Option<String>,
    pub email: Option<String>,
    pub api_token: Option<String>,
    #[serde(default)]
    pub spaces: Vec<String>,
    #[serde(default = "default_max_pages")]
    pub max_pages: usize,
}

fn default_max_pages() -> usize { 50 }

// ─── Data Types ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfluencePage {
    pub id: String,
    pub title: String,
    pub space_key: String,
    pub url: String,
    pub body_text: String,
    pub labels: Vec<String>,
    pub ancestors: Vec<String>,
    pub version: u32,
    pub updated: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractedSpec {
    pub page_id: String,
    pub page_title: String,
    pub spec_type: SpecType,
    pub requirements: Vec<SpecRequirement>,
    pub acceptance_criteria: Vec<String>,
    pub edge_cases: Vec<String>,
    pub test_scenarios: Vec<crate::jira::TestScenario>,
    pub data_models: Vec<DataModel>,
    pub api_contracts: Vec<ApiContract>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SpecType {
    FunctionalSpec,
    TechnicalDesign,
    ApiDocumentation,
    TestPlan,
    UserStory,
    RunBook,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpecRequirement {
    pub id: String,
    pub text: String,
    pub priority: String,
    pub category: RequirementCategory,
    pub linked_jira_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RequirementCategory {
    Functional,
    NonFunctional,
    Security,
    Performance,
    Accessibility,
    DataValidation,
    ErrorHandling,
    EdgeCase,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataModel {
    pub name: String,
    pub fields: Vec<DataField>,
    pub constraints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataField {
    pub name: String,
    pub field_type: String,
    pub required: bool,
    pub constraints: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiContract {
    pub method: String,
    pub path: String,
    pub request_schema: Vec<DataField>,
    pub response_schema: Vec<DataField>,
    pub error_codes: Vec<(u16, String)>,
    pub auth_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfluenceSearchResult {
    pub pages: Vec<ConfluencePage>,
    pub total: usize,
}

// ─── Client ─────────────────────────────────────────────────────────────────

pub async fn fetch_page(config: &ConfluenceConfig, page_id: &str) -> Result<ConfluencePage, String> {
    let base = config.base_url.as_deref().ok_or("confluence base_url not configured")?;
    let email = config.email.as_deref().ok_or("confluence email not configured")?;
    let token = config.api_token.as_deref().ok_or("confluence api_token not configured")?;

    let url = format!(
        "{}/wiki/rest/api/content/{}?expand=body.storage,version,ancestors,metadata.labels,space",
        base.trim_end_matches('/'), page_id
    );

    let client = reqwest::Client::new();
    let resp = client.get(&url)
        .basic_auth(email, Some(token))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("confluence fetch: {}", e))?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("confluence API {}: {}", page_id, text));
    }

    let json: serde_json::Value = resp.json().await
        .map_err(|e| format!("confluence parse: {}", e))?;

    Ok(parse_page_response(&json))
}

pub async fn fetch_child_pages(config: &ConfluenceConfig, parent_id: &str) -> Result<Vec<ConfluencePage>, String> {
    let base = config.base_url.as_deref().ok_or("confluence base_url not configured")?;
    let email = config.email.as_deref().ok_or("confluence email not configured")?;
    let token = config.api_token.as_deref().ok_or("confluence api_token not configured")?;

    let url = format!(
        "{}/wiki/rest/api/content/{}/child/page?expand=body.storage,version,metadata.labels&limit={}",
        base.trim_end_matches('/'), parent_id, config.max_pages
    );

    let client = reqwest::Client::new();
    let resp = client.get(&url)
        .basic_auth(email, Some(token))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("confluence children: {}", e))?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("confluence children API: {}", text));
    }

    let json: serde_json::Value = resp.json().await
        .map_err(|e| format!("confluence children parse: {}", e))?;

    let results = json["results"].as_array()
        .map(|arr| arr.iter().map(parse_page_response).collect())
        .unwrap_or_default();

    Ok(results)
}

pub async fn search_pages(
    config: &ConfluenceConfig,
    cql: &str,
) -> Result<ConfluenceSearchResult, String> {
    let base = config.base_url.as_deref().ok_or("confluence base_url not configured")?;
    let email = config.email.as_deref().ok_or("confluence email not configured")?;
    let token = config.api_token.as_deref().ok_or("confluence api_token not configured")?;

    let url = format!(
        "{}/wiki/rest/api/content/search?cql={}&expand=body.storage,version,metadata.labels&limit={}",
        base.trim_end_matches('/'),
        urlencod(cql),
        config.max_pages,
    );

    let client = reqwest::Client::new();
    let resp = client.get(&url)
        .basic_auth(email, Some(token))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("confluence search: {}", e))?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("confluence search API: {}", text));
    }

    let json: serde_json::Value = resp.json().await
        .map_err(|e| format!("confluence search parse: {}", e))?;

    let pages: Vec<ConfluencePage> = json["results"].as_array()
        .map(|arr| arr.iter().map(parse_page_response).collect())
        .unwrap_or_default();

    let total = json["totalSize"].as_u64().unwrap_or(pages.len() as u64) as usize;

    Ok(ConfluenceSearchResult { pages, total })
}

/// Fetch all spec/requirement pages from configured spaces.
pub async fn fetch_project_specs(config: &ConfluenceConfig) -> Result<Vec<ConfluencePage>, String> {
    let mut all_pages = Vec::new();

    for space in &config.spaces {
        let cql = format!(
            "space = \"{}\" AND (label = \"requirements\" OR label = \"spec\" OR label = \"design\" OR label = \"api\" OR label = \"test-plan\") ORDER BY lastModified DESC",
            space
        );
        match search_pages(config, &cql).await {
            Ok(result) => all_pages.extend(result.pages),
            Err(e) => tracing::warn!(space = %space, err = %e, "failed to search confluence space"),
        }
    }

    if all_pages.is_empty() {
        for space in &config.spaces {
            let cql = format!(
                "space = \"{}\" AND type = \"page\" ORDER BY lastModified DESC",
                space
            );
            match search_pages(config, &cql).await {
                Ok(result) => all_pages.extend(result.pages),
                Err(e) => tracing::warn!(space = %space, err = %e, "failed to list confluence pages"),
            }
        }
    }

    Ok(all_pages)
}

// ─── Spec Extraction ────────────────────────────────────────────────────────

/// Extract structured specs, requirements, and test scenarios from a Confluence page.
pub fn extract_spec(page: &ConfluencePage) -> ExtractedSpec {
    let spec_type = classify_page(page);
    let sections = split_into_sections(&page.body_text);

    let mut requirements = Vec::new();
    let mut acceptance_criteria = Vec::new();
    let mut edge_cases = Vec::new();
    let mut test_scenarios = Vec::new();
    let mut data_models = Vec::new();
    let mut api_contracts = Vec::new();

    let mut req_counter = 0u32;

    for (heading, body) in &sections {
        let heading_lower = heading.to_lowercase();

        if is_requirement_section(&heading_lower) {
            for line in extract_list_items(body) {
                req_counter += 1;
                let category = categorize_requirement(&line);
                let priority = infer_priority(&line, &heading_lower);
                let jira_keys = extract_jira_keys(&line);
                requirements.push(SpecRequirement {
                    id: format!("{}-REQ-{:03}", page.id, req_counter),
                    text: line,
                    priority,
                    category,
                    linked_jira_keys: jira_keys,
                });
            }
        }

        if heading_lower.contains("acceptance") || heading_lower.contains("criteria")
            || heading_lower.contains("definition of done")
        {
            for line in extract_list_items(body) {
                acceptance_criteria.push(line);
            }
        }

        if heading_lower.contains("edge case") || heading_lower.contains("corner case")
            || heading_lower.contains("boundary") || heading_lower.contains("error handling")
            || heading_lower.contains("error scenario") || heading_lower.contains("negative")
        {
            for line in extract_list_items(body) {
                edge_cases.push(line.clone());
                test_scenarios.push(crate::jira::TestScenario {
                    name: slugify(&line),
                    description: line.clone(),
                    given: extract_given(&line),
                    when: extract_when(&line),
                    then: extract_then(&line),
                    priority: crate::jira::ScenarioPriority::High,
                });
            }
        }

        if heading_lower.contains("test") && (heading_lower.contains("case") || heading_lower.contains("scenario") || heading_lower.contains("plan")) {
            for line in extract_list_items(body) {
                test_scenarios.push(crate::jira::TestScenario {
                    name: slugify(&line),
                    description: line.clone(),
                    given: extract_given(&line),
                    when: extract_when(&line),
                    then: extract_then(&line),
                    priority: crate::jira::ScenarioPriority::Medium,
                });
            }
        }

        if heading_lower.contains("data model") || heading_lower.contains("schema")
            || heading_lower.contains("entity") || heading_lower.contains("table")
        {
            if let Some(model) = parse_data_model(&heading, body) {
                data_models.push(model);
            }
        }

        if heading_lower.contains("api") || heading_lower.contains("endpoint")
            || heading_lower.contains("rest") || heading_lower.contains("route")
        {
            api_contracts.extend(parse_api_contracts(body));
        }

        // Mine additional edge cases from any section mentioning boundaries/limits/constraints
        for line in body.lines() {
            let lower = line.to_lowercase();
            if (lower.contains("must not") || lower.contains("should not")
                || lower.contains("maximum") || lower.contains("minimum")
                || lower.contains("at most") || lower.contains("at least")
                || lower.contains("no more than") || lower.contains("no fewer than")
                || lower.contains("overflow") || lower.contains("underflow")
                || lower.contains("timeout") || lower.contains("empty")
                || lower.contains("null") || lower.contains("blank")
                || lower.contains("concurrent") || lower.contains("race condition")
                || lower.contains("duplicate") || lower.contains("invalid"))
                && !edge_cases.iter().any(|e| e == line.trim())
            {
                let trimmed = line.trim().to_string();
                if trimmed.len() > 10 {
                    edge_cases.push(trimmed.clone());
                    test_scenarios.push(crate::jira::TestScenario {
                        name: slugify(&trimmed),
                        description: trimmed,
                        given: "system is in a valid state".into(),
                        when: "boundary/constraint condition is triggered".into(),
                        then: "system handles it correctly".into(),
                        priority: crate::jira::ScenarioPriority::High,
                    });
                }
            }
        }
    }

    // Derive scenarios from requirements that have no explicit test
    for req in &requirements {
        if !test_scenarios.iter().any(|s| scenario_covers_requirement(s, &req.text)) {
            test_scenarios.push(crate::jira::TestScenario {
                name: slugify(&req.text),
                description: format!("Verify: {}", req.text),
                given: extract_given(&req.text),
                when: extract_when(&req.text),
                then: extract_then(&req.text),
                priority: match req.category {
                    RequirementCategory::Security | RequirementCategory::ErrorHandling => crate::jira::ScenarioPriority::Critical,
                    RequirementCategory::DataValidation | RequirementCategory::EdgeCase => crate::jira::ScenarioPriority::High,
                    RequirementCategory::NonFunctional | RequirementCategory::Performance => crate::jira::ScenarioPriority::Medium,
                    _ => crate::jira::ScenarioPriority::Medium,
                },
            });
        }
    }

    // Derive test scenarios from data model constraints
    for model in &data_models {
        for field in &model.fields {
            if field.required {
                test_scenarios.push(crate::jira::TestScenario {
                    name: format!("{}_{}_required", slugify(&model.name), slugify(&field.name)),
                    description: format!("Verify {} field {} is required", model.name, field.name),
                    given: format!("a {} entity", model.name),
                    when: format!("{} is omitted", field.name),
                    then: "validation error is returned".into(),
                    priority: crate::jira::ScenarioPriority::High,
                });
            }
            for constraint in &field.constraints {
                test_scenarios.push(crate::jira::TestScenario {
                    name: format!("{}_{}_{}", slugify(&model.name), slugify(&field.name), slugify(constraint)),
                    description: format!("Verify {} field {} constraint: {}", model.name, field.name, constraint),
                    given: format!("a {} entity", model.name),
                    when: format!("{} violates constraint: {}", field.name, constraint),
                    then: "constraint violation is caught".into(),
                    priority: crate::jira::ScenarioPriority::High,
                });
            }
        }
    }

    // Derive test scenarios from API contracts
    for api in &api_contracts {
        test_scenarios.push(crate::jira::TestScenario {
            name: format!("{}_{}_{}", api.method.to_lowercase(), slugify(&api.path), "happy_path"),
            description: format!("{} {} returns success", api.method, api.path),
            given: if api.auth_required { "authenticated user" } else { "any user" }.into(),
            when: format!("valid {} request to {}", api.method, api.path),
            then: "returns expected response".into(),
            priority: crate::jira::ScenarioPriority::Critical,
        });

        if api.auth_required {
            test_scenarios.push(crate::jira::TestScenario {
                name: format!("{}_{}_{}", api.method.to_lowercase(), slugify(&api.path), "unauthorized"),
                description: format!("{} {} without auth returns 401", api.method, api.path),
                given: "unauthenticated user".into(),
                when: format!("{} request to {}", api.method, api.path),
                then: "returns 401 Unauthorized".into(),
                priority: crate::jira::ScenarioPriority::Critical,
            });
        }

        for (code, desc) in &api.error_codes {
            test_scenarios.push(crate::jira::TestScenario {
                name: format!("{}_{}_{}", api.method.to_lowercase(), slugify(&api.path), code),
                description: format!("{} {} returns {} — {}", api.method, api.path, code, desc),
                given: "specific error condition".into(),
                when: format!("{} request triggers {} scenario", api.method, desc),
                then: format!("returns {}: {}", code, desc),
                priority: crate::jira::ScenarioPriority::High,
            });
        }

        for field in &api.request_schema {
            if field.required {
                test_scenarios.push(crate::jira::TestScenario {
                    name: format!("{}_{}_{}_missing", api.method.to_lowercase(), slugify(&api.path), slugify(&field.name)),
                    description: format!("{} {} with missing required field: {}", api.method, api.path, field.name),
                    given: "valid request payload".into(),
                    when: format!("required field '{}' is omitted", field.name),
                    then: "returns 400 validation error".into(),
                    priority: crate::jira::ScenarioPriority::High,
                });
            }
        }
    }

    ExtractedSpec {
        page_id: page.id.clone(),
        page_title: page.title.clone(),
        spec_type,
        requirements,
        acceptance_criteria,
        edge_cases,
        test_scenarios,
        data_models,
        api_contracts,
    }
}

/// Convert Confluence specs into TicketRequirements for use in the existing test generation pipeline.
pub fn spec_to_ticket_requirements(spec: &ExtractedSpec) -> crate::jira::TicketRequirements {
    crate::jira::TicketRequirements {
        ticket_key: format!("CONF-{}", spec.page_id),
        ticket_type: crate::jira::TicketType::Story,
        summary: spec.page_title.clone(),
        functional_requirements: spec.requirements.iter().map(|r| r.text.clone()).collect(),
        acceptance_criteria: spec.acceptance_criteria.clone(),
        edge_cases: spec.edge_cases.clone(),
        affected_components: Vec::new(),
        test_scenarios: spec.test_scenarios.clone(),
    }
}

// ─── Parsers ────────────────────────────────────────────────────────────────

fn parse_page_response(json: &serde_json::Value) -> ConfluencePage {
    let body_html = json["body"]["storage"]["value"].as_str().unwrap_or("");
    let body_text = strip_html(body_html);

    let labels: Vec<String> = json["metadata"]["labels"]["results"].as_array()
        .map(|arr| arr.iter().filter_map(|l| l["name"].as_str().map(String::from)).collect())
        .unwrap_or_default();

    let ancestors: Vec<String> = json["ancestors"].as_array()
        .map(|arr| arr.iter().filter_map(|a| a["title"].as_str().map(String::from)).collect())
        .unwrap_or_default();

    let base_url = json["_links"]["base"].as_str().unwrap_or("");
    let web_ui = json["_links"]["webui"].as_str().unwrap_or("");

    ConfluencePage {
        id: json["id"].as_str().unwrap_or("").to_string(),
        title: json["title"].as_str().unwrap_or("").to_string(),
        space_key: json["space"]["key"].as_str().unwrap_or("").to_string(),
        url: format!("{}{}", base_url, web_ui),
        body_text,
        labels,
        ancestors,
        version: json["version"]["number"].as_u64().unwrap_or(1) as u32,
        updated: json["version"]["when"].as_str().unwrap_or("").to_string(),
    }
}

fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut last_was_space = false;

    for ch in html.chars() {
        match ch {
            '<' => {
                in_tag = true;
                if !last_was_space && !out.is_empty() {
                    out.push(' ');
                    last_was_space = true;
                }
            }
            '>' => { in_tag = false; }
            _ if !in_tag => {
                if ch.is_whitespace() {
                    if !last_was_space {
                        out.push(' ');
                        last_was_space = true;
                    }
                } else {
                    out.push(ch);
                    last_was_space = false;
                }
            }
            _ => {}
        }
    }

    // Decode common HTML entities
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
}

fn classify_page(page: &ConfluencePage) -> SpecType {
    let title_lower = page.title.to_lowercase();
    let labels: Vec<String> = page.labels.iter().map(|l| l.to_lowercase()).collect();

    if labels.contains(&"api".to_string()) || title_lower.contains("api doc") || title_lower.contains("endpoint") {
        SpecType::ApiDocumentation
    } else if labels.contains(&"test-plan".to_string()) || title_lower.contains("test plan") {
        SpecType::TestPlan
    } else if labels.contains(&"design".to_string()) || title_lower.contains("technical design")
        || title_lower.contains("architecture") {
        SpecType::TechnicalDesign
    } else if labels.contains(&"requirements".to_string()) || labels.contains(&"spec".to_string())
        || title_lower.contains("requirement") || title_lower.contains("specification") {
        SpecType::FunctionalSpec
    } else if title_lower.contains("user story") || title_lower.contains("story") {
        SpecType::UserStory
    } else if title_lower.contains("runbook") || title_lower.contains("operations") {
        SpecType::RunBook
    } else {
        SpecType::Unknown
    }
}

fn split_into_sections(text: &str) -> Vec<(String, String)> {
    let mut sections = Vec::new();
    let mut current_heading = String::from("(top)");
    let mut current_body = String::new();

    for line in text.lines() {
        let trimmed = line.trim();
        if looks_like_heading(trimmed) {
            if !current_body.trim().is_empty() {
                sections.push((current_heading.clone(), current_body.clone()));
            }
            current_heading = trimmed.to_string();
            current_body.clear();
        } else {
            current_body.push_str(line);
            current_body.push('\n');
        }
    }

    if !current_body.trim().is_empty() {
        sections.push((current_heading, current_body));
    }

    sections
}

fn looks_like_heading(line: &str) -> bool {
    if line.is_empty() { return false; }
    let l = line.trim();
    // Short, capitalized lines without ending punctuation
    l.len() < 100
        && !l.ends_with('.')
        && !l.ends_with(',')
        && (l.starts_with(|c: char| c.is_uppercase())
            || l.starts_with('#')
            || l.chars().all(|c| c.is_uppercase() || c.is_whitespace() || c == '-' || c == ':'))
        && l.split_whitespace().count() <= 10
}

fn extract_list_items(text: &str) -> Vec<String> {
    let mut items = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        let item = trimmed
            .strip_prefix("- ").or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("• "))
            .or_else(|| {
                if trimmed.len() > 2 && trimmed.as_bytes()[0].is_ascii_digit() && trimmed.as_bytes()[1] == b'.' {
                    Some(&trimmed[2..])
                } else if trimmed.len() > 3 && trimmed.as_bytes()[0].is_ascii_digit()
                    && trimmed.as_bytes()[1].is_ascii_digit() && trimmed.as_bytes()[2] == b'.' {
                    Some(&trimmed[3..])
                } else {
                    None
                }
            });

        if let Some(text) = item {
            let cleaned = text.trim().to_string();
            if cleaned.len() > 5 {
                items.push(cleaned);
            }
        }
    }
    items
}

fn is_requirement_section(heading: &str) -> bool {
    heading.contains("requirement") || heading.contains("must") || heading.contains("shall")
        || heading.contains("feature") || heading.contains("functional")
        || heading.contains("scope") || heading.contains("user stor")
        || heading.contains("behavior") || heading.contains("behaviour")
}

fn categorize_requirement(text: &str) -> RequirementCategory {
    let lower = text.to_lowercase();
    if lower.contains("secur") || lower.contains("auth") || lower.contains("encrypt")
        || lower.contains("permission") || lower.contains("role") {
        RequirementCategory::Security
    } else if lower.contains("error") || lower.contains("fail") || lower.contains("exception")
        || lower.contains("fallback") || lower.contains("retry") {
        RequirementCategory::ErrorHandling
    } else if lower.contains("edge case") || lower.contains("boundary") || lower.contains("limit")
        || lower.contains("overflow") || lower.contains("empty") || lower.contains("null") {
        RequirementCategory::EdgeCase
    } else if lower.contains("valid") || lower.contains("format") || lower.contains("regex")
        || lower.contains("schema") || lower.contains("constraint") {
        RequirementCategory::DataValidation
    } else if lower.contains("performance") || lower.contains("latency") || lower.contains("throughput")
        || lower.contains("load") || lower.contains("scale") || lower.contains("cache") {
        RequirementCategory::Performance
    } else if lower.contains("accessib") || lower.contains("a11y") || lower.contains("screen reader")
        || lower.contains("keyboard") || lower.contains("aria") {
        RequirementCategory::Accessibility
    } else if lower.contains("response time") || lower.contains("sla") || lower.contains("uptime")
        || lower.contains("availability") {
        RequirementCategory::NonFunctional
    } else {
        RequirementCategory::Functional
    }
}

fn infer_priority(text: &str, heading: &str) -> String {
    let lower = format!("{} {}", text, heading).to_lowercase();
    if lower.contains("critical") || lower.contains("must") || lower.contains("blocker")
        || lower.contains("secur") {
        "Critical".into()
    } else if lower.contains("should") || lower.contains("high") || lower.contains("important") {
        "High".into()
    } else if lower.contains("could") || lower.contains("low") || lower.contains("nice to have") {
        "Low".into()
    } else {
        "Medium".into()
    }
}

fn extract_jira_keys(text: &str) -> Vec<String> {
    let mut keys = Vec::new();
    let words: Vec<&str> = text.split_whitespace().collect();
    for word in words {
        let clean = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '-');
        if clean.len() >= 4 && clean.contains('-') {
            let parts: Vec<&str> = clean.splitn(2, '-').collect();
            if parts.len() == 2 && parts[0].chars().all(|c| c.is_uppercase())
                && parts[1].chars().all(|c| c.is_ascii_digit())
                && !parts[1].is_empty()
            {
                keys.push(clean.to_string());
            }
        }
    }
    keys
}

fn extract_given(text: &str) -> String {
    let lower = text.to_lowercase();
    if let Some(idx) = lower.find("given ") {
        let rest = &text[idx + 6..];
        if let Some(end) = rest.find(|c: char| c == ',' || lower[idx + 6..].starts_with("when ")) {
            return rest[..end].trim().to_string();
        }
        return rest.trim().to_string();
    }
    "system is in expected state".into()
}

fn extract_when(text: &str) -> String {
    let lower = text.to_lowercase();
    if let Some(idx) = lower.find("when ") {
        let rest = &text[idx + 5..];
        if let Some(end) = rest.find(|c: char| c == ',' || lower[idx + 5..].starts_with("then ")) {
            return rest[..end].trim().to_string();
        }
        return rest.trim().to_string();
    }
    text.chars().take(120).collect::<String>().trim().to_string()
}

fn extract_then(text: &str) -> String {
    let lower = text.to_lowercase();
    if let Some(idx) = lower.find("then ") {
        return text[idx + 5..].trim().to_string();
    }
    "expected behavior occurs".into()
}

fn scenario_covers_requirement(scenario: &crate::jira::TestScenario, requirement: &str) -> bool {
    let req_words: Vec<String> = requirement.split_whitespace()
        .map(|w| w.to_lowercase())
        .filter(|w| w.len() >= 4)
        .collect();

    if req_words.is_empty() { return false; }

    let scenario_text = format!("{} {} {} {} {}", scenario.name, scenario.description,
        scenario.given, scenario.when, scenario.then).to_lowercase();

    let hits = req_words.iter().filter(|w| scenario_text.contains(w.as_str())).count();
    (hits as f64 / req_words.len() as f64) > 0.4
}

fn parse_data_model(heading: &str, body: &str) -> Option<DataModel> {
    let lines = extract_list_items(body);
    if lines.is_empty() { return None; }

    let name = heading.split_whitespace()
        .find(|w| w.chars().next().map_or(false, |c| c.is_uppercase()))
        .unwrap_or(heading)
        .to_string();

    let mut fields = Vec::new();
    let mut constraints = Vec::new();

    for line in &lines {
        if let Some((field_name, rest)) = line.split_once(':') {
            let field_name = field_name.trim().to_string();
            let rest = rest.trim();
            let required = rest.to_lowercase().contains("required")
                || rest.to_lowercase().contains("not null")
                || rest.to_lowercase().contains("mandatory");

            let field_constraints: Vec<String> = rest.split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| s.contains("max") || s.contains("min") || s.contains("unique")
                    || s.contains("regex") || s.contains("pattern") || s.contains("enum")
                    || s.contains("range") || s.contains("length") || s.contains("format"))
                .collect();

            let field_type = rest.split_whitespace().next().unwrap_or("string").to_string();

            fields.push(DataField { name: field_name, field_type, required, constraints: field_constraints });
        } else if line.to_lowercase().contains("constraint") || line.to_lowercase().contains("unique")
            || line.to_lowercase().contains("index") {
            constraints.push(line.clone());
        }
    }

    if fields.is_empty() { return None; }

    Some(DataModel { name, fields, constraints })
}

fn parse_api_contracts(body: &str) -> Vec<ApiContract> {
    let mut contracts = Vec::new();

    let methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];

    for line in body.lines() {
        let trimmed = line.trim();
        for method in &methods {
            if trimmed.starts_with(method) || trimmed.contains(&format!("{} /", method)) {
                let path_start = trimmed.find('/');
                if let Some(start) = path_start {
                    let path_end = trimmed[start..].find(|c: char| c.is_whitespace() || c == ')' || c == ']')
                        .unwrap_or(trimmed.len() - start);
                    let path = trimmed[start..start + path_end].to_string();

                    let auth_required = trimmed.to_lowercase().contains("auth")
                        || trimmed.to_lowercase().contains("token")
                        || trimmed.to_lowercase().contains("bearer");

                    contracts.push(ApiContract {
                        method: method.to_string(),
                        path,
                        request_schema: Vec::new(),
                        response_schema: Vec::new(),
                        error_codes: parse_error_codes(body),
                        auth_required,
                    });
                }
            }
        }
    }

    contracts
}

fn parse_error_codes(text: &str) -> Vec<(u16, String)> {
    let mut codes = Vec::new();
    let patterns = [
        (400, "Bad Request"), (401, "Unauthorized"), (403, "Forbidden"),
        (404, "Not Found"), (409, "Conflict"), (422, "Unprocessable Entity"),
        (429, "Too Many Requests"), (500, "Internal Server Error"),
    ];
    let lower = text.to_lowercase();
    for (code, desc) in patterns {
        if lower.contains(&code.to_string()) || lower.contains(&desc.to_lowercase()) {
            codes.push((code, desc.to_string()));
        }
    }
    codes
}

fn slugify(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect::<String>()
        .split('_')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("_")
        .chars()
        .take(60)
        .collect()
}

fn urlencod(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(char::from_digit((b >> 4) as u32, 16).unwrap_or('0'));
                out.push(char::from_digit((b & 0xf) as u32, 16).unwrap_or('0'));
            }
        }
    }
    out
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_html_basic() {
        assert_eq!(strip_html("<p>Hello <b>world</b></p>").trim(), "Hello world");
        assert_eq!(strip_html("no tags here"), "no tags here");
        assert_eq!(strip_html("&amp; &lt; &gt;"), "& < >");
    }

    #[test]
    fn extract_list_items_various() {
        let text = "- First item\n- Second item\n* Third item\n1. Fourth item\nnot a list";
        let items = extract_list_items(text);
        assert_eq!(items.len(), 4);
        assert_eq!(items[0], "First item");
    }

    #[test]
    fn classify_pages() {
        let page = ConfluencePage {
            id: "1".into(), title: "API Documentation v2".into(), space_key: "ENG".into(),
            url: "".into(), body_text: "".into(), labels: vec!["api".into()],
            ancestors: vec![], version: 1, updated: "".into(),
        };
        assert!(matches!(classify_page(&page), SpecType::ApiDocumentation));
    }

    #[test]
    fn categorize_requirements() {
        assert!(matches!(categorize_requirement("Must authenticate users"), RequirementCategory::Security));
        assert!(matches!(categorize_requirement("Handle timeout errors"), RequirementCategory::ErrorHandling));
        assert!(matches!(categorize_requirement("Validate email format"), RequirementCategory::DataValidation));
        assert!(matches!(categorize_requirement("Cache responses for performance"), RequirementCategory::Performance));
    }

    #[test]
    fn extract_jira_keys_from_text() {
        assert_eq!(extract_jira_keys("See PROJ-123 and FEAT-456"), vec!["PROJ-123", "FEAT-456"]);
        assert!(extract_jira_keys("no keys here").is_empty());
    }

    #[test]
    fn spec_extraction_basic() {
        let page = ConfluencePage {
            id: "42".into(),
            title: "User Registration Spec".into(),
            space_key: "ENG".into(),
            url: "".into(),
            body_text: "Requirements\n- Users must be able to register with email\n- Password must be at least 8 characters\n\nEdge Cases\n- Empty email should return error\n- Duplicate email should be rejected\n\nAcceptance Criteria\n- Registration form validates all fields\n- Confirmation email is sent".into(),
            labels: vec!["requirements".into()],
            ancestors: vec![],
            version: 1,
            updated: "".into(),
        };

        let spec = extract_spec(&page);
        assert!(!spec.requirements.is_empty());
        assert!(!spec.edge_cases.is_empty());
        assert!(!spec.acceptance_criteria.is_empty());
        assert!(!spec.test_scenarios.is_empty());
    }

    #[test]
    fn spec_to_requirements_conversion() {
        let spec = ExtractedSpec {
            page_id: "1".into(),
            page_title: "Test Spec".into(),
            spec_type: SpecType::FunctionalSpec,
            requirements: vec![SpecRequirement {
                id: "REQ-001".into(),
                text: "Users can login".into(),
                priority: "High".into(),
                category: RequirementCategory::Functional,
                linked_jira_keys: vec![],
            }],
            acceptance_criteria: vec!["Login form works".into()],
            edge_cases: vec!["Invalid password".into()],
            test_scenarios: vec![],
            data_models: vec![],
            api_contracts: vec![],
        };

        let req = spec_to_ticket_requirements(&spec);
        assert_eq!(req.ticket_key, "CONF-1");
        assert_eq!(req.functional_requirements.len(), 1);
        assert_eq!(req.acceptance_criteria.len(), 1);
    }

    #[test]
    fn data_model_parsing() {
        let body = "- name: string, required, max length 100\n- email: string, required, unique, format email\n- age: integer, min 0, max 150";
        let model = parse_data_model("User Entity", body);
        assert!(model.is_some());
        let model = model.unwrap();
        assert_eq!(model.fields.len(), 3);
        assert!(model.fields[0].required);
    }

    #[test]
    fn api_contract_parsing() {
        let body = "GET /api/users - list all users\nPOST /api/users - create user (auth required)\nReturns 400 Bad Request on invalid input\nReturns 401 Unauthorized without token";
        let contracts = parse_api_contracts(body);
        assert_eq!(contracts.len(), 2);
        assert!(contracts[1].auth_required);
    }

    #[test]
    fn edge_case_mining_from_text() {
        let page = ConfluencePage {
            id: "99".into(),
            title: "Some Feature Spec".into(),
            space_key: "DEV".into(),
            url: "".into(),
            body_text: "Overview\nThis feature handles user input.\nThe maximum length must not exceed 255 characters.\nEmpty values should be rejected.\nConcurrent access must be handled safely.".into(),
            labels: vec![],
            ancestors: vec![],
            version: 1,
            updated: "".into(),
        };

        let spec = extract_spec(&page);
        assert!(spec.edge_cases.len() >= 3, "should mine edge cases from constraint language");
    }
}
