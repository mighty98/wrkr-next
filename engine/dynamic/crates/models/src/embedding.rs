use anyhow::{Context, Result};
use lru::LruCache;
use std::num::NonZeroUsize;

pub struct EmbeddingEngine {
    #[cfg(feature = "embeddings")]
    model: Option<fastembed::TextEmbedding>,
    #[cfg(not(feature = "embeddings"))]
    model: Option<()>,
    cache: LruCache<u64, Vec<f32>>,
    dimensions: usize,
}

impl EmbeddingEngine {
    pub fn new() -> Self {
        Self {
            model: None,
            cache: LruCache::new(NonZeroUsize::new(10000).unwrap()),
            dimensions: 384,
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.model.is_some()
    }

    pub fn dimensions(&self) -> usize {
        self.dimensions
    }

    #[cfg(feature = "embeddings")]
    pub fn load(&mut self, model_dir: &str) -> Result<()> {
        use fastembed::{InitOptionsUserDefined, TextEmbedding, TokenizerFiles, UserDefinedEmbeddingModel};
        use std::path::PathBuf;
        use tracing::info;

        let model_path = PathBuf::from(model_dir);

        let onnx_file = std::fs::read(model_path.join("model.onnx"))
            .context("model.onnx not found")?;
        let tokenizer_file = std::fs::read(model_path.join("tokenizer.json"))
            .context("tokenizer.json not found")?;
        let config_file = std::fs::read(model_path.join("config.json"))
            .context("config.json not found")?;
        let special_tokens_map_file = std::fs::read(model_path.join("special_tokens_map.json"))
            .context("special_tokens_map.json not found")?;
        let tokenizer_config_file = std::fs::read(model_path.join("tokenizer_config.json"))
            .context("tokenizer_config.json not found")?;

        let tokenizer_files = TokenizerFiles {
            tokenizer_file,
            config_file,
            special_tokens_map_file,
            tokenizer_config_file,
        };

        let user_model = UserDefinedEmbeddingModel::new(onnx_file, tokenizer_files);
        let model = TextEmbedding::try_new_from_user_defined(
            user_model,
            InitOptionsUserDefined::default(),
        ).context("failed to load embedding model")?;

        self.model = Some(model);
        info!("embedding model loaded from {}", model_dir);
        Ok(())
    }

    #[cfg(not(feature = "embeddings"))]
    pub fn load(&mut self, _model_dir: &str) -> Result<()> {
        anyhow::bail!("wrkr built without embeddings support — rebuild with --features full")
    }

    #[cfg(feature = "embeddings")]
    pub fn embed(&mut self, text: &str) -> Result<Vec<f32>> {
        let hash = seahash::hash(text.as_bytes());
        if let Some(cached) = self.cache.get(&hash) {
            return Ok(cached.clone());
        }

        let model = self.model.as_mut().context("model not loaded — run wrkr setup")?;
        let embeddings = model.embed(vec![text.to_string()], None)
            .context("embedding failed")?;
        let vec = embeddings.into_iter().next()
            .context("no embedding generated")?
            .to_vec();

        self.cache.put(hash, vec.clone());
        Ok(vec)
    }

    #[cfg(not(feature = "embeddings"))]
    pub fn embed(&mut self, _text: &str) -> Result<Vec<f32>> {
        anyhow::bail!("wrkr built without embeddings support — rebuild with --features full")
    }

    #[cfg(feature = "embeddings")]
    pub fn embed_batch(&mut self, texts: &[String]) -> Result<Vec<Vec<f32>>> {
        let model = self.model.as_mut().context("model not loaded — run wrkr setup")?;
        let embeddings = model.embed(texts.to_vec(), None)
            .context("batch embedding failed")?;
        Ok(embeddings.into_iter().map(|e| e.to_vec()).collect())
    }

    #[cfg(not(feature = "embeddings"))]
    pub fn embed_batch(&mut self, _texts: &[String]) -> Result<Vec<Vec<f32>>> {
        anyhow::bail!("wrkr built without embeddings support — rebuild with --features full")
    }
}

/// SIMD-friendly cosine similarity.
#[inline]
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    debug_assert_eq!(a.len(), b.len());
    let n = a.len();
    if n == 0 { return 0.0; }

    let (mut dot, mut mag_a, mut mag_b) = (0.0f32, 0.0f32, 0.0f32);

    let chunks = n / 8;
    let remainder = n % 8;

    for i in 0..chunks {
        let base = i * 8;
        let (mut d, mut ma, mut mb) = (0.0f32, 0.0f32, 0.0f32);
        for j in 0..8 {
            let ai = unsafe { *a.get_unchecked(base + j) };
            let bi = unsafe { *b.get_unchecked(base + j) };
            d += ai * bi;
            ma += ai * ai;
            mb += bi * bi;
        }
        dot += d;
        mag_a += ma;
        mag_b += mb;
    }

    let base = chunks * 8;
    for i in 0..remainder {
        let ai = a[base + i];
        let bi = b[base + i];
        dot += ai * bi;
        mag_a += ai * ai;
        mag_b += bi * bi;
    }

    let denom = mag_a.sqrt() * mag_b.sqrt();
    if denom == 0.0 { return 0.0; }
    (dot / denom).clamp(-1.0, 1.0)
}

/// Batch cosine similarity: one query vector against many candidates.
#[inline]
pub fn cosine_similarity_batch(query: &[f32], candidates: &[Vec<f32>]) -> Vec<f32> {
    candidates.iter().map(|c| cosine_similarity(query, c)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cosine_identical_vectors() {
        let a = vec![1.0, 0.0, 0.0];
        let b = vec![1.0, 0.0, 0.0];
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 0.001);
    }

    #[test]
    fn cosine_orthogonal_vectors() {
        let a = vec![1.0, 0.0, 0.0];
        let b = vec![0.0, 1.0, 0.0];
        assert!(cosine_similarity(&a, &b).abs() < 0.001);
    }

    #[test]
    fn cosine_384d_vectors() {
        let a: Vec<f32> = (0..384).map(|i| (i as f32).sin()).collect();
        let b = a.clone();
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 0.001);
    }

    #[test]
    fn batch_similarity() {
        let q = vec![1.0, 0.0, 0.0];
        let candidates = vec![
            vec![1.0, 0.0, 0.0],
            vec![0.0, 1.0, 0.0],
            vec![0.7, 0.7, 0.0],
        ];
        let scores = cosine_similarity_batch(&q, &candidates);
        assert!((scores[0] - 1.0).abs() < 0.01);
        assert!(scores[1].abs() < 0.01);
        assert!(scores[2] > 0.5);
    }

    #[test]
    fn engine_not_loaded() {
        let mut engine = EmbeddingEngine::new();
        assert!(!engine.is_loaded());
        let result = engine.embed("test");
        assert!(result.is_err());
    }
}
