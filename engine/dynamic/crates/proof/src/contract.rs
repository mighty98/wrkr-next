//! Contract types and core data structures.
//!
//! A **contract** is an implicit rule that a function depends on — what it
//! expects from its inputs (preconditions), what it guarantees about its
//! outputs (postconditions), and what side effects it performs (effects).
//!
//! ## What this module provides
//! - **Types**: `Precondition`, `Postcondition`, `Effect`, `TrustBoundary`, `ContractStatus`
//! - **AnnotatedContract**: Each clause carries provenance (CFG, trace, taint, etc.) and confidence
//! - **ContractSummary**: Aggregate stats (proven, violated, inferred, unverifiable)
//!
//! ## What it does NOT do
//! - Inference lives in `contract_infer`; verification in `contract_verify`
//! - No parsing or AST walking; types are consumed by other proof modules

use serde::{Deserialize, Serialize};

/// A complete contract for a single symbol (function, method, endpoint).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Contract {
    pub symbol_hash: u64,
    pub symbol_name: String,
    pub file_path: String,
    pub preconditions: Vec<Precondition>,
    pub postconditions: Vec<Postcondition>,
    pub effects: Vec<Effect>,
    pub trust_boundaries: Vec<TrustBoundary>,
    pub status: ContractStatus,
    /// blake3 hash of the function source at inference time.
    pub source_hash: [u8; 32],
}

/// Something the function expects to be true about its inputs.
/// Derived from: CFG guard clauses, taint analysis, fuzzer observations,
/// and caller-usage patterns in the call graph.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Precondition {
    /// Parameter must not be null/None/undefined.
    ParamNonNull { param: String },
    /// Parameter must not be empty (string, array, map).
    ParamNonEmpty { param: String },
    /// Parameter must be within a numeric range.
    ParamRange { param: String, min: i64, max: i64 },
    /// Parameter string/array length must not exceed a maximum.
    ParamMaxLength { param: String, max: usize },
    /// Parameter must match a type (typeof / instanceof / pattern match).
    ParamType { param: String, expected: String },
    /// Parameter must be sanitized before reaching a dangerous sink.
    /// Inferred from taint analysis: if a taint flow reaches a sink without
    /// passing through a sanitizer, this precondition is missing (= violated).
    ParamSanitized { param: String, before_sink: String, cwe: Option<u32> },
    /// The function requires authentication (inferred from auth middleware
    /// in the route chain or caller patterns).
    RequiresAuth,
    /// The function requires specific prior state (e.g., "user must be logged in",
    /// "database record must exist"). Inferred from guard clauses that check
    /// external state.
    RequiresState { description: String },
    /// A custom constraint extracted from a branch condition that doesn't fit
    /// the above categories.
    Custom { description: String, source_line: u32 },
    /// The function is idempotent — it checks before writing (upsert pattern).
    Idempotent,
}

/// Something the function guarantees about its outputs.
/// Derived from: CFG return analysis, fuzzer trace observations.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Postcondition {
    /// Return value is always within a numeric range.
    ReturnRange { min: i64, max: i64 },
    /// Return value is never empty.
    ReturnNonEmpty,
    /// Return value is never null/None/undefined.
    ReturnNonNull,
    /// When this function calls the given callee, the callee's return value is non-null
    /// (propagated from callee's ReturnNonNull postcondition).
    CalleeReturnsNonNull { callee: String },
    /// The function never panics / throws an unhandled exception.
    NeverPanics,
    /// The function always returns Ok/Success (never the error variant).
    AlwaysReturnsOk,
    /// The function returns a specific type.
    ReturnType { expected: String },
    /// For HTTP handlers: the function returns this status code on success.
    StatusCode { code: u16, condition: StatusCondition },
    /// The response body contains specific fields.
    ResponseContains { field: String },
    /// The function completes within a time bound (observed from traces).
    CompletesWithin { max_ms: u64 },
    /// The function throws/raises a specific exception under certain conditions.
    ThrowsWhen { exception: String, condition: String },
    /// The function transitions a resource/object to a target state.
    TransitionsTo { object: String, to_state: String },
    /// All opened resources are closed on every path (no leaks).
    ResourceSafe,
    /// The function is free of data races (no unprotected shared writes).
    RaceFree,
}

/// When a status code is returned.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum StatusCondition {
    /// Always returned on the success path.
    OnSuccess,
    /// Returned when a specific validation fails.
    OnValidationError { field: String },
    /// Returned when auth is missing/invalid.
    OnAuthFailure,
    /// Returned on any error.
    OnError,
}

/// A side effect the function performs.
/// Derived from: call graph (callees), taint sinks, AST analysis.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Effect {
    /// Writes to a database (insert, update, delete).
    DatabaseWrite { operation: String, table_hint: Option<String> },
    /// Reads from a database.
    DatabaseRead { table_hint: Option<String> },
    /// Makes a network/HTTP call.
    NetworkCall { callee: String },
    /// Writes to the filesystem.
    FileWrite { path_hint: Option<String> },
    /// Reads from the filesystem.
    FileRead { path_hint: Option<String> },
    /// Mutates a parameter (pass-by-reference mutation).
    MutatesParam { param: String },
    /// Logs or emits telemetry.
    Logging,
    /// Sends an email, notification, or message.
    ExternalNotification { callee: String },
    /// Acquires a lock (mutex, rwlock, semaphore).
    AcquiresLock { resource: String },
    /// Releases a lock.
    ReleasesLock { resource: String },
    /// Opens a resource handle (file, connection, socket, cursor).
    OpensResource { kind: String, variable: String },
    /// Closes a resource handle.
    ClosesResource { kind: String, variable: String },
    /// Spawns a concurrent task (thread, async task, goroutine).
    SpawnsTask { description: String },
    /// Transitions an object's state (protocol/state machine).
    StateTransition { object: String, from: String, to: String },
}

/// Where untrusted data enters the function.
/// Derived from: taint source classification.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum TrustBoundary {
    /// Parameter comes from HTTP request (query, body, headers, path).
    UserInput { params: Vec<String> },
    /// Parameter comes from an external API response.
    ExternalApi { source: String, params: Vec<String> },
    /// Parameter comes from a database query result.
    DatabaseResult { params: Vec<String> },
    /// Parameter comes from file system reads.
    FileSystem { params: Vec<String> },
    /// Parameter comes from environment variables.
    Environment { params: Vec<String> },
    /// Parameter comes from command-line arguments.
    CliArgs { params: Vec<String> },
}

/// Verification status of a contract.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ContractStatus {
    /// Inferred but not yet verified by execution.
    Inferred,
    /// Verified via abstract interpretation — strong confidence, not formal proof.
    FormallyProven {
        proof_time_ms: u64,
        verified_at_ms: u64,
    },
    /// Verified by sandbox execution — held for all tested inputs.
    Proven {
        observations: u32,
        coverage: f32,
        verified_at_ms: u64,
    },
    /// A counterexample was found that violates the contract.
    Violated {
        counterexample: String,
        violated_at_ms: u64,
    },
    /// Violated, but an auto-fix is available and verified.
    ViolatedWithFix {
        counterexample: String,
        fix_description: String,
        violated_at_ms: u64,
    },
    /// Cannot be verified by sandbox (external dependency, no source, etc.).
    Unverifiable { reason: String },
}

/// Where a contract was derived from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum ContractSource {
    /// Extracted from a CFG branch constraint (if/guard/match).
    Cfg { line: u32 },
    /// Inferred from taint analysis (source → sink flow).
    Taint { cwe: Option<u32> },
    /// Observed from fuzzer execution traces.
    Trace { observations: u32 },
    /// Inferred from call graph structure (callers, callees).
    Graph,
    /// Merged from multiple sources (higher confidence).
    Merged { sources: Vec<ContractSource> },
}

/// A single contract clause with its provenance.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnnotatedPrecondition {
    pub condition: Precondition,
    pub source: ContractSource,
    pub confidence: ContractConfidence,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnnotatedPostcondition {
    pub condition: Postcondition,
    pub source: ContractSource,
    pub confidence: ContractConfidence,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnnotatedEffect {
    pub effect: Effect,
    pub source: ContractSource,
    pub confidence: ContractConfidence,
}

/// Confidence level for an inferred contract clause.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum ContractConfidence {
    /// Observed from code structure but not verified (CFG, graph).
    Low,
    /// Inferred from analysis (taint, type checks).
    Medium,
    /// Observed from execution traces (fuzzer).
    High,
    /// Confirmed by multiple independent sources.
    Verified,
}

/// Full annotated contract — the primary output of the inference engine.
/// Each clause carries its provenance and confidence, enabling the UI to
/// show where each contract came from and how trustworthy it is.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnnotatedContract {
    pub symbol_hash: u64,
    pub symbol_name: String,
    pub file_path: String,
    pub preconditions: Vec<AnnotatedPrecondition>,
    pub postconditions: Vec<AnnotatedPostcondition>,
    pub effects: Vec<AnnotatedEffect>,
    pub trust_boundaries: Vec<TrustBoundary>,
    pub status: ContractStatus,
    pub source_hash: [u8; 32],
}

impl AnnotatedContract {
    /// Total number of contract clauses.
    pub fn clause_count(&self) -> usize {
        self.preconditions.len() + self.postconditions.len() + self.effects.len()
    }

    /// Number of clauses at or above a given confidence level.
    pub fn clauses_at_confidence(&self, min: ContractConfidence) -> usize {
        self.preconditions.iter().filter(|p| p.confidence >= min).count()
            + self.postconditions.iter().filter(|p| p.confidence >= min).count()
            + self.effects.iter().filter(|e| e.confidence >= min).count()
    }

    /// Flatten into a simple Contract (dropping provenance).
    pub fn flatten(&self) -> Contract {
        Contract {
            symbol_hash: self.symbol_hash,
            symbol_name: self.symbol_name.clone(),
            file_path: self.file_path.clone(),
            preconditions: self.preconditions.iter().map(|p| p.condition.clone()).collect(),
            postconditions: self.postconditions.iter().map(|p| p.condition.clone()).collect(),
            effects: self.effects.iter().map(|e| e.effect.clone()).collect(),
            trust_boundaries: self.trust_boundaries.clone(),
            status: self.status.clone(),
            source_hash: self.source_hash,
        }
    }

    /// Check if any contract clause is violated.
    pub fn has_violations(&self) -> bool {
        matches!(
            self.status,
            ContractStatus::Violated { .. } | ContractStatus::ViolatedWithFix { .. }
        )
    }

    /// Check if the contract has been proven (formally or dynamically).
    pub fn is_proven(&self) -> bool {
        matches!(
            self.status,
            ContractStatus::Proven { .. } | ContractStatus::FormallyProven { .. }
        )
    }

    /// Check if the contract was formally proven via SMT.
    pub fn is_formally_proven(&self) -> bool {
        matches!(self.status, ContractStatus::FormallyProven { .. })
    }

    /// Check if a fix is available for a violated contract.
    pub fn has_fix(&self) -> bool {
        matches!(self.status, ContractStatus::ViolatedWithFix { .. })
    }
}

/// Summary statistics for a collection of contracts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ContractSummary {
    pub total_contracts: usize,
    pub total_clauses: usize,
    pub proven: usize,
    pub formally_proven: usize,
    pub fuzz_proven: usize,
    pub violated: usize,
    pub violated_with_fix: usize,
    pub inferred: usize,
    pub unverifiable: usize,
    pub contract_coverage: f32,
}

impl ContractSummary {
    pub fn from_contracts(contracts: &[AnnotatedContract]) -> Self {
        let total_contracts = contracts.len();
        let total_clauses: usize = contracts.iter().map(|c| c.clause_count()).sum();
        let formally_proven = contracts.iter().filter(|c| c.is_formally_proven()).count();
        let fuzz_proven = contracts
            .iter()
            .filter(|c| matches!(c.status, ContractStatus::Proven { .. }))
            .count();
        let proven = formally_proven + fuzz_proven;
        let violated_with_fix = contracts.iter().filter(|c| c.has_fix()).count();
        let violated = contracts.iter().filter(|c| c.has_violations()).count();
        let unverifiable = contracts
            .iter()
            .filter(|c| matches!(c.status, ContractStatus::Unverifiable { .. }))
            .count();
        let inferred = total_contracts - proven - violated - unverifiable;
        let verifiable = total_contracts.saturating_sub(unverifiable);
        let contract_coverage = if verifiable > 0 {
            proven as f32 / verifiable as f32
        } else {
            0.0
        };

        Self {
            total_contracts,
            total_clauses,
            proven,
            formally_proven,
            fuzz_proven,
            violated,
            violated_with_fix,
            inferred,
            unverifiable,
            contract_coverage,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contract_summary_from_empty() {
        let summary = ContractSummary::from_contracts(&[]);
        assert_eq!(summary.total_contracts, 0);
        assert_eq!(summary.contract_coverage, 0.0);
    }

    #[test]
    fn annotated_contract_clause_count() {
        let c = AnnotatedContract {
            symbol_hash: 1,
            symbol_name: "test".into(),
            file_path: "test.rs".into(),
            preconditions: vec![
                AnnotatedPrecondition {
                    condition: Precondition::ParamNonNull { param: "x".into() },
                    source: ContractSource::Cfg { line: 5 },
                    confidence: ContractConfidence::Medium,
                },
            ],
            postconditions: vec![
                AnnotatedPostcondition {
                    condition: Postcondition::NeverPanics,
                    source: ContractSource::Trace { observations: 200 },
                    confidence: ContractConfidence::High,
                },
            ],
            effects: vec![],
            trust_boundaries: vec![],
            status: ContractStatus::Inferred,
            source_hash: [0; 32],
        };
        assert_eq!(c.clause_count(), 2);
        assert_eq!(c.clauses_at_confidence(ContractConfidence::High), 1);
        assert_eq!(c.clauses_at_confidence(ContractConfidence::Low), 2);
    }

    #[test]
    fn flatten_preserves_data() {
        let annotated = AnnotatedContract {
            symbol_hash: 42,
            symbol_name: "process".into(),
            file_path: "main.rs".into(),
            preconditions: vec![
                AnnotatedPrecondition {
                    condition: Precondition::ParamRange { param: "age".into(), min: 0, max: 150 },
                    source: ContractSource::Merged {
                        sources: vec![
                            ContractSource::Cfg { line: 3 },
                            ContractSource::Trace { observations: 500 },
                        ],
                    },
                    confidence: ContractConfidence::Verified,
                },
            ],
            postconditions: vec![],
            effects: vec![
                AnnotatedEffect {
                    effect: Effect::DatabaseWrite { operation: "insert".into(), table_hint: Some("users".into()) },
                    source: ContractSource::Graph,
                    confidence: ContractConfidence::Medium,
                },
            ],
            trust_boundaries: vec![
                TrustBoundary::UserInput { params: vec!["age".into(), "name".into()] },
            ],
            status: ContractStatus::Proven { observations: 500, coverage: 0.95, verified_at_ms: 0 },
            source_hash: [1; 32],
        };
        let flat = annotated.flatten();
        assert_eq!(flat.preconditions.len(), 1);
        assert_eq!(flat.effects.len(), 1);
        assert_eq!(flat.trust_boundaries.len(), 1);
        assert!(flat.preconditions.contains(&Precondition::ParamRange { param: "age".into(), min: 0, max: 150 }));
    }

    #[test]
    fn summary_computes_coverage() {
        let mk = |status: ContractStatus| AnnotatedContract {
            symbol_hash: 0,
            symbol_name: String::new(),
            file_path: String::new(),
            preconditions: vec![AnnotatedPrecondition {
                condition: Precondition::ParamNonNull { param: "x".into() },
                source: ContractSource::Cfg { line: 1 },
                confidence: ContractConfidence::Medium,
            }],
            postconditions: vec![],
            effects: vec![],
            trust_boundaries: vec![],
            status,
            source_hash: [0; 32],
        };

        let contracts = vec![
            mk(ContractStatus::Proven { observations: 100, coverage: 1.0, verified_at_ms: 0 }),
            mk(ContractStatus::Proven { observations: 50, coverage: 0.8, verified_at_ms: 0 }),
            mk(ContractStatus::Violated { counterexample: "null".into(), violated_at_ms: 0 }),
            mk(ContractStatus::Inferred),
            mk(ContractStatus::Unverifiable { reason: "external".into() }),
        ];

        let summary = ContractSummary::from_contracts(&contracts);
        assert_eq!(summary.total_contracts, 5);
        assert_eq!(summary.proven, 2);
        assert_eq!(summary.violated, 1);
        assert_eq!(summary.inferred, 1);
        assert_eq!(summary.unverifiable, 1);
        assert!((summary.contract_coverage - 0.5).abs() < 0.01); // 2 proven / 4 verifiable
    }
}
