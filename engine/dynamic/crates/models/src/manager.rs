use crate::cache;
use crate::embedding::EmbeddingEngine;
use anyhow::{Context, Result};
use tracing::info;

/// Health status for a model component.
#[derive(Debug, Clone)]
pub struct Health {
    pub name: &'static str,
    pub loaded: bool,
    pub path: Option<String>,
    pub detail: String,
}

/// Central model manager. Validates and loads all required models at startup.
///
/// If any mandatory model is missing, `init()` returns Err — service must not start.
/// Follows the same pattern as lattice's ModelManager:
///   - All models loaded from `~/.cache/wrkr/models/`
///   - No network calls at runtime
///   - Fail-fast on missing/corrupt files
pub struct ModelManager {
    pub embeddings: EmbeddingEngine,
}

impl ModelManager {
    /// Load all models from local cache.
    /// Fails if any mandatory model is missing or corrupt.
    pub fn init() -> Result<Self> {
        let cache_dir = cache::model_cache_dir();
        info!(cache = %cache_dir.display(), "model cache");

        let emb_dir = cache::embedding_dir();
        cache::validate(&emb_dir, "Embedding", &[
            "model.onnx",
            "tokenizer.json",
            "config.json",
            "special_tokens_map.json",
            "tokenizer_config.json",
        ])?;

        let mut embeddings = EmbeddingEngine::new();
        embeddings.load(emb_dir.to_str().unwrap_or_default())
            .context("embedding model files exist but failed to load — run wrkr setup")?;
        info!(path = %emb_dir.display(), "embeddings loaded");

        info!("all models loaded");
        Ok(Self { embeddings })
    }

    /// Create an empty manager with no models (for running without ML).
    pub fn empty() -> Self {
        Self {
            embeddings: EmbeddingEngine::new(),
        }
    }

    pub fn health(&self) -> Vec<Health> {
        vec![
            Health {
                name: "graph",
                loaded: true,
                path: None,
                detail: "Pure Rust — always available".into(),
            },
            Health {
                name: "embeddings",
                loaded: self.embeddings.is_loaded(),
                path: Some(cache::embedding_dir().to_string_lossy().into()),
                detail: "FastEmbed all-MiniLM-L6-v2 (ONNX)".into(),
            },
        ]
    }

    pub fn summary(&self) -> String {
        let tiers = self.health();
        let active: Vec<&str> = tiers.iter().filter(|t| t.loaded).map(|t| t.name).collect();
        format!("Active: [{}]", active.join(", "))
    }
}
