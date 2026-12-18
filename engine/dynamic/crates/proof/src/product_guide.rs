//! Product Guide — the complete signup-to-use flow for all wrkr tiers.
//!
//! This module provides structured data for:
//! 1. **Onboarding wizard** — interactive setup for new users
//! 2. **Feature catalog** — what each tier unlocks
//! 3. **Configuration guide** — what to configure per tier
//! 4. **Upgrade paths** — what upgrading unlocks
//! 5. **Compliance checklist** — enterprise governance requirements
//!
//! Used by CLI (`wrkr init --interactive`), dashboard, and MCP.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

// ─── Tier definitions ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Tier {
    Free,
    Pro,
    Enterprise,
}

// ─── Feature catalog ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeatureInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub tier: Tier,
    pub category: FeatureCategory,
    pub cli_command: Option<String>,
    pub mcp_tool: Option<String>,
    pub config_section: Option<String>,
    pub setup_required: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FeatureCategory {
    Analysis,
    Testing,
    Security,
    CodeReview,
    Requirements,
    Execution,
    Reporting,
    Integration,
    Intelligence,
    Governance,
}

pub fn feature_catalog() -> Vec<FeatureInfo> {
    vec![
        // ── FREE TIER ──────────────────────────────────
        FeatureInfo {
            id: "index".into(), name: "Code Indexing".into(),
            description: "Build symbol graph, dependency map, call graph for your codebase".into(),
            tier: Tier::Free, category: FeatureCategory::Analysis,
            cli_command: Some("wrkr index".into()), mcp_tool: Some("wrkr_context".into()),
            config_section: Some("[index]".into()), setup_required: vec![],
        },
        FeatureInfo {
            id: "static_analysis".into(), name: "Static Analysis (L1-L4)".into(),
            description: "Complexity, dead code, error handling, type safety, duplication, security posture, perf anti-patterns".into(),
            tier: Tier::Free, category: FeatureCategory::Analysis,
            cli_command: Some("wrkr ci".into()), mcp_tool: Some("wrkr_issues".into()),
            config_section: Some("[analysis]".into()), setup_required: vec![],
        },
        FeatureInfo {
            id: "quality_gate".into(), name: "Quality Gate".into(),
            description: "Pass/fail grading (A-F) based on static analysis thresholds".into(),
            tier: Tier::Free, category: FeatureCategory::Reporting,
            cli_command: Some("wrkr gate".into()), mcp_tool: Some("wrkr_quality_gate".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "a11y".into(), name: "Accessibility Checks".into(),
            description: "WCAG 2.1 AA/AAA checks on HTML/JSX/TSX files".into(),
            tier: Tier::Free, category: FeatureCategory::Analysis,
            cli_command: Some("wrkr a11y".into()), mcp_tool: Some("wrkr_a11y_check".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "sca".into(), name: "Vulnerability Scanning (SCA)".into(),
            description: "Scan dependencies against OSV vulnerability database".into(),
            tier: Tier::Free, category: FeatureCategory::Security,
            cli_command: Some("wrkr scan".into()), mcp_tool: Some("wrkr_scan_vulns".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "secrets".into(), name: "Secret Detection".into(),
            description: "AST-based and filesystem secret scanning".into(),
            tier: Tier::Free, category: FeatureCategory::Security,
            cli_command: Some("wrkr secrets".into()), mcp_tool: Some("wrkr_scan_secrets".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "sbom".into(), name: "SBOM Generation".into(),
            description: "CycloneDX 1.5 Software Bill of Materials".into(),
            tier: Tier::Free, category: FeatureCategory::Reporting,
            cli_command: Some("wrkr sbom".into()), mcp_tool: Some("wrkr_sbom".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "license_scan".into(), name: "License Compliance".into(),
            description: "Scan dependency licenses and classify by commercial risk".into(),
            tier: Tier::Free, category: FeatureCategory::Security,
            cli_command: Some("wrkr licenses".into()), mcp_tool: Some("wrkr_scan_licenses".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "lsp".into(), name: "IDE Integration (LSP)".into(),
            description: "Real-time analysis in VS Code, Cursor, Neovim via Language Server Protocol".into(),
            tier: Tier::Free, category: FeatureCategory::Integration,
            cli_command: Some("wrkr lsp".into()), mcp_tool: None,
            config_section: None, setup_required: vec!["Install VS Code extension".into()],
        },

        // ── PRO TIER ───────────────────────────────────
        FeatureInfo {
            id: "proof_engine".into(), name: "Proof Engine (Fuzzing)".into(),
            description: "Symbolic fuzzing, invariant mining, crash detection for all functions".into(),
            tier: Tier::Pro, category: FeatureCategory::Testing,
            cli_command: Some("wrkr fuzz".into()), mcp_tool: Some("wrkr_fuzz".into()),
            config_section: Some("[quality]".into()), setup_required: vec![],
        },
        FeatureInfo {
            id: "test_gen".into(), name: "AI Test Generation".into(),
            description: "LLM-powered test generation with contracts, coverage gaps, mutation analysis".into(),
            tier: Tier::Pro, category: FeatureCategory::Testing,
            cli_command: Some("wrkr generate".into()), mcp_tool: Some("wrkr_generate_tests".into()),
            config_section: Some("[llm]".into()), setup_required: vec!["Configure LLM provider".into()],
        },
        FeatureInfo {
            id: "mutation_testing".into(), name: "Mutation-Guided Testing".into(),
            description: "Inject real mutations, find survivors, generate targeted killer tests".into(),
            tier: Tier::Pro, category: FeatureCategory::Testing,
            cli_command: None, mcp_tool: None,
            config_section: Some("[llm]".into()), setup_required: vec!["Configure LLM provider".into()],
        },
        FeatureInfo {
            id: "code_review".into(), name: "AI Code Review".into(),
            description: "Static intelligence + LLM deep review: logic, naming, security, perf".into(),
            tier: Tier::Pro, category: FeatureCategory::CodeReview,
            cli_command: None, mcp_tool: None,
            config_section: Some("[llm]".into()), setup_required: vec!["Configure LLM provider".into()],
        },
        FeatureInfo {
            id: "test_impact".into(), name: "Test Impact Analysis".into(),
            description: "Know which tests to run for every code change".into(),
            tier: Tier::Pro, category: FeatureCategory::Testing,
            cli_command: Some("wrkr impact".into()), mcp_tool: Some("wrkr_test_impact".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "contracts".into(), name: "Contract Verification".into(),
            description: "Infer preconditions/postconditions/effects, verify callers, detect breaking changes".into(),
            tier: Tier::Pro, category: FeatureCategory::Analysis,
            cli_command: Some("wrkr contracts".into()), mcp_tool: Some("wrkr_contracts".into()),
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "confidence_score".into(), name: "Commit Confidence Score".into(),
            description: "Single 0-100% metric: how safe is this commit across 9 dimensions".into(),
            tier: Tier::Pro, category: FeatureCategory::Reporting,
            cli_command: None, mcp_tool: None,
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "jira".into(), name: "Jira Integration".into(),
            description: "Fetch tickets, extract requirements, trace to code/tests, auto-file bugs".into(),
            tier: Tier::Pro, category: FeatureCategory::Requirements,
            cli_command: None, mcp_tool: Some("wrkr_jira_ticket".into()),
            config_section: Some("[jira]".into()), setup_required: vec!["Set Jira base_url, email, api_token".into()],
        },
        FeatureInfo {
            id: "confluence".into(), name: "Confluence Integration".into(),
            description: "Extract specs, requirements, test scenarios from Confluence pages".into(),
            tier: Tier::Pro, category: FeatureCategory::Requirements,
            cli_command: None, mcp_tool: Some("wrkr_confluence_spec".into()),
            config_section: Some("[confluence]".into()), setup_required: vec!["Set Confluence base_url, email, api_token".into()],
        },
        FeatureInfo {
            id: "pentest".into(), name: "Autonomous Penetration Testing".into(),
            description: "10 attack agents: SQLi, XSS, AuthBypass, IDOR, SSRF, PathTraversal...".into(),
            tier: Tier::Pro, category: FeatureCategory::Security,
            cli_command: Some("wrkr pentest".into()), mcp_tool: Some("wrkr_pentest".into()),
            config_section: Some("[security]".into()), setup_required: vec!["Set base_url for target".into()],
        },
        FeatureInfo {
            id: "e2e".into(), name: "E2E Test Orchestration".into(),
            description: "Playwright/Cypress/Puppeteer with dev server management".into(),
            tier: Tier::Pro, category: FeatureCategory::Execution,
            cli_command: Some("wrkr e2e".into()), mcp_tool: None,
            config_section: Some("[testing]".into()), setup_required: vec!["Install test framework".into()],
        },
        FeatureInfo {
            id: "pr_review".into(), name: "PR Review Comments".into(),
            description: "Post analysis findings as inline PR comments on GitHub/GitLab".into(),
            tier: Tier::Pro, category: FeatureCategory::Integration,
            cli_command: Some("wrkr review".into()), mcp_tool: Some("wrkr_pr_review".into()),
            config_section: None, setup_required: vec!["Set GITHUB_TOKEN".into()],
        },
        FeatureInfo {
            id: "autonomous".into(), name: "Autonomous QA Engine".into(),
            description: "Full QA pipeline: analyze → generate → execute → iterate → report".into(),
            tier: Tier::Pro, category: FeatureCategory::Intelligence,
            cli_command: Some("wrkr autonomous".into()), mcp_tool: None,
            config_section: Some("[autonomous]".into()), setup_required: vec!["Configure LLM provider".into()],
        },
        FeatureInfo {
            id: "cloud_browser".into(), name: "Cloud Browser Testing".into(),
            description: "BrowserStack/Sauce Labs/LambdaTest cross-device testing".into(),
            tier: Tier::Pro, category: FeatureCategory::Execution,
            cli_command: None, mcp_tool: None,
            config_section: None, setup_required: vec!["Set BROWSERSTACK_USERNAME/ACCESS_KEY".into()],
        },

        // ── ENTERPRISE TIER ────────────────────────────
        FeatureInfo {
            id: "org_scan".into(), name: "Org-Wide Scanning".into(),
            description: "Scan all repos in GitHub/GitLab/Bitbucket org, build cross-repo graph".into(),
            tier: Tier::Enterprise, category: FeatureCategory::Governance,
            cli_command: Some("wrkr org".into()), mcp_tool: None,
            config_section: None, setup_required: vec!["Set GITHUB_TOKEN with org access".into()],
        },
        FeatureInfo {
            id: "rbac".into(), name: "Role-Based Access Control".into(),
            description: "Admin/Lead/Dev/Viewer/CI roles with per-permission audit trail".into(),
            tier: Tier::Enterprise, category: FeatureCategory::Governance,
            cli_command: None, mcp_tool: None,
            config_section: None, setup_required: vec!["Configure .wrkr/team.json".into()],
        },
        FeatureInfo {
            id: "cloud_sync".into(), name: "Cloud Sync & Dashboard".into(),
            description: "Push results to wrkr cloud, org-wide dashboard, historical trends".into(),
            tier: Tier::Enterprise, category: FeatureCategory::Reporting,
            cli_command: Some("wrkr sync".into()), mcp_tool: None,
            config_section: None, setup_required: vec!["wrkr login".into()],
        },
        FeatureInfo {
            id: "tiered_storage".into(), name: "Tiered Graph Storage".into(),
            description: "Hot/warm/cold storage for org-scale symbol graphs".into(),
            tier: Tier::Enterprise, category: FeatureCategory::Intelligence,
            cli_command: None, mcp_tool: None,
            config_section: None, setup_required: vec![],
        },
        FeatureInfo {
            id: "sso".into(), name: "SSO Integration".into(),
            description: "SAML/OIDC single sign-on for enterprise identity providers".into(),
            tier: Tier::Enterprise, category: FeatureCategory::Governance,
            cli_command: None, mcp_tool: None,
            config_section: Some("[oauth]".into()), setup_required: vec!["Configure IdP".into()],
        },
        FeatureInfo {
            id: "event_bus".into(), name: "Event Bus & Audit".into(),
            description: "Every action emits typed events for learning, trends, notifications, compliance".into(),
            tier: Tier::Enterprise, category: FeatureCategory::Governance,
            cli_command: None, mcp_tool: None,
            config_section: None, setup_required: vec![],
        },
    ]
}

// ─── Onboarding wizard steps ────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnboardingStep {
    pub id: String,
    pub title: String,
    pub description: String,
    pub tier: Tier,
    pub command: Option<String>,
    pub status: StepStatus,
    pub required: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StepStatus {
    Pending,
    Complete,
    Skipped,
}

/// Generate onboarding steps based on tier.
pub fn onboarding_steps(tier: Tier, project_root: &Path) -> Vec<OnboardingStep> {
    let mut steps = Vec::new();

    // All tiers
    steps.push(OnboardingStep {
        id: "init".into(), title: "Initialize project".into(),
        description: "Create .wrkr.toml configuration file".into(),
        tier: Tier::Free, command: Some("wrkr init".into()),
        status: if project_root.join(".wrkr.toml").exists() { StepStatus::Complete } else { StepStatus::Pending },
        required: true,
    });

    steps.push(OnboardingStep {
        id: "setup".into(), title: "Install models".into(),
        description: "Download tree-sitter grammars and embedding models (~90MB)".into(),
        tier: Tier::Free, command: Some("wrkr setup".into()),
        status: if home_dir().join(".wrkr").join("models").exists() { StepStatus::Complete } else { StepStatus::Pending },
        required: true,
    });

    steps.push(OnboardingStep {
        id: "index".into(), title: "Index codebase".into(),
        description: "Build symbol graph, dependency map, and call graph".into(),
        tier: Tier::Free, command: Some("wrkr index".into()),
        status: if project_root.join(".wrkr").join("graph.bin").exists() { StepStatus::Complete } else { StepStatus::Pending },
        required: true,
    });

    steps.push(OnboardingStep {
        id: "first_scan".into(), title: "Run first analysis".into(),
        description: "Static analysis, quality gate, vulnerability scan".into(),
        tier: Tier::Free, command: Some("wrkr ci".into()),
        status: StepStatus::Pending,
        required: true,
    });

    if tier >= Tier::Pro {
        steps.push(OnboardingStep {
            id: "activate".into(), title: "Activate Pro license".into(),
            description: "Enter your license key to unlock Pro features".into(),
            tier: Tier::Pro, command: Some("wrkr activate <key>".into()),
            status: StepStatus::Pending,
            required: true,
        });

        steps.push(OnboardingStep {
            id: "llm_config".into(), title: "Configure LLM provider".into(),
            description: "Set up OpenAI/Anthropic/local LLM for AI-powered features".into(),
            tier: Tier::Pro, command: None,
            status: StepStatus::Pending,
            required: true,
        });

        steps.push(OnboardingStep {
            id: "start_proxy".into(), title: "Start wrkr proxy".into(),
            description: "Start the intelligent proxy that powers MCP and dashboard".into(),
            tier: Tier::Pro, command: Some("wrkr start".into()),
            status: StepStatus::Pending,
            required: true,
        });

        steps.push(OnboardingStep {
            id: "jira".into(), title: "Connect Jira (optional)".into(),
            description: "Link Jira for requirement traceability and auto bug filing".into(),
            tier: Tier::Pro, command: None,
            status: StepStatus::Pending,
            required: false,
        });

        steps.push(OnboardingStep {
            id: "github".into(), title: "Connect GitHub (optional)".into(),
            description: "Set GITHUB_TOKEN for PR reviews and commit status".into(),
            tier: Tier::Pro, command: None,
            status: StepStatus::Pending,
            required: false,
        });
    }

    if tier >= Tier::Enterprise {
        steps.push(OnboardingStep {
            id: "login".into(), title: "Login to wrkr cloud".into(),
            description: "Authenticate with your enterprise SSO".into(),
            tier: Tier::Enterprise, command: Some("wrkr login".into()),
            status: StepStatus::Pending,
            required: true,
        });

        steps.push(OnboardingStep {
            id: "team".into(), title: "Configure team & RBAC".into(),
            description: "Set up team members, roles (Admin/Lead/Dev/Viewer/CI), permissions".into(),
            tier: Tier::Enterprise, command: None,
            status: StepStatus::Pending,
            required: true,
        });

        steps.push(OnboardingStep {
            id: "org_scan".into(), title: "Scan organization repos".into(),
            description: "Scan all repos to build cross-repo dependency graph".into(),
            tier: Tier::Enterprise, command: Some("wrkr org --provider github --org <name>".into()),
            status: StepStatus::Pending,
            required: false,
        });

        steps.push(OnboardingStep {
            id: "notifications".into(), title: "Configure notifications".into(),
            description: "Set up Slack/webhook notifications for findings and verdicts".into(),
            tier: Tier::Enterprise, command: None,
            status: StepStatus::Pending,
            required: false,
        });
    }

    steps
}

// ─── Config templates by tier ───────────────────────────────────────────────

pub fn config_template(tier: Tier) -> String {
    let mut sections = Vec::new();

    sections.push(r#"# wrkr project configuration
# https://docs.thewrkr.com/config

[proxy]
port = 4100
upstream = "https://api.openai.com/v1"
# api_key = "sk-..."            # or set WRKR_API_KEY env var
max_context_bytes = 16384
timeout_secs = 30

[index]
budget_mb = 512

[ignore]
dirs = ["node_modules", ".git", "dist", "build", "__pycache__", ".venv"]

[analysis]
min_severity = "medium"
# disabled_rules = []
enable_learning = true"#.to_string());

    if tier >= Tier::Pro {
        sections.push(r#"
[quality]
confidence_threshold = 0.8
auto_approve_threshold = 0.95
max_fuzz_symbols = 50
fuzz_budget_ms = 5000

[llm]
# provider = "openai"           # openai | anthropic | local
# model = "gpt-4"
# api_key = "sk-..."            # or set WRKR_LLM_KEY env var

[testing]
# framework = ""                # auto-detect: vitest, jest, pytest, cargo, go
# test_dir = ""                 # auto-detect from language conventions
# base_url = "http://localhost:3000"
verify_in_project = true
install_deps = true
include_a11y = true

[autonomous]
auto_trigger = false
use_llm = true
max_retry = 3
run_e2e = false

# [jira]
# base_url = "https://yourcompany.atlassian.net"
# email = "you@company.com"
# api_token = ""                # or set WRKR_JIRA_TOKEN env var

# [confluence]
# base_url = "https://yourcompany.atlassian.net/wiki"
# email = "you@company.com"
# api_token = ""                # same as Jira token"#.to_string());
    }

    if tier >= Tier::Enterprise {
        sections.push(r#"
# [notifications]
# [[notifications]]
# provider = "slack"
# webhook_url = "https://hooks.slack.com/services/..."
# events = ["qa_complete", "security_finding", "gate_fail"]

# [github_issues]
# owner = "your-org"
# repo = "your-repo"
# token = ""                    # or set GITHUB_TOKEN env var

[oauth]
# provider = "google"           # google | github | saml
# client_id = ""
# client_secret = ""
# redirect_uri = "http://localhost:4100/wrkr/auth/callback""#.to_string());
    }

    sections.join("\n")
}

// ─── Tier comparison ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TierComparison {
    pub tiers: Vec<TierDetails>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TierDetails {
    pub tier: Tier,
    pub name: String,
    pub tagline: String,
    pub price: String,
    pub feature_count: usize,
    pub highlights: Vec<String>,
    pub limitations: Vec<String>,
}

pub fn tier_comparison() -> TierComparison {
    let catalog = feature_catalog();
    let free_count = catalog.iter().filter(|f| f.tier == Tier::Free).count();
    let pro_count = catalog.iter().filter(|f| f.tier == Tier::Pro || f.tier == Tier::Free).count();
    let ent_count = catalog.len();

    TierComparison {
        tiers: vec![
            TierDetails {
                tier: Tier::Free, name: "Free".into(),
                tagline: "Essential analysis for every developer".into(),
                price: "$0 forever".into(),
                feature_count: free_count,
                highlights: vec![
                    "Code indexing + symbol graph".into(),
                    "Static analysis (8 analyzers)".into(),
                    "Quality gate (A-F grading)".into(),
                    "Vulnerability scanning (OSV)".into(),
                    "Secret detection".into(),
                    "SBOM + license compliance".into(),
                    "Accessibility checks".into(),
                    "VS Code / Cursor integration".into(),
                    "5 CI scans/month".into(),
                ],
                limitations: vec![
                    "5 CI scans/month".into(),
                    "No LLM-powered features".into(),
                    "No test generation".into(),
                    "No PR review comments".into(),
                ],
            },
            TierDetails {
                tier: Tier::Pro, name: "Pro".into(),
                tagline: "Replace your QA team with AI".into(),
                price: "$29/month per developer".into(),
                feature_count: pro_count,
                highlights: vec![
                    "Everything in Free".into(),
                    "AI test generation (LLM-powered)".into(),
                    "Mutation-guided testing".into(),
                    "AI code review".into(),
                    "Autonomous QA engine".into(),
                    "Commit confidence score (0-100%)".into(),
                    "Proof engine (symbolic fuzzing)".into(),
                    "Contract verification".into(),
                    "Penetration testing (10 agents)".into(),
                    "E2E test orchestration".into(),
                    "Cloud browser testing".into(),
                    "Jira + Confluence + GitHub integration".into(),
                    "PR review comments".into(),
                    "Unlimited CI scans".into(),
                    "Adaptive learning system".into(),
                ],
                limitations: vec![
                    "Single project".into(),
                    "No org-wide scanning".into(),
                    "No RBAC / SSO".into(),
                ],
            },
            TierDetails {
                tier: Tier::Enterprise, name: "Enterprise".into(),
                tagline: "Complete governance for the whole org".into(),
                price: "Custom pricing".into(),
                feature_count: ent_count,
                highlights: vec![
                    "Everything in Pro".into(),
                    "Org-wide multi-repo scanning".into(),
                    "Cross-repo dependency graph".into(),
                    "RBAC with audit trail".into(),
                    "SSO (SAML/OIDC)".into(),
                    "Cloud dashboard + historical trends".into(),
                    "Tiered graph storage (org-scale)".into(),
                    "Event bus + compliance audit".into(),
                    "Custom analysis rules".into(),
                    "Slack/webhook notifications".into(),
                    "Dedicated support".into(),
                ],
                limitations: vec![],
            },
        ],
    }
}

// ─── Product status check ───────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductStatus {
    pub tier: Tier,
    pub onboarding_complete: bool,
    pub steps_total: usize,
    pub steps_done: usize,
    pub features_available: usize,
    pub features_configured: usize,
    pub integrations_connected: Vec<String>,
    pub next_steps: Vec<String>,
}

pub fn check_product_status(tier: Tier, project_root: &Path) -> ProductStatus {
    let steps = onboarding_steps(tier, project_root);
    let required_steps: Vec<_> = steps.iter().filter(|s| s.required).collect();
    let done = required_steps.iter().filter(|s| s.status == StepStatus::Complete).count();
    let total = required_steps.len();

    let catalog = feature_catalog();
    let available = catalog.iter().filter(|f| f.tier <= tier).count();

    let mut configured = 0;
    let mut integrations = Vec::new();
    let mut next = Vec::new();

    if project_root.join(".wrkr.toml").exists() { configured += 1; }
    if project_root.join(".wrkr").exists() { configured += 1; }

    // Check integrations
    if std::env::var("GITHUB_TOKEN").is_ok() {
        integrations.push("GitHub".into());
    }
    if std::env::var("WRKR_JIRA_TOKEN").is_ok() || project_root.join(".wrkr.toml").exists() {
        // Check if jira section is configured
        if let Ok(content) = std::fs::read_to_string(project_root.join(".wrkr.toml")) {
            if content.contains("[jira]") && content.contains("base_url") {
                integrations.push("Jira".into());
            }
            if content.contains("[confluence]") {
                integrations.push("Confluence".into());
            }
        }
    }
    if std::env::var("BROWSERSTACK_USERNAME").is_ok() {
        integrations.push("BrowserStack".into());
    }
    if std::env::var("SAUCE_USERNAME").is_ok() {
        integrations.push("Sauce Labs".into());
    }

    // Determine next steps
    for step in &steps {
        if step.status == StepStatus::Pending && step.required {
            if let Some(cmd) = &step.command {
                next.push(format!("{}: {}", step.title, cmd));
            } else {
                next.push(format!("{}: {}", step.title, step.description));
            }
            if next.len() >= 3 { break; }
        }
    }

    ProductStatus {
        tier,
        onboarding_complete: done >= total,
        steps_total: total,
        steps_done: done,
        features_available: available,
        features_configured: configured,
        integrations_connected: integrations,
        next_steps: next,
    }
}

// ─── Display helpers ────────────────────────────────────────────────────────

impl ProductStatus {
    pub fn display(&self) -> String {
        let mut lines = Vec::new();

        let tier_name = match self.tier {
            Tier::Free => "FREE",
            Tier::Pro => "PRO",
            Tier::Enterprise => "ENTERPRISE",
        };

        lines.push(format!("=== wrkr {} ===", tier_name));
        lines.push(format!("Setup: {}/{} steps complete", self.steps_done, self.steps_total));
        lines.push(format!("Features: {} available", self.features_available));

        if !self.integrations_connected.is_empty() {
            lines.push(format!("Connected: {}", self.integrations_connected.join(", ")));
        }

        if !self.next_steps.is_empty() {
            lines.push(String::new());
            lines.push("Next steps:".into());
            for step in &self.next_steps {
                lines.push(format!("  -> {}", step));
            }
        }

        if self.onboarding_complete {
            lines.push(String::new());
            lines.push("Ready to use. Run `wrkr --help` for all commands.".into());
        }

        lines.join("\n")
    }
}

impl PartialOrd for Tier {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Tier {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        let rank = |t: &Tier| match t {
            Tier::Free => 0,
            Tier::Pro => 1,
            Tier::Enterprise => 2,
        };
        rank(self).cmp(&rank(other))
    }
}

fn home_dir() -> std::path::PathBuf {
    dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("/tmp"))
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feature_catalog_has_all_tiers() {
        let catalog = feature_catalog();
        assert!(catalog.iter().any(|f| f.tier == Tier::Free));
        assert!(catalog.iter().any(|f| f.tier == Tier::Pro));
        assert!(catalog.iter().any(|f| f.tier == Tier::Enterprise));
        assert!(catalog.len() >= 25, "Should have at least 25 features, got {}", catalog.len());
    }

    #[test]
    fn free_tier_has_essentials() {
        let catalog = feature_catalog();
        let free: Vec<_> = catalog.iter().filter(|f| f.tier == Tier::Free).collect();
        assert!(free.iter().any(|f| f.id == "index"));
        assert!(free.iter().any(|f| f.id == "static_analysis"));
        assert!(free.iter().any(|f| f.id == "sca"));
        assert!(free.iter().any(|f| f.id == "secrets"));
        assert!(free.iter().any(|f| f.id == "quality_gate"));
    }

    #[test]
    fn pro_tier_has_intelligence() {
        let catalog = feature_catalog();
        let pro: Vec<_> = catalog.iter().filter(|f| f.tier == Tier::Pro).collect();
        assert!(pro.iter().any(|f| f.id == "test_gen"));
        assert!(pro.iter().any(|f| f.id == "autonomous"));
        assert!(pro.iter().any(|f| f.id == "pentest"));
        assert!(pro.iter().any(|f| f.id == "confidence_score"));
    }

    #[test]
    fn enterprise_has_governance() {
        let catalog = feature_catalog();
        let ent: Vec<_> = catalog.iter().filter(|f| f.tier == Tier::Enterprise).collect();
        assert!(ent.iter().any(|f| f.id == "rbac"));
        assert!(ent.iter().any(|f| f.id == "org_scan"));
        assert!(ent.iter().any(|f| f.id == "sso"));
    }

    #[test]
    fn onboarding_free_tier() {
        let tmp = std::env::temp_dir().join("wrkr-onboard-free");
        let _ = std::fs::create_dir_all(&tmp);
        let steps = onboarding_steps(Tier::Free, &tmp);
        assert!(steps.len() >= 4);
        assert!(steps.iter().all(|s| s.tier == Tier::Free));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn onboarding_pro_tier_includes_llm() {
        let tmp = std::env::temp_dir().join("wrkr-onboard-pro");
        let _ = std::fs::create_dir_all(&tmp);
        let steps = onboarding_steps(Tier::Pro, &tmp);
        assert!(steps.iter().any(|s| s.id == "llm_config"));
        assert!(steps.iter().any(|s| s.id == "activate"));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn onboarding_enterprise_includes_rbac() {
        let tmp = std::env::temp_dir().join("wrkr-onboard-ent");
        let _ = std::fs::create_dir_all(&tmp);
        let steps = onboarding_steps(Tier::Enterprise, &tmp);
        assert!(steps.iter().any(|s| s.id == "team"));
        assert!(steps.iter().any(|s| s.id == "login"));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn config_template_tiers() {
        let free = config_template(Tier::Free);
        assert!(free.contains("[proxy]"));
        assert!(free.contains("[analysis]"));
        assert!(!free.contains("[llm]"));
        assert!(!free.contains("[jira]"));

        let pro = config_template(Tier::Pro);
        assert!(pro.contains("[llm]"));
        assert!(pro.contains("[jira]"));
        assert!(pro.contains("[autonomous]"));
        assert!(!pro.contains("[oauth]"));

        let ent = config_template(Tier::Enterprise);
        assert!(ent.contains("[oauth]"));
        assert!(ent.contains("[notifications]"));
    }

    #[test]
    fn tier_comparison_complete() {
        let comp = tier_comparison();
        assert_eq!(comp.tiers.len(), 3);
        assert!(comp.tiers[0].feature_count < comp.tiers[1].feature_count);
        assert!(comp.tiers[1].feature_count < comp.tiers[2].feature_count);
    }

    #[test]
    fn product_status_display() {
        let tmp = std::env::temp_dir().join("wrkr-status-test");
        let _ = std::fs::create_dir_all(&tmp);
        let status = check_product_status(Tier::Free, &tmp);
        let display = status.display();
        assert!(display.contains("FREE"));
        assert!(display.contains("Next steps"));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn tier_ordering() {
        assert!(Tier::Free < Tier::Pro);
        assert!(Tier::Pro < Tier::Enterprise);
        assert!(Tier::Free < Tier::Enterprise);
    }
}
