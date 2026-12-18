//! Core trait abstractions for wrkr's plug-and-play architecture.
//!
//! Every major subsystem is behind a trait so it can be swapped,
//! upgraded, or replaced without losing accumulated data.
//! Implementations can be local (in-process), remote (cloud API),
//! or hybrid (local with cloud fallback).

use wrkr_core::graph::Graph;
use wrkr_core::symbol::Symbol;
use std::collections::HashMap;

// ─── Graph Analysis ─────────────────────────────────────────────────────

/// Trait for anything that can analyze code changes and determine impact.
pub trait ImpactAnalyzer: Send + Sync {
    /// Given a set of changed symbol hashes, return affected surfaces + actions.
    fn analyze(&self, changed: &[u64], graph: &Graph) -> Vec<ImpactResult>;

    /// Name of this analyzer for telemetry/logging.
    fn name(&self) -> &str;
}

#[derive(Debug, Clone)]
pub struct ImpactResult {
    pub surface_hash: u64,
    pub surface_fqn: String,
    pub action: ImpactAction,
    pub affected_tests: Vec<String>,
    pub confidence: f32,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImpactAction {
    Rerun,
    GenerateNew,
    ReviewManually,
    Skip,
}

// ─── Test Generation ────────────────────────────────────────────────────

/// Trait for test generation backends. Can be LLM-based, template-based,
/// mutation-guided, or hybrid.
pub trait TestGenerator: Send + Sync {
    /// Generate test code for the given symbol.
    fn generate(&self, symbol: &Symbol, context: &TestGenContext) -> Result<GeneratedTest, String>;

    /// Batch generate — default impl calls generate() in a loop.
    fn generate_batch(&self, symbols: &[&Symbol], context: &TestGenContext) -> Vec<Result<GeneratedTest, String>> {
        symbols.iter().map(|s| self.generate(s, context)).collect()
    }

    fn name(&self) -> &str;
}

#[derive(Debug, Clone)]
pub struct TestGenContext {
    pub language: String,
    pub framework: Option<String>,
    pub style_hints: Vec<String>,
    pub existing_tests: Vec<String>,
    pub max_tokens: usize,
}

#[derive(Debug, Clone)]
pub struct GeneratedTest {
    pub content: String,
    pub file_path: String,
    pub test_count: usize,
    pub confidence: f32,
}

// ─── Context Ranking ────────────────────────────────────────────────────

/// Trait for context retrieval and ranking. The core of what makes
/// wrkr's responses accurate — deciding which code to include.
pub trait ContextRanker: Send + Sync {
    /// Given a query and the graph, return ranked context chunks.
    fn rank(&self, query: &str, graph: &Graph, budget_bytes: usize) -> Vec<RankedChunk>;

    fn name(&self) -> &str;
}

#[derive(Debug, Clone)]
pub struct RankedChunk {
    pub symbol_hash: u64,
    pub fqn: String,
    pub content: String,
    pub score: f32,
    pub tier: ContextTier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ContextTier {
    /// Direct target of the query
    Target,
    /// 1-hop dependency
    DirectDep,
    /// Transitive dependency
    Transitive,
    /// Co-change correlation
    Cochange,
    /// Statistical/semantic match
    Statistical,
}

// ─── Proof Verification ─────────────────────────────────────────────────

/// Trait for verification backends. Can be SMT-based, fuzzing-based,
/// runtime assertion, or hybrid.
pub trait Verifier: Send + Sync {
    /// Verify a symbol against its contracts/invariants.
    fn verify(&self, symbol: &Symbol, context: &VerifyContext) -> VerifyResult;

    fn name(&self) -> &str;
}

#[derive(Debug, Clone)]
pub struct VerifyContext {
    pub contracts: Vec<String>,
    pub source: String,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone)]
pub struct VerifyResult {
    pub status: VerifyStatus,
    pub confidence: f32,
    pub evidence: Vec<String>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyStatus {
    Proven,
    Refuted,
    Timeout,
    Unknown,
}

// ─── Feedback Processor ─────────────────────────────────────────────────

/// Trait for processing user feedback signals. Feedback flows into
/// multiple subsystems (style, behavioral, test gen quality, etc.)
pub trait FeedbackProcessor: Send + Sync {
    /// Process a single feedback signal and update internal state.
    fn process(&self, signal: &FeedbackSignal);

    /// Flush accumulated signals to persistent storage.
    fn flush(&self) -> Result<(), String>;

    fn name(&self) -> &str;
}

#[derive(Debug, Clone)]
pub struct FeedbackSignal {
    pub kind: FeedbackKind,
    pub symbol_hash: Option<u64>,
    pub content_hash: Option<u64>,
    pub metadata: HashMap<String, String>,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeedbackKind {
    TestAccepted,
    TestRejected,
    TestEdited,
    SuggestionAccepted,
    SuggestionRejected,
    ContextRelevant,
    ContextIrrelevant,
    FixApplied,
    FixReverted,
}

// ─── Temporal Store ─────────────────────────────────────────────────────

/// Trait for append-only temporal data. Never resets, only accumulates.
/// This is the data that makes wrkr uncopyable over time.
pub trait TemporalStore: Send + Sync {
    /// Append an event to the temporal log.
    fn append(&self, event: TemporalEvent) -> Result<(), String>;

    /// Query events within a time range.
    fn query(&self, from_ms: u64, to_ms: u64, kind: Option<&str>) -> Vec<TemporalEvent>;

    /// Get aggregate statistics for a time range.
    fn aggregate(&self, from_ms: u64, to_ms: u64) -> TemporalAggregate;

    fn name(&self) -> &str;
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TemporalEvent {
    pub timestamp_ms: u64,
    pub kind: String,
    pub symbol_hash: Option<u64>,
    pub file_path: Option<String>,
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, Default)]
pub struct TemporalAggregate {
    pub total_events: u64,
    pub unique_symbols: u64,
    pub unique_files: u64,
    pub cochange_pairs: u64,
    pub feedback_signals: u64,
    pub proofs_completed: u64,
    pub tests_generated: u64,
}

// ─── Pipeline Orchestrator ──────────────────────────────────────────────

/// Trait for composing analysis pipelines. Each step can be swapped.
pub trait PipelineStep: Send + Sync {
    /// Execute this pipeline step.
    fn execute(&self, ctx: &mut PipelineContext) -> Result<(), String>;

    /// Name for logging/telemetry.
    fn name(&self) -> &str;

    /// Estimated cost (1-10 scale) for budget-aware scheduling.
    fn estimated_cost(&self) -> u8 { 5 }
}

pub struct PipelineContext {
    pub graph: std::sync::Arc<Graph>,
    pub changed_symbols: Vec<u64>,
    pub results: HashMap<String, serde_json::Value>,
    pub budget_remaining_ms: u64,
}

impl std::fmt::Debug for PipelineContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PipelineContext")
            .field("changed_symbols", &self.changed_symbols.len())
            .field("budget_remaining_ms", &self.budget_remaining_ms)
            .finish()
    }
}

/// A composable pipeline that runs steps in sequence, skipping
/// expensive steps when budget is exhausted.
pub struct Pipeline {
    steps: Vec<Box<dyn PipelineStep>>,
}

impl Pipeline {
    pub fn new() -> Self {
        Self { steps: Vec::new() }
    }

    pub fn add_step(&mut self, step: Box<dyn PipelineStep>) {
        self.steps.push(step);
    }

    pub fn execute(&self, ctx: &mut PipelineContext) -> Result<(), String> {
        for step in &self.steps {
            if ctx.budget_remaining_ms == 0 {
                tracing::info!(step = step.name(), "skipping — budget exhausted");
                continue;
            }
            let start = std::time::Instant::now();
            step.execute(ctx)?;
            let elapsed = start.elapsed().as_millis() as u64;
            ctx.budget_remaining_ms = ctx.budget_remaining_ms.saturating_sub(elapsed);
        }
        Ok(())
    }

    pub fn step_count(&self) -> usize {
        self.steps.len()
    }
}

impl Default for Pipeline {
    fn default() -> Self {
        Self::new()
    }
}
