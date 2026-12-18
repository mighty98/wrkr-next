//! Unified Proof Engine — composes all five analysis engines into a single proof ledger.
//!
//! This is the architectural heart of wrkr's quality system. Instead of running
//! independent engines that each produce findings, the proof engine composes
//! CFG/SSA, abstract interpretation, contracts, taint, embeddings, co-change,
//! and the symbol graph into one output: **proof status per behavior**.
//!
//! # Engines
//!
//! 1. **Behavior Extraction** — decomposes functions into feasible paths
//! 2. **Constraint Propagation** — proves/disproves behaviors via contracts + SMT
//! 3. **Semantic Mutation** — detects unspecified behaviors via intent-based mutation
//! 4. **Co-change Completeness** — detects incomplete changes via history
//! 5. **Cross-boundary Taint** — traces taint across service boundaries
//!
//! # Output
//!
//! `ProofLedger` — a per-project structure containing:
//! - Per-symbol `BehaviorMap` with proof statuses
//! - Incomplete changes (co-change anomalies)
//! - Cross-boundary flows (multi-service taint)
//! - Semantic mutants (unspecified behaviors)
//! - A `ProofSummary` with aggregate statistics

use crate::behavior::{self, Behavior, BehaviorConfig, BehaviorMap, BehaviorProofStatus, PathEffect};
use crate::cochange::CochangeMatrix;
use crate::cochange_completeness::{self, CompletenessConfig, IncompleteChange};
use crate::contract::AnnotatedContract;
use crate::contract_store::ContractStore;
use crate::cross_boundary::{self, CrossBoundaryConfig, CrossBoundaryFlow};
use crate::semantic_mutation::{self, EmbedFn, SemanticMutant, SemanticMutationConfig};
use crate::smt::{self, SmtResult};
use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::HashMap;

// ═══════════════════════════════════════════════════════════════════════════
// Public types
// ═══════════════════════════════════════════════════════════════════════════

/// Complete proof analysis output for a project (or scoped to changed files).
#[derive(Debug, Clone)]
pub struct ProofLedger {
    pub symbol_proofs: HashMap<u64, BehaviorMap>,
    pub incomplete_changes: Vec<IncompleteChange>,
    pub cross_boundary_flows: Vec<CrossBoundaryFlow>,
    pub semantic_mutants: Vec<SemanticMutant>,
    pub summary: ProofSummary,
}

/// Aggregate proof statistics.
#[derive(Debug, Clone)]
pub struct ProofSummary {
    pub total_behaviors: usize,
    pub proven_behaviors: usize,
    pub violated_behaviors: usize,
    pub unproven_behaviors: usize,
    pub behavior_proof_ratio: f64,
    pub functions_analyzed: usize,
    pub incomplete_change_count: usize,
    pub cross_boundary_flow_count: usize,
    pub surviving_semantic_mutants: usize,
    pub total_semantic_mutants: usize,
}

impl ProofSummary {
    pub fn empty() -> Self {
        Self {
            total_behaviors: 0,
            proven_behaviors: 0,
            violated_behaviors: 0,
            unproven_behaviors: 0,
            behavior_proof_ratio: 0.0,
            functions_analyzed: 0,
            incomplete_change_count: 0,
            cross_boundary_flow_count: 0,
            surviving_semantic_mutants: 0,
            total_semantic_mutants: 0,
        }
    }
}

/// Configuration for the proof engine.
#[derive(Debug, Clone)]
pub struct ProofEngineConfig {
    pub behavior: BehaviorConfig,
    pub completeness: CompletenessConfig,
    pub cross_boundary: CrossBoundaryConfig,
    pub semantic_mutation: SemanticMutationConfig,
    pub max_symbols: usize,
    pub enable_constraint_propagation: bool,
    pub enable_semantic_mutation: bool,
    pub enable_cochange: bool,
    pub enable_cross_boundary: bool,
}

impl Default for ProofEngineConfig {
    fn default() -> Self {
        Self {
            behavior: BehaviorConfig::default(),
            completeness: CompletenessConfig::default(),
            cross_boundary: CrossBoundaryConfig::default(),
            semantic_mutation: SemanticMutationConfig::default(),
            max_symbols: 200,
            enable_constraint_propagation: true,
            enable_semantic_mutation: true,
            enable_cochange: true,
            enable_cross_boundary: true,
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Engine entry point
// ═══════════════════════════════════════════════════════════════════════════

/// Run the unified proof engine across all five engines.
///
/// - `graph`: the symbol graph
/// - `contract_store`: inferred contracts for contract propagation
/// - `cochange`: historical co-change matrix
/// - `changed_symbols`: symbols in the current diff (empty = full project)
/// - `embed_fn`: optional embedding function for semantic mutation
/// - `test_sources`: test file sources for semantic mutation checking
/// - `config`: engine configuration
pub fn run_proof_engine(
    graph: &Graph,
    contract_store: &ContractStore,
    cochange: &CochangeMatrix,
    changed_symbols: &[u64],
    embed_fn: Option<&EmbedFn>,
    test_sources: &[&str],
    config: &ProofEngineConfig,
) -> ProofLedger {
    let symbols = collect_target_symbols(graph, changed_symbols, config.max_symbols);

    // ─── Engine 1: Behavior Extraction ───────────────────────────────
    let mut symbol_proofs: HashMap<u64, BehaviorMap> = HashMap::new();

    for &(hash, ref source, lang) in &symbols {
        let map = behavior::extract_behaviors(source, lang, hash, &config.behavior);
        if !map.behaviors.is_empty() {
            symbol_proofs.insert(hash, map);
        }
    }

    // ─── Engine 2: Constraint Propagation ────────────────────────────
    if config.enable_constraint_propagation {
        propagate_constraints(&mut symbol_proofs, contract_store, graph);
    }

    // ─── Engine 3: Semantic Mutation ─────────────────────────────────
    let semantic_mutants = if config.enable_semantic_mutation {
        if let Some(embed) = embed_fn {
            let mut all_mutants = Vec::new();
            for (&hash, bmap) in &symbol_proofs {
                let lang = symbols.iter()
                    .find(|(h, _, _)| *h == hash)
                    .map(|(_, _, l)| *l)
                    .unwrap_or(Language::Python);

                let mutants = semantic_mutation::generate_semantic_mutants(
                    &bmap.behaviors,
                    hash,
                    embed,
                    test_sources,
                    lang,
                    &config.semantic_mutation,
                );
                all_mutants.extend(mutants);
            }
            all_mutants
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    // ─── Engine 4: Co-change Completeness ────────────────────────────
    let incomplete_changes = if config.enable_cochange && !changed_symbols.is_empty() {
        let result = cochange_completeness::check_completeness(
            changed_symbols,
            cochange,
            graph,
            &config.completeness,
        );
        result.incomplete_changes
    } else {
        Vec::new()
    };

    // ─── Engine 5: Cross-boundary Taint ──────────────────────────────
    let cross_boundary_flows = if config.enable_cross_boundary {
        let result = cross_boundary::trace_cross_boundary(graph, &config.cross_boundary);
        result.flows
    } else {
        Vec::new()
    };

    // ─── Aggregate ───────────────────────────────────────────────────
    let summary = build_summary(
        &symbol_proofs,
        &incomplete_changes,
        &cross_boundary_flows,
        &semantic_mutants,
    );

    ProofLedger {
        symbol_proofs,
        incomplete_changes,
        cross_boundary_flows,
        semantic_mutants,
        summary,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Engine 2: Constraint Propagation
// ═══════════════════════════════════════════════════════════════════════════

fn propagate_constraints(
    symbol_proofs: &mut HashMap<u64, BehaviorMap>,
    contract_store: &ContractStore,
    graph: &Graph,
) {
    let contract_cache: HashMap<u64, AnnotatedContract> = {
        let all = contract_store.all();
        all.into_iter().map(|c| (c.symbol_hash, c)).collect()
    };

    let callee_name_to_hash: HashMap<String, u64> = contract_cache
        .iter()
        .map(|(&hash, c)| (c.symbol_name.clone(), hash))
        .collect();

    let keys: Vec<u64> = symbol_proofs.keys().copied().collect();

    for hash in keys {
        let bmap = match symbol_proofs.get(&hash) {
            Some(m) => m.clone(),
            None => continue,
        };

        let source = match graph.get(hash) {
            Some(s) => s.source(),
            None => continue,
        };

        if source.is_empty() {
            continue;
        }

        let file_path = graph.get(hash)
            .and_then(|s| graph.file_path(s.file_id))
            .unwrap_or_default();
        let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path))
            .unwrap_or(Language::Python);

        let own_contract = contract_cache.get(&hash);

        let mut updated_behaviors = bmap.behaviors.clone();

        for behavior in &mut updated_behaviors {
            let status = evaluate_behavior(
                behavior,
                &source,
                lang,
                own_contract,
                &contract_cache,
                &callee_name_to_hash,
            );
            behavior.proof_status = status;
        }

        if let Some(map) = symbol_proofs.get_mut(&hash) {
            map.behaviors = updated_behaviors;
        }
    }
}

fn evaluate_behavior(
    behavior: &Behavior,
    source: &str,
    lang: Language,
    own_contract: Option<&AnnotatedContract>,
    callee_contracts: &HashMap<u64, AnnotatedContract>,
    callee_name_to_hash: &HashMap<String, u64>,
) -> BehaviorProofStatus {
    let has_throw = behavior.effects.iter().any(|e| matches!(e, PathEffect::Throw { .. }));

    if has_throw {
        if let Some(contract) = own_contract {
            let has_never_panics = contract.postconditions.iter().any(|p| {
                matches!(p.condition, crate::contract::Postcondition::NeverPanics)
            });
            if has_never_panics {
                return BehaviorProofStatus::Violated;
            }
        }
    }

    let calls_on_path: Vec<&str> = behavior.effects.iter().filter_map(|e| {
        if let PathEffect::Call { callee, .. } = e {
            Some(callee.as_str())
        } else {
            None
        }
    }).collect();

    let mut has_unverified_call = false;

    for callee_name in &calls_on_path {
        if let Some(&callee_hash) = callee_name_to_hash.get(*callee_name) {
            if let Some(callee_contract) = callee_contracts.get(&callee_hash) {
                if !callee_contract.preconditions.is_empty() {
                    let result = smt::verify_contract_smt_full(
                        callee_contract,
                        source,
                        lang,
                        callee_contracts,
                        callee_name_to_hash,
                    );

                    match result {
                        SmtResult::Violated { .. } => {
                            return BehaviorProofStatus::Violated;
                        }
                        SmtResult::Unknown { .. } => {
                            has_unverified_call = true;
                        }
                        SmtResult::Proven { .. } => {}
                    }
                }
            }
        } else {
            has_unverified_call = true;
        }
    }

    if let Some(contract) = own_contract {
        if !contract.preconditions.is_empty() || !contract.postconditions.is_empty() {
            let result = smt::verify_contract_smt_full(
                contract,
                source,
                lang,
                callee_contracts,
                callee_name_to_hash,
            );

            match result {
                SmtResult::Proven { .. } if !has_unverified_call => {
                    return BehaviorProofStatus::Proven;
                }
                SmtResult::Violated { .. } => {
                    return BehaviorProofStatus::Violated;
                }
                _ => {}
            }
        }
    }

    if !has_unverified_call && calls_on_path.is_empty() && behavior.effects.len() <= 2 {
        return BehaviorProofStatus::Proven;
    }

    BehaviorProofStatus::Unproven
}

// ═══════════════════════════════════════════════════════════════════════════
// Symbol collection
// ═══════════════════════════════════════════════════════════════════════════

fn collect_target_symbols(
    graph: &Graph,
    changed_symbols: &[u64],
    max: usize,
) -> Vec<(u64, String, Language)> {
    let mut targets = Vec::new();

    let symbols = if changed_symbols.is_empty() {
        graph.all_symbols()
    } else {
        changed_symbols.iter()
            .filter_map(|h| graph.get(*h).map(|s| s.clone()))
            .collect()
    };

    for sym in &symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let source = sym.source();
        if source.is_empty() {
            continue;
        }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path))
            .unwrap_or(Language::Python);

        targets.push((sym.hash, source, lang));

        if targets.len() >= max {
            break;
        }
    }

    targets
}

// ═══════════════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════════════

fn build_summary(
    symbol_proofs: &HashMap<u64, BehaviorMap>,
    incomplete: &[IncompleteChange],
    flows: &[CrossBoundaryFlow],
    mutants: &[SemanticMutant],
) -> ProofSummary {
    let mut total = 0;
    let mut proven = 0;
    let mut violated = 0;
    let mut unproven = 0;

    for map in symbol_proofs.values() {
        total += map.total();
        proven += map.proven_count();
        violated += map.violated_count();
        unproven += map.unproven_count();
    }

    let ratio = if total > 0 { proven as f64 / total as f64 } else { 0.0 };

    ProofSummary {
        total_behaviors: total,
        proven_behaviors: proven,
        violated_behaviors: violated,
        unproven_behaviors: unproven,
        behavior_proof_ratio: ratio,
        functions_analyzed: symbol_proofs.len(),
        incomplete_change_count: incomplete.len(),
        cross_boundary_flow_count: flows.len(),
        surviving_semantic_mutants: semantic_mutation::surviving_count(mutants),
        total_semantic_mutants: mutants.len(),
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::graph::Graph;
    use wrkr_core::symbol::Symbol;

    #[test]
    fn proof_engine_on_empty_graph() {
        let graph = Graph::new(64);
        let store = ContractStore::new();
        let cochange = CochangeMatrix::new();
        let config = ProofEngineConfig::default();

        let ledger = run_proof_engine(&graph, &store, &cochange, &[], None, &[], &config);

        assert_eq!(ledger.summary.functions_analyzed, 0);
        assert_eq!(ledger.summary.total_behaviors, 0);
        assert!(ledger.incomplete_changes.is_empty());
        assert!(ledger.cross_boundary_flows.is_empty());
    }

    #[test]
    fn proof_engine_with_simple_function() {
        let graph = Graph::new(64);
        let fid = graph.register_file("src/test.py");
        let mut sym = Symbol::new(
            "validate".into(),
            "test::validate".into(),
            Kind::Function,
            fid, 1, 10,
        );
        sym.set_source("def validate(x):\n    if x > 0:\n        return x\n    else:\n        return -1\n");
        let hash = sym.hash;
        graph.insert(sym);

        let store = ContractStore::new();
        let cochange = CochangeMatrix::new();
        let config = ProofEngineConfig {
            enable_semantic_mutation: false,
            enable_cochange: false,
            enable_cross_boundary: false,
            ..Default::default()
        };

        let ledger = run_proof_engine(
            &graph, &store, &cochange, &[hash], None, &[], &config,
        );

        assert_eq!(ledger.summary.functions_analyzed, 1);
        assert!(ledger.summary.total_behaviors >= 2,
            "if/else should yield at least 2 behaviors, got {}", ledger.summary.total_behaviors);
    }

    #[test]
    fn proof_summary_aggregation() {
        let summary = ProofSummary::empty();
        assert_eq!(summary.behavior_proof_ratio, 0.0);
        assert_eq!(summary.functions_analyzed, 0);
    }
}
