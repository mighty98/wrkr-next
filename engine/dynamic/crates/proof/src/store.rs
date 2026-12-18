use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::status::ProofStatus;

/// A concrete proof that a function misbehaves with a specific input.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Proof {
    pub symbol_hash: u64,
    pub kind: ProofKind,
    pub input: Vec<u8>,
    pub input_display: String,
    pub message: String,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ProofKind {
    Crash,
    Timeout,
    InvariantViolation,
    Vulnerability { cwe: u32 },
}

/// An invariant learned from observing function execution.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LearnedContract {
    pub symbol_hash: u64,
    pub invariants: Vec<Invariant>,
    pub observations: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Invariant {
    ParamRange { param: String, min: i64, max: i64 },
    ParamNonEmpty { param: String },
    ParamNonNull { param: String },
    ParamMaxLength { param: String, max_len: usize },
    ReturnRange { min: i64, max: i64 },
    ReturnNonEmpty,
    NeverPanics,
    AlwaysReturnsOk,
}

/// Thread-safe store for all proof data.
pub struct ProofStore {
    statuses: RwLock<HashMap<u64, ProofStatus>>,
    proofs: RwLock<HashMap<u64, Vec<Proof>>>,
    contracts: RwLock<HashMap<u64, LearnedContract>>,
    /// name -> hash index for interceptor lookups.
    name_index: RwLock<HashMap<String, u64>>,
    /// Symbol hashes that were scheduled from LLM-generated code.
    ai_generated: RwLock<HashSet<u64>>,
}

impl ProofStore {
    pub fn new() -> Self {
        Self {
            statuses: RwLock::new(HashMap::new()),
            proofs: RwLock::new(HashMap::new()),
            contracts: RwLock::new(HashMap::new()),
            name_index: RwLock::new(HashMap::new()),
            ai_generated: RwLock::new(HashSet::new()),
        }
    }

    /// Mark a symbol as AI-generated (from LLM response interception).
    pub fn mark_ai_generated(&self, hash: u64) {
        self.ai_generated.write().insert(hash);
    }

    /// Check if a symbol was marked as AI-generated.
    pub fn is_ai_generated(&self, hash: u64) -> bool {
        self.ai_generated.read().contains(&hash)
    }

    /// Count symbols that have learned invariants.
    pub fn contracts_with_invariants_count(&self) -> usize {
        self.contracts
            .read()
            .values()
            .filter(|c| !c.invariants.is_empty())
            .count()
    }

    pub fn get_status(&self, hash: u64) -> Option<ProofStatus> {
        self.statuses.read().get(&hash).cloned()
    }

    /// Snapshot of all (hash, status) pairs for batch processing.
    pub fn all_statuses(&self) -> Vec<(u64, ProofStatus)> {
        self.statuses.read().iter().map(|(&h, s)| (h, s.clone())).collect()
    }

    pub fn set_status(&self, hash: u64, mut status: ProofStatus) {
        status.set_symbol_hash(hash);
        self.statuses.write().insert(hash, status);
    }

    pub fn add_proof(&self, proof: Proof) {
        const MAX_PROOFS_PER_SYMBOL: usize = 50;
        let mut map = self.proofs.write();
        let vec = map.entry(proof.symbol_hash).or_default();
        vec.push(proof);
        if vec.len() > MAX_PROOFS_PER_SYMBOL {
            vec.remove(0);
        }
    }

    pub fn get_proofs(&self, hash: u64) -> Vec<Proof> {
        self.proofs.read().get(&hash).cloned().unwrap_or_default()
    }

    pub fn set_contract(&self, contract: LearnedContract) {
        self.contracts.write().insert(contract.symbol_hash, contract);
    }

    pub fn get_contract(&self, hash: u64) -> Option<LearnedContract> {
        self.contracts.read().get(&hash).cloned()
    }

    /// Get summary stats for display.
    pub fn summary(&self) -> ProofSummary {
        let statuses = self.statuses.read();
        let proofs = self.proofs.read();
        let contracts = self.contracts.read();

        let mut proven = 0u32;
        let mut failed = 0u32;
        let mut untested = 0u32;
        let mut stale = 0u32;
        let mut proving = 0u32;
        let mut total_coverage = 0.0f64;
        let mut coverage_count = 0u32;

        for s in statuses.values() {
            match s.state {
                crate::status::ProofState::Proven => {
                    proven += 1;
                    total_coverage += s.branch_coverage as f64;
                    coverage_count += 1;
                }
                crate::status::ProofState::Failed => {
                    failed += 1;
                    total_coverage += s.branch_coverage as f64;
                    coverage_count += 1;
                }
                crate::status::ProofState::Untested => untested += 1,
                crate::status::ProofState::Stale => stale += 1,
                crate::status::ProofState::Proving => proving += 1,
            }
        }

        let total_crashes: usize = proofs.values().map(|v| v.len()).sum();
        let total_invariants: usize = contracts.values()
            .map(|c| c.invariants.len())
            .sum();
        let avg_coverage = if coverage_count > 0 {
            total_coverage / coverage_count as f64
        } else {
            0.0
        };

        ProofSummary {
            proven,
            failed,
            untested,
            stale,
            proving,
            total_crashes: total_crashes as u32,
            total_invariants: total_invariants as u32,
            avg_coverage: avg_coverage as f32,
        }
    }

    /// Register a name -> hash mapping for interceptor lookups.
    pub fn register_name(&self, name: String, hash: u64) {
        self.name_index.write().insert(name, hash);
    }

    /// Look up a proof status by function name (for LLM response annotation).
    pub fn status_by_name(&self, name: &str) -> Option<ProofStatus> {
        let hash = self.name_index.read().get(name).copied()?;
        self.get_status(hash)
    }

    /// Check if new traces violate any existing learned invariants for a symbol.
    /// Returns proofs for each violation found.
    pub fn check_invariants(
        &self,
        symbol_hash: u64,
        traces: &[crate::invariants::Trace],
    ) -> Vec<Proof> {
        let contract = match self.get_contract(symbol_hash) {
            Some(c) => c,
            None => return vec![],
        };

        let mut violations = Vec::new();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        for inv in &contract.invariants {
            for trace in traces {
                if let Some(msg) = check_single_invariant(inv, trace) {
                    violations.push(Proof {
                        symbol_hash,
                        kind: ProofKind::InvariantViolation,
                        input: trace
                            .inputs
                            .iter()
                            .flat_map(|s| format!("{:?}", s).into_bytes())
                            .collect(),
                        input_display: format!("{:?}", trace.inputs),
                        message: msg,
                        timestamp_ms: now,
                    });
                    break; // One violation per invariant is enough
                }
            }
        }

        violations
    }

    /// Return all symbols that need testing, sorted by priority.
    pub fn symbols_needing_test(&self) -> Vec<u64> {
        self.statuses.read()
            .iter()
            .filter(|(_, s)| s.needs_testing())
            .map(|(&hash, _)| hash)
            .collect()
    }
}

impl Default for ProofStore {
    fn default() -> Self {
        Self::new()
    }
}

// ─── Persistence ───────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
struct ProofSnapshot {
    statuses: HashMap<u64, ProofStatus>,
    proofs: HashMap<u64, Vec<Proof>>,
    contracts: HashMap<u64, LearnedContract>,
    name_index: HashMap<String, u64>,
    ai_generated: HashSet<u64>,
}

impl ProofStore {
    /// Save all proof data to a file. Uses zlib-compressed JSON.
    pub fn save(&self, path: &std::path::Path) -> std::io::Result<()> {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;

        let snapshot = ProofSnapshot {
            statuses: self.statuses.read().clone(),
            proofs: self.proofs.read().clone(),
            contracts: self.contracts.read().clone(),
            name_index: self.name_index.read().clone(),
            ai_generated: self.ai_generated.read().clone(),
        };

        let json = serde_json::to_vec(&snapshot)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&json)?;
        let compressed = encoder.finish()?;

        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, compressed)?;

        tracing::info!(
            path = %path.display(),
            statuses = snapshot.statuses.len(),
            proofs = snapshot.proofs.values().map(|v| v.len()).sum::<usize>(),
            contracts = snapshot.contracts.len(),
            "proof store saved"
        );

        Ok(())
    }

    /// Load proof data from a file. Returns a new ProofStore with the loaded data.
    pub fn load(path: &std::path::Path) -> std::io::Result<Self> {
        use flate2::read::ZlibDecoder;
        use std::io::Read;

        let compressed = std::fs::read(path)?;
        let mut decoder = ZlibDecoder::new(&compressed[..]);
        let mut json = Vec::new();
        decoder.read_to_end(&mut json)?;

        let snapshot: ProofSnapshot = serde_json::from_slice(&json)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

        let store = Self {
            statuses: RwLock::new(snapshot.statuses),
            proofs: RwLock::new(snapshot.proofs),
            contracts: RwLock::new(snapshot.contracts),
            name_index: RwLock::new(snapshot.name_index),
            ai_generated: RwLock::new(snapshot.ai_generated),
        };

        let summary = store.summary();
        tracing::info!(
            path = %path.display(),
            proven = summary.proven,
            failed = summary.failed,
            untested = summary.untested,
            invariants = summary.total_invariants,
            "proof store loaded"
        );

        Ok(store)
    }

    /// Load from file if it exists, otherwise return a new empty store.
    pub fn load_or_new(path: &std::path::Path) -> Self {
        if path.exists() {
            match Self::load(path) {
                Ok(store) => store,
                Err(e) => {
                    tracing::warn!(err = %e, "failed to load proof store, starting fresh");
                    Self::new()
                }
            }
        } else {
            Self::new()
        }
    }
}

/// Check if a single trace violates a single invariant.
fn check_single_invariant(
    inv: &Invariant,
    trace: &crate::invariants::Trace,
) -> Option<String> {
    use crate::invariants::TraceOutput;
    use crate::seeds::SeedValue;

    match inv {
        Invariant::NeverPanics => {
            if matches!(trace.output, TraceOutput::Panic(_)) {
                Some("invariant NeverPanics violated: function panicked".into())
            } else {
                None
            }
        }
        Invariant::AlwaysReturnsOk => match &trace.output {
            TraceOutput::Value(SeedValue::String(s)) if !s.starts_with("Ok(") && s != "Ok" => {
                Some(format!(
                    "invariant AlwaysReturnsOk violated: got {:?}",
                    s
                ))
            }
            TraceOutput::Error(e) => {
                Some(format!("invariant AlwaysReturnsOk violated: error {}", e))
            }
            _ => None,
        },
        Invariant::ParamRange { param, min, max } => {
            let idx = param
                .strip_prefix("param_")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if let Some(val) = trace.inputs.get(idx) {
                if let Some(n) = extract_seed_i64(val) {
                    if n < *min || n > *max {
                        return Some(format!(
                            "invariant ParamRange({} in {}..{}) violated: got {}",
                            param, min, max, n
                        ));
                    }
                }
            }
            None
        }
        Invariant::ParamNonEmpty { param } => {
            let idx = param
                .strip_prefix("param_")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if let Some(val) = trace.inputs.get(idx) {
                if is_seed_empty(val) {
                    return Some(format!(
                        "invariant ParamNonEmpty({}) violated: got empty value",
                        param
                    ));
                }
            }
            None
        }
        Invariant::ParamNonNull { param } => {
            let idx = param
                .strip_prefix("param_")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if let Some(val) = trace.inputs.get(idx) {
                if matches!(val, SeedValue::Null | SeedValue::Option(None)) {
                    return Some(format!(
                        "invariant ParamNonNull({}) violated: got null",
                        param
                    ));
                }
            }
            None
        }
        Invariant::ParamMaxLength { param, max_len } => {
            let idx = param
                .strip_prefix("param_")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if let Some(val) = trace.inputs.get(idx) {
                let len = match val {
                    SeedValue::String(s) => s.len(),
                    SeedValue::Vec(v) => v.len(),
                    SeedValue::Bytes(b) => b.len(),
                    _ => 0,
                };
                if len > *max_len {
                    return Some(format!(
                        "invariant ParamMaxLength({} max {}) violated: got length {}",
                        param, max_len, len
                    ));
                }
            }
            None
        }
        Invariant::ReturnNonEmpty => {
            if let TraceOutput::Value(val) = &trace.output {
                if is_seed_empty(val) {
                    return Some("invariant ReturnNonEmpty violated: got empty output".into());
                }
            }
            None
        }
        Invariant::ReturnRange { min, max } => {
            if let TraceOutput::Value(val) = &trace.output {
                if let Some(n) = extract_seed_i64(val) {
                    if n < *min || n > *max {
                        return Some(format!(
                            "invariant ReturnRange({}..{}) violated: got {}",
                            min, max, n
                        ));
                    }
                }
            }
            None
        }
    }
}

fn extract_seed_i64(v: &crate::seeds::SeedValue) -> Option<i64> {
    use crate::seeds::SeedValue;
    match v {
        SeedValue::I64(n) => Some(*n),
        SeedValue::U64(n) => i64::try_from(*n).ok(),
        _ => None,
    }
}

fn is_seed_empty(v: &crate::seeds::SeedValue) -> bool {
    use crate::seeds::SeedValue;
    matches!(
        v,
        SeedValue::String(s) if s.is_empty()
    ) || matches!(v, SeedValue::Vec(v) if v.is_empty())
        || matches!(v, SeedValue::Bytes(b) if b.is_empty())
        || matches!(v, SeedValue::Null | SeedValue::Option(None))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProofSummary {
    pub proven: u32,
    pub failed: u32,
    pub untested: u32,
    pub stale: u32,
    pub proving: u32,
    pub total_crashes: u32,
    pub total_invariants: u32,
    pub avg_coverage: f32,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::ProofStatus;

    #[test]
    fn store_and_retrieve() {
        let store = ProofStore::new();
        let status = ProofStatus::with_hash("fn test() {}");
        store.set_status(42, status);

        let retrieved = store.get_status(42).unwrap();
        assert!(retrieved.needs_testing());

        store.add_proof(Proof {
            symbol_hash: 42,
            kind: ProofKind::Crash,
            input: vec![0xFF, 0x00],
            input_display: "[0xFF, 0x00]".into(),
            message: "index out of bounds".into(),
            timestamp_ms: 0,
        });

        assert_eq!(store.get_proofs(42).len(), 1);
        assert_eq!(store.get_proofs(999).len(), 0);
    }

    #[test]
    fn check_invariants_detects_violations() {
        use crate::invariants::{Trace, TraceOutput};
        use crate::seeds::SeedValue;

        let store = ProofStore::new();
        let status = ProofStatus::with_hash("fn test() {}");
        store.set_status(42, status);

        // Store a contract saying param_0 should be in range 0..100
        store.set_contract(LearnedContract {
            symbol_hash: 42,
            invariants: vec![
                Invariant::ParamRange { param: "param_0".into(), min: 0, max: 100 },
                Invariant::NeverPanics,
            ],
            observations: 10,
        });

        // Traces that violate both invariants
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(200)],
                output: TraceOutput::Panic("out of bounds".into()),
                duration_us: 100,
            },
        ];

        let violations = store.check_invariants(42, &traces);
        assert_eq!(violations.len(), 2);
        assert!(violations.iter().all(|v| matches!(v.kind, ProofKind::InvariantViolation)));
    }

    #[test]
    fn check_invariants_no_violations() {
        use crate::invariants::{Trace, TraceOutput};
        use crate::seeds::SeedValue;

        let store = ProofStore::new();
        store.set_contract(LearnedContract {
            symbol_hash: 99,
            invariants: vec![Invariant::NeverPanics],
            observations: 5,
        });

        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(1)],
                output: TraceOutput::Value(SeedValue::I64(2)),
                duration_us: 50,
            },
        ];

        let violations = store.check_invariants(99, &traces);
        assert!(violations.is_empty());
    }

    #[test]
    fn summary_counts() {
        let store = ProofStore::new();

        let mut s1 = ProofStatus::with_hash("a");
        s1.mark_proven(0.9, 100, 5);
        store.set_status(1, s1);

        let mut s2 = ProofStatus::with_hash("b");
        s2.mark_failed(0.7, 200, 1);
        store.set_status(2, s2);

        store.set_status(3, ProofStatus::with_hash("c"));

        let summary = store.summary();
        assert_eq!(summary.proven, 1);
        assert_eq!(summary.failed, 1);
        assert_eq!(summary.untested, 1);
        assert!((summary.avg_coverage - 0.8).abs() < 0.01);
    }
}
