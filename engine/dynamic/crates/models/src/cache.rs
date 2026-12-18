use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};

/// Model cache directory: `~/.cache/wrkr/models/`
/// Override with `WRKR_MODEL_CACHE` env var.
pub fn model_cache_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("WRKR_MODEL_CACHE") {
        return PathBuf::from(custom);
    }
    dirs::cache_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".cache"))
        .join("wrkr")
        .join("models")
}

pub fn embedding_dir() -> PathBuf {
    model_cache_dir().join("all-MiniLM-L6-v2")
}

/// Validate that all required files exist and are not corrupt.
/// Fails fast with a helpful message pointing to `wrkr setup`.
pub fn validate(dir: &Path, name: &str, required: &[&str]) -> Result<()> {
    if !dir.exists() {
        bail!(
            "{} model directory missing: {}\n\
             Run: wrkr setup",
            name, dir.display()
        );
    }
    for file in required {
        let path = dir.join(file);
        if !path.exists() {
            bail!(
                "{} missing required file: {}\n\
                 Run: wrkr setup",
                name, path.display()
            );
        }
        let size = std::fs::metadata(&path)
            .with_context(|| format!("cannot stat {}", path.display()))?
            .len();
        if size < 100 {
            bail!(
                "{} file corrupt or empty ({} bytes): {}\n\
                 Run: wrkr setup",
                name, size, path.display()
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_dir_contains_wrkr() {
        let dir = model_cache_dir();
        assert!(dir.to_string_lossy().contains("wrkr"));
    }

    #[test]
    fn validate_missing_dir_fails() {
        let result = validate(Path::new("/nonexistent/wrkr/path"), "Test", &["foo.bin"]);
        assert!(result.is_err());
        let msg = result.unwrap_err().to_string();
        assert!(msg.contains("wrkr setup"), "should tell user to run setup");
    }
}
