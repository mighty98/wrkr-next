//! Co-change Completeness Engine — detects incomplete changes.
//!
//! When symbols historically change together (high co-change count), but a
//! diff only modifies one of them, this engine flags the missing partner.
//! This catches a class of bugs that no static analysis can find: the code
//! is individually correct, but the change is incomplete.
//!
//! # Algorithm
//!
//! 1. For each changed symbol, query its top co-change partners
//! 2. Filter partners not in the changed set
//! 3. Compute confidence: co-change count / total changes of the symbol
//! 4. Enrich with the graph edge type for explainability
//! 5. Compute transitive closure: if A→B and B→C are co-changes,
//!    and only A changed, flag both B and C

use crate::cochange::CochangeMatrix;
use wrkr_core::graph::Graph;
use wrkr_core::symbol::EdgeKind;
use std::collections::{HashMap, HashSet, VecDeque};

// ═══════════════════════════════════════════════════════════════════════════
// Public types
// ═══════════════════════════════════════════════════════════════════════════

/// A symbol that historically co-changes with a modified symbol but is
/// missing from the current diff.
#[derive(Debug, Clone)]
pub struct IncompleteChange {
    pub changed_symbol: u64,
    pub expected_cochange: u64,
    pub changed_name: String,
    pub expected_name: String,
    pub cochange_count: u32,
    /// co-change count / hotspot count of the changed symbol.
    pub confidence: f32,
    /// The graph edge connecting them (if any).
    pub relationship: Option<EdgeKind>,
    /// How many transitive hops from a directly changed symbol.
    pub depth: u32,
}

#[derive(Debug, Clone)]
pub struct CompletenessConfig {
    pub min_confidence: f32,
    pub min_cochange_count: u32,
    pub max_transitive_depth: u32,
    pub transitive_confidence_decay: f32,
    pub max_results: usize,
}

impl Default for CompletenessConfig {
    fn default() -> Self {
        Self {
            min_confidence: 0.5,
            min_cochange_count: 3,
            max_transitive_depth: 2,
            transitive_confidence_decay: 0.6,
            max_results: 50,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CompletenessResult {
    pub incomplete_changes: Vec<IncompleteChange>,
    pub symbols_checked: usize,
    pub partners_evaluated: usize,
}

// ═══════════════════════════════════════════════════════════════════════════
// Core analysis
// ═══════════════════════════════════════════════════════════════════════════

/// Check whether a set of changed symbols is complete with respect to
/// historical co-change patterns.
pub fn check_completeness(
    changed_symbols: &[u64],
    matrix: &CochangeMatrix,
    graph: &Graph,
    config: &CompletenessConfig,
) -> CompletenessResult {
    let changed_set: HashSet<u64> = changed_symbols.iter().copied().collect();
    let mut all_incomplete: Vec<IncompleteChange> = Vec::new();
    let mut partners_evaluated = 0;

    let mut direct_missing: HashMap<u64, (u64, u32, f32)> = HashMap::new();

    for &changed in changed_symbols {
        let top = matrix.top_cochanges(changed, 20);
        let hotspot_count = matrix.hotspots.get(&changed).copied().unwrap_or(1).max(1);

        for (partner, count) in &top {
            partners_evaluated += 1;

            if changed_set.contains(partner) {
                continue;
            }
            if *count < config.min_cochange_count {
                continue;
            }

            let confidence = *count as f32 / hotspot_count as f32;
            if confidence < config.min_confidence {
                continue;
            }

            let existing = direct_missing.get(partner);
            if existing.map_or(true, |(_, _, c)| confidence > *c) {
                direct_missing.insert(*partner, (changed, *count, confidence));
            }
        }
    }

    for (expected, (changed, count, confidence)) in &direct_missing {
        let relationship = find_edge_kind(graph, *changed, *expected);
        let changed_name = symbol_name(graph, *changed);
        let expected_name = symbol_name(graph, *expected);

        all_incomplete.push(IncompleteChange {
            changed_symbol: *changed,
            expected_cochange: *expected,
            changed_name,
            expected_name,
            cochange_count: *count,
            confidence: *confidence,
            relationship,
            depth: 1,
        });
    }

    if config.max_transitive_depth > 1 {
        let transitive = compute_transitive(
            &direct_missing,
            &changed_set,
            matrix,
            graph,
            config,
        );
        all_incomplete.extend(transitive);
    }

    all_incomplete.sort_by(|a, b| b.confidence.partial_cmp(&a.confidence).unwrap_or(std::cmp::Ordering::Equal));
    all_incomplete.truncate(config.max_results);

    CompletenessResult {
        incomplete_changes: all_incomplete,
        symbols_checked: changed_symbols.len(),
        partners_evaluated,
    }
}

/// Check completeness using file paths instead of symbol hashes.
pub fn check_file_completeness(
    changed_files: &[String],
    matrix: &CochangeMatrix,
    config: &CompletenessConfig,
) -> Vec<(String, String, u32, f32)> {
    let changed_set: HashSet<&str> = changed_files.iter().map(|s| s.as_str()).collect();
    let mut results = Vec::new();

    for file in changed_files {
        let partners = matrix.cochanging_files(file, 20);

        for (partner, count) in &partners {
            if changed_set.contains(partner.as_str()) {
                continue;
            }
            if *count < config.min_cochange_count {
                continue;
            }

            let total = changed_files.len().max(1) as f32;
            let confidence = *count as f32 / total;
            if confidence < config.min_confidence {
                continue;
            }

            results.push((file.clone(), partner.clone(), *count, confidence));
        }
    }

    results.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap_or(std::cmp::Ordering::Equal));
    results.truncate(config.max_results);
    results
}

// ═══════════════════════════════════════════════════════════════════════════
// Transitive closure
// ═══════════════════════════════════════════════════════════════════════════

fn compute_transitive(
    direct_missing: &HashMap<u64, (u64, u32, f32)>,
    changed_set: &HashSet<u64>,
    matrix: &CochangeMatrix,
    graph: &Graph,
    config: &CompletenessConfig,
) -> Vec<IncompleteChange> {
    let mut results = Vec::new();
    let mut visited: HashSet<u64> = changed_set.clone();
    for k in direct_missing.keys() {
        visited.insert(*k);
    }

    let mut queue: VecDeque<(u64, u64, f32, u32)> = VecDeque::new();
    for (&missing, &(changed, _, confidence)) in direct_missing {
        queue.push_back((missing, changed, confidence, 1));
    }

    while let Some((current, origin, parent_conf, depth)) = queue.pop_front() {
        if depth >= config.max_transitive_depth {
            continue;
        }

        let top = matrix.top_cochanges(current, 10);
        let hotspot = matrix.hotspots.get(&current).copied().unwrap_or(1).max(1);

        for (partner, count) in &top {
            if visited.contains(partner) {
                continue;
            }
            if *count < config.min_cochange_count {
                continue;
            }

            let local_conf = *count as f32 / hotspot as f32;
            let transitive_conf = parent_conf * local_conf * config.transitive_confidence_decay;

            if transitive_conf < config.min_confidence * 0.5 {
                continue;
            }

            visited.insert(*partner);

            let relationship = find_edge_kind(graph, current, *partner);

            results.push(IncompleteChange {
                changed_symbol: origin,
                expected_cochange: *partner,
                changed_name: symbol_name(graph, origin),
                expected_name: symbol_name(graph, *partner),
                cochange_count: *count,
                confidence: transitive_conf,
                relationship,
                depth: depth + 1,
            });

            queue.push_back((*partner, origin, transitive_conf, depth + 1));
        }
    }

    results
}

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

fn find_edge_kind(graph: &Graph, from: u64, to: u64) -> Option<EdgeKind> {
    if let Some(sym) = graph.get(from) {
        for edge in &sym.outgoing {
            if edge.target == to {
                return Some(edge.kind);
            }
        }
        for edge in &sym.incoming {
            if edge.target == to {
                return Some(edge.kind);
            }
        }
    }
    None
}

fn symbol_name(graph: &Graph, hash: u64) -> String {
    graph.get(hash).map(|s| s.name.clone()).unwrap_or_else(|| format!("#{:x}", hash))
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    fn make_matrix() -> CochangeMatrix {
        let mut m = CochangeMatrix::new();
        m.record_symbol_cochange(1, 2);
        m.record_symbol_cochange(1, 2);
        m.record_symbol_cochange(1, 2);
        m.record_symbol_cochange(1, 2);
        m.record_symbol_cochange(1, 2);
        m.record_symbol_cochange(2, 3);
        m.record_symbol_cochange(2, 3);
        m.record_symbol_cochange(2, 3);
        m.record_symbol_cochange(2, 3);
        m
    }

    #[test]
    fn detects_missing_cochange_partner() {
        let matrix = make_matrix();
        let graph = Graph::new(64);
        let config = CompletenessConfig {
            min_confidence: 0.3,
            min_cochange_count: 3,
            ..Default::default()
        };

        let result = check_completeness(&[1], &matrix, &graph, &config);
        assert!(!result.incomplete_changes.is_empty(),
            "should detect that symbol 2 is missing");

        let found = result.incomplete_changes.iter().any(|ic| ic.expected_cochange == 2);
        assert!(found, "should flag symbol 2 as expected co-change");
    }

    #[test]
    fn no_false_positive_when_both_changed() {
        let matrix = make_matrix();
        let graph = Graph::new(64);
        let config = CompletenessConfig {
            min_confidence: 0.3,
            min_cochange_count: 3,
            ..Default::default()
        };

        let result = check_completeness(&[1, 2], &matrix, &graph, &config);
        let false_flags: Vec<_> = result.incomplete_changes.iter()
            .filter(|ic| ic.expected_cochange == 1 || ic.expected_cochange == 2)
            .collect();
        assert!(false_flags.is_empty(), "should not flag symbols that are both in the changed set");
    }

    #[test]
    fn transitive_detection() {
        let matrix = make_matrix();
        let graph = Graph::new(64);
        let config = CompletenessConfig {
            min_confidence: 0.1,
            min_cochange_count: 2,
            max_transitive_depth: 2,
            transitive_confidence_decay: 0.8,
            max_results: 50,
        };

        let result = check_completeness(&[1], &matrix, &graph, &config);
        let has_transitive = result.incomplete_changes.iter().any(|ic| ic.depth > 1);
        assert!(has_transitive, "should detect transitive co-change (1→2→3)");
    }
}
