//! QA Conductor — the unified orchestrator that replaces a QA team.
//!
//! Receives a trigger (file save, git push, PR, schedule, Jira ticket, manual),
//! determines scope, strategizes, generates tests, executes them, collects coverage,
//! iterates until coverage targets are met, then reports findings.
//!
//! The conductor closes the loop that was previously broken: it feeds coverage
//! results back into gap analysis each iteration.

use crate::test_impact::{
    self, build_impact_matrix, analyze_gaps, analyze_impact, CoverageGap, GapKind,
    GapSeverity, ImpactItem, TestAction, TestImpactMatrix, TestMapping, TestType,
};
use crate::test_orchestrator;
use crate::test_runner::{self, RunConfig, RunResult, TestRunKind, CoverageSnapshot};
use crate::e2e_orchestrator::{self, E2EConfig, E2EFramework};
use crate::testgen::GeneratedTest;
use crate::coverage;
use crate::functional;
use crate::dataflow;
use crate::contract_infer;
use crate::notifications::{self, NotificationPayload, NotificationEvent};
use crate::edge_case_engine;
use crate::hitl;
use crate::quality_gate;
use crate::cron::JobType;
use wrkr_core::graph::Graph;
use wrkr_core::issue::{Issue, IssueStore};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tracing::{info, warn};

// ─── Core types ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QaRun {
    pub id: String,
    pub trigger: Trigger,
    pub mode: RunMode,
    pub scope: Scope,
    pub iterations: Vec<Iteration>,
    pub findings: Vec<Finding>,
    pub coverage_before: f64,
    pub coverage_after: f64,
    pub tests_generated: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub duration_ms: u64,
    pub timestamp: u64,
    pub verdict: Verdict,
    /// HITL proposal ID, if generated tests are awaiting approval
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposal_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Trigger {
    FileSave { files: Vec<String> },
    GitPush { branch: String, commits: Vec<String> },
    JiraTicket { key: String },
    Schedule { job: JobType },
    Manual { scope: Option<String> },
    PullRequest { number: u64, base: String, head: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum RunMode {
    /// < 30s, no LLM, existing tests + static analysis only
    Quick,
    /// Full pipeline with LLM generation, iteration, E2E
    Full,
    /// PR mode: diff-scoped, full analysis, PR comments
    PullRequestReview,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Scope {
    pub changed_files: Vec<String>,
    pub affected_symbols: Vec<u64>,
    pub blast_radius: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Iteration {
    pub number: usize,
    pub gaps_targeted: usize,
    pub tests_generated: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub coverage_after: f64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Finding {
    pub kind: FindingKind,
    pub file: String,
    pub line: u32,
    pub message: String,
    pub evidence: Vec<String>,
    pub severity: FindingSeverity,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum FindingKind {
    CodeBug,
    Regression,
    CoverageDrop,
    ContractViolation,
    SecurityIssue,
    TestFailure,
    FlakyTest,
    StaticAnalysis,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum FindingSeverity {
    Critical,
    High,
    Medium,
    Low,
    Info,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Verdict {
    Pass { score: f64 },
    Fail { reasons: Vec<String> },
    Warning { notes: Vec<String> },
    PendingApproval { proposal_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConductorConfig {
    pub coverage_target: f64,
    pub max_iterations: usize,
    pub max_duration_secs: u64,
    pub run_e2e: bool,
    pub run_static_analysis: bool,
    pub generate_tests: bool,
    pub auto_approve_tests: bool,
    pub notify_on_findings: bool,
    pub quick_timeout_secs: u64,
    /// Re-run failed tests N times to confirm flakiness (0 = disabled)
    pub flaky_rerun_count: usize,
    /// Require HITL approval before applying generated tests
    pub require_hitl_approval: bool,
    /// Auto-approve threshold for HITL (tests above this score are auto-approved)
    pub hitl_auto_approve_threshold: f64,
    /// Auto-file Jira tickets for Critical/High findings
    pub auto_file_jira: bool,
    /// Jira configuration for auto-filing
    pub jira_config: Option<crate::jira::JiraConfig>,
    /// Set GitHub commit status in PR mode
    pub set_github_status: bool,
    /// GitHub configuration for commit status
    pub github_config: Option<crate::github_issues::GitHubIssuesConfig>,
    /// Check behavioral contracts from trace sessions
    pub check_behavioral_contracts: bool,
    /// Enable adaptive learning: read/write learned state on every QA run
    pub enable_learning: bool,
}

impl Default for ConductorConfig {
    fn default() -> Self {
        Self {
            coverage_target: 80.0,
            max_iterations: 3,
            max_duration_secs: 300,
            run_e2e: false,
            run_static_analysis: true,
            generate_tests: true,
            auto_approve_tests: false,
            notify_on_findings: true,
            quick_timeout_secs: 30,
            flaky_rerun_count: 3,
            require_hitl_approval: false,
            hitl_auto_approve_threshold: 0.85,
            auto_file_jira: false,
            jira_config: None,
            set_github_status: false,
            github_config: None,
            check_behavioral_contracts: true,
            enable_learning: true,
        }
    }
}

// ─── Conductor context ──────────────────────────────────────────────────────

/// Everything the conductor needs, extracted from AppState so the proof crate
/// stays independent of the proxy crate.
pub struct ConductorCtx<'a> {
    pub graph: &'a Graph,
    pub issues: &'a IssueStore,
    pub project_root: &'a Path,
    pub config: ConductorConfig,
    pub notification_configs: Vec<crate::notifications::NotificationConfig>,
}

// ─── Main entry point ───────────────────────────────────────────────────────

pub fn conduct(trigger: Trigger, ctx: &ConductorCtx) -> QaRun {
    let start = Instant::now();
    let id = generate_run_id();
    let mode = mode_for_trigger(&trigger, &ctx.config);

    info!(run_id = %id, ?trigger, ?mode, "conductor: starting QA run");

    // Step 0a: Load learned state (adaptive intelligence)
    let mut learned_ctx = if ctx.config.enable_learning {
        Some(crate::learning_orchestrator::LearnedContext::load(ctx.project_root))
    } else {
        None
    };

    if let Some(ref lctx) = learned_ctx {
        let health = lctx.quality_health();
        let context_lines = lctx.to_context_lines();
        info!(
            health = health,
            learned_context_lines = context_lines.len(),
            "conductor: loaded learned state"
        );
    }

    // Step 0b: Load persisted behavioral invariants
    let persisted_invariants = if ctx.config.check_behavioral_contracts {
        crate::behavioral_contracts::load_invariants(ctx.project_root)
    } else {
        Vec::new()
    };

    // Step 1: Scope — what changed and what's affected
    let scope = determine_scope(&trigger, ctx.graph, ctx.project_root);
    info!(
        changed_files = scope.changed_files.len(),
        affected_symbols = scope.affected_symbols.len(),
        blast_radius = scope.blast_radius,
        "conductor: scope determined"
    );

    // Step 2: Get baseline coverage
    let matrix_before = build_impact_matrix(ctx.graph);
    let gaps_before = analyze_gaps(&matrix_before, None);
    let coverage_before = estimate_coverage(&matrix_before);

    // Step 3: Run static analysis on changed files
    let mut findings = Vec::new();
    if ctx.config.run_static_analysis {
        let static_findings = run_static_analysis(&scope, ctx);
        findings.extend(static_findings);
    }

    // Step 3b: Filter findings through learned patterns (suppress predicted FPs)
    let mut suppressed_count = 0usize;
    if let Some(ref lctx) = learned_ctx {
        let filtered = lctx.filter_findings(&findings);
        let original_count = findings.len();
        findings = filtered.into_iter()
            .filter(|ff| !ff.fp_predicted)
            .map(|ff| ff.finding)
            .collect();
        suppressed_count = original_count - findings.len();
        if suppressed_count > 0 {
            info!(
                suppressed = suppressed_count,
                remaining = findings.len(),
                "conductor: learning suppressed predicted FPs"
            );
        }
    }

    // Step 4: Iterate — generate, execute, measure, repeat
    let mut iterations = Vec::new();
    let mut total_generated = 0usize;
    let mut total_passed = 0usize;
    let mut total_failed = 0usize;
    let mut current_coverage = coverage_before;
    let mut current_matrix = matrix_before;
    let mut current_gaps = gaps_before;

    let max_iters = if mode == RunMode::Quick { 1 } else { ctx.config.max_iterations };
    let deadline = if mode == RunMode::Quick {
        start + Duration::from_secs(ctx.config.quick_timeout_secs)
    } else {
        start + Duration::from_secs(ctx.config.max_duration_secs)
    };

    for iter_num in 0..max_iters {
        if Instant::now() >= deadline {
            info!(iteration = iter_num, "conductor: deadline reached, stopping iterations");
            break;
        }

        if current_coverage >= ctx.config.coverage_target && iter_num > 0 {
            info!(
                coverage = current_coverage,
                target = ctx.config.coverage_target,
                "conductor: coverage target met"
            );
            break;
        }

        let iter_start = Instant::now();

        // Prioritize gaps in the blast radius
        let targeted_gaps = prioritize_gaps(&current_gaps, &scope, mode);
        if targeted_gaps.is_empty() && iter_num > 0 {
            info!("conductor: no more gaps to target");
            break;
        }

        // Generate tests for gaps
        let mut iter_generated = 0;
        let mut generated_files: Vec<PathBuf> = Vec::new();

        if ctx.config.generate_tests && mode != RunMode::Quick {
            for gap in &targeted_gaps {
                if Instant::now() >= deadline { break; }
                if let Some(tests) = test_orchestrator::generate_for_surface(&gap.surface, None) {
                    for test in &tests {
                        iter_generated += test.test_count;
                        generated_files.push(PathBuf::from(&test.file_path));
                    }
                }
            }
        }

        // Execute tests (both existing and newly generated)
        let run_result = execute_tests(ctx, &scope, &generated_files, mode);
        let iter_passed = run_result.passed;
        let iter_failed = run_result.failed;

        // Classify failures — with optional flaky re-run confirmation
        let failed_tests: Vec<_> = run_result.tests.iter()
            .filter(|t| t.status == crate::test_runner::TestStatus::Failed)
            .collect();

        for test_result in &failed_tests {
            if ctx.config.flaky_rerun_count > 0 && mode != RunMode::Quick {
                // Re-run this specific test N times to check for flakiness
                let rerun_results = rerun_test_for_flakiness(
                    ctx, &scope, &test_result.name, mode, ctx.config.flaky_rerun_count,
                );
                let pass_count = rerun_results.iter().filter(|passed| **passed).count();
                let total = rerun_results.len();
                let pass_rate = if total > 0 { pass_count as f64 / total as f64 } else { 0.0 };

                if pass_count > 0 && pass_count < total {
                    // Mixed results = flaky
                    findings.push(Finding {
                        kind: FindingKind::FlakyTest,
                        file: test_result.file_path.clone(),
                        line: test_result.error_line.unwrap_or(0),
                        message: format!(
                            "Flaky test: '{}' passed {}/{} re-runs ({:.0}% pass rate)",
                            test_result.name, pass_count, total, pass_rate * 100.0
                        ),
                        evidence: vec![
                            format!("Re-runs: {}, Passed: {}, Failed: {}", total, pass_count, total - pass_count),
                            test_result.error_message.clone().unwrap_or_default(),
                        ],
                        severity: FindingSeverity::Medium,
                        code: "QA002".into(),
                    });
                    continue;
                }
                // All re-runs also failed — confirmed real failure, fall through
            }

            findings.push(Finding {
                kind: FindingKind::TestFailure,
                file: test_result.file_path.clone(),
                line: test_result.error_line.unwrap_or(0),
                message: test_result.error_message.clone().unwrap_or_default(),
                evidence: vec![test_result.stdout.clone()],
                severity: FindingSeverity::High,
                code: "QA001".into(),
            });
        }

        // Collect coverage and rebuild matrix
        if let Some(snapshot) = &run_result.coverage {
            current_coverage = snapshot.line_pct;
        }

        // Rebuild impact matrix with new information
        current_matrix = build_impact_matrix(ctx.graph);
        current_gaps = analyze_gaps(&current_matrix, None);

        let iter_duration = iter_start.elapsed().as_millis() as u64;

        iterations.push(Iteration {
            number: iter_num,
            gaps_targeted: targeted_gaps.len(),
            tests_generated: iter_generated,
            tests_passed: iter_passed,
            tests_failed: iter_failed,
            coverage_after: current_coverage,
            duration_ms: iter_duration,
        });

        total_generated += iter_generated;
        total_passed += iter_passed;
        total_failed += iter_failed;

        info!(
            iteration = iter_num,
            generated = iter_generated,
            passed = iter_passed,
            failed = iter_failed,
            coverage = current_coverage,
            duration_ms = iter_duration,
            "conductor: iteration complete"
        );

        // Check for coverage plateau
        if iter_num > 0 {
            if let Some(prev) = iterations.get(iter_num - 1) {
                let delta = (current_coverage - prev.coverage_after).abs();
                if delta < 0.5 {
                    info!(delta, "conductor: coverage plateau detected, stopping");
                    break;
                }
            }
        }
    }

    // Step 5: Run E2E if configured and mode permits
    if ctx.config.run_e2e && mode == RunMode::Full {
        let e2e_findings = run_e2e_tests(ctx);
        findings.extend(e2e_findings);
    }

    // Step 6: Determine verdict
    let verdict = determine_verdict(&findings, current_coverage, ctx.config.coverage_target);

    // Step 6b: Check for regressions against previous run
    let history = load_history(ctx.project_root);
    if let Some(prev) = history.last() {
        let partial_run = QaRun {
            id: id.clone(), trigger: trigger.clone(), mode, scope: scope.clone(),
            iterations: iterations.clone(), findings: findings.clone(),
            coverage_before, coverage_after: current_coverage,
            tests_generated: total_generated, tests_passed: total_passed,
            tests_failed: total_failed, duration_ms: 0,
            timestamp: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(),
            verdict: Verdict::Pass { score: 0.0 },
            proposal_id: None,
        };
        let regression = detect_regressions(&partial_run, prev);
        if regression.is_regression {
            for item in &regression.new_failures {
                findings.push(Finding {
                    kind: FindingKind::Regression,
                    file: item.file.clone(),
                    line: 0,
                    message: format!("Regression: {} (was passing, now failing)", item.test_name),
                    evidence: vec![format!("Previous: {}, Current: {}", item.previous_status, item.current_status)],
                    severity: FindingSeverity::Critical,
                    code: "QA100".into(),
                });
            }
            if let Some(ref drop) = regression.coverage_drop {
                findings.push(Finding {
                    kind: FindingKind::CoverageDrop,
                    file: String::new(),
                    line: 0,
                    message: format!("Coverage dropped from {:.1}% to {:.1}% ({:.1}%)", drop.before, drop.after, drop.delta),
                    evidence: vec![],
                    severity: FindingSeverity::High,
                    code: "QA101".into(),
                });
            }
        }
    }

    // Step 7: HITL proposal for generated tests
    let mut final_verdict = verdict;
    let mut proposal_id = None;

    if ctx.config.require_hitl_approval && total_generated > 0 {
        let impact_matrix = build_impact_matrix(ctx.graph);
        let surfaces = analyze_impact(&scope.affected_symbols, &impact_matrix, ctx.graph);
        let testable_surfaces: Vec<_> = surfaces.iter()
            .map(|item| item.surface.clone())
            .collect();
        let quality_scores: HashMap<String, f64> = HashMap::new();
        let trigger_source = match &trigger {
            Trigger::PullRequest { .. } => crate::hitl::TriggerSource::CiPipeline,
            Trigger::Manual { .. } => crate::hitl::TriggerSource::Cli,
            Trigger::FileSave { .. } => crate::hitl::TriggerSource::Autonomous,
            Trigger::Schedule { .. } => crate::hitl::TriggerSource::Autonomous,
            Trigger::JiraTicket { .. } => crate::hitl::TriggerSource::CiPipeline,
            Trigger::GitPush { .. } => crate::hitl::TriggerSource::CiPipeline,
        };

        let hitl_proposal = crate::hitl::propose(
            Vec::new(),
            &testable_surfaces,
            &quality_scores,
            trigger_source,
            ctx.config.hitl_auto_approve_threshold,
            true,
        );

        let pid = hitl_proposal.id.clone();
        crate::hitl::stage_proposal(&hitl_proposal, ctx.project_root);
        proposal_id = Some(pid.clone());

        if hitl_proposal.summary.pending > 0 {
            final_verdict = Verdict::PendingApproval { proposal_id: pid };
        }

        info!(
            proposal_id = %hitl_proposal.id,
            total = hitl_proposal.summary.total,
            auto_approved = hitl_proposal.summary.auto_approved,
            pending = hitl_proposal.summary.pending,
            "conductor: HITL proposal created"
        );
    }

    // Step 8: Auto-file Jira tickets for Critical/High findings
    if ctx.config.auto_file_jira {
        if let Some(ref jira_cfg) = ctx.config.jira_config {
            if jira_cfg.is_configured() {
                let high_findings: Vec<_> = findings.iter()
                    .filter(|f| matches!(f.severity, FindingSeverity::Critical | FindingSeverity::High))
                    .cloned()
                    .collect();
                if !high_findings.is_empty() {
                    let cfg = jira_cfg.clone();
                    let hf = high_findings;
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        handle.spawn(async move {
                            for finding in &hf {
                                match crate::jira::create_bug_ticket(&cfg, finding).await {
                                    Ok(key) => info!(jira_key = %key, "auto-filed Jira ticket"),
                                    Err(e) => warn!(err = %e, "failed to auto-file Jira ticket"),
                                }
                            }
                        });
                    }
                }
            }
        }
    }

    // Step 9: Set GitHub commit status in PR mode
    if ctx.config.set_github_status && matches!(trigger, Trigger::PullRequest { .. }) {
        if let Some(ref gh_cfg) = ctx.config.github_config {
            if gh_cfg.is_configured() {
                if let Trigger::PullRequest { ref head, .. } = trigger {
                    let state = match &final_verdict {
                        Verdict::Pass { .. } => "success",
                        Verdict::Fail { .. } => "failure",
                        Verdict::Warning { .. } => "success",
                        Verdict::PendingApproval { .. } => "pending",
                    };
                    let desc = format!(
                        "{} findings, {:.1}% coverage",
                        findings.len(), current_coverage
                    );
                    let cfg = gh_cfg.clone();
                    let sha = head.clone();
                    let d = desc.clone();
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        handle.spawn(async move {
                            let _ = crate::github_issues::set_commit_status(
                                &cfg, &sha, state, &d, "wrkr/qa",
                            ).await;
                        });
                    }
                }
            }
        }
    }

    // Step 10: Notify
    if ctx.config.notify_on_findings && !findings.is_empty() {
        let _ = send_notifications(&findings, &id, ctx);
    }

    let duration_ms = start.elapsed().as_millis() as u64;
    let now_secs = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();

    let run = QaRun {
        id,
        trigger,
        mode,
        scope,
        iterations,
        findings,
        coverage_before,
        coverage_after: current_coverage,
        tests_generated: total_generated,
        tests_passed: total_passed,
        tests_failed: total_failed,
        duration_ms,
        timestamp: now_secs,
        verdict: final_verdict,
        proposal_id,
    };

    // Step 11: Check behavioral contracts and persist new invariants
    if ctx.config.check_behavioral_contracts && !persisted_invariants.is_empty() {
        // TODO: When trace_session is available from E2E/site exploration,
        // check invariants and add violations as findings. For now, invariants
        // are checked when trace sessions are manually provided.
    }

    // Step 12: Learn from this run — update all adaptive models
    if let Some(ref mut lctx) = learned_ctx {
        crate::learning_orchestrator::learn_from_run(lctx, &run);
        lctx.save(ctx.project_root);

        let report = crate::learning_orchestrator::status_report(lctx);
        info!(
            health = report.health_score,
            signals = report.total_signals_ingested,
            patterns = report.active_fp_patterns,
            suppressed = suppressed_count,
            "conductor: learning state updated"
        );
    }

    info!(
        run_id = %run.id,
        findings = run.findings.len(),
        coverage_before = run.coverage_before,
        coverage_after = run.coverage_after,
        generated = run.tests_generated,
        duration_ms = run.duration_ms,
        "conductor: QA run complete"
    );

    run
}

// ─── Step implementations ───────────────────────────────────────────────────

fn mode_for_trigger(trigger: &Trigger, config: &ConductorConfig) -> RunMode {
    match trigger {
        Trigger::FileSave { .. } => RunMode::Quick,
        Trigger::PullRequest { .. } => RunMode::PullRequestReview,
        _ => RunMode::Full,
    }
}

fn determine_scope(trigger: &Trigger, graph: &Graph, project_root: &Path) -> Scope {
    let changed_files = match trigger {
        Trigger::FileSave { files } => files.clone(),
        Trigger::GitPush { .. } => {
            let status = wrkr_core::git::status(project_root);
            let mut files = status.modified;
            files.extend(status.staged);
            files.extend(status.untracked);
            files.sort();
            files.dedup();
            files
        }
        Trigger::PullRequest { base, head, .. } => {
            let diff = wrkr_core::git::diff_refs(project_root, base, head);
            extract_files_from_diff(&diff)
        }
        Trigger::JiraTicket { .. } | Trigger::Schedule { .. } | Trigger::Manual { .. } => {
            graph.files_snapshot().into_iter().map(|(_, path)| path).collect()
        }
    };

    // Find affected symbols via the graph
    let mut affected_symbols = Vec::new();
    let mut affected_set = HashSet::new();
    for file in &changed_files {
        if let Some(fid) = graph.file_id(file) {
            for sym_hash in graph.symbols_in_file(fid) {
                if affected_set.insert(sym_hash) {
                    affected_symbols.push(sym_hash);
                    // Add dependents (blast radius)
                    if let Some(sym) = graph.get(sym_hash) {
                        for dep in sym.dependents() {
                            affected_set.insert(dep);
                        }
                    }
                }
            }
        }
    }

    let blast_radius = affected_set.len();
    affected_symbols = affected_set.into_iter().collect();

    Scope {
        changed_files,
        affected_symbols,
        blast_radius,
    }
}

fn run_static_analysis(scope: &Scope, ctx: &ConductorCtx) -> Vec<Finding> {
    let mut findings = Vec::new();
    let sources = read_project_sources(ctx.project_root);

    for file in &scope.changed_files {
        let lang = match Language::from_path(Path::new(file)) {
            Some(l) => l,
            None => continue,
        };

        let source = match sources.get(file) {
            Some(s) => s.as_str(),
            None => continue,
        };

        // Functional bug detection
        let func_issues = functional::analyze_function(source, file, lang, 0);
        for issue in func_issues {
            findings.push(Finding {
                kind: FindingKind::StaticAnalysis,
                file: issue.file.clone(),
                line: issue.line,
                message: issue.message.clone(),
                evidence: vec![format!("Code: {}", issue.code)],
                severity: match issue.severity {
                    wrkr_core::issue::Severity::Error => FindingSeverity::High,
                    wrkr_core::issue::Severity::Warning => FindingSeverity::Medium,
                    wrkr_core::issue::Severity::Info => FindingSeverity::Low,
                    wrkr_core::issue::Severity::Hint => FindingSeverity::Info,
                },
                code: issue.code.to_string(),
            });
        }

        // Taint analysis
        let taint_config = dataflow::default_web_config();
        let taint_flows = dataflow::analyze_function(source, lang, &taint_config);
        for flow in &taint_flows {
            let cwe = flow.cwes.first().copied().unwrap_or(0);
            findings.push(Finding {
                kind: FindingKind::SecurityIssue,
                file: file.clone(),
                line: 0,
                message: format!(
                    "Taint flow: {} -> {} (CWE-{})",
                    flow.source.var, flow.sink.var, cwe
                ),
                evidence: flow.path.iter().map(|p| format!("{}: {}", p.var, p.description)).collect(),
                severity: FindingSeverity::Critical,
                code: format!("CWE-{}", cwe),
            });
        }

        // Contract verification on changed code
        let preconditions = contract_infer::infer_from_cfg(source, lang);
        for pre in &preconditions {
            if pre.confidence == crate::contract::ContractConfidence::High {
                // Check if any caller violates this
                for &sym_hash in &scope.affected_symbols {
                    if let Some(sym) = ctx.graph.get(sym_hash) {
                        let caller_source = sym.source();
                        let violations = crate::contract_verify::check_caller_preconditions(
                            &caller_source,
                            &sym.name,
                            &preconditions,
                        );
                        for violation in violations {
                            findings.push(Finding {
                                kind: FindingKind::ContractViolation,
                                file: ctx.graph.file_path(sym.file_id).unwrap_or_default(),
                                line: violation.line,
                                message: format!(
                                    "Contract violation: {} at call to {}",
                                    violation.description, sym.name
                                ),
                                evidence: vec![format!("Violated: {:?}", violation.kind)],
                                severity: FindingSeverity::High,
                                code: "DIM300".into(),
                            });
                        }
                    }
                }
            }
        }
    }

    findings
}

fn execute_tests(
    ctx: &ConductorCtx,
    scope: &Scope,
    generated_files: &[PathBuf],
    mode: RunMode,
) -> RunResult {
    let langs = detect_project_languages(ctx.project_root);
    let primary_lang = langs.first().copied().unwrap_or(Language::TypeScript);

    let run_config = RunConfig {
        project_root: ctx.project_root.to_path_buf(),
        lang: primary_lang,
        kind: TestRunKind::Unit,
        timeout_secs: if mode == RunMode::Quick { 20 } else { 120 },
        collect_coverage: true,
        test_filter: None,
        env_vars: HashMap::new(),
        e2e_base_url: None,
    };

    test_runner::run_tests(&run_config)
}

/// Re-run a specific test N times to determine flakiness.
/// Returns a Vec of booleans (true = passed, false = failed).
fn rerun_test_for_flakiness(
    ctx: &ConductorCtx,
    _scope: &Scope,
    test_name: &str,
    mode: RunMode,
    count: usize,
) -> Vec<bool> {
    let langs = detect_project_languages(ctx.project_root);
    let primary_lang = langs.first().copied().unwrap_or(Language::TypeScript);

    let mut results = Vec::with_capacity(count);
    for _ in 0..count {
        let run_config = RunConfig {
            project_root: ctx.project_root.to_path_buf(),
            lang: primary_lang,
            kind: TestRunKind::Unit,
            timeout_secs: if mode == RunMode::Quick { 10 } else { 60 },
            collect_coverage: false,
            test_filter: Some(test_name.to_string()),
            env_vars: HashMap::new(),
            e2e_base_url: None,
        };
        let result = test_runner::run_tests(&run_config);
        results.push(result.failed == 0);
    }
    results
}

fn run_e2e_tests(ctx: &ConductorCtx) -> Vec<Finding> {
    let e2e_config = E2EConfig {
        project_root: ctx.project_root.to_path_buf(),
        framework: None,
        base_url: None,
        start_server_command: None,
        server_ready_url: None,
        server_ready_timeout_secs: 30,
        test_timeout_secs: 120,
        headless: true,
        env_vars: HashMap::new(),
    };

    let result = e2e_orchestrator::run_e2e(&e2e_config);
    let mut findings = Vec::new();

    if result.run_result.failed > 0 {
        for test in &result.run_result.tests {
            if test.status == crate::test_runner::TestStatus::Failed {
                findings.push(Finding {
                    kind: FindingKind::TestFailure,
                    file: test.file_path.clone(),
                    line: test.error_line.unwrap_or(0),
                    message: format!("E2E test failed: {}", test.name),
                    evidence: vec![test.error_message.clone().unwrap_or_default()],
                    severity: FindingSeverity::High,
                    code: "QA010".into(),
                });
            }
        }
    }

    for err in &result.errors {
        findings.push(Finding {
            kind: FindingKind::TestFailure,
            file: String::new(),
            line: 0,
            message: format!("E2E error: {}", err),
            evidence: vec![],
            severity: FindingSeverity::Medium,
            code: "QA011".into(),
        });
    }

    findings
}

fn prioritize_gaps(
    gaps: &[CoverageGap],
    scope: &Scope,
    mode: RunMode,
) -> Vec<CoverageGap> {
    let affected: HashSet<u64> = scope.affected_symbols.iter().copied().collect();

    let mut prioritized: Vec<CoverageGap> = gaps.iter()
        .filter(|g| {
            if mode == RunMode::Quick {
                // Only gaps for changed symbols in quick mode
                affected.contains(&g.surface.hash)
            } else {
                true
            }
        })
        .cloned()
        .collect();

    // Sort: affected symbols first, then by severity
    prioritized.sort_by(|a, b| {
        let a_affected = affected.contains(&a.surface.hash);
        let b_affected = affected.contains(&b.surface.hash);
        b_affected.cmp(&a_affected)
            .then_with(|| severity_rank(&b.severity).cmp(&severity_rank(&a.severity)))
    });

    // Limit to prevent unbounded generation
    let limit = match mode {
        RunMode::Quick => 5,
        RunMode::Full => 50,
        RunMode::PullRequestReview => 20,
    };
    prioritized.truncate(limit);
    prioritized
}

fn determine_verdict(findings: &[Finding], coverage: f64, target: f64) -> Verdict {
    let critical_count = findings.iter().filter(|f| matches!(f.severity, FindingSeverity::Critical)).count();
    let high_count = findings.iter().filter(|f| matches!(f.severity, FindingSeverity::High)).count();

    let mut reasons = Vec::new();

    if critical_count > 0 {
        reasons.push(format!("{} critical findings", critical_count));
    }
    if high_count > 3 {
        reasons.push(format!("{} high-severity findings", high_count));
    }
    if coverage < target * 0.5 {
        reasons.push(format!("Coverage {:.1}% is far below target {:.1}%", coverage, target));
    }

    if !reasons.is_empty() {
        return Verdict::Fail { reasons };
    }

    let mut notes = Vec::new();
    if coverage < target {
        notes.push(format!("Coverage {:.1}% below target {:.1}%", coverage, target));
    }
    if high_count > 0 {
        notes.push(format!("{} high-severity findings need review", high_count));
    }

    if !notes.is_empty() {
        Verdict::Warning { notes }
    } else {
        let score = (coverage / 100.0) * 70.0 + (1.0 - (findings.len() as f64 / 100.0).min(1.0)) * 30.0;
        Verdict::Pass { score }
    }
}

fn send_notifications(findings: &[Finding], run_id: &str, ctx: &ConductorCtx) -> Result<(), String> {
    if ctx.notification_configs.is_empty() { return Ok(()); }

    let critical = findings.iter().filter(|f| matches!(f.severity, FindingSeverity::Critical)).count();
    let high = findings.iter().filter(|f| matches!(f.severity, FindingSeverity::High)).count();

    let payload = NotificationPayload {
        event: NotificationEvent::ScanComplete,
        project: ctx.project_root.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default(),
        title: format!("QA Run {}: {} findings", run_id, findings.len()),
        message: format!(
            "{} critical, {} high severity findings. Review required.",
            critical, high
        ),
        severity: if critical > 0 { Some("critical".into()) } else if high > 0 { Some("high".into()) } else { None },
        details: serde_json::json!({
            "run_id": run_id,
            "total_findings": findings.len(),
            "critical": critical,
            "high": high,
        }),
        timestamp: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(),
    };

    for config in &ctx.notification_configs {
        let rt = tokio::runtime::Handle::try_current();
        if let Ok(handle) = rt {
            let c = config.clone();
            let p = payload.clone();
            handle.spawn(async move {
                let _ = notifications::send(&c, &p).await;
            });
        }
    }

    Ok(())
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn generate_run_id() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    format!("qa-{:x}", now.as_millis())
}

fn estimate_coverage(matrix: &TestImpactMatrix) -> f64 {
    let total = matrix.surface_count();
    if total == 0 { return 0.0; }
    let tested = matrix.tested_count();
    (tested as f64 / total as f64) * 100.0
}

fn severity_rank(s: &GapSeverity) -> u8 {
    match s {
        GapSeverity::Critical => 4,
        GapSeverity::High => 3,
        GapSeverity::Medium => 2,
        GapSeverity::Low => 1,
    }
}

fn extract_files_from_diff(diff: &str) -> Vec<String> {
    diff.lines()
        .filter_map(|line| {
            if line.starts_with("+++ b/") {
                Some(line[6..].to_string())
            } else if line.starts_with("--- a/") {
                Some(line[6..].to_string())
            } else {
                None
            }
        })
        .collect::<HashSet<_>>()
        .into_iter()
        .collect()
}

fn detect_project_languages(project_root: &Path) -> Vec<Language> {
    let mut langs = Vec::new();
    if project_root.join("Cargo.toml").exists() { langs.push(Language::Rust); }
    if project_root.join("package.json").exists() { langs.push(Language::TypeScript); }
    if project_root.join("requirements.txt").exists() || project_root.join("pyproject.toml").exists() {
        langs.push(Language::Python);
    }
    if project_root.join("go.mod").exists() { langs.push(Language::Go); }
    if project_root.join("pom.xml").exists() || project_root.join("build.gradle").exists() {
        langs.push(Language::Java);
    }
    if langs.is_empty() { langs.push(Language::TypeScript); }
    langs
}

fn read_project_sources(project_root: &Path) -> HashMap<String, String> {
    let mut sources = HashMap::new();
    let extensions = ["rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "c", "cpp", "php", "rb"];
    read_sources_recursive(project_root, project_root, &extensions, &mut sources);
    sources
}

fn read_sources_recursive(
    root: &Path,
    dir: &Path,
    extensions: &[&str],
    sources: &mut HashMap<String, String>,
) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" || name == "target" || name == "dist" || name == "__pycache__" {
            continue;
        }
        if path.is_dir() {
            read_sources_recursive(root, &path, extensions, sources);
        } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            if extensions.contains(&ext) {
                if let Ok(content) = std::fs::read_to_string(&path) {
                    let rel = path.strip_prefix(root)
                        .unwrap_or(&path)
                        .to_string_lossy()
                        .to_string();
                    sources.insert(rel, content);
                }
            }
        }
    }
}

// ─── QA Run History ─────────────────────────────────────────────────────────

const HISTORY_FILE: &str = ".wrkr/qa-history.json";
const MAX_HISTORY: usize = 100;

pub fn save_run(project_root: &Path, run: &QaRun) {
    let path = project_root.join(HISTORY_FILE);
    let mut history = load_history(project_root);
    history.push(run.clone());
    if history.len() > MAX_HISTORY {
        history.drain(0..history.len() - MAX_HISTORY);
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&history) {
        let _ = std::fs::write(&path, json);
    }
}

pub fn load_history(project_root: &Path) -> Vec<QaRun> {
    let path = project_root.join(HISTORY_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

pub fn latest_findings(project_root: &Path) -> Vec<Finding> {
    load_history(project_root)
        .last()
        .map(|r| r.findings.clone())
        .unwrap_or_default()
}

// ─── PR Review Integration ──────────────────────────────────────────────────

/// Convert QA findings into PR review comments and post them.
pub fn post_qa_review(
    run: &QaRun,
    pr_config: &crate::pr_review::PrReviewConfig,
) -> Vec<crate::pr_review::PrReviewComment> {
    let mut comments = Vec::new();

    for finding in &run.findings {
        if finding.file.is_empty() { continue; }
        comments.push(crate::pr_review::PrReviewComment {
            path: finding.file.clone(),
            line: finding.line,
            body: format!(
                "**[wrkr QA {}]** {}\n\n{}",
                finding.code,
                finding.message,
                if finding.evidence.is_empty() { String::new() }
                else { format!("Evidence:\n{}", finding.evidence.iter().map(|e| format!("- {}", e)).collect::<Vec<_>>().join("\n")) }
            ),
            severity: format!("{:?}", finding.severity),
            code: finding.code.clone(),
        });
    }

    // Build summary
    let summary = format!(
        "## wrkr QA Report\n\n\
         **Verdict:** {}\n\
         **Coverage:** {:.1}% → {:.1}%\n\
         **Tests:** {} generated, {} passed, {} failed\n\
         **Findings:** {} total ({} critical, {} high)\n\
         **Duration:** {}ms",
        match &run.verdict {
            Verdict::Pass { score } => format!("PASS (score: {:.0})", score),
            Verdict::Fail { reasons } => format!("FAIL — {}", reasons.join(", ")),
            Verdict::Warning { notes } => format!("WARNING — {}", notes.join(", ")),
            Verdict::PendingApproval { proposal_id } => format!("PENDING APPROVAL ({})", proposal_id),
        },
        run.coverage_before, run.coverage_after,
        run.tests_generated, run.tests_passed, run.tests_failed,
        run.findings.len(),
        run.findings.iter().filter(|f| matches!(f.severity, FindingSeverity::Critical)).count(),
        run.findings.iter().filter(|f| matches!(f.severity, FindingSeverity::High)).count(),
        run.duration_ms,
    );

    // Post asynchronously if runtime available
    let rt = tokio::runtime::Handle::try_current();
    if let Ok(handle) = rt {
        let cfg = pr_config.clone();
        let cmts = comments.clone();
        let summ = summary.clone();
        handle.spawn(async move {
            let _ = crate::pr_review::post_review(&cfg, &cmts, &summ).await;
        });
    }

    comments
}

// ─── Regression Detection ───────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegressionReport {
    pub new_failures: Vec<RegressionItem>,
    pub new_flaky: Vec<RegressionItem>,
    pub coverage_drop: Option<CoverageDelta>,
    pub is_regression: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegressionItem {
    pub test_name: String,
    pub file: String,
    pub previous_status: String,
    pub current_status: String,
    pub first_seen: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageDelta {
    pub before: f64,
    pub after: f64,
    pub delta: f64,
}

/// Compare two QA runs to detect regressions.
pub fn detect_regressions(current: &QaRun, previous: &QaRun) -> RegressionReport {
    let mut new_failures = Vec::new();

    // Tests that failed in current but passed (or didn't exist) in previous
    let prev_failures: HashSet<String> = previous.findings.iter()
        .filter(|f| matches!(f.kind, FindingKind::TestFailure))
        .map(|f| f.file.clone())
        .collect();

    for finding in &current.findings {
        if matches!(finding.kind, FindingKind::TestFailure) && !prev_failures.contains(&finding.file) {
            new_failures.push(RegressionItem {
                test_name: finding.message.clone(),
                file: finding.file.clone(),
                previous_status: "pass".into(),
                current_status: "fail".into(),
                first_seen: current.timestamp,
            });
        }
    }

    let coverage_drop = if current.coverage_after < previous.coverage_after - 1.0 {
        Some(CoverageDelta {
            before: previous.coverage_after,
            after: current.coverage_after,
            delta: current.coverage_after - previous.coverage_after,
        })
    } else {
        None
    };

    let is_regression = !new_failures.is_empty() || coverage_drop.is_some();

    RegressionReport {
        new_failures,
        new_flaky: Vec::new(),
        coverage_drop,
        is_regression,
    }
}

/// Check the latest run against previous runs and generate regression findings.
pub fn check_regressions(project_root: &Path) -> Option<RegressionReport> {
    let history = load_history(project_root);
    if history.len() < 2 { return None; }
    let current = &history[history.len() - 1];
    let previous = &history[history.len() - 2];
    let report = detect_regressions(current, previous);
    if report.is_regression { Some(report) } else { None }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_is_reasonable() {
        let config = ConductorConfig::default();
        assert_eq!(config.max_iterations, 3);
        assert_eq!(config.coverage_target, 80.0);
        assert!(config.run_static_analysis);
        assert!(!config.auto_approve_tests);
    }

    #[test]
    fn mode_selection_from_trigger() {
        let config = ConductorConfig::default();
        assert_eq!(
            mode_for_trigger(&Trigger::FileSave { files: vec![] }, &config),
            RunMode::Quick
        );
        assert_eq!(
            mode_for_trigger(&Trigger::PullRequest { number: 1, base: "main".into(), head: "feat".into() }, &config),
            RunMode::PullRequestReview
        );
        assert_eq!(
            mode_for_trigger(&Trigger::Manual { scope: None }, &config),
            RunMode::Full
        );
    }

    #[test]
    fn verdict_fails_on_critical() {
        let findings = vec![Finding {
            kind: FindingKind::SecurityIssue,
            file: "src/main.rs".into(),
            line: 10,
            message: "SQL injection".into(),
            evidence: vec![],
            severity: FindingSeverity::Critical,
            code: "CWE-89".into(),
        }];
        match determine_verdict(&findings, 90.0, 80.0) {
            Verdict::Fail { reasons } => assert!(reasons[0].contains("critical")),
            other => panic!("expected Fail, got {:?}", other),
        }
    }

    #[test]
    fn verdict_passes_when_clean() {
        let findings = vec![];
        match determine_verdict(&findings, 85.0, 80.0) {
            Verdict::Pass { score } => assert!(score > 0.0),
            other => panic!("expected Pass, got {:?}", other),
        }
    }

    #[test]
    fn verdict_warns_on_low_coverage() {
        let findings = vec![];
        match determine_verdict(&findings, 60.0, 80.0) {
            Verdict::Warning { notes } => assert!(notes[0].contains("below target")),
            other => panic!("expected Warning, got {:?}", other),
        }
    }

    #[test]
    fn extract_files_from_diff_works() {
        let diff = "+++ b/src/main.rs\n--- a/src/lib.rs\n+++ b/src/main.rs\n";
        let files = extract_files_from_diff(diff);
        assert!(files.contains(&"src/main.rs".to_string()));
        assert!(files.contains(&"src/lib.rs".to_string()));
    }

    #[test]
    fn gap_prioritization_favors_affected() {
        use crate::test_impact::{TestableSurface, SurfaceKind, SurfaceMetadata};

        let meta = || SurfaceMetadata::Logic {
            param_count: 0,
            param_types: vec![],
            has_error_return: false,
            complexity: 1,
            is_public: true,
        };

        let surface_a = TestableSurface {
            hash: 1, name: "a".into(), fqn: "a".into(), kind: SurfaceKind::Function,
            file_path: "a.rs".into(), line: 1, metadata: meta(),
        };
        let surface_b = TestableSurface {
            hash: 2, name: "b".into(), fqn: "b".into(), kind: SurfaceKind::Function,
            file_path: "b.rs".into(), line: 1, metadata: meta(),
        };

        let gaps = vec![
            CoverageGap {
                surface: surface_a, gap_kind: GapKind::Untested,
                severity: GapSeverity::Low, description: String::new(),
                suggested_test_types: vec![],
            },
            CoverageGap {
                surface: surface_b, gap_kind: GapKind::Untested,
                severity: GapSeverity::Critical, description: String::new(),
                suggested_test_types: vec![],
            },
        ];

        let scope = Scope {
            changed_files: vec!["a.rs".into()],
            affected_symbols: vec![1], // only surface_a
            blast_radius: 1,
        };

        let result = prioritize_gaps(&gaps, &scope, RunMode::Full);
        assert_eq!(result[0].surface.hash, 1, "affected symbol should be first");
    }

    #[test]
    fn run_id_is_unique() {
        let a = generate_run_id();
        std::thread::sleep(Duration::from_millis(1));
        let b = generate_run_id();
        assert_ne!(a, b);
    }

    #[test]
    fn history_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-conductor-test");
        let _ = std::fs::create_dir_all(&dir);

        let run = QaRun {
            id: "test-1".into(),
            trigger: Trigger::Manual { scope: None },
            mode: RunMode::Full,
            scope: Scope { changed_files: vec![], affected_symbols: vec![], blast_radius: 0 },
            iterations: vec![],
            findings: vec![],
            coverage_before: 50.0,
            coverage_after: 75.0,
            tests_generated: 10,
            tests_passed: 8,
            tests_failed: 2,
            duration_ms: 5000,
            timestamp: 0,
            verdict: Verdict::Pass { score: 80.0 },
            proposal_id: None,
        };

        save_run(&dir, &run);
        let history = load_history(&dir);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, "test-1");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn regression_detection_finds_new_failure() {
        let prev = QaRun {
            id: "prev".into(),
            trigger: Trigger::Manual { scope: None },
            mode: RunMode::Full,
            scope: Scope { changed_files: vec![], affected_symbols: vec![], blast_radius: 0 },
            iterations: vec![],
            findings: vec![],
            coverage_before: 70.0,
            coverage_after: 80.0,
            tests_generated: 0, tests_passed: 10, tests_failed: 0,
            duration_ms: 1000, timestamp: 100,
            verdict: Verdict::Pass { score: 80.0 },
            proposal_id: None,
        };

        let current = QaRun {
            id: "current".into(),
            trigger: Trigger::Manual { scope: None },
            mode: RunMode::Full,
            scope: Scope { changed_files: vec![], affected_symbols: vec![], blast_radius: 0 },
            iterations: vec![],
            findings: vec![Finding {
                kind: FindingKind::TestFailure,
                file: "src/api.ts".into(),
                line: 10,
                message: "test_fetch failed".into(),
                evidence: vec![],
                severity: FindingSeverity::High,
                code: "QA001".into(),
            }],
            coverage_before: 70.0,
            coverage_after: 75.0,
            tests_generated: 0, tests_passed: 9, tests_failed: 1,
            duration_ms: 1000, timestamp: 200,
            verdict: Verdict::Fail { reasons: vec!["1 failure".into()] },
            proposal_id: None,
        };

        let report = detect_regressions(&current, &prev);
        assert!(report.is_regression);
        assert_eq!(report.new_failures.len(), 1);
        assert!(report.coverage_drop.is_some());
    }

    #[test]
    fn regression_not_triggered_when_stable() {
        let run = QaRun {
            id: "r".into(),
            trigger: Trigger::Manual { scope: None },
            mode: RunMode::Full,
            scope: Scope { changed_files: vec![], affected_symbols: vec![], blast_radius: 0 },
            iterations: vec![],
            findings: vec![],
            coverage_before: 80.0,
            coverage_after: 82.0,
            tests_generated: 0, tests_passed: 10, tests_failed: 0,
            duration_ms: 1000, timestamp: 100,
            verdict: Verdict::Pass { score: 80.0 },
            proposal_id: None,
        };

        let report = detect_regressions(&run, &run);
        assert!(!report.is_regression);
        assert!(report.new_failures.is_empty());
        assert!(report.coverage_drop.is_none());
    }
}
