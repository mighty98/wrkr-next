use crate::oauth::{OAuthConfig, SessionStore};
use crate::registry::ProjectRegistry;
use wrkr_context::Session;
use wrkr_context::intent::IntentClassifier;
use wrkr_core::delta::DeltaEngine;
use wrkr_core::graph::Graph;
use wrkr_core::issue::IssueStore;
use wrkr_models::{Reranker, SemanticIndex};
use wrkr_proof::{ContractStore, ProofScheduler, ProofStore};
use parking_lot::{Mutex, RwLock};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

/// Result of computing impact from graph changes (base vs live diff).
#[derive(Debug, Clone)]
pub struct ChangeImpact {
    pub delta: wrkr_core::GraphDelta,
    pub impact_items: Vec<wrkr_proof::test_impact::ImpactItem>,
}

impl ChangeImpact {
    pub fn empty() -> Self {
        Self { delta: wrkr_core::GraphDelta::default(), impact_items: Vec::new() }
    }
}

/// One data point for the dashboard timeline (per proof pass).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct TimelineEntry {
    pub timestamp: u64,
    pub proven: u32,
    pub failed: u32,
    pub untested: u32,
    pub coverage: f32,
    pub vulns: u32,
    pub contract_coverage: f32,
}

/// Cumulative stats that survive restarts.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct CumulativeStats {
    pub total_requests: u64,
    pub total_errors: u64,
    pub total_context_bytes: u64,
}

const CUMULATIVE_STATS_FILE: &str = "stats.json";
const TIMELINE_FILE: &str = "timeline.json";
const ISSUES_FILE: &str = "issues.json";
const PROOFS_FILE: &str = "proofs.bin";
const CONTRACTS_FILE: &str = "contracts.json";

impl CumulativeStats {
    pub fn load(data_dir: &std::path::Path) -> Self {
        let path = data_dir.join(CUMULATIVE_STATS_FILE);
        match std::fs::read_to_string(&path) {
            Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
            Err(_) => Self::default(),
        }
    }

    pub fn save(&self, data_dir: &std::path::Path) -> std::io::Result<()> {
        let path = data_dir.join(CUMULATIVE_STATS_FILE);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        std::fs::write(&path, json)
    }
}

/// Per-project data that gets swapped when switching projects.
pub struct ProjectData {
    pub graph: Arc<Graph>,
    pub issues: Arc<IssueStore>,
    pub proof_store: Arc<ProofStore>,
    pub contract_store: Arc<ContractStore>,
    pub project_root: PathBuf,
    pub project_data_dir: PathBuf,
    pub taint_config: wrkr_proof::TaintConfig,
    pub timeline: VecDeque<TimelineEntry>,
    pub conversation_memory: wrkr_proof::ConversationMemory,
    pub token_stats: TokenStats,
    pub style_fingerprint: wrkr_proof::StyleFingerprint,
    pub cochange_matrix: wrkr_proof::cochange::CochangeMatrix,
    pub behavioral: wrkr_proof::behavioral::BehavioralProfile,
    pub test_impact: wrkr_proof::test_impact::TestImpactMatrix,
    pub coverage_gaps: Vec<wrkr_proof::test_impact::CoverageGap>,
    pub requests: u64,
    pub bytes_saved: u64,
    pub errors: u64,
}

pub struct AppState {
    /// All per-project data, swapped atomically on project switch.
    proj: RwLock<ProjectData>,
    pub session: Arc<RwLock<Session>>,
    pub semantic: Arc<RwLock<Option<SemanticIndex>>>,
    pub intent_classifier: Arc<RwLock<Option<IntentClassifier>>>,
    pub reranker: Arc<RwLock<Option<Arc<Reranker>>>>,
    pub delta: Arc<RwLock<DeltaEngine>>,
    pub proof_scheduler: Arc<RwLock<ProofScheduler>>,
    pub license: Arc<RwLock<wrkr_license::License>>,
    pub upstream: String,
    pub api_key: Option<String>,
    pub max_context_bytes: usize,
    pub timeout_secs: u64,
    pub retries: u32,
    pub started_at: Instant,
    pub chat_rate_limit: Arc<Mutex<(u64, u64)>>,
    pub registry: Arc<ProjectRegistry>,
    pub expensive_ops_count: AtomicU64,
    pub auth_ops_count: AtomicU64,
    pub bound_port: AtomicU64,
    pub notification_configs: Mutex<Vec<wrkr_proof::NotificationConfig>>,
    pub oauth_config: OAuthConfig,
    pub session_store: Arc<SessionStore>,
    pub db: Option<Arc<wrkr_db::Db>>,
    /// Frozen graph snapshot of the main/master branch for diff-based impact analysis.
    pub base_graph: RwLock<Option<Arc<Graph>>>,
    /// Append-only temporal intelligence store — never resets, accumulates over project lifetime.
    pub temporal_store: Arc<wrkr_proof::temporal_store::TemporalIntelligenceStore>,
    /// Bayesian accuracy engine — probabilistic proof scoring + speculative validation.
    pub accuracy_engine: Arc<wrkr_proof::accuracy_engine::AccuracyEngine>,

    /// Recent context retrieval trajectories for UI visualization.
    pub context_trajectories: Arc<RwLock<Vec<ContextTrajectoryRecord>>>,
    /// Active shadow walk sessions (walk_id → temporal DOM graph).
    pub shadow_walks: RwLock<HashMap<String, wrkr_proof::shadow_walk::TemporalDomGraph>>,
}

/// A stored context query result for trajectory visualization.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ContextTrajectoryRecord {
    pub query: String,
    pub timestamp_ms: u64,
    pub stats: wrkr_context::surgery::Stats,
}

/// Cumulative token/byte analytics for the memory layer.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct TokenStats {
    pub total_original_bytes: u64,
    pub total_optimized_bytes: u64,
    pub total_requests: u64,
    pub session_original_bytes: u64,
    pub session_optimized_bytes: u64,
    pub session_requests: u64,
}

const TOKEN_STATS_FILE: &str = ".wrkr/token-stats.json";

impl TokenStats {
    /// Record a request and auto-persist every 10 requests.
    pub fn record(&mut self, original: usize, optimized: usize) {
        self.total_original_bytes += original as u64;
        self.total_optimized_bytes += optimized as u64;
        self.total_requests += 1;
        self.session_original_bytes += original as u64;
        self.session_optimized_bytes += optimized as u64;
        self.session_requests += 1;
    }

    /// Record and persist if the debounce threshold (every 10 requests) is met.
    pub fn record_and_persist(&mut self, original: usize, optimized: usize, project_root: &std::path::Path) {
        self.record(original, optimized);
        if self.total_requests % 10 == 0 {
            let _ = self.save(project_root);
        }
    }

    pub fn total_savings_pct(&self) -> f64 {
        if self.total_original_bytes == 0 {
            return 0.0;
        }
        let saved = self.total_original_bytes.saturating_sub(self.total_optimized_bytes);
        (saved as f64 / self.total_original_bytes as f64) * 100.0
    }

    pub fn session_savings_pct(&self) -> f64 {
        if self.session_original_bytes == 0 {
            return 0.0;
        }
        let saved = self.session_original_bytes.saturating_sub(self.session_optimized_bytes);
        (saved as f64 / self.session_original_bytes as f64) * 100.0
    }

    pub fn total_saved_bytes(&self) -> u64 {
        self.total_original_bytes.saturating_sub(self.total_optimized_bytes)
    }

    pub fn reset_session(&mut self) {
        self.session_original_bytes = 0;
        self.session_optimized_bytes = 0;
        self.session_requests = 0;
    }

    /// Suggest an optimal context budget based on historical savings.
    /// If savings are already high (>80%), we can afford a smaller budget.
    /// If savings are low (<50%), suggest a larger budget to capture more context.
    pub fn suggest_budget(&self, current_budget: usize) -> usize {
        let savings = self.total_savings_pct();
        if savings > 85.0 {
            // Very efficient — try a smaller budget
            (current_budget as f64 * 0.85) as usize
        } else if savings < 40.0 && self.total_requests > 10 {
            // Not saving much — increase budget
            (current_budget as f64 * 1.25).min(65536.0) as usize
        } else {
            current_budget
        }
    }

    pub fn load(project_root: &std::path::Path) -> Self {
        let path = project_root.join(TOKEN_STATS_FILE);
        match std::fs::read_to_string(&path) {
            Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
            Err(_) => Self::default(),
        }
    }

    pub fn save(&self, project_root: &std::path::Path) -> std::io::Result<()> {
        let path = project_root.join(TOKEN_STATS_FILE);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_string_pretty(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        std::fs::write(&path, json)
    }
}

impl AppState {
    pub fn new(
        graph: Arc<Graph>,
        semantic: Option<SemanticIndex>,
        intent_classifier: Option<IntentClassifier>,
        reranker: Option<Arc<Reranker>>,
        project_root: PathBuf,
        upstream: String,
        api_key: Option<String>,
    ) -> Self {
        let taint_config = wrkr_proof::load_taint_config(&project_root);
        let conv_mem = wrkr_proof::load_conversation_memory(&project_root);
        let mut token_stats = TokenStats::load(&project_root);
        token_stats.reset_session();
        let registry = Arc::new(ProjectRegistry::new());
        let (project_id, _) = registry.register(&project_root);
        registry.set_active(&project_id);

        let project_data_dir = ProjectRegistry::project_data_dir(&project_id);
        let _ = std::fs::create_dir_all(&project_data_dir);

        let issues_path = project_data_dir.join(ISSUES_FILE);
        let issues = IssueStore::load_or_new(&issues_path);

        let proofs_path = project_data_dir.join(PROOFS_FILE);
        let proof_store = ProofStore::load_or_new(&proofs_path);

        let contract_store = ContractStore::new();
        let contracts_path = project_data_dir.join(CONTRACTS_FILE);
        let _ = contract_store.load(&contracts_path);

        let timeline = load_timeline(&project_data_dir);
        let cum_stats = CumulativeStats::load(&project_data_dir);

        let style_fp = wrkr_proof::style_fingerprint(&graph);
        let cochange = wrkr_proof::cochange::load_cochange(&project_root);
        let behavioral = wrkr_proof::behavioral::load_behavioral(&project_root);

        let impact_matrix = wrkr_proof::test_impact::build_impact_matrix(&graph);
        let coverage_gaps = wrkr_proof::test_impact::analyze_gaps(&impact_matrix, None);
        tracing::info!(
            surfaces = impact_matrix.surface_count(),
            tested = impact_matrix.tested_count(),
            untested = impact_matrix.untested_count(),
            gaps = coverage_gaps.len(),
            "test intelligence initialized"
        );

        let temporal_dir = project_data_dir.join("temporal");
        let proj = ProjectData {
            graph,
            issues: Arc::new(issues),
            proof_store: Arc::new(proof_store),
            contract_store: Arc::new(contract_store),
            project_root,
            project_data_dir,
            taint_config,
            timeline,
            conversation_memory: conv_mem,
            token_stats,
            style_fingerprint: style_fp,
            cochange_matrix: cochange,
            behavioral,
            test_impact: impact_matrix,
            coverage_gaps,
            requests: cum_stats.total_requests,
            bytes_saved: cum_stats.total_context_bytes,
            errors: cum_stats.total_errors,
        };

        Self {
            proj: RwLock::new(proj),
            session: Arc::new(RwLock::new(Session::new())),
            semantic: Arc::new(RwLock::new(semantic)),
            intent_classifier: Arc::new(RwLock::new(intent_classifier)),
            reranker: Arc::new(RwLock::new(reranker)),
            delta: Arc::new(RwLock::new(DeltaEngine::new())),
            proof_scheduler: Arc::new(RwLock::new(ProofScheduler::new())),
            license: Arc::new(RwLock::new(wrkr_license::load_license())),
            upstream,
            api_key,
            max_context_bytes: 16_384,
            timeout_secs: 30,
            retries: 2,
            started_at: Instant::now(),
            chat_rate_limit: Arc::new(Mutex::new((0, 0))),
            registry,
            expensive_ops_count: AtomicU64::new(0),
            auth_ops_count: AtomicU64::new(0),
            bound_port: AtomicU64::new(0),
            notification_configs: Mutex::new(Vec::new()),
            oauth_config: OAuthConfig::default(),
            session_store: Arc::new(SessionStore::default()),
            db: None,
            base_graph: RwLock::new(None),
            temporal_store: Arc::new(wrkr_proof::temporal_store::TemporalIntelligenceStore::open(
                &temporal_dir,
            )),
            accuracy_engine: Arc::new(wrkr_proof::accuracy_engine::AccuracyEngine::open(
                &temporal_dir,
            )),
            context_trajectories: Arc::new(RwLock::new(Vec::new())),
            shadow_walks: RwLock::new(HashMap::new()),
        }
    }

    /// Load or snapshot the base graph for the configured base branch.
    /// Call this on startup: if a saved base exists on disk, load it.
    /// If currently on the base branch, snapshot the current graph.
    pub fn init_base_graph(&self) {
        let p = self.proj.read();
        let base_path = p.project_data_dir.join("graph-base.bin");

        // Try to load from disk first (encrypted, with plaintext fallback)
        if base_path.exists() {
            match crate::encrypted_io::load_graph_encrypted(&base_path, 64) {
                Ok(g) => {
                    let count = g.symbol_count();
                    *self.base_graph.write() = Some(Arc::new(g));
                    tracing::info!(symbols = count, "loaded base graph from disk");
                    return;
                }
                Err(_) => {
                    // Fallback to unencrypted for migration
                    match Graph::load(&base_path, 64) {
                        Ok(g) => {
                            let count = g.symbol_count();
                            *self.base_graph.write() = Some(Arc::new(g));
                            tracing::info!(symbols = count, "loaded base graph (unencrypted, will encrypt on next save)");
                            return;
                        }
                        Err(e) => {
                            tracing::warn!(err = %e, "failed to load base graph, will snapshot current");
                        }
                    }
                }
            }
        }

        // Resolve the configured base branch from registry
        let base_branch = self.registry.active_id()
            .map(|id| self.registry.resolve_base_branch(&id))
            .unwrap_or_else(|| "main".to_string());

        let current_branch = wrkr_core::current_branch(&p.project_root);
        tracing::info!(
            base = %base_branch,
            current = ?current_branch,
            "resolved base branch for graph snapshot"
        );
        if current_branch.as_deref() == Some(base_branch.as_str()) {
            drop(p);
            self.snapshot_base_graph();
        }
    }

    /// Snapshot the current live graph as the base graph and persist to disk (encrypted).
    pub fn snapshot_base_graph(&self) {
        let p = self.proj.read();
        let graph = &p.graph;
        let base_path = p.project_data_dir.join("graph-base.bin");
        if let Err(e) = crate::encrypted_io::save_graph_encrypted(graph, &base_path) {
            tracing::warn!(err = %e, "encrypted save failed, falling back to plaintext");
            if let Err(e2) = graph.save(&base_path) {
                tracing::warn!(err = %e2, "failed to save base graph");
            }
        }
        *self.base_graph.write() = Some(graph.clone());
        tracing::info!(symbols = graph.symbol_count(), "base graph snapshot saved");
    }

    /// Compute the diff between base graph and current live graph.
    pub fn graph_delta(&self) -> Option<wrkr_core::GraphDelta> {
        let base = self.base_graph.read().clone()?;
        let live = self.graph();
        Some(wrkr_core::graph_diff(&base, &live))
    }

    // ── Per-project accessors (cheap: clone an Arc or copy a value) ──

    pub fn graph(&self) -> Arc<Graph> { self.proj.read().graph.clone() }
    pub fn issues(&self) -> Arc<IssueStore> { self.proj.read().issues.clone() }
    pub fn proof_store(&self) -> Arc<ProofStore> { self.proj.read().proof_store.clone() }
    pub fn contract_store(&self) -> Arc<ContractStore> { self.proj.read().contract_store.clone() }
    pub fn project_root(&self) -> PathBuf { self.proj.read().project_root.clone() }
    pub fn project_data_dir(&self) -> PathBuf { self.proj.read().project_data_dir.clone() }
    pub fn taint_config(&self) -> wrkr_proof::TaintConfig { self.proj.read().taint_config.clone() }

    /// Read-lock the per-project data for batched field access (avoids repeated lock acquisitions).
    pub fn proj(&self) -> parking_lot::RwLockReadGuard<'_, ProjectData> { self.proj.read() }

    /// Write-lock the per-project data (for mutations like timeline append, stat bumps, etc.)
    pub fn proj_mut(&self) -> parking_lot::RwLockWriteGuard<'_, ProjectData> { self.proj.write() }

    /// Record a timeline entry (e.g. after a proof pass). Keeps last 100.
    pub fn record_timeline_entry(&self, proven: u32, failed: u32, untested: u32, coverage: f32, vulns: u32) {
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let mut p = self.proj.write();
        let cc = p.contract_store.summary().contract_coverage;
        p.timeline.push_back(TimelineEntry { timestamp, proven, failed, untested, coverage, vulns, contract_coverage: cc });
        while p.timeline.len() > 100 {
            p.timeline.pop_front();
        }
    }

    /// Persist all project data to disk. Called periodically and on shutdown.
    pub fn save_all(&self) {
        let p = self.proj.read();
        save_project_data(&p);
        if let Err(e) = self.temporal_store.flush_aggregates() {
            tracing::warn!(err = %e, "failed to flush temporal aggregates");
        }
        if let Err(e) = self.accuracy_engine.flush() {
            tracing::warn!(err = %e, "failed to flush accuracy engine");
        }
    }

    /// Rebuild the cached test impact matrix and coverage gaps from the current graph state.
    pub fn refresh_test_impact(&self) {
        let mut p = self.proj.write();
        let matrix = wrkr_proof::test_impact::build_impact_matrix(&p.graph);
        let gaps = wrkr_proof::test_impact::analyze_gaps(&matrix, None);
        tracing::info!(
            surfaces = matrix.surface_count(),
            tested = matrix.tested_count(),
            gaps = gaps.len(),
            "test impact refreshed"
        );
        p.test_impact = matrix;
        p.coverage_gaps = gaps;
    }

    /// Compute the full impact analysis: graph delta + affected tests + gaps for new code.
    pub fn compute_change_impact(&self) -> Option<ChangeImpact> {
        let delta = self.graph_delta()?;
        if delta.is_empty() {
            return Some(ChangeImpact::empty());
        }
        let p = self.proj.read();
        let changed_hashes: Vec<u64> = delta.all_affected_hashes();
        let impact_items = wrkr_proof::test_impact::analyze_impact(
            &changed_hashes,
            &p.test_impact,
            &p.graph,
        );
        Some(ChangeImpact {
            delta,
            impact_items,
        })
    }

    /// Spawn a background task to collect line-level coverage data.
    /// `self_arc` must be the same `Arc<AppState>` that wraps this instance.
    pub fn spawn_background_coverage(self: &Arc<Self>) {
        let p = self.proj.read();
        let graph = p.graph.clone();
        let project_root = p.project_root.clone();
        let matrix_snapshot = p.test_impact.clone();
        drop(p);

        let state = Arc::clone(self);
        std::thread::Builder::new()
            .name("wrkr-bg-coverage".into())
            .spawn(move || {
                let root_str = project_root.to_string_lossy().to_string();
                tracing::info!("background coverage collection starting");
                let cache = wrkr_proof::test_impact::build_coverage_cache(
                    &matrix_snapshot, &graph, &root_str,
                );
                if !cache.is_empty() {
                    let gaps = wrkr_proof::test_impact::analyze_gaps(&matrix_snapshot, Some(&cache));
                    tracing::info!(cache_entries = cache.len(), gaps = gaps.len(), "background coverage collection complete");
                    state.proj_mut().coverage_gaps = gaps;
                } else {
                    tracing::info!("background coverage: no instrumented data collected");
                }
            })
            .ok();
    }

    /// Switch to a different project. Saves current data, loads new project data with the given graph.
    pub fn switch_project_data(&self, new_project_root: PathBuf, new_project_id: &str, new_graph: Arc<Graph>) {
        // 1) Save current project data
        {
            let p = self.proj.read();
            save_project_data(&p);
        }

        // 2) Build new project data
        let project_data_dir = ProjectRegistry::project_data_dir(new_project_id);
        let _ = std::fs::create_dir_all(&project_data_dir);

        let issues_path = project_data_dir.join(ISSUES_FILE);
        let issues = IssueStore::load_or_new(&issues_path);

        let proofs_path = project_data_dir.join(PROOFS_FILE);
        let proof_store = ProofStore::load_or_new(&proofs_path);

        let contract_store = ContractStore::new();
        let contracts_path = project_data_dir.join(CONTRACTS_FILE);
        let _ = contract_store.load(&contracts_path);

        let timeline = load_timeline(&project_data_dir);
        let cum_stats = CumulativeStats::load(&project_data_dir);

        let taint_config = wrkr_proof::load_taint_config(&new_project_root);
        let conv_mem = wrkr_proof::load_conversation_memory(&new_project_root);
        let mut token_stats = TokenStats::load(&new_project_root);
        token_stats.reset_session();

        let style_fp = wrkr_proof::style_fingerprint(&new_graph);
        let cochange = wrkr_proof::cochange::load_cochange(&new_project_root);
        let behavioral = wrkr_proof::behavioral::load_behavioral(&new_project_root);

        let impact_matrix = wrkr_proof::test_impact::build_impact_matrix(&new_graph);
        let coverage_gaps = wrkr_proof::test_impact::analyze_gaps(&impact_matrix, None);

        let new_proj = ProjectData {
            graph: new_graph,
            issues: Arc::new(issues),
            proof_store: Arc::new(proof_store),
            contract_store: Arc::new(contract_store),
            project_root: new_project_root,
            project_data_dir,
            taint_config,
            timeline,
            conversation_memory: conv_mem,
            token_stats,
            style_fingerprint: style_fp,
            cochange_matrix: cochange,
            behavioral,
            test_impact: impact_matrix,
            coverage_gaps,
            requests: cum_stats.total_requests,
            bytes_saved: cum_stats.total_context_bytes,
            errors: cum_stats.total_errors,
        };

        // 3) Atomic swap
        *self.proj.write() = new_proj;

        tracing::info!(id = %new_project_id, "project data switched");
    }

    pub fn with_proxy_settings(mut self, max_context_bytes: usize, timeout_secs: u64, retries: u32) -> Self {
        self.max_context_bytes = max_context_bytes;
        self.timeout_secs = timeout_secs;
        self.retries = retries;
        self
    }

    pub fn semantic_len(&self) -> usize {
        self.semantic.read().as_ref().map(|s| s.len()).unwrap_or(0)
    }

    pub fn relative_path(&self, absolute: &str) -> String {
        let abs = std::path::Path::new(absolute);
        let root = self.project_root();
        abs.strip_prefix(&root)
            .unwrap_or(abs)
            .to_string_lossy()
            .to_string()
    }

    pub fn record_savings(&self, _original: usize, _optimized: usize, context_bytes: usize) {
        let mut p = self.proj.write();
        p.requests += 1;
        p.bytes_saved += context_bytes as u64;
    }

    pub fn record_error(&self) {
        self.proj.write().errors += 1;
    }

    pub fn total_requests(&self) -> u64 {
        self.proj.read().requests
    }

    pub fn total_context_bytes(&self) -> u64 {
        self.proj.read().bytes_saved
    }

    pub fn total_errors(&self) -> u64 {
        self.proj.read().errors
    }

    /// Check and update the chat rate limit. Returns true if the request is allowed.
    pub fn check_chat_rate_limit(&self) -> bool {
        const MAX_REQUESTS: u64 = 60;
        const WINDOW_SECS: u64 = 60;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let mut guard = self.chat_rate_limit.lock();
        let (count, window_start) = &mut *guard;
        if now - *window_start >= WINDOW_SECS {
            *count = 1;
            *window_start = now;
            true
        } else if *count < MAX_REQUESTS {
            *count += 1;
            true
        } else {
            false
        }
    }
}

fn load_timeline(data_dir: &Path) -> VecDeque<TimelineEntry> {
    let path = data_dir.join(TIMELINE_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => VecDeque::new(),
    }
}

fn save_project_data(p: &ProjectData) {
    let issues_path = p.project_data_dir.join(ISSUES_FILE);
    if let Err(e) = p.issues.save(&issues_path) {
        tracing::warn!(err = %e, "failed to save issues");
    }

    let proofs_path = p.project_data_dir.join(PROOFS_FILE);
    if let Err(e) = p.proof_store.save(&proofs_path) {
        tracing::warn!(err = %e, "failed to save proofs");
    }

    let contracts_path = p.project_data_dir.join(CONTRACTS_FILE);
    if let Err(e) = p.contract_store.save(&contracts_path) {
        tracing::warn!(err = %e, "failed to save contracts");
    }

    let timeline_path = p.project_data_dir.join(TIMELINE_FILE);
    if let Ok(json) = serde_json::to_string_pretty(&p.timeline) {
        let _ = std::fs::write(&timeline_path, json);
    }

    let cum_stats = CumulativeStats {
        total_requests: p.requests,
        total_errors: p.errors,
        total_context_bytes: p.bytes_saved,
    };
    if let Err(e) = cum_stats.save(&p.project_data_dir) {
        tracing::warn!(err = %e, "failed to save cumulative stats");
    }

    let _ = p.token_stats.save(&p.project_root);
    let _ = wrkr_proof::cochange::save_cochange(&p.project_root, &p.cochange_matrix);
    let _ = wrkr_proof::behavioral::save_behavioral(&p.project_root, &p.behavioral);
    let _ = wrkr_proof::save_conversation_memory(&p.project_root, &p.conversation_memory);

    tracing::info!(dir = %p.project_data_dir.display(), "all project data saved");
}
