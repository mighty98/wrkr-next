//! Autonomous Test Intelligence Engine — the brain.
//!
//! This is the top-level orchestrator that implements the full cycle:
//!
//!   1. DETECT: file changed → which symbols are affected?
//!   2. ANALYZE: what tests exist? what's missing? what's stale?
//!   3. GENERATE: produce tests (deterministic + LLM) for gaps
//!   4. RUN: execute tests (unit/integration/E2E) via TestRunner
//!   5. DIAGNOSE: test failed → parse error → understand why
//!   6. FIX: LLM regenerates with failure context → retry (up to N times)
//!   7. VERIFY: compile-check + run passing tests
//!   8. PROPOSE: create HITL proposal for human review (or auto-approve)
//!   9. LEARN: record what worked, what failed, update memory
//!
//! This engine can run:
//!   - On-demand: user calls wrkr_test_intelligence
//!   - On-change: watcher triggers after file save
//!   - Scheduled: periodic full analysis

use crate::e2e_orchestrator;
use crate::hitl::{self, TriggerSource};
use crate::llm_bridge;
use crate::llm_provider::LlmConfig;
use crate::llm_testgen;
use crate::memory::{ConversationEvent, EventKind};
use crate::output_grading;
use crate::self_healing;
use crate::style_fingerprint::StyleFingerprint;
use crate::test_impact::{self, CoverageGap, TestImpactMatrix, TestableSurface, TestAction};
use crate::test_runner::{self, RunConfig, TestRunKind};
use crate::testgen::GeneratedTest;
use crate::verify;
use wrkr_core::graph::Graph;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tracing::info;

/// Configuration for the autonomous engine.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutonomousConfig {
    pub max_retry_per_test: u32,
    pub auto_approve_threshold: f64,
    pub auto_approve: bool,
    pub write_to_disk: bool,
    pub use_llm: bool,
    pub run_tests_after_generate: bool,
    pub run_e2e: bool,
    pub collect_coverage: bool,
    pub project_root: PathBuf,
    pub max_surfaces_per_run: usize,
}

impl Default for AutonomousConfig {
    fn default() -> Self {
        Self {
            max_retry_per_test: 3,
            auto_approve_threshold: 0.85,
            auto_approve: false,
            write_to_disk: false,
            use_llm: true,
            run_tests_after_generate: true,
            run_e2e: false,
            collect_coverage: false,
            project_root: PathBuf::from("."),
            max_surfaces_per_run: 20,
        }
    }
}

/// Result of a single surface's autonomous test cycle.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SurfaceOutcome {
    pub surface_name: String,
    pub surface_fqn: String,
    pub file_path: String,
    pub gap_kind: String,
    pub tests_generated: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub retries_used: u32,
    pub final_status: OutcomeStatus,
    pub failure_reason: Option<String>,
    pub generated_files: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OutcomeStatus {
    AllPassed,
    PartialPass,
    AllFailed,
    GenerationFailed,
    Skipped,
}

/// Full result of an autonomous run.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutonomousResult {
    pub surfaces_analyzed: usize,
    pub tests_generated: usize,
    pub tests_passed: usize,
    pub tests_failed: usize,
    pub surfaces_fully_covered: usize,
    pub surfaces_partially_covered: usize,
    pub surfaces_failed: usize,
    pub retries_total: u32,
    pub outcomes: Vec<SurfaceOutcome>,
    pub proposal: Option<String>,
    pub coverage_before: Option<f64>,
    pub coverage_after: Option<f64>,
    pub memory_events: Vec<ConversationEvent>,
    pub e2e_result: Option<e2e_orchestrator::E2EResult>,
    /// Results from running the project test suite after writing files.
    pub project_run: Option<ProjectRunResult>,
    /// Path to .wrkr/staging/{proposal_id}/ where tests are staged for review.
    pub staging_dir: Option<PathBuf>,
}

/// Results from running the project's test suite after writing generated tests.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectRunResult {
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub errors: Vec<String>,
}

/// Run the autonomous engine on a set of coverage gaps.
/// This is the main entry point — called by the watcher, CLI, or API.
pub fn run_autonomous(
    gaps: &[CoverageGap],
    graph: &Graph,
    llm_config: Option<&LlmConfig>,
    style: &StyleFingerprint,
    config: &AutonomousConfig,
) -> AutonomousResult {
    let mut outcomes = Vec::new();
    let mut all_tests: Vec<GeneratedTest> = Vec::new();
    let mut all_surfaces: Vec<TestableSurface> = Vec::new();
    let mut quality_scores: HashMap<String, f64> = HashMap::new();
    let mut memory_events = Vec::new();
    let mut total_retries: u32 = 0;

    let target_gaps = &gaps[..gaps.len().min(config.max_surfaces_per_run)];

    info!(gaps = target_gaps.len(), "autonomous engine starting");

    for gap in target_gaps {
        let surface = &gap.surface;
        let lang = Language::from_path(Path::new(&surface.file_path)).unwrap_or(Language::Rust);

        // Step 1: Generate tests
        let generated = generate_for_gap(gap, graph, llm_config, style, config, lang);
        if generated.is_empty() {
            outcomes.push(SurfaceOutcome {
                surface_name: surface.name.clone(),
                surface_fqn: surface.fqn.clone(),
                file_path: surface.file_path.clone(),
                gap_kind: format!("{:?}", gap.gap_kind),
                tests_generated: 0,
                tests_passed: 0,
                tests_failed: 0,
                retries_used: 0,
                final_status: OutcomeStatus::GenerationFailed,
                failure_reason: Some("no tests generated".into()),
                generated_files: vec![],
            });
            continue;
        }

        // Step 2: Verify (compile + run) each generated test
        let mut passed = 0;
        let mut failed = 0;
        let mut retries = 0;
        let mut final_tests = Vec::new();
        let mut generated_files = Vec::new();

        for test in &generated {
            let mut current_content = test.content.clone();
            let mut attempt_passed = false;

            for attempt in 0..=config.max_retry_per_test {
                // Use in-project verification when we're writing to disk — this validates
                // against real project deps, not an isolated temp dir
                let verification = if config.write_to_disk || config.auto_approve {
                    let file_path = &test.file_path;
                    let root_str = config.project_root.to_str().unwrap_or(".");
                    verify::verify_in_project(&current_content, file_path, root_str, lang)
                } else {
                    verify::verify_generated_tests(&current_content, lang)
                };

                if verification.compiles && verification.runs {
                    attempt_passed = true;
                    final_tests.push(GeneratedTest {
                        content: current_content.clone(),
                        ..test.clone()
                    });
                    generated_files.push(test.file_path.clone());
                    break;
                }

                if attempt < config.max_retry_per_test {
                    // Step 3: Diagnose failure and retry with LLM
                    if let Some(lc) = llm_config {
                        let error_context = format!(
                            "Test for `{}` failed to {}.\nErrors:\n{}\n\nOriginal test:\n```\n{}\n```\n\nFix the test so it compiles and passes.",
                            surface.name,
                            if !verification.compiles { "compile" } else { "run" },
                            verification.errors.join("\n"),
                            current_content,
                        );

                        let messages = vec![
                            crate::llm_provider::LlmMessage {
                                role: "system".into(),
                                content: "You are a test repair agent. Fix the test code based on the error. Return only the corrected test code in a code block.".into(),
                            },
                            crate::llm_provider::LlmMessage {
                                role: "user".into(),
                                content: error_context,
                            },
                        ];

                        let llm_result = llm_bridge::call_llm_sync(lc, messages, None);
                        if llm_result.success {
                            if let Some(ref content) = llm_result.content {
                                let fixed_tests = llm_testgen::parse_llm_test_response(content, surface, lang);
                                if let Some(fixed) = fixed_tests.first() {
                                    current_content = fixed.content.clone();
                                    retries += 1;
                                    total_retries += 1;
                                    continue;
                                }
                            }
                        }
                    }
                    break;
                }
            }

            if attempt_passed {
                passed += 1;
            } else {
                failed += 1;
            }
        }

        let status = if passed > 0 && failed == 0 {
            OutcomeStatus::AllPassed
        } else if passed > 0 {
            OutcomeStatus::PartialPass
        } else {
            OutcomeStatus::AllFailed
        };

        // Step 4: Score quality
        let quality = if !final_tests.is_empty() {
            let combined: String = final_tests.iter()
                .map(|t| t.content.as_str())
                .collect::<Vec<_>>()
                .join("\n\n");
            let grade = output_grading::grade_output(&combined, style, &[], 0.7);
            grade.score as f64
        } else {
            0.0
        };

        for t in &final_tests {
            quality_scores.insert(t.file_path.clone(), quality);
            all_tests.push(t.clone());
        }
        all_surfaces.push(surface.clone());

        // Step 5: Remember
        if status == OutcomeStatus::AllFailed {
            memory_events.push(ConversationEvent {
                id: 0,
                kind: EventKind::Deadend,
                summary: format!("Failed to generate passing tests for {} after {} retries", surface.name, retries),
                symbols: vec![surface.hash],
                tags: vec!["autonomous".into()],
                timestamp_ms: epoch_ms(),
                session_id: "autonomous".into(),
            });
        } else if status == OutcomeStatus::AllPassed {
            memory_events.push(ConversationEvent {
                id: 0,
                kind: EventKind::Insight,
                summary: format!("Generated {} passing tests for {} (retries: {})", passed, surface.name, retries),
                symbols: vec![surface.hash],
                tags: vec!["autonomous".into()],
                timestamp_ms: epoch_ms(),
                session_id: "autonomous".into(),
            });
        }

        outcomes.push(SurfaceOutcome {
            surface_name: surface.name.clone(),
            surface_fqn: surface.fqn.clone(),
            file_path: surface.file_path.clone(),
            gap_kind: format!("{:?}", gap.gap_kind),
            tests_generated: generated.len(),
            tests_passed: passed,
            tests_failed: failed,
            retries_used: retries,
            final_status: status,
            failure_reason: if status == OutcomeStatus::AllFailed {
                Some("all tests failed after retries".into())
            } else {
                None
            },
            generated_files,
        });
    }

    // Step 6: Create HITL proposal and stage it
    let (proposal_id, staging_dir) = if !all_tests.is_empty() {
        let proposal = hitl::propose(
            all_tests.clone(),
            &all_surfaces,
            &quality_scores,
            TriggerSource::Autonomous,
            config.auto_approve_threshold,
            llm_config.is_some(),
        );

        // Always stage to .wrkr/staging/ so user can review diffs
        let staged = hitl::stage_proposal(&proposal, &config.project_root);
        info!(
            dir = %staged.display(),
            tests = proposal.summary.total,
            pending = proposal.summary.pending,
            "proposal staged for review"
        );

        // Only write directly to project if explicitly requested
        if config.write_to_disk || config.auto_approve {
            let written = hitl::apply_approved(&proposal, &config.project_root);
            for path in &written {
                info!(file = %path.display(), "test written to project");
            }
        }

        (Some(proposal.id.clone()), Some(staged))
    } else {
        (None, None)
    };

    // Step 7: Run the project's real test suite after writing (project-context verification)
    let project_run = if (config.write_to_disk || config.auto_approve) && config.run_tests_after_generate {
        let primary_lang = outcomes.first()
            .map(|o| Language::from_path(Path::new(&o.file_path)).unwrap_or(Language::Rust))
            .unwrap_or(Language::Rust);

        let run_config = RunConfig {
            project_root: config.project_root.clone(),
            lang: primary_lang,
            kind: TestRunKind::Unit,
            timeout_secs: 120,
            collect_coverage: config.collect_coverage,
            ..RunConfig::default()
        };

        info!("running project test suite for post-write verification");
        let run_result = test_runner::run_tests(&run_config);

        let errors: Vec<String> = run_result.tests.iter()
            .filter(|t| t.status == test_runner::TestStatus::Failed || t.status == test_runner::TestStatus::Error)
            .map(|t| {
                format!("{}: {}", t.name, t.error_message.as_deref().unwrap_or("failed"))
            })
            .collect();

        info!(
            total = run_result.total,
            passed = run_result.passed,
            failed = run_result.failed,
            "project test suite complete"
        );

        Some(ProjectRunResult {
            total: run_result.total,
            passed: run_result.passed,
            failed: run_result.failed,
            errors,
        })
    } else {
        None
    };

    // Step 8: Run E2E tests if configured
    let e2e_result = if config.run_e2e {
        info!("running E2E tests");
        let e2e_config = e2e_orchestrator::E2EConfig {
            project_root: config.project_root.clone(),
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
        info!(
            framework = ?result.framework,
            total = result.run_result.total,
            passed = result.run_result.passed,
            failed = result.run_result.failed,
            "E2E tests complete"
        );
        Some(result)
    } else {
        None
    };

    let fully_covered = outcomes.iter().filter(|o| o.final_status == OutcomeStatus::AllPassed).count();
    let partial = outcomes.iter().filter(|o| o.final_status == OutcomeStatus::PartialPass).count();
    let total_failed = outcomes.iter().filter(|o| o.final_status == OutcomeStatus::AllFailed || o.final_status == OutcomeStatus::GenerationFailed).count();
    let total_generated: usize = outcomes.iter().map(|o| o.tests_generated).sum();
    let total_passed: usize = outcomes.iter().map(|o| o.tests_passed).sum();
    let total_test_failed: usize = outcomes.iter().map(|o| o.tests_failed).sum();

    info!(
        surfaces = outcomes.len(),
        generated = total_generated,
        passed = total_passed,
        failed = total_test_failed,
        retries = total_retries,
        "autonomous engine complete"
    );

    // Collect coverage if requested
    let coverage_before = if config.collect_coverage {
        let primary_lang = outcomes.first()
            .map(|o| Language::from_path(Path::new(&o.file_path)).unwrap_or(Language::Rust))
            .unwrap_or(Language::Rust);
        let snap = test_runner::collect_coverage_snapshot_for(&config.project_root, primary_lang);
        Some(snap.line_pct)
    } else {
        None
    };

    let coverage_after = if config.collect_coverage && project_run.is_some() {
        let primary_lang = outcomes.first()
            .map(|o| Language::from_path(Path::new(&o.file_path)).unwrap_or(Language::Rust))
            .unwrap_or(Language::Rust);
        let snap = test_runner::collect_coverage_snapshot_for(&config.project_root, primary_lang);
        Some(snap.line_pct)
    } else {
        None
    };

    AutonomousResult {
        surfaces_analyzed: outcomes.len(),
        tests_generated: total_generated,
        tests_passed: total_passed,
        tests_failed: total_test_failed,
        surfaces_fully_covered: fully_covered,
        surfaces_partially_covered: partial,
        surfaces_failed: total_failed,
        retries_total: total_retries,
        outcomes,
        proposal: proposal_id,
        coverage_before,
        coverage_after,
        memory_events,
        e2e_result,
        project_run,
        staging_dir,
    }
}

/// Analyze changed symbols and return what needs attention.
pub fn analyze_changes(
    changed_hashes: &[u64],
    matrix: &TestImpactMatrix,
    graph: &Graph,
) -> Vec<ChangeAction> {
    let impact_items = test_impact::analyze_impact(changed_hashes, matrix, graph);
    let mut actions = Vec::new();

    for item in &impact_items {
        let action = match item.action {
            TestAction::Rerun => ChangeAction {
                surface_name: item.surface.name.clone(),
                surface_hash: item.surface.hash,
                action_kind: ChangeActionKind::RerunExisting,
                affected_tests: item.affected_tests.iter()
                    .map(|t| t.test_name.clone())
                    .collect(),
                reason: format!("{} changed — {} existing tests need re-running", item.surface.name, item.affected_tests.len()),
            },
            TestAction::GenerateNew => ChangeAction {
                surface_name: item.surface.name.clone(),
                surface_hash: item.surface.hash,
                action_kind: ChangeActionKind::GenerateNew,
                affected_tests: vec![],
                reason: format!("{} changed but has no tests — generate new", item.surface.name),
            },
            TestAction::Fix => ChangeAction {
                surface_name: item.surface.name.clone(),
                surface_hash: item.surface.hash,
                action_kind: ChangeActionKind::UpdateExisting,
                affected_tests: item.affected_tests.iter()
                    .map(|t| t.test_name.clone())
                    .collect(),
                reason: format!("{} signature changed — existing tests may need updates", item.surface.name),
            },
            _ => continue,
        };

        actions.push(action);
    }

    actions
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangeAction {
    pub surface_name: String,
    pub surface_hash: u64,
    pub action_kind: ChangeActionKind,
    pub affected_tests: Vec<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChangeActionKind {
    RerunExisting,
    GenerateNew,
    UpdateExisting,
}

fn generate_for_gap(
    gap: &CoverageGap,
    graph: &Graph,
    llm_config: Option<&LlmConfig>,
    style: &StyleFingerprint,
    config: &AutonomousConfig,
    lang: Language,
) -> Vec<GeneratedTest> {
    let surface = &gap.surface;

    // Try LLM generation first if available
    if config.use_llm {
        if let Some(lc) = llm_config {
            let ctx = llm_testgen::build_test_context(
                surface,
                Some(&graph.get(surface.hash).map(|s| s.source()).unwrap_or_default()),
                &[],    // dep_signatures
                &[],    // contracts
                None,   // coverage
                &[],    // mutation_gaps
                None,   // requirements
                style,
                &crate::memory::RepoMemory::default(),
                &[],    // conversation_hints
                &[],    // existing_tests
                lang,
            );

            let result = llm_bridge::generate_with_llm(&ctx, surface, lang, lc, true);
            if !result.generated_tests.is_empty() {
                let mut healed = Vec::new();
                for test in result.generated_tests {
                    let heal_result = self_healing::heal_response(&test.content, graph);
                    healed.push(GeneratedTest {
                        content: heal_result.content,
                        ..test
                    });
                }
                return healed;
            }
        }
    }

    // Fallback to deterministic generation
    crate::test_orchestrator::generate_for_surface(surface, None).unwrap_or_default()
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_is_safe() {
        let config = AutonomousConfig::default();
        assert!(!config.auto_approve);
        assert!(!config.write_to_disk);
        assert_eq!(config.max_retry_per_test, 3);
    }
}
