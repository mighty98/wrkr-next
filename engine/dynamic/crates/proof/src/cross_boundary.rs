//! Cross-Boundary Taint Engine — traces data flow across service/repo boundaries.
//!
//! Most taint analysis operates within a single codebase. This engine follows
//! taint across `ApiCall`, `EventEmit`, and `SharedType` edges that have
//! `cross_repo` set — meaning the data crosses a service or repository boundary.
//!
//! # Why this matters
//!
//! A function might sanitize all inputs locally, but if it sends unsanitized
//! data to another service via an API call, and that service uses it in a sink,
//! the vulnerability exists in the gap between services. No single-repo scanner
//! can find this. wrkr can, because its graph links symbols across repos.
//!
//! # Algorithm
//!
//! 1. Scan all symbols with outgoing cross-repo edges (ApiCall, EventEmit, SharedType)
//! 2. For each, check if the symbol has unsanitized taint (from TaintSummary annotation)
//! 3. Follow the edge to the target symbol in the other repo
//! 4. Check if the target has sinks in its taint summary
//! 5. Chain crossings to build full end-to-end flows
//! 6. Classify severity based on taint kind and sink type

use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Annotation, EdgeKind, Symbol};
use crate::dataflow::TaintKind;
use std::collections::{HashMap, HashSet};

// ═══════════════════════════════════════════════════════════════════════════
// Public types
// ═══════════════════════════════════════════════════════════════════════════

/// A taint flow that crosses at least one service/repo boundary.
#[derive(Debug, Clone)]
pub struct CrossBoundaryFlow {
    pub source_symbol: u64,
    pub source_name: String,
    pub source_repo: u16,
    pub sink_symbol: u64,
    pub sink_name: String,
    pub sink_repo: u16,
    pub taint_kind: TaintKind,
    pub boundary_crossings: Vec<BoundaryCrossing>,
    pub severity: FlowSeverity,
}

/// A single point where data crosses a service boundary.
#[derive(Debug, Clone)]
pub struct BoundaryCrossing {
    pub from_symbol: u64,
    pub from_name: String,
    pub to_symbol: u64,
    pub to_name: String,
    pub edge_kind: EdgeKind,
    pub from_repo: u16,
    pub to_repo: u16,
    pub sanitized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlowSeverity {
    Critical,
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone)]
pub struct CrossBoundaryConfig {
    pub max_chain_depth: usize,
    pub include_sanitized: bool,
    pub max_flows: usize,
}

impl Default for CrossBoundaryConfig {
    fn default() -> Self {
        Self {
            max_chain_depth: 4,
            include_sanitized: false,
            max_flows: 100,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CrossBoundaryResult {
    pub flows: Vec<CrossBoundaryFlow>,
    pub symbols_scanned: usize,
    pub cross_edges_found: usize,
}

// ═══════════════════════════════════════════════════════════════════════════
// Core analysis
// ═══════════════════════════════════════════════════════════════════════════

/// Trace taint flows that cross repo/service boundaries.
pub fn trace_cross_boundary(
    graph: &Graph,
    config: &CrossBoundaryConfig,
) -> CrossBoundaryResult {
    let all_symbols = graph.all_symbols();
    let mut flows = Vec::new();
    let mut symbols_scanned = 0;
    let mut cross_edges_found = 0;

    let taint_summaries = build_taint_summary_map(&all_symbols);

    for sym in &all_symbols {
        symbols_scanned += 1;

        let source_taint = match taint_summaries.get(&sym.hash) {
            Some(ts) if !ts.sanitized && !ts.cwes.is_empty() => ts,
            Some(ts) if !ts.sinks.is_empty() => ts,
            _ => continue,
        };

        for edge in &sym.outgoing {
            if !is_boundary_edge(edge.kind) || edge.cross_repo.is_none() {
                continue;
            }

            cross_edges_found += 1;
            let target_repo = edge.cross_repo.unwrap_or(0);

            if let Some(target_sym) = graph.get(edge.target) {
                let target_taint = taint_summaries.get(&edge.target);

                let has_sink = target_taint.map_or(false, |tt| !tt.sinks.is_empty());
                let target_sanitized = target_taint.map_or(false, |tt| tt.sanitized);

                if !has_sink && !config.include_sanitized {
                    continue;
                }

                let crossing = BoundaryCrossing {
                    from_symbol: sym.hash,
                    from_name: sym.name.clone(),
                    to_symbol: edge.target,
                    to_name: target_sym.name.clone(),
                    edge_kind: edge.kind,
                    from_repo: sym.repo_id,
                    to_repo: target_repo,
                    sanitized: target_sanitized,
                };

                if target_sanitized && !config.include_sanitized {
                    continue;
                }

                let taint_kind = infer_taint_kind(&source_taint.cwes);
                let severity = classify_severity(taint_kind, has_sink, target_sanitized);

                let mut chain = vec![crossing];

                if config.max_chain_depth > 1 {
                    extend_chain(
                        graph,
                        &taint_summaries,
                        edge.target,
                        &mut chain,
                        &mut HashSet::from([sym.hash, edge.target]),
                        config,
                    );
                }

                flows.push(CrossBoundaryFlow {
                    source_symbol: sym.hash,
                    source_name: sym.name.clone(),
                    source_repo: sym.repo_id,
                    sink_symbol: chain.last().map(|c| c.to_symbol).unwrap_or(edge.target),
                    sink_name: chain.last().map(|c| c.to_name.clone()).unwrap_or_else(|| target_sym.name.clone()),
                    sink_repo: chain.last().map(|c| c.to_repo).unwrap_or(target_repo),
                    taint_kind,
                    boundary_crossings: chain,
                    severity,
                });

                if flows.len() >= config.max_flows {
                    break;
                }
            }
        }

        if flows.len() >= config.max_flows {
            break;
        }
    }

    flows.sort_by(|a, b| severity_rank(a.severity).cmp(&severity_rank(b.severity)));

    CrossBoundaryResult {
        flows,
        symbols_scanned,
        cross_edges_found,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Chain extension
// ═══════════════════════════════════════════════════════════════════════════

fn extend_chain(
    graph: &Graph,
    taint_map: &HashMap<u64, TaintSummaryInfo>,
    current: u64,
    chain: &mut Vec<BoundaryCrossing>,
    visited: &mut HashSet<u64>,
    config: &CrossBoundaryConfig,
) {
    if chain.len() >= config.max_chain_depth {
        return;
    }

    let sym = match graph.get(current) {
        Some(s) => s,
        None => return,
    };

    for edge in &sym.outgoing {
        if !is_boundary_edge(edge.kind) {
            continue;
        }
        if visited.contains(&edge.target) {
            continue;
        }

        let target_repo = edge.cross_repo.unwrap_or(sym.repo_id);
        let target_sym = match graph.get(edge.target) {
            Some(s) => s,
            None => continue,
        };

        let target_sanitized = taint_map.get(&edge.target).map_or(false, |tt| tt.sanitized);

        visited.insert(edge.target);

        chain.push(BoundaryCrossing {
            from_symbol: current,
            from_name: sym.name.clone(),
            to_symbol: edge.target,
            to_name: target_sym.name.clone(),
            edge_kind: edge.kind,
            from_repo: sym.repo_id,
            to_repo: target_repo,
            sanitized: target_sanitized,
        });

        if edge.cross_repo.is_some() {
            extend_chain(graph, taint_map, edge.target, chain, visited, config);
        }

        break;
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

struct TaintSummaryInfo {
    cwes: Vec<String>,
    sinks: Vec<String>,
    sanitized: bool,
}

fn build_taint_summary_map(symbols: &[Symbol]) -> HashMap<u64, TaintSummaryInfo> {
    let mut map = HashMap::new();
    for sym in symbols {
        for ann in &sym.annotations {
            if let Annotation::TaintSummary { cwes, sinks, sanitized } = ann {
                map.insert(sym.hash, TaintSummaryInfo {
                    cwes: cwes.clone(),
                    sinks: sinks.clone(),
                    sanitized: *sanitized,
                });
                break;
            }
        }
    }
    map
}

fn is_boundary_edge(kind: EdgeKind) -> bool {
    matches!(kind, EdgeKind::ApiCall | EdgeKind::EventEmit | EdgeKind::SharedType)
}

fn infer_taint_kind(cwes: &[String]) -> TaintKind {
    for cwe in cwes {
        match cwe.as_str() {
            "CWE-89" => return TaintKind::Database,
            "CWE-78" | "CWE-77" => return TaintKind::CommandArg,
            "CWE-79" => return TaintKind::UserInput,
            "CWE-22" | "CWE-73" => return TaintKind::FileSystem,
            "CWE-918" | "CWE-611" => return TaintKind::Network,
            "CWE-502" => return TaintKind::Deserialized,
            _ => {}
        }
    }
    TaintKind::UserInput
}

fn classify_severity(kind: TaintKind, has_sink: bool, sanitized: bool) -> FlowSeverity {
    if sanitized {
        return FlowSeverity::Low;
    }
    if !has_sink {
        return FlowSeverity::Medium;
    }
    match kind {
        TaintKind::CommandArg | TaintKind::Database => FlowSeverity::Critical,
        TaintKind::FileSystem | TaintKind::Network | TaintKind::Deserialized => FlowSeverity::High,
        TaintKind::UserInput | TaintKind::Environment => FlowSeverity::High,
    }
}

fn severity_rank(s: FlowSeverity) -> u8 {
    match s {
        FlowSeverity::Critical => 0,
        FlowSeverity::High => 1,
        FlowSeverity::Medium => 2,
        FlowSeverity::Low => 3,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_graph_yields_no_flows() {
        let graph = Graph::new(64);
        let config = CrossBoundaryConfig::default();
        let result = trace_cross_boundary(&graph, &config);
        assert!(result.flows.is_empty());
        assert_eq!(result.cross_edges_found, 0);
    }

    #[test]
    fn severity_ordering() {
        assert!(severity_rank(FlowSeverity::Critical) < severity_rank(FlowSeverity::High));
        assert!(severity_rank(FlowSeverity::High) < severity_rank(FlowSeverity::Medium));
        assert!(severity_rank(FlowSeverity::Medium) < severity_rank(FlowSeverity::Low));
    }

    #[test]
    fn taint_kind_inference() {
        assert!(matches!(infer_taint_kind(&["CWE-89".into()]), TaintKind::Database));
        assert!(matches!(infer_taint_kind(&["CWE-78".into()]), TaintKind::CommandArg));
        assert!(matches!(infer_taint_kind(&["CWE-79".into()]), TaintKind::UserInput));
        assert!(matches!(infer_taint_kind(&["CWE-22".into()]), TaintKind::FileSystem));
        assert!(matches!(infer_taint_kind(&[]), TaintKind::UserInput));
    }

    #[test]
    fn boundary_edge_detection() {
        assert!(is_boundary_edge(EdgeKind::ApiCall));
        assert!(is_boundary_edge(EdgeKind::EventEmit));
        assert!(is_boundary_edge(EdgeKind::SharedType));
        assert!(!is_boundary_edge(EdgeKind::Call));
        assert!(!is_boundary_edge(EdgeKind::Import));
    }
}
