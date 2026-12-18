//! Co-change Intelligence (Layer 2)
//!
//! Tracks which symbols and files change together over time.
//! Feeds into the Resolver to boost co-change tier scores.
//! Stored as a sparse matrix on disk at `.wrkr/cochange.json`.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Sparse co-change matrix: maps (symbol_a, symbol_b) to change count.
/// Only stores the canonical pair (min, max) to avoid duplication.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CochangeMatrix {
    pub pairs: HashMap<String, u32>,
    pub file_pairs: HashMap<String, HashMap<String, u32>>,
    pub hotspots: HashMap<u64, u32>,
    pub version: u32,
}

impl CochangeMatrix {
    pub fn new() -> Self {
        Self::default()
    }

    fn canonical_key(a: u64, b: u64) -> String {
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        format!("{}:{}", lo, hi)
    }

    pub fn record_symbol_cochange(&mut self, a: u64, b: u64) {
        if a == b { return; }
        let key = Self::canonical_key(a, b);
        *self.pairs.entry(key).or_default() += 1;
        *self.hotspots.entry(a).or_default() += 1;
        *self.hotspots.entry(b).or_default() += 1;
        self.version += 1;
    }

    pub fn record_file_cochange(&mut self, a: &str, b: &str) {
        if a == b { return; }
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        *self.file_pairs.entry(lo.to_string()).or_default()
            .entry(hi.to_string()).or_default() += 1;
    }

    pub fn symbol_cochange_count(&self, a: u64, b: u64) -> u32 {
        let key = Self::canonical_key(a, b);
        self.pairs.get(&key).copied().unwrap_or(0)
    }

    pub fn top_cochanges(&self, hash: u64, limit: usize) -> Vec<(u64, u32)> {
        let mut results: Vec<(u64, u32)> = Vec::new();
        for (key, &count) in &self.pairs {
            let parts: Vec<&str> = key.split(':').collect();
            if parts.len() != 2 { continue; }
            let a: u64 = parts[0].parse().unwrap_or(0);
            let b: u64 = parts[1].parse().unwrap_or(0);
            if a == hash {
                results.push((b, count));
            } else if b == hash {
                results.push((a, count));
            }
        }
        results.sort_by(|a, b| b.1.cmp(&a.1));
        results.truncate(limit);
        results
    }

    pub fn cochanging_files(&self, file: &str, limit: usize) -> Vec<(String, u32)> {
        let mut results: Vec<(String, u32)> = Vec::new();
        for (a, inner) in &self.file_pairs {
            if a == file {
                for (b, &count) in inner {
                    results.push((b.clone(), count));
                }
            }
            for (b, &count) in inner {
                if b == file {
                    results.push((a.clone(), count));
                }
            }
        }
        results.sort_by(|a, b| b.1.cmp(&a.1));
        results.dedup_by(|a, b| a.0 == b.0);
        results.truncate(limit);
        results
    }

    pub fn hottest(&self, limit: usize) -> Vec<(u64, u32)> {
        let mut sorted: Vec<(u64, u32)> = self.hotspots.iter()
            .map(|(&h, &c)| (h, c))
            .collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1));
        sorted.truncate(limit);
        sorted
    }

    pub fn decay(&mut self, factor: f32) {
        self.pairs.retain(|_, count| {
            *count = (*count as f32 * factor) as u32;
            *count > 0
        });
        for inner in self.file_pairs.values_mut() {
            inner.retain(|_, count| {
                *count = (*count as f32 * factor) as u32;
                *count > 0
            });
        }
        self.file_pairs.retain(|_, inner| !inner.is_empty());
        self.hotspots.retain(|_, count| {
            *count = (*count as f32 * factor) as u32;
            *count > 0
        });
    }
}

const COCHANGE_FILE: &str = ".wrkr/cochange.json";

pub fn cochange_path(project_root: &Path) -> PathBuf {
    project_root.join(COCHANGE_FILE)
}

pub fn load_cochange(project_root: &Path) -> CochangeMatrix {
    let path = cochange_path(project_root);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => CochangeMatrix::default(),
    }
}

pub fn save_cochange(project_root: &Path, matrix: &CochangeMatrix) -> std::io::Result<()> {
    let path = cochange_path(project_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string(matrix)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

/// Process a set of changed files/symbols from a delta and update the co-change matrix.
pub fn cochange_from_delta(
    changed_files: &[String],
    changed_symbols: &[u64],
    matrix: &mut CochangeMatrix,
) {
    for i in 0..changed_files.len() {
        for j in (i + 1)..changed_files.len() {
            matrix.record_file_cochange(&changed_files[i], &changed_files[j]);
        }
    }
    for i in 0..changed_symbols.len() {
        for j in (i + 1)..changed_symbols.len() {
            matrix.record_symbol_cochange(changed_symbols[i], changed_symbols[j]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_and_lookup() {
        let mut m = CochangeMatrix::new();
        m.record_symbol_cochange(10, 20);
        m.record_symbol_cochange(10, 20);
        m.record_symbol_cochange(10, 30);
        assert_eq!(m.symbol_cochange_count(10, 20), 2);
        assert_eq!(m.symbol_cochange_count(20, 10), 2);
        assert_eq!(m.symbol_cochange_count(10, 30), 1);
    }

    #[test]
    fn top_cochanges_ordering() {
        let mut m = CochangeMatrix::new();
        for _ in 0..5 { m.record_symbol_cochange(1, 2); }
        for _ in 0..3 { m.record_symbol_cochange(1, 3); }
        m.record_symbol_cochange(1, 4);
        let top = m.top_cochanges(1, 2);
        assert_eq!(top.len(), 2);
        assert_eq!(top[0].0, 2);
        assert_eq!(top[0].1, 5);
    }

    #[test]
    fn decay_removes_zero() {
        let mut m = CochangeMatrix::new();
        m.record_symbol_cochange(1, 2);
        m.decay(0.0);
        assert_eq!(m.symbol_cochange_count(1, 2), 0);
        assert!(m.pairs.is_empty());
    }
}
