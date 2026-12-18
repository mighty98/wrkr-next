use crate::seeds::SeedValue;
use std::path::{Path, PathBuf};

/// Persistent corpus storage — saves interesting inputs to disk.
pub struct Corpus {
    dir: PathBuf,
}

impl Corpus {
    pub fn new(cache_dir: &Path) -> Self {
        let dir = cache_dir.join("corpus");
        let _ = std::fs::create_dir_all(&dir);
        Self { dir }
    }

    fn entry_path(&self, symbol_hash: u64) -> PathBuf {
        self.dir.join(format!("{:016x}.json", symbol_hash))
    }

    /// Save all corpus entries for a symbol (replaces existing).
    pub fn save(&self, symbol_hash: u64, entries: &[Vec<SeedValue>]) {
        if entries.is_empty() {
            return;
        }
        let path = self.entry_path(symbol_hash);
        if let Ok(json) = serde_json::to_string(entries) {
            let _ = std::fs::write(path, json);
        }
    }

    /// Load saved corpus entries for a symbol.
    /// Returns a Vec of input sequences (each sequence is a Vec<SeedValue>).
    pub fn load(&self, symbol_hash: u64) -> Vec<Vec<SeedValue>> {
        let path = self.entry_path(symbol_hash);
        let Ok(content) = std::fs::read_to_string(&path) else {
            return Vec::new();
        };
        serde_json::from_str(&content).unwrap_or_else(|e| {
            tracing::warn!("corrupted corpus file: {}", e);
            Vec::new()
        })
    }

    /// Clear corpus for a symbol (e.g., after source change).
    pub fn clear(&self, symbol_hash: u64) {
        let path = self.entry_path(symbol_hash);
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn corpus_save_load_roundtrip() {
        let tmp = env::temp_dir().join("wrkr_corpus_test");
        let _ = std::fs::create_dir_all(&tmp);
        let corpus = Corpus::new(&tmp);

        let symbol_hash = 0x1234_5678_9abc_def0u64;
        let inputs: Vec<Vec<SeedValue>> = vec![
            vec![SeedValue::I64(42), SeedValue::String("hello".into())],
            vec![SeedValue::Bool(true), SeedValue::Null],
        ];

        corpus.clear(symbol_hash);
        corpus.save(symbol_hash, &inputs);

        let loaded = corpus.load(symbol_hash);
        assert_eq!(loaded.len(), 2);
        assert_eq!(loaded[0].len(), 2);
        assert_eq!(loaded[1].len(), 2);
        match &loaded[0][0] {
            SeedValue::I64(n) => assert_eq!(*n, 42),
            _ => panic!("expected I64"),
        }
        match &loaded[0][1] {
            SeedValue::String(s) => assert_eq!(s, "hello"),
            _ => panic!("expected String"),
        }

        corpus.clear(symbol_hash);
        assert!(corpus.load(symbol_hash).is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
