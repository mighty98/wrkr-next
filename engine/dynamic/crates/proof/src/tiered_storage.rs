//! Tiered Graph Storage — hot (memory) + warm (SQLite) + cold (cloud D1/R2) for org-scale.
//!
//! At org scale (50+ repos), keeping the full symbol graph in memory is impractical.
//! Three-tier storage with automatic promotion/demotion:
//!
//! **Hot** (memory): Active project's graph + recently accessed cross-repo symbols.
//! **Warm** (SQLite via wrkr-db): All local projects' graphs, indexed by hash.
//! **Cold** (cloud R2 via sync API): Org-wide graph, fetched on-demand over HTTP.
//!
//! Access pattern: hot → warm cache → warm DB → cold HTTP → miss.
//! Promotion: warm symbols accessed ≥ threshold times move to hot.
//! Demotion: hot symbols inactive > threshold seconds flush to warm DB.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::{debug, warn};

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TieredStorageConfig {
    pub hot_max_symbols: usize,
    pub warm_db_path: Option<PathBuf>,
    pub cold_endpoint: Option<String>,
    pub cold_api_key: Option<String>,
    pub cold_project_id: Option<String>,
    pub demote_after_secs: u64,
    pub promote_threshold: u32,
}

impl Default for TieredStorageConfig {
    fn default() -> Self {
        Self {
            hot_max_symbols: 50_000,
            warm_db_path: None,
            cold_endpoint: None,
            cold_api_key: None,
            cold_project_id: None,
            demote_after_secs: 3600,
            promote_threshold: 3,
        }
    }
}

// ─── Symbol record ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredSymbol {
    pub hash: u64,
    pub name: String,
    pub fqn: String,
    pub kind: String,
    pub file_path: String,
    pub repo: String,
    pub line_start: u32,
    pub line_end: u32,
    pub source_hash: u64,
    pub dependencies: Vec<u64>,
    pub dependents: Vec<u64>,
    pub tier: StorageTier,
    pub last_accessed_ms: u64,
    pub access_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StorageTier {
    Hot,
    Warm,
    Cold,
}

// ─── Tiered store ───────────────────────────────────────────────────────────

pub struct TieredStore {
    pub config: TieredStorageConfig,
    hot: HashMap<u64, StoredSymbol>,
    warm_cache: HashMap<u64, StoredSymbol>,
    warm_db: Option<Arc<wrkr_db::Db>>,
    stats: TierStats,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TierStats {
    pub hot_count: usize,
    pub warm_count: usize,
    pub cold_count: usize,
    pub hot_hits: u64,
    pub warm_hits: u64,
    pub cold_hits: u64,
    pub misses: u64,
    pub promotions: u64,
    pub demotions: u64,
}

impl TieredStore {
    pub fn new(config: TieredStorageConfig) -> Self {
        let warm_db = config.warm_db_path.as_ref().and_then(|path| {
            match wrkr_db::Db::open(path) {
                Ok(db) => {
                    debug!(path = %path.display(), "warm tier SQLite opened");
                    Some(Arc::new(db))
                }
                Err(e) => {
                    warn!(err = %e, "failed to open warm tier DB, using cache-only");
                    None
                }
            }
        });

        let warm_count = warm_db.as_ref().map(|db| db.symbol_count() as usize).unwrap_or(0);

        Self {
            config,
            hot: HashMap::new(),
            warm_cache: HashMap::new(),
            warm_db,
            stats: TierStats { warm_count, ..Default::default() },
        }
    }

    /// Construct with an existing Db handle (for sharing with the rest of the engine).
    pub fn with_db(config: TieredStorageConfig, db: Arc<wrkr_db::Db>) -> Self {
        let warm_count = db.symbol_count() as usize;
        Self {
            config,
            hot: HashMap::new(),
            warm_cache: HashMap::new(),
            warm_db: Some(db),
            stats: TierStats { warm_count, ..Default::default() },
        }
    }

    pub fn insert_hot(&mut self, symbol: StoredSymbol) {
        self.hot.insert(symbol.hash, symbol);
        self.stats.hot_count = self.hot.len();
        self.maybe_demote();
    }

    /// Look up a symbol: hot → warm cache → warm DB → cold HTTP → miss.
    pub fn get(&mut self, hash: u64) -> Option<StoredSymbol> {
        let now = epoch_ms();

        if let Some(sym) = self.hot.get_mut(&hash) {
            sym.last_accessed_ms = now;
            sym.access_count += 1;
            self.stats.hot_hits += 1;
            return Some(sym.clone());
        }

        if let Some(mut sym) = self.warm_cache.remove(&hash) {
            sym.last_accessed_ms = now;
            sym.access_count += 1;
            self.stats.warm_hits += 1;

            if sym.access_count >= self.config.promote_threshold {
                sym.tier = StorageTier::Hot;
                self.stats.promotions += 1;
                self.hot.insert(hash, sym.clone());
                self.stats.hot_count = self.hot.len();
            } else {
                self.warm_cache.insert(hash, sym.clone());
            }
            return Some(sym);
        }

        if let Some(sym) = self.load_from_warm_db(hash) {
            self.warm_cache.insert(hash, sym.clone());
            self.stats.warm_hits += 1;
            return Some(sym);
        }

        if let Some(sym) = self.fetch_from_cold(hash) {
            self.warm_cache.insert(hash, sym.clone());
            self.save_to_warm_db(&sym);
            self.stats.cold_hits += 1;
            return Some(sym);
        }

        self.stats.misses += 1;
        None
    }

    pub fn get_batch(&mut self, hashes: &[u64]) -> (Vec<StoredSymbol>, Vec<u64>) {
        let mut found = Vec::new();
        let mut missing = Vec::new();

        for &hash in hashes {
            if let Some(sym) = self.get(hash) {
                found.push(sym);
            } else {
                missing.push(hash);
            }
        }

        (found, missing)
    }

    fn maybe_demote(&mut self) {
        if self.hot.len() <= self.config.hot_max_symbols {
            return;
        }

        let now = epoch_ms();
        let threshold = now.saturating_sub(self.config.demote_after_secs * 1000);

        let to_demote: Vec<u64> = self.hot.iter()
            .filter(|(_, sym)| sym.last_accessed_ms < threshold)
            .map(|(&hash, _)| hash)
            .take(self.hot.len() / 4)
            .collect();

        for hash in to_demote {
            if let Some(mut sym) = self.hot.remove(&hash) {
                sym.tier = StorageTier::Warm;
                self.stats.demotions += 1;
                self.save_to_warm_db(&sym);
                self.warm_cache.insert(hash, sym);
            }
        }

        self.stats.hot_count = self.hot.len();
        self.stats.warm_count = self.warm_cache.len();
    }

    pub fn bulk_store_warm(&mut self, symbols: Vec<StoredSymbol>) {
        for sym in symbols {
            self.save_to_warm_db(&sym);
            self.stats.warm_count += 1;
        }
    }

    pub fn symbols_for_repo(&self, repo: &str) -> Vec<&StoredSymbol> {
        let mut result: Vec<&StoredSymbol> = self.hot.values()
            .filter(|s| s.repo == repo)
            .collect();
        result.extend(self.warm_cache.values().filter(|s| s.repo == repo));
        result
    }

    pub fn cross_repo_deps(&mut self, hash: u64) -> Vec<StoredSymbol> {
        let sym = match self.get(hash) {
            Some(s) => s,
            None => return Vec::new(),
        };

        let mut deps = Vec::new();
        for &dep_hash in &sym.dependencies {
            if let Some(dep) = self.get(dep_hash) {
                if dep.repo != sym.repo {
                    deps.push(dep);
                }
            }
        }
        deps
    }

    /// Push all hot + warm-cache symbols to cold tier (cloud R2).
    /// Called periodically by the sync engine for enterprise/pro users.
    pub fn push_to_cold(&self) -> Result<(), String> {
        let (endpoint, api_key, project_id) = match (
            &self.config.cold_endpoint,
            &self.config.cold_api_key,
            &self.config.cold_project_id,
        ) {
            (Some(e), Some(k), Some(p)) => (e.clone(), k.clone(), p.clone()),
            _ => return Ok(()),
        };

        let mut all_symbols: Vec<&StoredSymbol> = self.hot.values().collect();
        all_symbols.extend(self.warm_cache.values());

        if all_symbols.is_empty() {
            return Ok(());
        }

        let payload = serde_json::to_string(&all_symbols)
            .map_err(|e| format!("serialize: {}", e))?;

        let url = format!("{}/api/sync/{}/graph", endpoint, project_id);

        let client = reqwest::blocking::Client::new();
        let resp = client
            .put(&url)
            .header("Authorization", format!("Bearer {}", api_key))
            .header("Content-Type", "application/json")
            .body(payload)
            .send()
            .map_err(|e| format!("cold push: {}", e))?;

        if !resp.status().is_success() {
            return Err(format!("cold push failed: {}", resp.status()));
        }

        debug!(symbols = all_symbols.len(), "pushed graph to cold tier");
        Ok(())
    }

    /// Flush all warm-cache entries to warm DB before shutdown.
    pub fn flush_warm_cache(&self) {
        for sym in self.warm_cache.values() {
            self.save_to_warm_db(sym);
        }
    }

    pub fn stats(&self) -> &TierStats {
        &self.stats
    }

    pub fn hot_count(&self) -> usize {
        self.hot.len()
    }

    pub fn warm_count(&self) -> usize {
        self.warm_cache.len()
    }

    pub fn warm_db_count(&self) -> i64 {
        self.warm_db.as_ref().map(|db| db.symbol_count()).unwrap_or(0)
    }

    // ─── Warm DB: real SQLite via wrkr-db ───────────────────────────────────

    fn load_from_warm_db(&self, hash: u64) -> Option<StoredSymbol> {
        let db = self.warm_db.as_ref()?;
        let rec = db.get_symbol(hash as i64)?;
        Some(record_to_symbol(rec))
    }

    fn save_to_warm_db(&self, symbol: &StoredSymbol) {
        let db = match &self.warm_db {
            Some(db) => db,
            None => return,
        };
        let deps_json = serde_json::to_string(&symbol.dependencies).unwrap_or_else(|_| "[]".into());
        let depts_json = serde_json::to_string(&symbol.dependents).unwrap_or_else(|_| "[]".into());
        if let Err(e) = db.upsert_symbol(
            symbol.hash as i64,
            &symbol.name,
            &symbol.fqn,
            &symbol.kind,
            &symbol.file_path,
            &symbol.repo,
            symbol.line_start as i64,
            symbol.line_end as i64,
            symbol.source_hash as i64,
            &deps_json,
            &depts_json,
            symbol.last_accessed_ms as i64,
            symbol.access_count as i64,
        ) {
            warn!(err = %e, hash = symbol.hash, "warm DB write failed");
        }
    }

    // ─── Cold tier: HTTP fetch from cloud R2 ────────────────────────────────

    /// D3: Fetch a single symbol by hash from the cold tier.
    /// Uses per-hash endpoint to avoid downloading the entire graph.
    fn fetch_from_cold(&self, hash: u64) -> Option<StoredSymbol> {
        let endpoint = self.config.cold_endpoint.as_ref()?;
        let api_key = self.config.cold_api_key.as_ref()?;
        let project_id = self.config.cold_project_id.as_ref()?;

        // Per-hash API: /api/sync/{project}/symbol/{hash}
        let url = format!("{}/api/sync/{}/symbol/{}", endpoint, project_id, hash);

        let client = reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .ok()?;

        let resp = client
            .get(&url)
            .header("Authorization", format!("Bearer {}", api_key))
            .send()
            .ok()?;

        if !resp.status().is_success() {
            // Fallback: try the bulk endpoint with a hash filter query param
            let bulk_url = format!(
                "{}/api/sync/{}/graph?hash={}",
                endpoint, project_id, hash
            );
            let fallback_resp = client
                .get(&bulk_url)
                .header("Authorization", format!("Bearer {}", api_key))
                .send()
                .ok()?;

            if !fallback_resp.status().is_success() {
                return None;
            }

            let symbols: Vec<StoredSymbol> = fallback_resp.json().ok()?;
            let target = symbols.into_iter().find(|s| s.hash == hash)?;
            debug!(hash = hash, name = %target.name, "fetched from cold tier (bulk fallback)");
            return Some(target);
        }

        let target: StoredSymbol = resp.json().ok()?;
        debug!(hash = hash, name = %target.name, "fetched from cold tier (per-hash)");
        Some(target)
    }
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn record_to_symbol(rec: wrkr_db::SymbolRecord) -> StoredSymbol {
    let dependencies: Vec<u64> = serde_json::from_str(&rec.dependencies).unwrap_or_default();
    let dependents: Vec<u64> = serde_json::from_str(&rec.dependents).unwrap_or_default();
    StoredSymbol {
        hash: rec.hash as u64,
        name: rec.name,
        fqn: rec.fqn,
        kind: rec.kind,
        file_path: rec.file_path,
        repo: rec.repo,
        line_start: rec.line_start as u32,
        line_end: rec.line_end as u32,
        source_hash: rec.source_hash as u64,
        dependencies,
        dependents,
        tier: StorageTier::Warm,
        last_accessed_ms: rec.last_accessed_ms as u64,
        access_count: rec.access_count as u32,
    }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn make_symbol(hash: u64, name: &str, repo: &str) -> StoredSymbol {
        StoredSymbol {
            hash,
            name: name.into(),
            fqn: format!("{}::{}", repo, name),
            kind: "Function".into(),
            file_path: "src/lib.rs".into(),
            repo: repo.into(),
            line_start: 1,
            line_end: 10,
            source_hash: hash * 7,
            dependencies: Vec::new(),
            dependents: Vec::new(),
            tier: StorageTier::Hot,
            last_accessed_ms: epoch_ms(),
            access_count: 0,
        }
    }

    fn store_with_db() -> TieredStore {
        let db = Arc::new(wrkr_db::Db::open_memory().unwrap());
        TieredStore::with_db(TieredStorageConfig::default(), db)
    }

    #[test]
    fn hot_insert_and_get() {
        let mut store = store_with_db();
        store.insert_hot(make_symbol(1, "foo", "repo-a"));
        let result = store.get(1);
        assert!(result.is_some());
        assert_eq!(result.unwrap().name, "foo");
        assert_eq!(store.stats().hot_hits, 1);
    }

    #[test]
    fn miss_returns_none() {
        let mut store = store_with_db();
        assert!(store.get(999).is_none());
        assert_eq!(store.stats().misses, 1);
    }

    #[test]
    fn warm_promotion() {
        let db = Arc::new(wrkr_db::Db::open_memory().unwrap());
        let config = TieredStorageConfig { promote_threshold: 2, ..Default::default() };
        let mut store = TieredStore::with_db(config, db);

        let mut sym = make_symbol(1, "bar", "repo-b");
        sym.tier = StorageTier::Warm;
        sym.access_count = 1;
        store.warm_cache.insert(1, sym);

        let result = store.get(1);
        assert!(result.is_some());
        assert!(store.hot.contains_key(&1));
        assert_eq!(store.stats().promotions, 1);
    }

    #[test]
    fn warm_db_roundtrip() {
        let mut store = store_with_db();

        let sym = make_symbol(42, "persisted_fn", "repo-x");
        store.save_to_warm_db(&sym);

        let loaded = store.load_from_warm_db(42);
        assert!(loaded.is_some(), "symbol should persist to warm DB");
        let loaded = loaded.unwrap();
        assert_eq!(loaded.name, "persisted_fn");
        assert_eq!(loaded.repo, "repo-x");
        assert_eq!(loaded.hash, 42);
    }

    #[test]
    fn warm_db_survives_cache_eviction() {
        let mut store = store_with_db();

        store.insert_hot(make_symbol(1, "a", "repo"));
        let sym = store.hot.remove(&1).unwrap();
        store.save_to_warm_db(&sym);
        store.warm_cache.clear();

        let result = store.get(1);
        assert!(result.is_some(), "should load from warm DB after cache miss");
        assert_eq!(store.stats().warm_hits, 1);
    }

    #[test]
    fn bulk_store_warm_persists() {
        let mut store = store_with_db();

        let symbols = vec![
            make_symbol(10, "fn_a", "repo"),
            make_symbol(11, "fn_b", "repo"),
            make_symbol(12, "fn_c", "repo"),
        ];
        store.bulk_store_warm(symbols);

        assert_eq!(store.warm_db_count(), 3);
        let loaded = store.load_from_warm_db(11);
        assert!(loaded.is_some());
        assert_eq!(loaded.unwrap().name, "fn_b");
    }

    #[test]
    fn dependencies_roundtrip_through_db() {
        let mut store = store_with_db();

        let mut sym = make_symbol(100, "caller", "repo");
        sym.dependencies = vec![200, 300];
        sym.dependents = vec![50];
        store.save_to_warm_db(&sym);

        let loaded = store.load_from_warm_db(100).unwrap();
        assert_eq!(loaded.dependencies, vec![200, 300]);
        assert_eq!(loaded.dependents, vec![50]);
    }

    #[test]
    fn batch_get() {
        let mut store = store_with_db();
        store.insert_hot(make_symbol(1, "a", "repo"));
        store.insert_hot(make_symbol(2, "b", "repo"));

        let (found, missing) = store.get_batch(&[1, 2, 3]);
        assert_eq!(found.len(), 2);
        assert_eq!(missing, vec![3]);
    }

    #[test]
    fn symbols_for_repo() {
        let mut store = store_with_db();
        store.insert_hot(make_symbol(1, "a", "repo-a"));
        store.insert_hot(make_symbol(2, "b", "repo-a"));
        store.insert_hot(make_symbol(3, "c", "repo-b"));

        let repo_a = store.symbols_for_repo("repo-a");
        assert_eq!(repo_a.len(), 2);
    }

    #[test]
    fn cross_repo_deps() {
        let mut store = store_with_db();

        let mut sym_a = make_symbol(1, "caller", "repo-a");
        sym_a.dependencies = vec![2, 3];
        store.insert_hot(sym_a);
        store.insert_hot(make_symbol(2, "dep_same", "repo-a"));
        store.insert_hot(make_symbol(3, "dep_other", "repo-b"));

        let cross_deps = store.cross_repo_deps(1);
        assert_eq!(cross_deps.len(), 1);
        assert_eq!(cross_deps[0].repo, "repo-b");
    }

    #[test]
    fn demote_writes_to_warm_db() {
        let db = Arc::new(wrkr_db::Db::open_memory().unwrap());
        let config = TieredStorageConfig {
            hot_max_symbols: 5,
            demote_after_secs: 0,
            ..Default::default()
        };
        let mut store = TieredStore::with_db(config, db);

        for i in 0..10 {
            let mut sym = make_symbol(i, &format!("fn_{}", i), "repo");
            sym.last_accessed_ms = 0;
            store.insert_hot(sym);
        }

        assert!(store.hot_count() <= 10);
        assert!(store.warm_db_count() > 0, "demoted symbols should be in warm DB");
    }

    #[test]
    fn tier_stats_tracking() {
        let mut store = store_with_db();
        store.insert_hot(make_symbol(1, "a", "repo"));
        store.get(1);
        store.get(999);

        let stats = store.stats();
        assert_eq!(stats.hot_hits, 1);
        assert_eq!(stats.misses, 1);
        assert_eq!(stats.hot_count, 1);
    }

    #[test]
    fn flush_warm_cache_persists_all() {
        let mut store = store_with_db();

        store.warm_cache.insert(1, make_symbol(1, "cached_a", "repo"));
        store.warm_cache.insert(2, make_symbol(2, "cached_b", "repo"));
        store.flush_warm_cache();

        assert_eq!(store.warm_db_count(), 2);
    }

    #[test]
    fn push_to_cold_skips_without_config() {
        let store = store_with_db();
        assert!(store.push_to_cold().is_ok(), "should no-op without cold config");
    }
}
