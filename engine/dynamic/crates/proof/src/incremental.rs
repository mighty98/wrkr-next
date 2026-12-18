//! Incremental analysis engine.
//!
//! Tracks file-level and symbol-level changes to avoid re-analyzing
//! unchanged code. Only re-runs analyzers on modified symbols and
//! their direct dependents (1-hop cascade), not the entire graph.

use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Tracks what has changed since last analysis.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IncrementalState {
    /// Source hash per symbol at last analysis.
    pub analyzed_hashes: HashMap<u64, u64>,
    /// Timestamp of last full scan (epoch ms).
    pub last_full_scan_ms: u64,
    /// Number of incremental updates since last full scan.
    pub incremental_count: u32,
}

/// Result of an incremental diff.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IncrementalDiff {
    pub changed_symbols: Vec<u64>,
    pub new_symbols: Vec<u64>,
    pub removed_symbols: Vec<u64>,
    pub affected_dependents: Vec<u64>,
    pub total_to_analyze: usize,
    pub skipped: usize,
    pub needs_full_scan: bool,
}

impl IncrementalState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Compute what changed since last analysis.
    pub fn diff(&self, graph: &Graph) -> IncrementalDiff {
        let mut changed = Vec::new();
        let mut new_syms = Vec::new();
        let mut affected = HashSet::new();
        let current_hashes: HashSet<u64> = graph.all_symbols().iter().map(|s| s.hash).collect();

        for sym in graph.all_symbols() {
            if !matches!(sym.kind, Kind::Function | Kind::Method | Kind::Class) {
                continue;
            }
            let source_hash = hash_source(&sym.source());

            match self.analyzed_hashes.get(&sym.hash) {
                None => {
                    new_syms.push(sym.hash);
                    collect_dependents(graph, sym.hash, &mut affected);
                }
                Some(&prev_hash) if prev_hash != source_hash => {
                    changed.push(sym.hash);
                    collect_dependents(graph, sym.hash, &mut affected);
                }
                _ => {} // unchanged
            }
        }

        // Removed symbols
        let removed: Vec<u64> = self
            .analyzed_hashes
            .keys()
            .filter(|h| !current_hashes.contains(h))
            .copied()
            .collect();

        for &h in &removed {
            collect_dependents(graph, h, &mut affected);
        }

        // Don't re-analyze symbols that are already in changed/new
        affected.retain(|h| !changed.contains(h) && !new_syms.contains(h));

        let total = changed.len() + new_syms.len() + affected.len();
        let all_symbols = graph.stats().symbols;
        let skipped = all_symbols.saturating_sub(total);

        // Force full scan if too many changes (>40% of codebase)
        let needs_full = total > all_symbols * 2 / 5;

        IncrementalDiff {
            changed_symbols: changed,
            new_symbols: new_syms,
            removed_symbols: removed,
            affected_dependents: affected.into_iter().collect(),
            total_to_analyze: total,
            skipped,
            needs_full_scan: needs_full,
        }
    }

    /// Update state after analysis.
    pub fn mark_analyzed(&mut self, graph: &Graph) {
        self.analyzed_hashes.clear();
        for sym in graph.all_symbols() {
            if matches!(sym.kind, Kind::Function | Kind::Method | Kind::Class) {
                self.analyzed_hashes
                    .insert(sym.hash, hash_source(&sym.source()));
            }
        }
        self.incremental_count += 1;
    }

    /// Mark specific symbols as analyzed.
    pub fn mark_symbols_analyzed(&mut self, graph: &Graph, symbols: &[u64]) {
        for &hash in symbols {
            if let Some(sym) = graph.get(hash) {
                self.analyzed_hashes
                    .insert(hash, hash_source(&sym.source()));
            }
        }
        self.incremental_count += 1;
    }

    /// Reset to force a full scan.
    pub fn reset(&mut self) {
        self.analyzed_hashes.clear();
        self.incremental_count = 0;
    }
}

fn hash_source(source: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    source.hash(&mut hasher);
    hasher.finish()
}

fn collect_dependents(graph: &Graph, hash: u64, out: &mut HashSet<u64>) {
    if let Some(sym) = graph.get(hash) {
        for edge in &sym.incoming {
            out.insert(edge.target);
        }
    }
}

/// Persist incremental state.
pub fn save_state(state: &IncrementalState, path: &std::path::Path) -> std::io::Result<()> {
    let json = serde_json::to_vec(state)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, json)
}

pub fn load_state(path: &std::path::Path) -> IncrementalState {
    if !path.exists() {
        return IncrementalState::new();
    }
    std::fs::read(path)
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_state_marks_all_new() {
        let state = IncrementalState::new();
        let graph = Graph::new(64);
        let diff = state.diff(&graph);
        assert_eq!(diff.total_to_analyze, 0);
        assert!(!diff.needs_full_scan);
    }

    #[test]
    fn hash_deterministic() {
        let h1 = hash_source("fn foo() {}");
        let h2 = hash_source("fn foo() {}");
        let h3 = hash_source("fn bar() {}");
        assert_eq!(h1, h2);
        assert_ne!(h1, h3);
    }
}
