use std::collections::BinaryHeap;
use std::cmp::Ordering;
use std::time::SystemTime;

/// Priority for what gets fuzzed next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FuzzPriority {
    /// LLM-generated code (highest priority — untrusted).
    LlmGenerated = 4,
    /// Freshly edited by developer.
    DeveloperEdit = 3,
    /// Stale: source changed since last proof.
    Stale = 2,
    /// Never tested.
    Untested = 1,
    /// Background re-check.
    Background = 0,
}

impl PartialOrd for FuzzPriority {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for FuzzPriority {
    fn cmp(&self, other: &Self) -> Ordering {
        (*self as u8).cmp(&(*other as u8))
    }
}

/// A task in the fuzz queue.
#[derive(Debug, Clone)]
pub struct FuzzTask {
    pub symbol_hash: u64,
    pub priority: FuzzPriority,
    pub queued_at: u64,
}

impl PartialEq for FuzzTask {
    fn eq(&self, other: &Self) -> bool {
        self.symbol_hash == other.symbol_hash
    }
}

impl Eq for FuzzTask {}

impl PartialOrd for FuzzTask {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for FuzzTask {
    fn cmp(&self, other: &Self) -> Ordering {
        self.priority.cmp(&other.priority)
            .then_with(|| other.queued_at.cmp(&self.queued_at))
    }
}

/// Priority-queue scheduler for fuzz tasks.
pub struct ProofScheduler {
    queue: BinaryHeap<FuzzTask>,
    in_flight: std::collections::HashSet<u64>,
}

impl ProofScheduler {
    pub fn new() -> Self {
        Self {
            queue: BinaryHeap::new(),
            in_flight: std::collections::HashSet::new(),
        }
    }

    pub fn enqueue(&mut self, symbol_hash: u64, priority: FuzzPriority) {
        if self.in_flight.contains(&symbol_hash) {
            return;
        }
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        self.queue.push(FuzzTask {
            symbol_hash,
            priority,
            queued_at: now,
        });
    }

    /// Enqueue multiple symbols with the same priority.
    pub fn enqueue_batch(&mut self, hashes: &[u64], priority: FuzzPriority) {
        for &h in hashes {
            self.enqueue(h, priority);
        }
    }

    /// Pop the highest-priority task.
    pub fn next(&mut self) -> Option<FuzzTask> {
        while let Some(task) = self.queue.pop() {
            if self.in_flight.insert(task.symbol_hash) {
                return Some(task);
            }
        }
        None
    }

    /// Mark a task as complete (removes from in-flight).
    pub fn complete(&mut self, symbol_hash: u64) {
        self.in_flight.remove(&symbol_hash);
    }

    pub fn pending_count(&self) -> usize {
        self.queue.len()
    }

    pub fn in_flight_count(&self) -> usize {
        self.in_flight.len()
    }

    pub fn is_empty(&self) -> bool {
        self.queue.is_empty() && self.in_flight.is_empty()
    }
}

impl Default for ProofScheduler {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn higher_priority_first() {
        let mut sched = ProofScheduler::new();
        sched.enqueue(1, FuzzPriority::Background);
        sched.enqueue(2, FuzzPriority::LlmGenerated);
        sched.enqueue(3, FuzzPriority::Stale);

        let first = sched.next().unwrap();
        assert_eq!(first.symbol_hash, 2);
        sched.complete(2);

        let second = sched.next().unwrap();
        assert_eq!(second.symbol_hash, 3);
    }

    #[test]
    fn no_duplicates_in_flight() {
        let mut sched = ProofScheduler::new();
        sched.enqueue(1, FuzzPriority::Stale);
        let _ = sched.next(); // now in-flight
        sched.enqueue(1, FuzzPriority::LlmGenerated);
        assert!(sched.next().is_none());
    }

    #[test]
    fn complete_allows_re_enqueue() {
        let mut sched = ProofScheduler::new();
        sched.enqueue(1, FuzzPriority::Stale);
        let _ = sched.next();
        sched.complete(1);
        sched.enqueue(1, FuzzPriority::Background);
        assert!(sched.next().is_some());
    }
}
