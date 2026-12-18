//! Pattern Learner — generalizes FP patterns from exact-match to similarity clusters.
//!
//! The existing FP system in memory.rs uses exact rule_id + file_pattern matching.
//! This module extends it with:
//!
//! 1. **Context hashing** — fingerprints the AST context around a finding
//! 2. **Similarity clustering** — groups similar dismissed findings
//! 3. **Pattern generalization** — when N similar findings are dismissed,
//!    learns the *pattern* rather than the individual instance
//! 4. **Proactive suppression** — predicts FP for new findings matching learned patterns
//!
//! Unlike the existing exact-match system, this learns that "any DIM200 finding
//! inside a logging function is probably FP" after seeing 3 specific cases.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

const PATTERNS_FILE: &str = ".wrkr/learned-patterns.json";
const MIN_CLUSTER_SIZE: usize = 3;
const SIMILARITY_THRESHOLD: f64 = 0.7;

// ─── Context fingerprint ────────────────────────────────────────────────────

/// A fingerprint of the code context around a finding, used for similarity.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextFingerprint {
    pub rule_id: String,
    /// Structural features of the surrounding code
    pub features: ContextFeatures,
    /// Hash for fast equality checks
    pub hash: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextFeatures {
    /// Parent function/method name pattern (e.g., "log_*", "test_*")
    pub parent_fn_pattern: Option<String>,
    /// Whether inside a try/catch or error handler
    pub in_error_handler: bool,
    /// Whether inside a test file
    pub in_test_file: bool,
    /// Whether inside a logging/debug context
    pub in_logging_context: bool,
    /// Surrounding AST node types (parent, grandparent)
    pub ast_context: Vec<String>,
    /// File path pattern (directory, not full path)
    pub dir_pattern: String,
    /// Language
    pub language: String,
}

impl ContextFingerprint {
    /// Compute similarity between two fingerprints (0.0 = different, 1.0 = identical).
    pub fn similarity(&self, other: &ContextFingerprint) -> f64 {
        if self.rule_id != other.rule_id {
            return 0.0;
        }

        let mut score = 0.0;
        let mut total = 0.0;

        // Same parent function pattern (weight: 3)
        total += 3.0;
        if self.features.parent_fn_pattern == other.features.parent_fn_pattern {
            score += 3.0;
        } else if let (Some(a), Some(b)) = (&self.features.parent_fn_pattern, &other.features.parent_fn_pattern) {
            if a.split('_').next() == b.split('_').next() {
                score += 1.5;
            }
        }

        // Same structural context (weight: 2 each)
        total += 2.0;
        if self.features.in_error_handler == other.features.in_error_handler { score += 2.0; }
        total += 2.0;
        if self.features.in_test_file == other.features.in_test_file { score += 2.0; }
        total += 2.0;
        if self.features.in_logging_context == other.features.in_logging_context { score += 2.0; }

        // AST context overlap (weight: 3)
        total += 3.0;
        let self_set: std::collections::HashSet<&str> = self.features.ast_context.iter().map(|s| s.as_str()).collect();
        let other_set: std::collections::HashSet<&str> = other.features.ast_context.iter().map(|s| s.as_str()).collect();
        let intersection = self_set.intersection(&other_set).count() as f64;
        let union = self_set.union(&other_set).count().max(1) as f64;
        score += (intersection / union) * 3.0;

        // Same directory pattern (weight: 1)
        total += 1.0;
        if self.features.dir_pattern == other.features.dir_pattern { score += 1.0; }

        // Same language (weight: 1)
        total += 1.0;
        if self.features.language == other.features.language { score += 1.0; }

        if total > 0.0 { score / total } else { 0.0 }
    }

    pub fn fingerprint_from_context(
        rule_id: &str,
        file_path: &str,
        parent_fn: Option<&str>,
        language: &str,
        surrounding_code: &str,
    ) -> Self {
        let in_test_file = file_path.contains("test") || file_path.contains("spec");
        let in_logging = surrounding_code.contains("log") || surrounding_code.contains("debug")
            || surrounding_code.contains("trace") || surrounding_code.contains("println");
        let in_error_handler = surrounding_code.contains("catch") || surrounding_code.contains("except")
            || surrounding_code.contains("rescue") || surrounding_code.contains("Err(");

        let dir_pattern = Path::new(file_path)
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();

        let mut ast_context = Vec::new();
        if in_error_handler { ast_context.push("error_handler".into()); }
        if in_logging { ast_context.push("logging".into()); }
        if in_test_file { ast_context.push("test".into()); }
        if surrounding_code.contains("assert") { ast_context.push("assertion".into()); }
        if surrounding_code.contains("mock") || surrounding_code.contains("stub") {
            ast_context.push("mocking".into());
        }

        let parent_fn_pattern = parent_fn.map(|f| generalize_fn_name(f));

        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        use std::hash::{Hash, Hasher};
        rule_id.hash(&mut hasher);
        parent_fn_pattern.hash(&mut hasher);
        in_error_handler.hash(&mut hasher);
        in_test_file.hash(&mut hasher);
        dir_pattern.hash(&mut hasher);
        let hash = hasher.finish();

        ContextFingerprint {
            rule_id: rule_id.to_string(),
            features: ContextFeatures {
                parent_fn_pattern,
                in_error_handler,
                in_test_file,
                in_logging_context: in_logging,
                ast_context,
                dir_pattern,
                language: language.to_string(),
            },
            hash,
        }
    }
}

/// Generalize a function name into a pattern (e.g., "test_login" → "test_*")
fn generalize_fn_name(name: &str) -> String {
    let prefixes = ["test_", "log_", "debug_", "handle_", "on_", "setup_", "teardown_", "mock_"];
    for prefix in prefixes {
        if name.starts_with(prefix) {
            return format!("{}*", prefix);
        }
    }
    name.to_string()
}

// ─── Learned patterns ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LearnedPattern {
    pub id: String,
    pub rule_id: String,
    /// The generalized features that define this pattern
    pub features: ContextFeatures,
    /// How many individual dismissals contributed to this pattern
    pub supporting_instances: usize,
    /// Confidence: increases with instances, decreases with false negatives
    pub confidence: f64,
    /// Timestamp of last update
    pub last_updated_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PatternStore {
    /// Finalized patterns used for proactive suppression
    pub patterns: Vec<LearnedPattern>,
    /// Pending dismissals waiting to cluster into patterns
    pub pending: Vec<DismissedFinding>,
    pub version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DismissedFinding {
    pub fingerprint: ContextFingerprint,
    pub timestamp_ms: u64,
}

impl PatternStore {
    /// Record a dismissed finding. If enough similar dismissals cluster,
    /// promotes them into a LearnedPattern.
    pub fn record_dismissal(&mut self, fingerprint: ContextFingerprint) {
        self.pending.push(DismissedFinding {
            fingerprint,
            timestamp_ms: epoch_ms(),
        });
        self.try_promote();
        self.version += 1;
    }

    /// Check if a new finding matches any learned pattern (proactive FP prediction).
    pub fn matches_pattern(&self, fingerprint: &ContextFingerprint) -> Option<&LearnedPattern> {
        self.patterns.iter().find(|p| {
            p.rule_id == fingerprint.rule_id && p.confidence >= 0.5 && {
                let pattern_fp = ContextFingerprint {
                    rule_id: p.rule_id.clone(),
                    features: p.features.clone(),
                    hash: 0,
                };
                pattern_fp.similarity(fingerprint) >= SIMILARITY_THRESHOLD
            }
        })
    }

    /// Record that a finding matching a pattern was NOT dismissed (false prediction).
    /// Decreases confidence of the matching pattern.
    pub fn record_false_prediction(&mut self, pattern_id: &str) {
        if let Some(pattern) = self.patterns.iter_mut().find(|p| p.id == *pattern_id) {
            pattern.confidence *= 0.85;
            if pattern.confidence < 0.1 {
                // Pattern is unreliable — remove it
                self.patterns.retain(|p| p.id != pattern_id);
            }
        }
        self.version += 1;
    }

    /// Try to promote pending dismissals into learned patterns.
    fn try_promote(&mut self) {
        if self.pending.len() < MIN_CLUSTER_SIZE {
            return;
        }

        let mut promoted = Vec::new();

        // Group by rule_id first (cheap filter)
        let mut by_rule: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, d) in self.pending.iter().enumerate() {
            by_rule.entry(d.fingerprint.rule_id.clone()).or_default().push(i);
        }

        for (rule_id, indices) in &by_rule {
            if indices.len() < MIN_CLUSTER_SIZE {
                continue;
            }

            // Find clusters within this rule's pending findings
            let mut clustered: Vec<bool> = vec![false; indices.len()];

            for i in 0..indices.len() {
                if clustered[i] { continue; }

                let mut cluster = vec![indices[i]];
                for j in (i + 1)..indices.len() {
                    if clustered[j] { continue; }
                    let sim = self.pending[indices[i]].fingerprint
                        .similarity(&self.pending[indices[j]].fingerprint);
                    if sim >= SIMILARITY_THRESHOLD {
                        cluster.push(indices[j]);
                        clustered[j] = true;
                    }
                }

                if cluster.len() >= MIN_CLUSTER_SIZE {
                    // Promote: use the first item as the pattern template
                    let template = &self.pending[cluster[0]].fingerprint;
                    let confidence = (cluster.len() as f64 / (cluster.len() as f64 + 2.0)).min(0.95);

                    // Check if this pattern already exists
                    let already_exists = self.patterns.iter().any(|p| {
                        p.rule_id == *rule_id && {
                            let pfp = ContextFingerprint {
                                rule_id: p.rule_id.clone(),
                                features: p.features.clone(),
                                hash: 0,
                            };
                            pfp.similarity(template) >= 0.9
                        }
                    });

                    if !already_exists {
                        let pattern = LearnedPattern {
                            id: format!("pat-{}-{}", rule_id, epoch_ms()),
                            rule_id: rule_id.clone(),
                            features: template.features.clone(),
                            supporting_instances: cluster.len(),
                            confidence,
                            last_updated_ms: epoch_ms(),
                        };
                        self.patterns.push(pattern);
                    } else {
                        // Update existing pattern's confidence and instance count
                        if let Some(existing) = self.patterns.iter_mut().find(|p| {
                            p.rule_id == *rule_id && {
                                let pfp = ContextFingerprint {
                                    rule_id: p.rule_id.clone(),
                                    features: p.features.clone(),
                                    hash: 0,
                                };
                                pfp.similarity(template) >= 0.9
                            }
                        }) {
                            existing.supporting_instances += cluster.len();
                            existing.confidence = (existing.supporting_instances as f64
                                / (existing.supporting_instances as f64 + 2.0)).min(0.95);
                            existing.last_updated_ms = epoch_ms();
                        }
                    }

                    for &idx in &cluster {
                        promoted.push(idx);
                    }
                    clustered[i] = true;
                }
            }
        }

        // Remove promoted pending items
        promoted.sort_unstable();
        promoted.dedup();
        for &idx in promoted.iter().rev() {
            if idx < self.pending.len() {
                self.pending.swap_remove(idx);
            }
        }

        // Prune old pending items (> 30 days)
        let cutoff = epoch_ms().saturating_sub(30 * 24 * 3600 * 1000);
        self.pending.retain(|d| d.timestamp_ms >= cutoff);
    }

    /// Get all active patterns for display.
    pub fn active_patterns(&self) -> Vec<&LearnedPattern> {
        self.patterns.iter()
            .filter(|p| p.confidence >= 0.3)
            .collect()
    }

    /// Summary for context injection.
    pub fn to_context_lines(&self) -> Vec<String> {
        let active = self.active_patterns();
        if active.is_empty() {
            return vec![];
        }

        let mut lines = vec![format!("Learned FP patterns ({}):", active.len())];
        for p in active.iter().take(10) {
            let ctx = if p.features.in_test_file { " in tests" }
                else if p.features.in_error_handler { " in error handlers" }
                else if p.features.in_logging_context { " in logging" }
                else { "" };
            lines.push(format!(
                "  {} {} ({:.0}% conf, {} instances){}",
                p.rule_id,
                p.features.parent_fn_pattern.as_deref().unwrap_or("*"),
                p.confidence * 100.0,
                p.supporting_instances,
                ctx,
            ));
        }
        lines
    }
}

// ─── Persistence ────────────────────────────────────────────────────────────

pub fn load_patterns(project_root: &Path) -> PatternStore {
    let path = project_root.join(PATTERNS_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => PatternStore::default(),
    }
}

pub fn save_patterns(project_root: &Path, store: &PatternStore) -> std::io::Result<()> {
    let path = project_root.join(PATTERNS_FILE);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(store)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn make_fingerprint(rule: &str, parent: &str, in_test: bool) -> ContextFingerprint {
        ContextFingerprint::fingerprint_from_context(
            rule, if in_test { "tests/test_auth.py" } else { "src/auth.py" },
            Some(parent), "python", "",
        )
    }

    #[test]
    fn similar_fingerprints_cluster() {
        let a = make_fingerprint("DIM200", "test_login_success", true);
        let b = make_fingerprint("DIM200", "test_login_failure", true);
        let sim = a.similarity(&b);
        assert!(sim > 0.6, "Similar test functions should cluster: {}", sim);
    }

    #[test]
    fn different_rules_dont_cluster() {
        let a = make_fingerprint("DIM200", "test_login", true);
        let b = make_fingerprint("CWE-89", "test_login", true);
        assert_eq!(a.similarity(&b), 0.0, "Different rules should not match");
    }

    #[test]
    fn promotion_after_min_cluster_size() {
        let mut store = PatternStore::default();
        for i in 0..5 {
            let fp = make_fingerprint("DIM200", &format!("test_auth_{}", i), true);
            store.record_dismissal(fp);
        }
        assert!(!store.patterns.is_empty(), "Should promote after {} dismissals", MIN_CLUSTER_SIZE);
        assert!(store.patterns[0].confidence > 0.5);
    }

    #[test]
    fn proactive_match_after_promotion() {
        let mut store = PatternStore::default();
        for i in 0..5 {
            let fp = make_fingerprint("DIM200", &format!("test_auth_{}", i), true);
            store.record_dismissal(fp);
        }

        let new_finding = make_fingerprint("DIM200", "test_auth_new", true);
        let matched = store.matches_pattern(&new_finding);
        assert!(matched.is_some(), "New similar finding should match learned pattern");
    }

    #[test]
    fn false_prediction_degrades_confidence() {
        let mut store = PatternStore::default();
        for i in 0..5 {
            let fp = make_fingerprint("DIM200", &format!("test_auth_{}", i), true);
            store.record_dismissal(fp);
        }

        let pattern_id = store.patterns[0].id.clone();
        let initial_confidence = store.patterns[0].confidence;

        for _ in 0..5 {
            store.record_false_prediction(&pattern_id);
        }

        if let Some(p) = store.patterns.iter().find(|p| p.id == pattern_id) {
            assert!(p.confidence < initial_confidence, "Confidence should decrease");
        }
    }

    #[test]
    fn fn_name_generalization() {
        assert_eq!(generalize_fn_name("test_login"), "test_*");
        assert_eq!(generalize_fn_name("handle_request"), "handle_*");
        assert_eq!(generalize_fn_name("process_data"), "process_data");
    }

    #[test]
    fn context_lines_informative() {
        let mut store = PatternStore::default();
        for i in 0..5 {
            store.record_dismissal(make_fingerprint("DIM200", &format!("test_x_{}", i), true));
        }
        let lines = store.to_context_lines();
        assert!(!lines.is_empty());
        assert!(lines[0].contains("Learned FP patterns"));
    }

    #[test]
    fn persistence_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-patterns-test");
        let _ = std::fs::create_dir_all(&dir);

        let mut store = PatternStore::default();
        for i in 0..5 {
            store.record_dismissal(make_fingerprint("DIM200", &format!("test_{}", i), true));
        }

        save_patterns(&dir, &store).unwrap();
        let loaded = load_patterns(&dir);
        assert_eq!(loaded.patterns.len(), store.patterns.len());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
