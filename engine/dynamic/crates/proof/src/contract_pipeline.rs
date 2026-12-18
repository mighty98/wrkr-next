//! Contract pipeline — orchestrates infer/verify/update for an entire project.
//!
//! Called after reindex (graph rebuild) and after fuzzing (trace data updated).
//! Iterates all functions/methods in the graph, runs the four inference sources,
//! merges into `AnnotatedContract`, upserts into `ContractStore`, and evicts stale.

use crate::autofix;
use crate::complexity;
use crate::concurrency;
use crate::contract::ContractStatus;
use crate::contract_diff;
use crate::contract_infer::{self, InferenceSources};
use crate::contract_propagate;
use crate::contract_store::ContractStore;
use crate::cross_service;
use crate::cwe::CweOracle;
use crate::dead_code;
use crate::dep_surface;
use crate::duplication;
use crate::error_handling;
use crate::perf_antipatterns;
use crate::resource;
use crate::schema_config;
use crate::security_posture;
use crate::smt::{self, SmtResult};
use crate::status::ProofState;
use crate::store::ProofStore;
use crate::temporal;
use crate::test_coherence;
use crate::tracer;
use crate::type_safety;
use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, IssueStore, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::HashMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::info;

/// Result of a full pipeline run.
#[derive(Debug, Clone, Default)]
pub struct PipelineResult {
    pub contracts_inferred: usize,
    pub contracts_updated: usize,
    pub contracts_evicted: usize,
    pub formally_proven: usize,
    pub fuzz_proven: usize,
    pub violated: usize,
    pub fixes_generated: usize,
    pub propagations: usize,
    pub breaking_changes: Vec<contract_diff::ContractBreak>,
    pub resource_issues: usize,
    pub concurrency_issues: usize,
    pub temporal_issues: usize,
    pub cross_service_issues: usize,
    pub test_coherence_issues: usize,
    pub schema_config_issues: usize,
    pub dep_surface_issues: usize,
    pub complexity_issues: usize,
    pub dead_code_issues: usize,
    pub error_handling_issues: usize,
    pub duplication_issues: usize,
    pub type_safety_issues: usize,
    pub security_posture_issues: usize,
    pub perf_issues: usize,
    /// Layer 2-15 issues to sync to the IssueStore.
    pub layer_issues: HashMap<String, Vec<Issue>>,
}

/// Run the full contract inference pipeline for all symbols in the graph.
/// This is the main entry point — call after reindex or after proof pass.
pub fn run_contract_pipeline(
    graph: &Graph,
    proof_store: &ProofStore,
    contract_store: &ContractStore,
    oracle: &CweOracle,
) -> PipelineResult {
    let sink: std::sync::Arc<dyn wrkr_core::ProgressSink> = std::sync::Arc::new(wrkr_core::NullSink);
    run_contract_pipeline_inner(graph, proof_store, contract_store, oracle, sink, None)
}

pub fn run_contract_pipeline_with_progress(
    graph: &Graph,
    proof_store: &ProofStore,
    contract_store: &ContractStore,
    oracle: &CweOracle,
    sink: std::sync::Arc<dyn wrkr_core::ProgressSink>,
) -> PipelineResult {
    run_contract_pipeline_inner(graph, proof_store, contract_store, oracle, sink, None)
}

pub fn run_contract_pipeline_with_progress_and_heartbeat(
    graph: &Graph,
    proof_store: &ProofStore,
    contract_store: &ContractStore,
    oracle: &CweOracle,
    sink: std::sync::Arc<dyn wrkr_core::ProgressSink>,
    heartbeat: Option<wrkr_core::Heartbeat>,
) -> PipelineResult {
    run_contract_pipeline_inner(graph, proof_store, contract_store, oracle, sink, heartbeat)
}

fn run_contract_pipeline_inner(
    graph: &Graph,
    proof_store: &ProofStore,
    contract_store: &ContractStore,
    oracle: &CweOracle,
    sink: std::sync::Arc<dyn wrkr_core::ProgressSink>,
    heartbeat: Option<wrkr_core::Heartbeat>,
) -> PipelineResult {
    let all_symbols = graph.all_symbols();
    let old_contracts = contract_store.all();

    if let Some(ref hb) = heartbeat { hb.set_phase("taint", 0, 0); }
    sink.emit(wrkr_core::ProgressEvent { phase: "taint", current: 0, total: 0, message: "analyzing taint paths...".into() });
    let taint_paths = tracer::analyze_taint(graph, oracle);
    if let Some(ref hb) = heartbeat { hb.tick(); }
    let taint_by_source: HashMap<u64, Vec<&tracer::TaintPath>> = {
        let mut m: HashMap<u64, Vec<&tracer::TaintPath>> = HashMap::new();
        for tp in &taint_paths {
            m.entry(tp.source.function_hash).or_default().push(tp);
        }
        m
    };

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    // Build interprocedural context: callee contracts + name→hash lookup
    let existing_contracts: HashMap<u64, crate::contract::AnnotatedContract> = contract_store
        .all()
        .into_iter()
        .map(|c| (c.symbol_hash, c))
        .collect();
    let name_to_hash: HashMap<String, u64> = existing_contracts
        .values()
        .map(|c| (c.symbol_name.clone(), c.symbol_hash))
        .collect();

    let mut current_hashes: HashMap<u64, [u8; 32]> = HashMap::new();

    // Pre-filter to only functions/methods with source
    let eligible: Vec<_> = all_symbols.iter().filter(|sym| {
        matches!(sym.kind, Kind::Function | Kind::Method) && !sym.source().is_empty()
    }).collect();

    // Build source hashes and skip unchanged
    let mut to_process = Vec::new();
    for sym in &eligible {
        let source = sym.source();
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };
        let source_hash = *blake3::hash(source.as_bytes()).as_bytes();
        current_hashes.insert(sym.hash, source_hash);

        if let Some(existing) = contract_store.get(sym.hash) {
            if existing.source_hash == source_hash {
                continue;
            }
        }
        to_process.push((*sym, file_path, lang, source_hash));
    }

    // Parallel contract inference
    use rayon::prelude::*;

    let contract_progress = wrkr_core::ProgressTracker::with_heartbeat(
        "contracts", to_process.len() as u64, sink.clone(), heartbeat.clone(),
    );

    enum VerifyOutcome {
        FormallyProven,
        Violated,
        FuzzProven,
        FuzzViolated,
        None,
    }

    let inferred_contracts: Vec<_> = to_process.par_iter().filter_map(|(sym, file_path, lang, source_hash)| {
        contract_progress.inc_with(sym.name.clone());
        let source = sym.source();
        let cfg_pres = contract_infer::infer_from_cfg(&source, *lang);
        let cfg_posts = contract_infer::infer_postconditions_from_cfg(&source, *lang);

        let sym_taint_paths: Vec<tracer::TaintPath> = taint_by_source
            .get(&sym.hash)
            .map(|v| v.iter().map(|t| (*t).clone()).collect())
            .unwrap_or_default();
        let (taint_boundaries, taint_pres) = contract_infer::infer_from_taint(&sym_taint_paths);

        let (trace_pres, trace_posts) = if let Some(lc) = proof_store.get_contract(sym.hash) {
            let param_names: Vec<String> = Vec::new();
            contract_infer::infer_from_traces(&lc.invariants, lc.observations, &param_names)
        } else {
            (Vec::new(), Vec::new())
        };

        let callee_names: Vec<String> = sym.deps().iter().filter_map(|h| {
            graph.get(*h).map(|s| s.name.clone())
        }).collect();
        let graph_effects = contract_infer::infer_effects_from_callees(&callee_names);

        let caller_names: Vec<String> = sym.dependents().iter().filter_map(|h| {
            graph.get(*h).map(|s| s.name.clone())
        }).collect();
        let graph_auth = contract_infer::infer_auth_requirement(&caller_names);

        let error_handling_posts = contract_infer::infer_error_handling(&source, *lang);
        let guard_pres = contract_infer::infer_guard_clauses(&source, *lang);
        let state_pres = contract_infer::infer_state_requirements(&source, *lang);
        let idempotency_pres = contract_infer::infer_idempotency(&source, *lang);
        let return_type_posts = contract_infer::infer_return_type_postconditions(&source, *lang);
        let assertion_pres = contract_infer::infer_assertion_preconditions(&source, *lang);

        let sources = InferenceSources {
            cfg_pres,
            cfg_posts,
            taint_boundaries,
            taint_pres,
            trace_pres,
            trace_posts,
            graph_effects,
            graph_auth,
            error_handling_posts,
            guard_pres,
            state_pres,
            idempotency_pres,
            return_type_posts,
            assertion_pres,
        };

        let mut contract = contract_infer::merge_contract(
            sym.hash,
            sym.name.clone(),
            file_path.clone(),
            *source_hash,
            sources,
        );

        let mut outcome = VerifyOutcome::None;

        if !contract.postconditions.is_empty() {
            let callee_ctx: HashMap<u64, crate::contract::AnnotatedContract> = sym.deps().iter()
                .filter_map(|h| existing_contracts.get(h).cloned())
                .map(|c| (c.symbol_hash, c))
                .collect();
            match smt::verify_contract_smt_full(&contract, &source, *lang, &callee_ctx, &name_to_hash) {
                SmtResult::Proven { proof_time_ms } => {
                    contract.status = ContractStatus::FormallyProven {
                        proof_time_ms,
                        verified_at_ms: now_ms,
                    };
                    outcome = VerifyOutcome::FormallyProven;
                }
                SmtResult::Violated { counterexample, proof_time_ms } => {
                    let cx_str = counterexample
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join(", ");
                    contract.status = ContractStatus::Violated {
                        counterexample: format!("SMT counterexample: {} ({}ms)", cx_str, proof_time_ms),
                        violated_at_ms: now_ms,
                    };
                    outcome = VerifyOutcome::Violated;
                }
                SmtResult::Unknown { .. } => {
                    if let Some(proof_status) = proof_store.get_status(sym.hash) {
                        match proof_status.state {
                            ProofState::Proven => {
                                contract.status = ContractStatus::Proven {
                                    observations: proof_status.mutations_run,
                                    coverage: proof_status.branch_coverage,
                                    verified_at_ms: proof_status.last_tested_ms,
                                };
                                outcome = VerifyOutcome::FuzzProven;
                            }
                            ProofState::Failed if proof_status.crash_count > 0 => {
                                contract.status = ContractStatus::Violated {
                                    counterexample: format!(
                                        "{} crash(es) found in {} mutations",
                                        proof_status.crash_count, proof_status.mutations_run,
                                    ),
                                    violated_at_ms: proof_status.last_tested_ms,
                                };
                                outcome = VerifyOutcome::FuzzViolated;
                            }
                            _ => {}
                        }
                    }
                }
            }
        } else {
            if let Some(proof_status) = proof_store.get_status(sym.hash) {
                match proof_status.state {
                    ProofState::Proven => {
                        contract.status = ContractStatus::Proven {
                            observations: proof_status.mutations_run,
                            coverage: proof_status.branch_coverage,
                            verified_at_ms: proof_status.last_tested_ms,
                        };
                        outcome = VerifyOutcome::FuzzProven;
                    }
                    ProofState::Failed if proof_status.crash_count > 0 => {
                        contract.status = ContractStatus::Violated {
                            counterexample: format!(
                                "{} crash(es) found in {} mutations",
                                proof_status.crash_count, proof_status.mutations_run,
                            ),
                            violated_at_ms: proof_status.last_tested_ms,
                        };
                        outcome = VerifyOutcome::FuzzViolated;
                    }
                    _ => {}
                }
            }
        }

        if contract.clause_count() > 0 {
            Some((contract, outcome))
        } else {
            None
        }
    }).collect();
    contract_progress.finish();

    // Sequential upsert into contract store
    let mut inferred = 0usize;
    let mut updated = 0usize;
    let mut formally_proven_count = 0usize;
    let mut fuzz_proven_count = 0usize;
    let mut violated_count = 0usize;

    for (contract, outcome) in inferred_contracts {
        match outcome {
            VerifyOutcome::FormallyProven => formally_proven_count += 1,
            VerifyOutcome::Violated | VerifyOutcome::FuzzViolated => violated_count += 1,
            VerifyOutcome::FuzzProven => fuzz_proven_count += 1,
            VerifyOutcome::None => {}
        }
        let is_update = contract_store.get(contract.symbol_hash).is_some();
        contract_store.upsert(contract);
        if is_update {
            updated += 1;
        } else {
            inferred += 1;
        }
    }

    // ─── Layer 2: Concurrency Safety ────────────────────────────────────
    // ─── Layer 3: Resource Lifecycle ──────────────────────────────────
    // ─── Layer 4: Temporal/Protocol Verification ──────────────────────
    let mut resource_issue_count = 0usize;
    let mut concurrency_issue_count = 0usize;
    let mut temporal_issue_count = 0usize;
    let mut all_layer_issues: HashMap<String, Vec<Issue>> = HashMap::new();

    if let Some(ref hb) = heartbeat { hb.set_phase("layers-2-4", 0, all_symbols.len() as u64); }
    let layer_progress = wrkr_core::ProgressTracker::with_heartbeat(
        "layers-2-4", all_symbols.len() as u64, sink.clone(), heartbeat.clone(),
    );

    for sym in &all_symbols {
        layer_progress.inc();
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let source = sym.source();
        if source.is_empty() {
            continue;
        }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let res_issues = resource::analyze_resources(&source, lang, &file_path);
        for ri in &res_issues {
            all_layer_issues
                .entry(file_path.clone())
                .or_default()
                .push(resource::resource_issue_to_issue(ri));
        }
        resource_issue_count += res_issues.len();

        let conc_issues = concurrency::analyze_concurrency(&source, lang, &file_path);
        for ci in &conc_issues {
            all_layer_issues
                .entry(file_path.clone())
                .or_default()
                .push(concurrency::concurrency_issue_to_issue(ci));
        }
        concurrency_issue_count += conc_issues.len();

        let temp_issues = temporal::analyze_temporal(&source, lang, &file_path);
        for ti in &temp_issues {
            all_layer_issues
                .entry(file_path.clone())
                .or_default()
                .push(temporal::temporal_issue_to_issue(ti));
        }
        temporal_issue_count += temp_issues.len();
    }
    layer_progress.finish();

    // Infer cross-function temporal protocols from the call graph
    let _inferred_protocols = temporal::infer_protocols(graph);

    // ─── Layer 5: Cross-Service API Contract Matching ─────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-5-xsvc", 0, 1); hb.tick(); }
    let xsvc_issues = cross_service::analyze_cross_service(graph);
    let cross_service_issue_count = xsvc_issues.len();
    for issue in &xsvc_issues {
        let di = cross_service::cross_service_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 6: Test-Code Coherence ─────────────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-6-tests", 0, 1); hb.tick(); }
    let tc_issues = test_coherence::analyze_test_coherence(graph);
    let test_coherence_issue_count = tc_issues.len();
    for issue in &tc_issues {
        let di = test_coherence::test_coherence_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 7: Schema/Config Drift ─────────────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-7-schema", 0, 1); hb.tick(); }
    let sc_issues = schema_config::analyze_schema_config(graph);
    let schema_config_issue_count = sc_issues.len();
    for issue in &sc_issues {
        let di = schema_config::schema_config_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 8: Dependency Interface Breaks ─────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-8-deps", 0, 1); hb.tick(); }
    let ds_issues = dep_surface::analyze_dep_surface(graph);
    let dep_surface_issue_count = ds_issues.len();
    for issue in &ds_issues {
        let di = dep_surface::dep_surface_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 9: Complexity Metrics ────────────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-9-complexity", 0, 1); hb.tick(); }
    let (_metrics, cx_issues) = complexity::analyze_complexity(graph);
    let complexity_issue_count = cx_issues.len();
    for issue in &cx_issues {
        let di = complexity::complexity_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 10: Dead Code Detection ────────────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-10-deadcode", 0, 1); hb.tick(); }
    let dc_issues = dead_code::analyze_dead_code(graph);
    let dead_code_issue_count = dc_issues.len();
    for issue in &dc_issues {
        let di = dead_code::dead_code_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 11: Error Handling Completeness ────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-11-errors", 0, 1); hb.tick(); }
    let eh_issues = error_handling::analyze_error_handling(graph);
    let error_handling_issue_count = eh_issues.len();
    for issue in &eh_issues {
        let di = error_handling::error_handling_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 12: Duplication Detection ──────────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-12-duplication", 0, 1); hb.tick(); }
    let dup_issues = duplication::analyze_duplication(graph);
    let duplication_issue_count = dup_issues.len();
    for issue in &dup_issues {
        let di = duplication::duplication_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 13: Type Safety Gaps ───────────────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-13-typesafety", 0, 1); hb.tick(); }
    let ts_issues = type_safety::analyze_type_safety(graph);
    let type_safety_issue_count = ts_issues.len();
    for issue in &ts_issues {
        let di = type_safety::type_safety_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // ─── Layer 14: Security Posture ───────────────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-14-security", 0, 1); hb.tick(); }
    let sp_issues = security_posture::analyze_security_posture(graph);
    let security_posture_issue_count = sp_issues.len();
    for issue in &sp_issues {
        let di = security_posture::security_posture_issue_to_issue(issue);
        let file = if di.file.is_empty() { "<project>".to_string() } else { di.file.clone() };
        all_layer_issues.entry(file).or_default().push(di);
    }

    // ─── Layer 15: Performance Anti-patterns ──────────────────────────
    if let Some(ref hb) = heartbeat { hb.set_phase("layer-15-perf", 0, 1); hb.tick(); }
    let perf_issues = perf_antipatterns::analyze_perf_antipatterns(graph);
    let perf_issue_count = perf_issues.len();
    for issue in &perf_issues {
        let di = perf_antipatterns::perf_issue_to_issue(issue);
        all_layer_issues.entry(di.file.clone()).or_default().push(di);
    }

    // Cross-function contract propagation (forward + backward until fixpoint).
    let prop_result = contract_propagate::propagate_contracts_deep(graph, contract_store);

    // Layer 4: Auto-fix generation for violated contracts.
    let violated_contracts = contract_store.violated();
    let fixes = autofix::generate_fixes(&violated_contracts, graph, true);
    let fixes_generated = fixes.len();

    // Apply verified fixes to contract status
    for fix in &fixes {
        if fix.verified {
            contract_store.set_status(
                fix.symbol_hash,
                ContractStatus::ViolatedWithFix {
                    counterexample: String::new(),
                    fix_description: fix.patch.description.clone(),
                    violated_at_ms: now_ms,
                },
            );
        }
    }

    let evicted = contract_store.evict_stale(&current_hashes);

    let new_contracts = contract_store.all();
    let breaking_changes = contract_diff::diff_contracts(&old_contracts, &new_contracts);

    let total_layer_issues = resource_issue_count + concurrency_issue_count + temporal_issue_count
        + cross_service_issue_count + test_coherence_issue_count + schema_config_issue_count
        + dep_surface_issue_count + complexity_issue_count + dead_code_issue_count
        + error_handling_issue_count + duplication_issue_count + type_safety_issue_count
        + security_posture_issue_count + perf_issue_count;
    if inferred > 0 || updated > 0 || evicted > 0 || formally_proven_count > 0 || total_layer_issues > 0 {
        info!(
            inferred, updated, evicted,
            formally_proven = formally_proven_count,
            fuzz_proven = fuzz_proven_count,
            violated = violated_count,
            fixes = fixes_generated,
            propagated = prop_result.preconditions_propagated
                + prop_result.postconditions_propagated
                + prop_result.effects_propagated,
            breaks = breaking_changes.len(),
            resource_issues = resource_issue_count,
            concurrency_issues = concurrency_issue_count,
            temporal_issues = temporal_issue_count,
            cross_service_issues = cross_service_issue_count,
            test_coherence_issues = test_coherence_issue_count,
            schema_config_issues = schema_config_issue_count,
            dep_surface_issues = dep_surface_issue_count,
            complexity_issues = complexity_issue_count,
            dead_code_issues = dead_code_issue_count,
            error_handling_issues = error_handling_issue_count,
            duplication_issues = duplication_issue_count,
            type_safety_issues = type_safety_issue_count,
            security_posture_issues = security_posture_issue_count,
            perf_issues = perf_issue_count,
            total_layer_issues,
            "quality gate pipeline complete — 15 layers active"
        );
    }

    PipelineResult {
        contracts_inferred: inferred,
        contracts_updated: updated,
        contracts_evicted: evicted,
        formally_proven: formally_proven_count,
        fuzz_proven: fuzz_proven_count,
        violated: violated_count,
        fixes_generated,
        propagations: prop_result.preconditions_propagated + prop_result.effects_propagated,
        breaking_changes,
        resource_issues: resource_issue_count,
        concurrency_issues: concurrency_issue_count,
        temporal_issues: temporal_issue_count,
        cross_service_issues: cross_service_issue_count,
        test_coherence_issues: test_coherence_issue_count,
        schema_config_issues: schema_config_issue_count,
        dep_surface_issues: dep_surface_issue_count,
        complexity_issues: complexity_issue_count,
        dead_code_issues: dead_code_issue_count,
        error_handling_issues: error_handling_issue_count,
        duplication_issues: duplication_issue_count,
        type_safety_issues: type_safety_issue_count,
        security_posture_issues: security_posture_issue_count,
        perf_issues: perf_issue_count,
        layer_issues: all_layer_issues,
    }
}

/// Lightweight re-inference for a single symbol (after fuzzing updates its traces).
pub fn reinfer_symbol(
    hash: u64,
    graph: &Graph,
    proof_store: &ProofStore,
    contract_store: &ContractStore,
    oracle: &CweOracle,
) -> bool {
    let sym = match graph.get(hash) {
        Some(s) => s,
        None => return false,
    };

    let source = sym.source();
    if source.is_empty() {
        return false;
    }

    let file_path = graph.file_path(sym.file_id).unwrap_or_default();
    let lang = match Language::from_path(Path::new(&file_path)) {
        Some(l) => l,
        None => return false,
    };

    let source_hash = *blake3::hash(source.as_bytes()).as_bytes();

    let cfg_pres = contract_infer::infer_from_cfg(&source, lang);
    let cfg_posts = contract_infer::infer_postconditions_from_cfg(&source, lang);

    let taint_paths = tracer::analyze_taint(graph, oracle);
    let sym_paths: Vec<_> = taint_paths.iter()
        .filter(|tp| tp.source.function_hash == hash)
        .cloned()
        .collect();
    let (taint_boundaries, taint_pres) = contract_infer::infer_from_taint(&sym_paths);

    let (trace_pres, trace_posts) = if let Some(lc) = proof_store.get_contract(hash) {
        contract_infer::infer_from_traces(&lc.invariants, lc.observations, &[])
    } else {
        (Vec::new(), Vec::new())
    };

    let callee_names: Vec<String> = sym.deps().iter().filter_map(|h| {
        graph.get(*h).map(|s| s.name.clone())
    }).collect();
    let graph_effects = contract_infer::infer_effects_from_callees(&callee_names);

    let caller_names: Vec<String> = sym.dependents().iter().filter_map(|h| {
        graph.get(*h).map(|s| s.name.clone())
    }).collect();
    let graph_auth = contract_infer::infer_auth_requirement(&caller_names);

    let error_handling_posts = contract_infer::infer_error_handling(&source, lang);
    let guard_pres = contract_infer::infer_guard_clauses(&source, lang);
    let state_pres = contract_infer::infer_state_requirements(&source, lang);
    let idempotency_pres = contract_infer::infer_idempotency(&source, lang);

    let sources = InferenceSources {
        cfg_pres,
        cfg_posts,
        taint_boundaries,
        taint_pres,
        trace_pres,
        trace_posts,
        graph_effects,
        graph_auth,
        error_handling_posts,
        guard_pres,
        state_pres,
        idempotency_pres,
        return_type_posts: vec![],
        assertion_pres: vec![],
    };

    let mut contract = contract_infer::merge_contract(
        hash,
        sym.name.clone(),
        file_path,
        source_hash,
        sources,
    );

    if let Some(proof_status) = proof_store.get_status(hash) {
        match proof_status.state {
            ProofState::Proven => {
                contract.status = ContractStatus::Proven {
                    observations: proof_status.mutations_run,
                    coverage: proof_status.branch_coverage,
                    verified_at_ms: proof_status.last_tested_ms,
                };
            }
            ProofState::Failed if proof_status.crash_count > 0 => {
                contract.status = ContractStatus::Violated {
                    counterexample: format!(
                        "{} crash(es) found in {} mutations",
                        proof_status.crash_count, proof_status.mutations_run,
                    ),
                    violated_at_ms: proof_status.last_tested_ms,
                };
            }
            _ => {}
        }
    }

    if contract.clause_count() > 0 {
        contract_store.upsert(contract);
        true
    } else {
        false
    }
}

/// Sync violated contracts to the IssueStore and auto-resolve proven ones.
///
/// - Violated contracts become Warning/Error issues with `code: "contract-violated"`.
/// - Contracts that become Proven remove their corresponding issues.
pub fn sync_contract_issues(contract_store: &ContractStore, issue_store: &IssueStore) {
    issue_store.clear_level(AnalysisLevel::Contract);

    let all = contract_store.all();
    let mut issues_by_file: HashMap<String, Vec<Issue>> = HashMap::new();

    for c in &all {
        match &c.status {
            ContractStatus::Violated { counterexample, .. } => {
                let has_trust_boundary = !c.trust_boundaries.is_empty();
                let severity = if has_trust_boundary { Severity::Error } else { Severity::Warning };

                let message = if counterexample.is_empty() {
                    format!("Contract violated for `{}`", c.symbol_name)
                } else {
                    format!(
                        "Contract violated for `{}`: {}",
                        c.symbol_name, counterexample
                    )
                };

                issues_by_file.entry(c.file_path.clone()).or_default().push(Issue {
                    file: c.file_path.clone(),
                    line: 1,
                    col: 0,
                    end_line: 1,
                    end_col: 0,
                    severity,
                    code: "contract-violated",
                    message,
                    category: Category::Contract,
                    level: AnalysisLevel::Contract,
                    fix: None,
                });
            }
            ContractStatus::ViolatedWithFix { fix_description, .. } => {
                issues_by_file.entry(c.file_path.clone()).or_default().push(Issue {
                    file: c.file_path.clone(),
                    line: 1,
                    col: 0,
                    end_line: 1,
                    end_col: 0,
                    severity: Severity::Info,
                    code: "contract-fix-available",
                    message: format!(
                        "Contract violation for `{}` — auto-fix available: {}",
                        c.symbol_name, fix_description
                    ),
                    category: Category::Contract,
                    level: AnalysisLevel::Contract,
                    fix: None,
                });
            }
            _ => {}
        }
    }

    if !issues_by_file.is_empty() {
        issue_store.set_batch(issues_by_file);
    }
}

/// Sync resource/concurrency/temporal layer issues into the IssueStore.
pub fn sync_layer_issues(result: &PipelineResult, issue_store: &IssueStore) {
    if result.layer_issues.is_empty() {
        return;
    }
    // Merge with existing issues rather than replacing
    let mut merged: HashMap<String, Vec<Issue>> = HashMap::new();
    for (file, issues) in &result.layer_issues {
        merged.entry(file.clone()).or_default().extend(issues.clone());
    }
    if !merged.is_empty() {
        issue_store.set_batch(merged);
    }
}

/// Surface breaking changes as high-severity issues.
pub fn surface_breaking_changes(
    breaks: &[contract_diff::ContractBreak],
    issue_store: &IssueStore,
) {
    if breaks.is_empty() {
        return;
    }

    let mut issues_by_file: HashMap<String, Vec<Issue>> = HashMap::new();

    for brk in breaks {
        let severity = match brk.severity {
            contract_diff::BreakSeverity::Critical => Severity::Error,
            contract_diff::BreakSeverity::Breaking => Severity::Error,
            contract_diff::BreakSeverity::Warning => Severity::Warning,
            contract_diff::BreakSeverity::Info => Severity::Info,
        };

        let code = match brk.kind {
            contract_diff::BreakKind::PostconditionRemoved => "contract-break-postcondition",
            contract_diff::BreakKind::PreconditionAdded => "contract-break-precondition",
            contract_diff::BreakKind::RangeNarrowed => "contract-break-range",
            contract_diff::BreakKind::RangeWidened => "contract-range-widened",
            contract_diff::BreakKind::SymbolRemoved => "contract-break-removed",
            contract_diff::BreakKind::TrustBoundaryRemoved => "contract-break-trust",
            contract_diff::BreakKind::EffectAdded => "contract-break-effect-added",
            contract_diff::BreakKind::EffectRemoved => "contract-break-effect-removed",
        };

        issues_by_file.entry(brk.file_path.clone()).or_default().push(Issue {
            file: brk.file_path.clone(),
            line: 1,
            col: 0,
            end_line: 1,
            end_col: 0,
            severity,
            code,
            message: format!(
                "Breaking change in `{}`: {}",
                brk.symbol_name, brk.description,
            ),
            category: Category::Contract,
            level: AnalysisLevel::Contract,
            fix: None,
        });
    }

    if !issues_by_file.is_empty() {
        let existing = issue_store.query(None, None, None, Some(AnalysisLevel::Contract));
        let mut merged: HashMap<String, Vec<Issue>> = HashMap::new();
        for issue in existing {
            merged.entry(issue.file.clone()).or_default().push(issue);
        }
        for (file, new_issues) in issues_by_file {
            merged.entry(file).or_default().extend(new_issues);
        }
        issue_store.set_batch(merged);
    }
}
