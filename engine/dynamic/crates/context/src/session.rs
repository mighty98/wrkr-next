use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

/// Tracks the developer's current working session: which files are
/// open, recently edited, and currently dirty (unsaved).
/// This feeds into intent resolution without needing an LLM.
pub struct Session {
    active: HashMap<u32, i64>,
    dirty: HashMap<u32, i64>,
    deadends: Vec<String>,
    /// Snapshot of symbol hashes at last context call, for delta computation
    last_symbol_snapshot: HashMap<u64, u64>,
    /// Timestamp of last context call
    last_context_ms: u64,
    /// Session ID for linking with conversation memory
    pub session_id: String,
    /// How many context calls in this session
    pub context_call_count: u64,
    /// Adaptive retrieval feedback: tracks (times_retrieved, times_used) per symbol.
    /// Symbols consistently retrieved but never used get score decay;
    /// symbols the LLM references that weren't retrieved get boosted.
    retrieval_feedback: HashMap<u64, (u32, u32)>,
}

/// A symbol delta: what changed between two context calls.
#[derive(Debug, Clone, Default)]
pub struct SymbolDelta {
    pub added: Vec<u64>,
    pub removed: Vec<u64>,
    pub modified: Vec<u64>,
    pub since_ms: u64,
}

impl Session {
    pub fn new() -> Self {
        let session_id = format!("s-{}", Self::now());
        Self {
            active: HashMap::new(),
            dirty: HashMap::new(),
            deadends: Vec::new(),
            last_symbol_snapshot: HashMap::new(),
            last_context_ms: 0,
            session_id,
            context_call_count: 0,
            retrieval_feedback: HashMap::new(),
        }
    }

    pub fn mark_active(&mut self, file_id: u32) {
        self.active.insert(file_id, Self::now());
    }

    pub fn mark_dirty(&mut self, file_id: u32) {
        self.dirty.insert(file_id, Self::now());
    }

    pub fn mark_clean(&mut self, file_id: u32) {
        self.dirty.remove(&file_id);
    }

    pub fn is_active_file(&self, file_id: u32) -> bool {
        self.active.contains_key(&file_id)
    }

    pub fn is_dirty_file(&self, file_id: u32) -> bool {
        self.dirty.contains_key(&file_id)
    }

    /// Recency score: higher for recently accessed files.
    /// Returns 0.0 for unknown files, up to 5.0 for very recent.
    pub fn file_recency(&self, file_id: u32) -> f64 {
        let Some(&ts) = self.active.get(&file_id) else {
            return 0.0;
        };
        let age = (Self::now() - ts).max(1) as f64;
        (300.0 / age).min(5.0)
    }

    pub fn add_deadend(&mut self, message: String) {
        self.deadends.push(message);
    }

    pub fn deadends(&self) -> &[String] {
        &self.deadends
    }

    pub fn active_files(&self) -> Vec<u32> {
        self.active.keys().copied().collect()
    }

    /// Take a snapshot of current symbol hashes and compute delta from last call.
    /// `current_symbols` is a map of hash -> content_hash (e.g., from graph).
    pub fn snapshot_and_delta(&mut self, current_symbols: &HashMap<u64, u64>) -> SymbolDelta {
        let since_ms = self.last_context_ms;
        self.context_call_count += 1;
        self.last_context_ms = Self::now() as u64 * 1000;

        if self.last_symbol_snapshot.is_empty() {
            self.last_symbol_snapshot = current_symbols.clone();
            return SymbolDelta {
                since_ms,
                ..Default::default()
            };
        }

        let mut added = Vec::new();
        let mut removed = Vec::new();
        let mut modified = Vec::new();

        for (&hash, &content_hash) in current_symbols {
            match self.last_symbol_snapshot.get(&hash) {
                None => added.push(hash),
                Some(&old_content) if old_content != content_hash => modified.push(hash),
                _ => {}
            }
        }

        for &hash in self.last_symbol_snapshot.keys() {
            if !current_symbols.contains_key(&hash) {
                removed.push(hash);
            }
        }

        self.last_symbol_snapshot = current_symbols.clone();

        SymbolDelta {
            added,
            removed,
            modified,
            since_ms,
        }
    }

    /// Get the timestamp of the last context call.
    pub fn last_context_ms(&self) -> u64 {
        self.last_context_ms
    }

    /// Record that symbols were retrieved for a context query.
    pub fn record_retrieved(&mut self, hashes: &[u64]) {
        for &h in hashes {
            self.retrieval_feedback.entry(h).or_insert((0, 0)).0 += 1;
        }
    }

    /// Record that symbols were actually used/referenced in the LLM response.
    pub fn record_used(&mut self, hashes: &[u64]) {
        for &h in hashes {
            self.retrieval_feedback.entry(h).or_insert((0, 0)).1 += 1;
        }
    }

    /// Get the adaptive usage bias for a symbol.
    /// Returns a multiplier: >1.0 for symbols with high usage rate,
    /// <1.0 for symbols that are frequently retrieved but rarely used.
    /// Returns 1.0 for unknown symbols (no penalty/boost).
    pub fn usage_bias(&self, hash: u64) -> f64 {
        let Some(&(retrieved, used)) = self.retrieval_feedback.get(&hash) else {
            return 1.0;
        };
        if retrieved < 3 {
            return 1.0;
        }
        let usage_rate = used as f64 / retrieved as f64;
        // Map [0.0, 1.0] usage rate to [0.6, 1.4] bias multiplier
        0.6 + usage_rate * 0.8
    }

    fn now() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64
    }
}

impl Default for Session {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_session_is_empty() {
        let s = Session::new();
        assert_eq!(s.active_files().len(), 0);
        assert_eq!(s.deadends().len(), 0);
    }

    #[test]
    fn default_equals_new() {
        let s = Session::default();
        assert_eq!(s.active_files().len(), 0);
    }

    #[test]
    fn mark_active_adds_file() {
        let mut s = Session::new();
        s.mark_active(1);
        s.mark_active(2);
        assert!(s.is_active_file(1));
        assert!(s.is_active_file(2));
        assert!(!s.is_active_file(3));
        let active = s.active_files();
        assert_eq!(active.len(), 2);
        assert!(active.contains(&1));
        assert!(active.contains(&2));
    }

    #[test]
    fn mark_dirty_adds_file() {
        let mut s = Session::new();
        s.mark_dirty(10);
        assert!(s.is_dirty_file(10));
        assert!(!s.is_dirty_file(11));
    }

    #[test]
    fn mark_clean_removes_dirty() {
        let mut s = Session::new();
        s.mark_dirty(5);
        assert!(s.is_dirty_file(5));
        s.mark_clean(5);
        assert!(!s.is_dirty_file(5));
    }

    #[test]
    fn mark_clean_unknown_file_no_op() {
        let mut s = Session::new();
        s.mark_clean(99);
        assert!(!s.is_dirty_file(99));
    }

    #[test]
    fn file_recency_unknown_returns_zero() {
        let s = Session::new();
        assert_eq!(s.file_recency(42), 0.0);
    }

    #[test]
    fn file_recency_known_returns_positive() {
        let mut s = Session::new();
        s.mark_active(7);
        let rec = s.file_recency(7);
        assert!(rec > 0.0, "recent file should have positive recency");
        assert!(rec <= 5.0, "recency capped at 5.0");
    }

    #[test]
    fn add_deadend_stores_message() {
        let mut s = Session::new();
        s.add_deadend("tried approach A".to_string());
        s.add_deadend("tried approach B".to_string());
        let deadends = s.deadends();
        assert_eq!(deadends.len(), 2);
        assert_eq!(deadends[0], "tried approach A");
        assert_eq!(deadends[1], "tried approach B");
    }

    #[test]
    fn active_and_dirty_are_independent() {
        let mut s = Session::new();
        s.mark_active(1);
        s.mark_dirty(2);
        assert!(s.is_active_file(1) && !s.is_dirty_file(1));
        assert!(s.is_dirty_file(2) && !s.is_active_file(2));
        s.mark_active(2);
        s.mark_dirty(1);
        assert!(s.is_active_file(2) && s.is_dirty_file(2));
        assert!(s.is_active_file(1) && s.is_dirty_file(1));
    }
}
