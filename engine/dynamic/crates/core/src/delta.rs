use blake3::Hasher;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tracing::debug;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Change {
    Added,
    Modified,
    Deleted,
    Renamed { from: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileDelta {
    pub path: String,
    pub change: Change,
    pub hash: String,
}

/// Tracks file content hashes to compute minimal diffs.
///
/// The key insight: a change to a function body that doesn't alter its
/// signature does NOT require updating dependent context. Only the
/// function itself is re-indexed. This mirrors how compiled languages
/// only recompile what depends on a changed *interface*.
pub struct DeltaEngine {
    hashes: HashMap<String, String>,
}

impl DeltaEngine {
    pub fn new() -> Self {
        Self {
            hashes: HashMap::new(),
        }
    }

    /// Compute which files changed since last known state.
    pub fn diff_files(&self, paths: &[String]) -> Vec<FileDelta> {
        let mut deltas = Vec::new();

        let mut seen: HashMap<&str, ()> = HashMap::new();
        for path in paths {
            seen.insert(path.as_str(), ());
            let hash = match std::fs::read(path) {
                Ok(bytes) => hash_bytes(&bytes),
                Err(_) => continue,
            };

            let change = match self.hashes.get(path) {
                None => Change::Added,
                Some(old) if *old != hash => Change::Modified,
                _ => continue,
            };

            debug!(path = %path, change = ?change, "file delta");
            deltas.push(FileDelta {
                path: path.clone(),
                change,
                hash,
            });
        }

        for (path, _) in &self.hashes {
            if !seen.contains_key(path.as_str()) {
                deltas.push(FileDelta {
                    path: path.clone(),
                    change: Change::Deleted,
                    hash: String::new(),
                });
            }
        }

        deltas
    }

    /// Apply deltas — update stored hashes after processing.
    pub fn apply(&mut self, deltas: &[FileDelta]) {
        for d in deltas {
            match d.change {
                Change::Added | Change::Modified => {
                    self.hashes.insert(d.path.clone(), d.hash.clone());
                }
                Change::Deleted => {
                    self.hashes.remove(&d.path);
                }
                Change::Renamed { ref from } => {
                    self.hashes.remove(from);
                    self.hashes.insert(d.path.clone(), d.hash.clone());
                }
            }
        }
    }

    /// Check if a symbol's signature changed vs its body.
    /// Returns (signature_changed, body_changed).
    pub fn classify_symbol_change(old_sig: &str, new_sig: &str, old_body: &str, new_body: &str) -> (bool, bool) {
        let sig_changed = old_sig != new_sig;
        let body_changed = old_body != new_body;
        (sig_changed, body_changed)
    }

    pub fn tracked_count(&self) -> usize {
        self.hashes.len()
    }
}

fn hash_bytes(data: &[u8]) -> String {
    let mut hasher = Hasher::new();
    hasher.update(data);
    hasher.finalize().to_hex().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_new_and_modified() {
        let tmp = std::env::temp_dir().join("wrkr_delta_test.txt");
        std::fs::write(&tmp, b"version 1").unwrap();

        let mut engine = DeltaEngine::new();
        let path = tmp.to_str().unwrap().to_string();

        let d = engine.diff_files(&[path.clone()]);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].change, Change::Added);
        engine.apply(&d);

        let d = engine.diff_files(&[path.clone()]);
        assert_eq!(d.len(), 0, "unchanged file should not appear");

        std::fs::write(&tmp, b"version 2").unwrap();
        let d = engine.diff_files(&[path.clone()]);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].change, Change::Modified);
        engine.apply(&d);

        let d = engine.diff_files(&[]);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].change, Change::Deleted);

        std::fs::remove_file(tmp).ok();
    }

    #[test]
    fn signature_vs_body_classification() {
        let (sig, body) = DeltaEngine::classify_symbol_change(
            "fn foo(x: i32) -> bool",
            "fn foo(x: i32) -> bool",
            "{ x > 0 }",
            "{ x > 0 && x < 100 }",
        );
        assert!(!sig, "signature should not have changed");
        assert!(body, "body should have changed");
    }
}
