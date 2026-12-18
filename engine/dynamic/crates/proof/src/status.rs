use serde::{Deserialize, Serialize};

/// Per-symbol proof state machine.
///
/// ```text
///   Untested ──► Proving ──► Proven ──► Stale ──► Proving ──► ...
///                   │                     │
///                   └──► Failed           └──► Proving ──► Failed / Proven
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProofState {
    Untested,
    Proving,
    Proven,
    Stale,
    Failed,
}

/// Full proof status for a single symbol.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofStatus {
    pub state: ProofState,
    pub source_hash: [u8; 32],
    pub last_tested_ms: u64,
    pub branch_coverage: f32,
    pub mutations_run: u32,
    pub invariants_learned: u32,
    pub crash_count: u32,
    /// The symbol's graph hash (set when registered in the store).
    hash: u64,
}

impl ProofStatus {
    pub fn untested() -> Self {
        Self {
            state: ProofState::Untested,
            source_hash: [0; 32],
            last_tested_ms: 0,
            branch_coverage: 0.0,
            mutations_run: 0,
            invariants_learned: 0,
            crash_count: 0,
            hash: 0,
        }
    }

    pub fn symbol_hash(&self) -> u64 {
        self.hash
    }

    pub fn set_symbol_hash(&mut self, h: u64) {
        self.hash = h;
    }

    pub fn with_hash(source: &str) -> Self {
        let mut s = Self::untested();
        s.source_hash = *blake3::hash(source.as_bytes()).as_bytes();
        s
    }

    pub fn mark_proving(&mut self) {
        self.state = ProofState::Proving;
    }

    pub fn mark_proven(&mut self, coverage: f32, mutations: u32, invariants: u32) {
        self.state = ProofState::Proven;
        self.branch_coverage = coverage;
        self.mutations_run = mutations;
        self.invariants_learned = invariants;
        self.last_tested_ms = now_ms();
    }

    pub fn mark_failed(&mut self, coverage: f32, mutations: u32, crashes: u32) {
        self.state = ProofState::Failed;
        self.branch_coverage = coverage;
        self.mutations_run = mutations;
        self.crash_count = crashes;
        self.last_tested_ms = now_ms();
    }

    /// Check if source changed since last test. If so, transition to Stale.
    pub fn check_stale(&mut self, current_source: &str) -> bool {
        let current = *blake3::hash(current_source.as_bytes()).as_bytes();
        if current != self.source_hash
            && matches!(self.state, ProofState::Proven | ProofState::Failed)
        {
            self.state = ProofState::Stale;
            self.source_hash = current;
            true
        } else {
            false
        }
    }

    /// Mark as stale because a dependency changed (cascade invalidation).
    pub fn mark_cascade_stale(&mut self) {
        if matches!(self.state, ProofState::Proven | ProofState::Failed) {
            self.state = ProofState::Stale;
        }
    }

    pub fn needs_testing(&self) -> bool {
        matches!(self.state, ProofState::Untested | ProofState::Stale)
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lifecycle() {
        let mut s = ProofStatus::with_hash("fn foo() {}");
        assert_eq!(s.state, ProofState::Untested);
        assert!(s.needs_testing());

        s.mark_proving();
        assert_eq!(s.state, ProofState::Proving);
        assert!(!s.needs_testing());

        s.mark_proven(0.85, 1000, 5);
        assert_eq!(s.state, ProofState::Proven);
        assert!(!s.needs_testing());

        assert!(s.check_stale("fn foo() { changed }"));
        assert_eq!(s.state, ProofState::Stale);
        assert!(s.needs_testing());
    }

    #[test]
    fn same_source_not_stale() {
        let mut s = ProofStatus::with_hash("fn bar() {}");
        s.mark_proven(0.9, 500, 3);
        assert!(!s.check_stale("fn bar() {}"));
        assert_eq!(s.state, ProofState::Proven);
    }
}
