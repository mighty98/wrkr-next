//! Append-only temporal intelligence store.
//!
//! This is the data that makes wrkr uncopyable over time. Every event
//! is appended, never deleted. The store accumulates co-change patterns,
//! proof history, feedback signals, test outcomes, and behavioral data
//! across the entire lifetime of a project.
//!
//! A competitor starting from scratch on the same codebase would need
//! months of accumulated history to match what this store provides.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use parking_lot::RwLock;

/// Event kinds for the temporal log.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    /// Symbol was added/changed/removed
    SymbolChange,
    /// Files changed together in a commit
    Cochange,
    /// Test was run with a result
    TestRun,
    /// Proof status changed (Proven, Failed, Stale)
    ProofTransition,
    /// User accepted/rejected/edited a suggestion
    Feedback,
    /// Coverage measurement
    CoverageSnapshot,
    /// Convention drift detected
    ConventionDrift,
    /// Test generation outcome
    TestGenerated,
    /// Regression detected
    RegressionDetected,
    /// Graph diff against base (PR-level)
    GraphDiff,
}

/// A single temporal event. Append-only, immutable once written.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    /// Monotonic timestamp (ms since epoch)
    pub ts: u64,
    pub kind: EventKind,
    /// Primary symbol hash (if applicable)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<u64>,
    /// File path (if applicable)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    /// Branch name at event time
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// Commit SHA (if applicable)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// Structured payload (event-specific)
    pub data: serde_json::Value,
}

/// Rolling aggregates computed from the temporal log.
/// These are what make intelligence queries fast.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TemporalAggregates {
    /// symbol_hash → number of times it changed
    pub change_frequency: HashMap<u64, u32>,
    /// "fileA::fileB" → cochange count
    pub cochange_counts: HashMap<String, u32>,
    /// symbol_hash → (pass_count, fail_count)
    pub test_outcomes: HashMap<u64, (u32, u32)>,
    /// symbol_hash → last proof state transition timestamp
    pub proof_timeline: HashMap<u64, Vec<(u64, String)>>,
    /// Total events by kind
    pub event_counts: HashMap<String, u64>,
    /// symbol_hash → feedback accept/reject ratio
    pub feedback_ratios: HashMap<u64, (u32, u32)>,
    /// Last computed timestamp
    pub computed_at: u64,
}

/// The temporal store. Append-only log + rolling aggregates.
pub struct TemporalIntelligenceStore {
    log_path: PathBuf,
    aggregates: RwLock<TemporalAggregates>,
    agg_path: PathBuf,
    event_count: RwLock<u64>,
}

impl TemporalIntelligenceStore {
    /// Open or create a temporal store at the given directory.
    pub fn open(dir: &Path) -> Self {
        let _ = std::fs::create_dir_all(dir);
        let log_path = dir.join("temporal.jsonl");
        let agg_path = dir.join("temporal-agg.json");

        let aggregates = if agg_path.exists() {
            match std::fs::read_to_string(&agg_path) {
                Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
                Err(_) => TemporalAggregates::default(),
            }
        } else {
            TemporalAggregates::default()
        };

        let event_count = if log_path.exists() {
            std::fs::read_to_string(&log_path)
                .map(|s| s.lines().count() as u64)
                .unwrap_or(0)
        } else {
            0
        };

        tracing::info!(
            events = event_count,
            path = %dir.display(),
            "temporal store opened"
        );

        Self {
            log_path,
            aggregates: RwLock::new(aggregates),
            agg_path,
            event_count: RwLock::new(event_count),
        }
    }

    /// Append a single event. This is the only write operation.
    pub fn append(&self, event: Event) -> Result<(), String> {
        let line = serde_json::to_string(&event)
            .map_err(|e| format!("serialize: {e}"))?;

        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.log_path)
            .map_err(|e| format!("open log: {e}"))?;

        writeln!(file, "{}", line)
            .map_err(|e| format!("write: {e}"))?;

        // Update rolling aggregates inline
        self.update_aggregates(&event);
        *self.event_count.write() += 1;

        Ok(())
    }

    /// Convenience: record a symbol change event.
    pub fn record_symbol_change(&self, hash: u64, file: &str, branch: Option<&str>, change_type: &str) {
        let _ = self.append(Event {
            ts: now_ms(),
            kind: EventKind::SymbolChange,
            symbol: Some(hash),
            file: Some(file.to_string()),
            branch: branch.map(String::from),
            commit: None,
            data: serde_json::json!({ "change": change_type }),
        });
    }

    /// Convenience: record a cochange pair.
    pub fn record_cochange(&self, file_a: &str, file_b: &str, commit: &str) {
        let _ = self.append(Event {
            ts: now_ms(),
            kind: EventKind::Cochange,
            symbol: None,
            file: None,
            branch: None,
            commit: Some(commit.to_string()),
            data: serde_json::json!({ "a": file_a, "b": file_b }),
        });
    }

    /// Convenience: record a test outcome.
    pub fn record_test_outcome(&self, symbol_hash: u64, passed: bool, duration_ms: u64) {
        let _ = self.append(Event {
            ts: now_ms(),
            kind: EventKind::TestRun,
            symbol: Some(symbol_hash),
            file: None,
            branch: None,
            commit: None,
            data: serde_json::json!({ "passed": passed, "duration_ms": duration_ms }),
        });
    }

    /// Convenience: record feedback on a generated test or suggestion.
    pub fn record_feedback(&self, symbol_hash: Option<u64>, accepted: bool, edited: bool) {
        let _ = self.append(Event {
            ts: now_ms(),
            kind: EventKind::Feedback,
            symbol: symbol_hash,
            file: None,
            branch: None,
            commit: None,
            data: serde_json::json!({ "accepted": accepted, "edited": edited }),
        });
    }

    /// Convenience: record a proof state transition.
    pub fn record_proof_transition(&self, symbol_hash: u64, from: &str, to: &str) {
        let _ = self.append(Event {
            ts: now_ms(),
            kind: EventKind::ProofTransition,
            symbol: Some(symbol_hash),
            file: None,
            branch: None,
            commit: None,
            data: serde_json::json!({ "from": from, "to": to }),
        });
    }

    /// Convenience: record a graph diff summary (PR-level).
    pub fn record_graph_diff(&self, added: usize, removed: usize, changed: usize, branch: &str) {
        let _ = self.append(Event {
            ts: now_ms(),
            kind: EventKind::GraphDiff,
            symbol: None,
            file: None,
            branch: Some(branch.to_string()),
            commit: None,
            data: serde_json::json!({ "added": added, "removed": removed, "changed": changed }),
        });
    }

    /// Get the current rolling aggregates.
    pub fn aggregates(&self) -> TemporalAggregates {
        self.aggregates.read().clone()
    }

    /// Get total event count.
    pub fn event_count(&self) -> u64 {
        *self.event_count.read()
    }

    /// Get change frequency for a symbol (how many times it has changed).
    pub fn symbol_change_frequency(&self, hash: u64) -> u32 {
        self.aggregates.read().change_frequency.get(&hash).copied().unwrap_or(0)
    }

    /// Get the accept/reject ratio for feedback on a symbol.
    /// Returns (accepted, rejected).
    pub fn feedback_ratio(&self, hash: u64) -> (u32, u32) {
        self.aggregates.read().feedback_ratios.get(&hash).copied().unwrap_or((0, 0))
    }

    /// Get cochange count between two files.
    pub fn cochange_count(&self, file_a: &str, file_b: &str) -> u32 {
        let key = cochange_key(file_a, file_b);
        self.aggregates.read().cochange_counts.get(&key).copied().unwrap_or(0)
    }

    /// Query raw events by time range and optional kind filter.
    pub fn query(&self, from_ms: u64, to_ms: u64, kind: Option<EventKind>) -> Vec<Event> {
        let file = match std::fs::File::open(&self.log_path) {
            Ok(f) => f,
            Err(_) => return Vec::new(),
        };
        let reader = std::io::BufReader::new(file);
        let mut results = Vec::new();
        for line in reader.lines().flatten() {
            if let Ok(event) = serde_json::from_str::<Event>(&line) {
                if event.ts >= from_ms && event.ts <= to_ms {
                    if let Some(ref k) = kind {
                        if &event.kind != k {
                            continue;
                        }
                    }
                    results.push(event);
                }
            }
        }
        results
    }

    /// Persist the rolling aggregates to disk.
    pub fn flush_aggregates(&self) -> Result<(), String> {
        let agg = self.aggregates.read().clone();
        let json = serde_json::to_string_pretty(&agg)
            .map_err(|e| format!("serialize: {e}"))?;
        std::fs::write(&self.agg_path, json)
            .map_err(|e| format!("write: {e}"))?;
        Ok(())
    }

    /// Rebuild aggregates from the full log (recovery/migration).
    pub fn rebuild_aggregates(&self) -> Result<(), String> {
        let file = std::fs::File::open(&self.log_path)
            .map_err(|e| format!("open: {e}"))?;
        let reader = std::io::BufReader::new(file);
        let mut agg = TemporalAggregates::default();
        for line in reader.lines().flatten() {
            if let Ok(event) = serde_json::from_str::<Event>(&line) {
                update_agg_with_event(&mut agg, &event);
            }
        }
        agg.computed_at = now_ms();
        *self.aggregates.write() = agg;
        self.flush_aggregates()
    }

    fn update_aggregates(&self, event: &Event) {
        let mut agg = self.aggregates.write();
        update_agg_with_event(&mut agg, event);
    }
}

fn update_agg_with_event(agg: &mut TemporalAggregates, event: &Event) {
    let kind_str = serde_json::to_string(&event.kind).unwrap_or_default().trim_matches('"').to_string();
    *agg.event_counts.entry(kind_str).or_default() += 1;

    match event.kind {
        EventKind::SymbolChange => {
            if let Some(hash) = event.symbol {
                *agg.change_frequency.entry(hash).or_default() += 1;
            }
        }
        EventKind::Cochange => {
            let a = event.data["a"].as_str().unwrap_or("");
            let b = event.data["b"].as_str().unwrap_or("");
            if !a.is_empty() && !b.is_empty() {
                let key = cochange_key(a, b);
                *agg.cochange_counts.entry(key).or_default() += 1;
            }
        }
        EventKind::TestRun => {
            if let Some(hash) = event.symbol {
                let passed = event.data["passed"].as_bool().unwrap_or(false);
                let entry = agg.test_outcomes.entry(hash).or_insert((0, 0));
                if passed { entry.0 += 1; } else { entry.1 += 1; }
            }
        }
        EventKind::ProofTransition => {
            if let Some(hash) = event.symbol {
                let to = event.data["to"].as_str().unwrap_or("unknown").to_string();
                agg.proof_timeline.entry(hash).or_default().push((event.ts, to));
            }
        }
        EventKind::Feedback => {
            if let Some(hash) = event.symbol {
                let accepted = event.data["accepted"].as_bool().unwrap_or(false);
                let entry = agg.feedback_ratios.entry(hash).or_insert((0, 0));
                if accepted { entry.0 += 1; } else { entry.1 += 1; }
            }
        }
        _ => {}
    }

    agg.computed_at = event.ts;
}

/// Canonical key for cochange pairs (sorted to avoid duplicates).
fn cochange_key(a: &str, b: &str) -> String {
    if a <= b { format!("{a}::{b}") } else { format!("{b}::{a}") }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_and_query() {
        let dir = std::env::temp_dir().join("wrkr-temporal-test");
        let _ = std::fs::remove_dir_all(&dir);
        let store = TemporalIntelligenceStore::open(&dir);

        store.record_symbol_change(42, "src/main.rs", Some("main"), "modified");
        store.record_test_outcome(42, true, 100);
        store.record_feedback(Some(42), true, false);
        store.record_cochange("src/a.rs", "src/b.rs", "abc123");

        assert_eq!(store.event_count(), 4);
        assert_eq!(store.symbol_change_frequency(42), 1);
        assert_eq!(store.feedback_ratio(42), (1, 0));
        assert_eq!(store.cochange_count("src/a.rs", "src/b.rs"), 1);
        assert_eq!(store.cochange_count("src/b.rs", "src/a.rs"), 1);

        // Flush and reload
        store.flush_aggregates().unwrap();
        let store2 = TemporalIntelligenceStore::open(&dir);
        assert_eq!(store2.symbol_change_frequency(42), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
