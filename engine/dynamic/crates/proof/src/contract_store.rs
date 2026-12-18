//! Thread-safe storage for inferred contracts.
//!
//! Stores `AnnotatedContract`s keyed by symbol hash, provides lookup,
//! listing, summary, and JSON persistence.

use parking_lot::RwLock;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::contract::{AnnotatedContract, ContractStatus, ContractSummary};

/// Thread-safe store for all inferred contracts.
pub struct ContractStore {
    contracts: RwLock<HashMap<u64, AnnotatedContract>>,
}

impl ContractStore {
    pub fn new() -> Self {
        Self {
            contracts: RwLock::new(HashMap::new()),
        }
    }

    pub fn upsert(&self, contract: AnnotatedContract) {
        self.contracts.write().insert(contract.symbol_hash, contract);
    }

    pub fn get(&self, hash: u64) -> Option<AnnotatedContract> {
        self.contracts.read().get(&hash).cloned()
    }

    pub fn remove(&self, hash: u64) -> Option<AnnotatedContract> {
        self.contracts.write().remove(&hash)
    }

    pub fn all(&self) -> Vec<AnnotatedContract> {
        self.contracts.read().values().cloned().collect()
    }

    pub fn count(&self) -> usize {
        self.contracts.read().len()
    }

    pub fn summary(&self) -> ContractSummary {
        let contracts = self.contracts.read();
        let all: Vec<_> = contracts.values().cloned().collect();
        ContractSummary::from_contracts(&all)
    }

    /// Update the status of a specific contract.
    pub fn set_status(&self, hash: u64, status: ContractStatus) {
        if let Some(c) = self.contracts.write().get_mut(&hash) {
            c.status = status;
        }
    }

    /// Get contracts matching a file path prefix.
    pub fn contracts_for_file(&self, file_path: &str) -> Vec<AnnotatedContract> {
        self.contracts
            .read()
            .values()
            .filter(|c| c.file_path == file_path)
            .cloned()
            .collect()
    }

    /// Get only violated contracts.
    pub fn violated(&self) -> Vec<AnnotatedContract> {
        self.contracts
            .read()
            .values()
            .filter(|c| c.has_violations())
            .cloned()
            .collect()
    }

    /// Get only inferred (not yet verified) contracts.
    pub fn unverified(&self) -> Vec<AnnotatedContract> {
        self.contracts
            .read()
            .values()
            .filter(|c| matches!(c.status, ContractStatus::Inferred))
            .cloned()
            .collect()
    }

    /// Persist all contracts to a JSON file.
    pub fn save(&self, path: &Path) -> Result<(), String> {
        let snapshot: Vec<AnnotatedContract> = self.all();
        let json = serde_json::to_string_pretty(&snapshot)
            .map_err(|e| format!("serialize: {}", e))?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
        }
        fs::write(path, json).map_err(|e| format!("write: {}", e))?;
        Ok(())
    }

    /// Load contracts from a JSON file.
    pub fn load(&self, path: &Path) -> Result<usize, String> {
        if !path.exists() {
            return Ok(0);
        }
        let data = fs::read_to_string(path).map_err(|e| format!("read: {}", e))?;
        let loaded: Vec<AnnotatedContract> =
            serde_json::from_str(&data).map_err(|e| format!("deserialize: {}", e))?;
        let count = loaded.len();
        let mut store = self.contracts.write();
        for c in loaded {
            store.insert(c.symbol_hash, c);
        }
        Ok(count)
    }

    /// Remove all contracts whose source_hash no longer matches,
    /// indicating the function source has changed.
    pub fn evict_stale(&self, current_hashes: &HashMap<u64, [u8; 32]>) -> usize {
        let mut store = self.contracts.write();
        let before = store.len();
        store.retain(|hash, contract| {
            current_hashes
                .get(hash)
                .map(|h| *h == contract.source_hash)
                .unwrap_or(false)
        });
        before - store.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::*;

    fn make_contract(hash: u64, name: &str, status: ContractStatus) -> AnnotatedContract {
        AnnotatedContract {
            symbol_hash: hash,
            symbol_name: name.into(),
            file_path: "src/main.rs".into(),
            preconditions: vec![AnnotatedPrecondition {
                condition: Precondition::ParamNonNull { param: "x".into() },
                source: ContractSource::Cfg { line: 1 },
                confidence: ContractConfidence::Medium,
            }],
            postconditions: vec![],
            effects: vec![],
            trust_boundaries: vec![],
            status,
            source_hash: [42; 32],
        }
    }

    #[test]
    fn upsert_and_get() {
        let store = ContractStore::new();
        let c = make_contract(1, "foo", ContractStatus::Inferred);
        store.upsert(c.clone());
        assert_eq!(store.count(), 1);
        let got = store.get(1).unwrap();
        assert_eq!(got.symbol_name, "foo");
    }

    #[test]
    fn summary_works() {
        let store = ContractStore::new();
        store.upsert(make_contract(1, "a", ContractStatus::Proven {
            observations: 100, coverage: 1.0, verified_at_ms: 0,
        }));
        store.upsert(make_contract(2, "b", ContractStatus::Violated {
            counterexample: "null".into(), violated_at_ms: 0,
        }));
        store.upsert(make_contract(3, "c", ContractStatus::Inferred));

        let s = store.summary();
        assert_eq!(s.total_contracts, 3);
        assert_eq!(s.proven, 1);
        assert_eq!(s.violated, 1);
        assert_eq!(s.inferred, 1);
    }

    #[test]
    fn evict_stale_removes_changed() {
        let store = ContractStore::new();
        store.upsert(make_contract(1, "unchanged", ContractStatus::Inferred));
        store.upsert(make_contract(2, "changed", ContractStatus::Inferred));

        let mut current = HashMap::new();
        current.insert(1u64, [42u8; 32]); // same hash
        current.insert(2u64, [99u8; 32]); // different hash

        let evicted = store.evict_stale(&current);
        assert_eq!(evicted, 1);
        assert_eq!(store.count(), 1);
        assert!(store.get(1).is_some());
        assert!(store.get(2).is_none());
    }

    #[test]
    fn violated_filter() {
        let store = ContractStore::new();
        store.upsert(make_contract(1, "ok", ContractStatus::Inferred));
        store.upsert(make_contract(2, "bad", ContractStatus::Violated {
            counterexample: "x=null".into(), violated_at_ms: 0,
        }));

        let violated = store.violated();
        assert_eq!(violated.len(), 1);
        assert_eq!(violated[0].symbol_name, "bad");
    }

    #[test]
    fn save_and_load() {
        let dir = std::env::temp_dir().join("wrkr_contract_store_test");
        let path = dir.join("contracts.json");
        let _ = fs::remove_dir_all(&dir);

        let store = ContractStore::new();
        store.upsert(make_contract(1, "persist_me", ContractStatus::Inferred));
        store.save(&path).expect("save failed");

        let store2 = ContractStore::new();
        let loaded = store2.load(&path).expect("load failed");
        assert_eq!(loaded, 1);
        assert_eq!(store2.get(1).unwrap().symbol_name, "persist_me");

        let _ = fs::remove_dir_all(&dir);
    }
}
