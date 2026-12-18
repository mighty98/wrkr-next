use crate::cache;
use anyhow::{Context, Result};
use tracing::info;

const HF_BASE: &str = "https://huggingface.co";
const EMBEDDING_REPO: &str = "sentence-transformers/all-MiniLM-L6-v2";

const EMBEDDING_FILES: &[(&str, &str)] = &[
    ("onnx/model.onnx", "model.onnx"),
    ("tokenizer.json", "tokenizer.json"),
    ("tokenizer_config.json", "tokenizer_config.json"),
    ("special_tokens_map.json", "special_tokens_map.json"),
    ("config.json", "config.json"),
];

/// Download all required models to the local cache.
/// Called by `wrkr setup`. Safe to run multiple times — skips existing files.
pub async fn run() -> Result<()> {
    let cache_dir = cache::model_cache_dir();
    info!(cache = %cache_dir.display(), "model cache directory");
    std::fs::create_dir_all(&cache_dir)
        .context("failed to create model cache directory")?;

    download_embedding_model().await?;
    verify_all()?;

    info!("setup complete — all models ready");
    Ok(())
}

async fn download_embedding_model() -> Result<()> {
    let target = cache::embedding_dir();
    std::fs::create_dir_all(&target)?;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()?;

    for &(remote_path, local_name) in EMBEDDING_FILES {
        let local_path = target.join(local_name);
        if local_path.exists() {
            let size = std::fs::metadata(&local_path)?.len();
            if size > 100 {
                info!(file = %local_name, "already exists, skipping");
                continue;
            }
        }

        let url = format!(
            "{}/{}/resolve/main/{}",
            HF_BASE, EMBEDDING_REPO, remote_path
        );
        info!(file = %local_name, url = %url, "downloading");

        let resp = client.get(&url)
            .send()
            .await
            .with_context(|| format!("failed to download {}", url))?;

        if !resp.status().is_success() {
            anyhow::bail!("download failed for {}: HTTP {}", url, resp.status());
        }

        let bytes = resp.bytes().await
            .with_context(|| format!("failed to read response for {}", local_name))?;

        std::fs::write(&local_path, &bytes)
            .with_context(|| format!("failed to write {}", local_path.display()))?;

        info!(
            file = %local_name,
            bytes = bytes.len(),
            "downloaded"
        );
    }

    info!(path = %target.display(), "embedding model ready");
    Ok(())
}

/// Verify all models are present and valid after download.
fn verify_all() -> Result<()> {
    let emb_dir = cache::embedding_dir();
    cache::validate(&emb_dir, "Embedding", &[
        "model.onnx",
        "tokenizer.json",
        "config.json",
        "special_tokens_map.json",
        "tokenizer_config.json",
    ])?;

    info!("all models verified");
    Ok(())
}

/// Check if models are already set up and valid.
pub fn is_ready() -> bool {
    let emb_dir = cache::embedding_dir();
    cache::validate(&emb_dir, "Embedding", &[
        "model.onnx",
        "tokenizer.json",
        "config.json",
        "special_tokens_map.json",
        "tokenizer_config.json",
    ]).is_ok()
}
