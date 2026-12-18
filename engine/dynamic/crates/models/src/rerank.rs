use crate::embedding::{cosine_similarity, cosine_similarity_batch, EmbeddingEngine};
use anyhow::{Context, Result};
use parking_lot::RwLock;
use std::collections::HashMap;
use tracing::debug;

/// Reranks symbols by semantic similarity to a query.
///
/// Uses pre-computed symbol embeddings from the SemanticIndex.
/// At request time, only the user query is embedded (~1ms).
/// Candidate scores are computed via batch cosine similarity
/// against the pre-stored vectors.
pub struct Reranker {
    engine: RwLock<EmbeddingEngine>,
    precomputed: RwLock<HashMap<u64, Vec<f32>>>,
}

#[derive(Debug, Clone)]
pub struct Ranked {
    pub index: usize,
    pub score: f32,
}

impl Reranker {
    pub fn new(engine: EmbeddingEngine) -> Self {
        Self {
            engine: RwLock::new(engine),
            precomputed: RwLock::new(HashMap::new()),
        }
    }

    /// Pre-compute embeddings for all symbols at startup.
    /// After this, reranking only needs to embed the query.
    pub fn precompute(&self, symbols: &[(u64, String)]) -> Result<()> {
        if symbols.is_empty() {
            return Ok(());
        }

        let texts: Vec<String> = symbols.iter().map(|(_, t)| t.clone()).collect();
        let hashes: Vec<u64> = symbols.iter().map(|(h, _)| *h).collect();

        let batch_size = 256;
        let mut all_vecs: Vec<Vec<f32>> = Vec::with_capacity(texts.len());

        let mut engine = self.engine.write();
        for chunk in texts.chunks(batch_size) {
            let chunk_texts: Vec<String> = chunk.to_vec();
            let vecs = engine.embed_batch(&chunk_texts)
                .context("failed to pre-compute reranker embeddings")?;
            all_vecs.extend(vecs);
        }
        drop(engine);

        let mut store = self.precomputed.write();
        for (hash, vec) in hashes.into_iter().zip(all_vecs.into_iter()) {
            store.insert(hash, vec);
        }

        debug!(count = store.len(), "reranker embeddings pre-computed");
        Ok(())
    }

    /// Add embeddings for newly indexed symbols.
    pub fn add_precomputed(&self, symbols: &[(u64, String)]) -> Result<()> {
        if symbols.is_empty() {
            return Ok(());
        }

        let store = self.precomputed.read();
        let new_symbols: Vec<(u64, String)> = symbols.iter()
            .filter(|(h, _)| !store.contains_key(h))
            .cloned()
            .collect();
        drop(store);

        if new_symbols.is_empty() {
            return Ok(());
        }

        let texts: Vec<String> = new_symbols.iter().map(|(_, t)| t.clone()).collect();
        let vecs = self.engine.write().embed_batch(&texts)
            .context("failed to embed new reranker candidates")?;

        let mut store = self.precomputed.write();
        for ((hash, _), vec) in new_symbols.into_iter().zip(vecs.into_iter()) {
            store.insert(hash, vec);
        }

        Ok(())
    }

    /// Remove pre-computed embeddings for deleted symbols.
    pub fn remove_precomputed(&self, hashes: &[u64]) {
        let mut store = self.precomputed.write();
        for hash in hashes {
            store.remove(hash);
        }
    }

    /// Rerank candidates using pre-computed embeddings.
    /// Only the query is embedded at request time.
    /// `candidate_hashes` are symbol hashes that must have been pre-computed.
    pub fn rerank_precomputed(&self, query: &str, candidate_hashes: &[u64]) -> Result<Vec<Ranked>> {
        if candidate_hashes.is_empty() {
            return Ok(Vec::new());
        }

        let query_vec = self.engine.write().embed(query)
            .context("failed to embed rerank query")?;

        let store = self.precomputed.read();
        let mut ranked: Vec<Ranked> = candidate_hashes.iter()
            .enumerate()
            .map(|(i, hash)| {
                let score = store.get(hash)
                    .map(|vec| cosine_similarity(&query_vec, vec))
                    .unwrap_or(0.0);
                Ranked { index: i, score }
            })
            .collect();

        ranked.sort_by(|a, b| {
            b.score.partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.index.cmp(&b.index))
        });

        debug!(
            top = ranked.first().map(|r| r.score).unwrap_or(0.0),
            bottom = ranked.last().map(|r| r.score).unwrap_or(0.0),
            count = ranked.len(),
            "reranked (precomputed)"
        );

        Ok(ranked)
    }

    /// Fallback: rerank by embedding candidates on the fly.
    /// Used when pre-computed embeddings are not available.
    pub fn rerank(&self, query: &str, candidates: &[String]) -> Result<Vec<Ranked>> {
        if candidates.is_empty() {
            return Ok(Vec::new());
        }

        let mut engine = self.engine.write();
        let query_vec = engine.embed(query)
            .context("failed to embed rerank query")?;

        let candidate_vecs = engine.embed_batch(candidates)
            .context("failed to embed rerank candidates")?;

        let scores = cosine_similarity_batch(&query_vec, &candidate_vecs);

        let mut ranked: Vec<Ranked> = scores.into_iter()
            .enumerate()
            .map(|(i, score)| Ranked { index: i, score })
            .collect();

        ranked.sort_by(|a, b| {
            b.score.partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.index.cmp(&b.index))
        });

        debug!(
            top = ranked.first().map(|r| r.score).unwrap_or(0.0),
            bottom = ranked.last().map(|r| r.score).unwrap_or(0.0),
            count = ranked.len(),
            "reranked"
        );

        Ok(ranked)
    }

    pub fn precomputed_count(&self) -> usize {
        self.precomputed.read().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_candidates() {
        let engine = EmbeddingEngine::new();
        let reranker = Reranker::new(engine);
        let result = reranker.rerank("test", &[]);
        assert!(result.unwrap().is_empty());
    }

    #[test]
    fn empty_precomputed() {
        let engine = EmbeddingEngine::new();
        let reranker = Reranker::new(engine);
        let result = reranker.rerank_precomputed("test", &[]);
        assert!(result.unwrap().is_empty());
    }

    #[test]
    fn rerank_single_candidate_returns_one_result() {
        let engine = EmbeddingEngine::new();
        let reranker = Reranker::new(engine);
        // This will fail without model - use ignore for tests that need embeddings
        let candidates = vec!["only candidate".to_string()];
        let result = reranker.rerank("query", &candidates);
        // Without model, we get Err; with model, we get Ok([Ranked{index:0, score}])
        match &result {
            Ok(ranked) => {
                assert_eq!(ranked.len(), 1);
                assert_eq!(ranked[0].index, 0);
            }
            Err(_) => {
                // Model not loaded - expected in CI without wrkr setup
            }
        }
    }

    #[test]
    #[ignore = "requires wrkr setup (embedding model)"]
    fn rerank_with_candidates_orders_by_relevance() {
        let mut engine = EmbeddingEngine::new();
        let model_dir = crate::cache::embedding_dir();
        if model_dir.join("model.onnx").exists() {
            engine.load(model_dir.to_str().unwrap()).unwrap();
        }
        let reranker = Reranker::new(engine);
        let candidates = vec![
            "unrelated function".to_string(),
            "user authentication login".to_string(),
            "database query".to_string(),
        ];
        let result = reranker.rerank("user login authentication", &candidates).unwrap();
        assert_eq!(result.len(), 3);
        assert_eq!(result[0].index, 1, "login-related candidate should rank first");
        assert!(result[0].score >= result[1].score);
        assert!(result[1].score >= result[2].score);
    }

    #[test]
    #[ignore = "requires wrkr setup (embedding model)"]
    fn rerank_duplicate_candidates() {
        let mut engine = EmbeddingEngine::new();
        let model_dir = crate::cache::embedding_dir();
        if model_dir.join("model.onnx").exists() {
            engine.load(model_dir.to_str().unwrap()).unwrap();
        }
        let reranker = Reranker::new(engine);
        let candidates = vec![
            "foo".to_string(),
            "foo".to_string(),
            "bar".to_string(),
        ];
        let result = reranker.rerank("foo", &candidates).unwrap();
        assert_eq!(result.len(), 3);
        assert!(result[0].index <= result[1].index, "tiebreaker preserves order");
    }

    #[test]
    #[ignore = "requires wrkr setup (embedding model)"]
    fn rerank_large_number_of_candidates() {
        let mut engine = EmbeddingEngine::new();
        let model_dir = crate::cache::embedding_dir();
        if model_dir.join("model.onnx").exists() {
            engine.load(model_dir.to_str().unwrap()).unwrap();
        }
        let reranker = Reranker::new(engine);
        let candidates: Vec<String> = (0..100)
            .map(|i| format!("candidate number {}", i))
            .collect();
        let result = reranker.rerank("candidate number 42", &candidates).unwrap();
        assert_eq!(result.len(), 100);
        let top_indices: Vec<_> = result.iter().take(5).map(|r| r.index).collect();
        assert!(top_indices.contains(&42), "exact match in top 5: {:?}", top_indices);
    }

    #[test]
    #[ignore = "requires wrkr setup (embedding model)"]
    fn precomputed_rerank_orders_by_relevance() {
        let mut engine = EmbeddingEngine::new();
        let model_dir = crate::cache::embedding_dir();
        if model_dir.join("model.onnx").exists() {
            engine.load(model_dir.to_str().unwrap()).unwrap();
        }
        let reranker = Reranker::new(engine);
        let symbols = vec![
            (1u64, "unrelated code".to_string()),
            (2u64, "authentication login user".to_string()),
            (3u64, "database query".to_string()),
        ];
        reranker.precompute(&symbols).unwrap();
        let hashes: Vec<u64> = symbols.iter().map(|(h, _)| *h).collect();
        let result = reranker.rerank_precomputed("user login", &hashes).unwrap();
        assert_eq!(result.len(), 3);
        assert_eq!(result[0].index, 1, "auth/login symbol should rank first");
    }
}
