use std::sync::OnceLock;

#[cfg(feature = "embeddings")]
static TOKENIZER: OnceLock<Option<tokenizers::Tokenizer>> = OnceLock::new();

/// Initialize the real tokenizer from the model cache.
/// Call once at startup. If it fails, falls back to heuristic.
pub fn init_tokenizer() {
    #[cfg(feature = "embeddings")]
    {
        TOKENIZER.get_or_init(|| {
            let cache = wrkr_models::model_cache_dir();
            let tokenizer_path = cache
                .join("all-MiniLM-L6-v2")
                .join("tokenizer.json");

            match tokenizers::Tokenizer::from_file(&tokenizer_path) {
                Ok(t) => {
                    tracing::info!("tokenizer loaded from {}", tokenizer_path.display());
                    Some(t)
                }
                Err(_) => {
                    tracing::debug!("tokenizer not available, using heuristic");
                    None
                }
            }
        });
    }
}

/// Estimate token count. Uses real tokenizer if available, heuristic fallback otherwise.
pub fn estimate(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }

    #[cfg(feature = "embeddings")]
    if let Some(Some(tokenizer)) = TOKENIZER.get() {
        if let Ok(encoding) = tokenizer.encode(text, false) {
            return encoding.len();
        }
    }

    estimate_heuristic(text)
}

/// Pure heuristic: ~3.5 chars per token for code (tighter than the old 4.0).
fn estimate_heuristic(text: &str) -> usize {
    let bytes = text.len();
    let words = text.split_whitespace().count();

    let by_bytes = (bytes * 10 + 17) / 35;
    let by_words = (words * 13 + 5) / 10;

    (by_bytes + by_words + 1) / 2
}

/// Convert a token budget to approximate byte budget.
pub fn tokens_to_bytes(tokens: usize) -> usize {
    tokens * 7 / 2
}

/// Convert a byte count to approximate token count.
pub fn bytes_to_tokens(bytes: usize) -> usize {
    (bytes * 2 + 3) / 7
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_string() {
        assert_eq!(estimate(""), 0);
    }

    #[test]
    fn code_snippet() {
        let code = "fn authenticate(token: &str) -> bool { token.len() > 0 }";
        let tokens = estimate(code);
        assert!(tokens > 10 && tokens < 30, "got {}", tokens);
    }

    #[test]
    fn multiline_code() {
        let code = r#"
pub fn process(data: &[u8]) -> Result<Vec<u8>> {
    let parsed = parse_input(data)?;
    let result = transform(parsed);
    Ok(result.into_bytes())
}
"#;
        let tokens = estimate(code);
        assert!(tokens > 20 && tokens < 60, "got {}", tokens);
    }

    #[test]
    fn heuristic_fallback() {
        let tokens = estimate_heuristic("fn foo() -> i32 { 42 }");
        assert!(tokens > 5 && tokens < 15, "got {}", tokens);
    }

    #[test]
    fn roundtrip_conversion() {
        let tokens = 1000;
        let bytes = tokens_to_bytes(tokens);
        let back = bytes_to_tokens(bytes);
        assert!((tokens as i64 - back as i64).unsigned_abs() <= 1, "expected ~{}, got {}", tokens, back);
    }
}
