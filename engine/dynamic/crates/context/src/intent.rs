use serde::{Deserialize, Serialize};

/// The classified intent of a user prompt.
/// Determines how context is selected and prioritized.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Intent {
    BugFix,
    Refactor,
    Feature,
    Explore,
    Test,
    Unknown,
}

/// Pre-computed intent reference embeddings for zero-shot classification.
/// Populated once at startup by `IntentClassifier::init()`.
pub struct IntentClassifier {
    refs: Vec<(Intent, Vec<f32>)>,
}

impl IntentClassifier {
    /// Canonical reference sentences for each intent. These are embedded
    /// once at startup and compared against user prompts at request time.
    /// Each intent has multiple reference sentences to cover different
    /// phrasings. The embedding model generalizes from these — no need
    /// for exhaustive keyword lists.
    const REFERENCES: &[(Intent, &str)] = &[
        (Intent::BugFix, "fix a bug where the code crashes or returns wrong results"),
        (Intent::BugFix, "debug this error, it throws an exception and fails"),
        (Intent::BugFix, "something is broken and not working correctly"),

        (Intent::Refactor, "refactor this code to be cleaner and better organized"),
        (Intent::Refactor, "rename and restructure the module to reduce complexity"),
        (Intent::Refactor, "improve the code quality and simplify the design"),

        (Intent::Feature, "add a new feature or endpoint to the system"),
        (Intent::Feature, "implement support for a new capability"),
        (Intent::Feature, "create a new component that handles this functionality"),

        (Intent::Explore, "explain how this part of the codebase works"),
        (Intent::Explore, "where is this behavior implemented and what does it do"),
        (Intent::Explore, "walk me through the architecture and data flow"),

        (Intent::Test, "write tests to verify this behavior is correct"),
        (Intent::Test, "add test coverage for edge cases and error handling"),
        (Intent::Test, "create unit tests and integration tests for this module"),
    ];

    /// Build reference embeddings using the embedding engine.
    /// Called once at startup. Takes ~15 embeddings × ~1ms = ~15ms.
    pub fn init(engine: &mut wrkr_models::EmbeddingEngine) -> Option<Self> {
        if !engine.is_loaded() {
            return None;
        }

        let texts: Vec<String> = Self::REFERENCES.iter()
            .map(|(_, text)| text.to_string())
            .collect();

        let vecs = engine.embed_batch(&texts).ok()?;

        let refs: Vec<(Intent, Vec<f32>)> = Self::REFERENCES.iter()
            .zip(vecs.into_iter())
            .map(|((intent, _), vec)| (*intent, vec))
            .collect();

        Some(Self { refs })
    }

    /// Classify a prompt by finding the nearest reference embedding.
    /// Returns the intent and the confidence (cosine similarity 0..1).
    pub fn classify(&self, prompt_vec: &[f32]) -> (Intent, f32) {
        let mut best_intent = Intent::Unknown;
        let mut best_score = -1.0f32;

        for (intent, ref_vec) in &self.refs {
            let score = wrkr_models::embedding::cosine_similarity(prompt_vec, ref_vec);
            if score > best_score {
                best_score = score;
                best_intent = *intent;
            }
        }

        // Require minimum confidence to avoid noise
        if best_score < 0.3 {
            return (Intent::Unknown, best_score);
        }

        (best_intent, best_score)
    }
}

impl Intent {
    /// Fallback pattern-based classification when embedding model is not available.
    /// Kept minimal — the embedding classifier is the primary path.
    pub fn classify_fallback(prompt: &str) -> Self {
        let lower = prompt.to_lowercase();

        if lower.contains("fix") || lower.contains("bug") || lower.contains("broken")
            || lower.contains("crash") || lower.contains("error") || lower.contains("fail")
            || lower.contains("wrong") || lower.contains("doesn't work")
        {
            return Intent::BugFix;
        }
        if lower.contains("refactor") || lower.contains("rename") || lower.contains("clean")
            || lower.contains("simplify") || lower.contains("restructure")
        {
            return Intent::Refactor;
        }
        if lower.contains("add") || lower.contains("create") || lower.contains("implement")
            || lower.contains("new feature") || lower.contains("support")
        {
            return Intent::Feature;
        }
        if lower.contains("how does") || lower.contains("what is") || lower.contains("where is")
            || lower.contains("explain") || lower.contains("walk me") || lower.contains("understand")
        {
            return Intent::Explore;
        }
        if lower.contains("test") || lower.contains("assert") || lower.contains("coverage")
            || lower.contains("verify")
        {
            return Intent::Test;
        }

        Intent::Unknown
    }

    pub fn depth_bias(self) -> usize {
        match self {
            Intent::BugFix => 3,
            Intent::Refactor => 2,
            Intent::Feature => 2,
            Intent::Explore => 1,
            Intent::Test => 2,
            Intent::Unknown => 2,
        }
    }

    pub fn target_count(self) -> usize {
        match self {
            Intent::BugFix => 2,
            Intent::Refactor => 3,
            Intent::Feature => 3,
            Intent::Explore => 5,
            Intent::Test => 2,
            Intent::Unknown => 2,
        }
    }

    pub fn include_cochanges(self) -> bool {
        matches!(self, Intent::BugFix | Intent::Refactor)
    }

    pub fn kind_bonus(self, kind: wrkr_core::symbol::Kind) -> f64 {
        use wrkr_core::symbol::Kind;
        match self {
            Intent::BugFix => match kind {
                Kind::Function | Kind::Method => 3.0,
                Kind::Variable | Kind::Property => 1.0,
                _ => 0.0,
            },
            Intent::Refactor => match kind {
                Kind::Function | Kind::Method => 2.0,
                Kind::Class | Kind::Struct | Kind::Module => 2.0,
                _ => 0.5,
            },
            Intent::Feature => match kind {
                Kind::Class | Kind::Struct | Kind::Interface | Kind::Trait => 3.0,
                Kind::Module => 2.0,
                Kind::Function | Kind::Method => 1.0,
                _ => 0.0,
            },
            Intent::Explore => match kind {
                Kind::Module | Kind::Class | Kind::Struct => 2.0,
                Kind::Function | Kind::Method => 1.0,
                _ => 0.5,
            },
            Intent::Test => match kind {
                Kind::Function | Kind::Method => 3.0,
                Kind::Class | Kind::Struct => 1.0,
                _ => 0.0,
            },
            Intent::Unknown => 0.0,
        }
    }
}

impl std::fmt::Display for Intent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Intent::BugFix => write!(f, "bug-fix"),
            Intent::Refactor => write!(f, "refactor"),
            Intent::Feature => write!(f, "feature"),
            Intent::Explore => write!(f, "explore"),
            Intent::Test => write!(f, "test"),
            Intent::Unknown => write!(f, "unknown"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_classify_bugfix() {
        assert_eq!(Intent::classify_fallback("fix the null pointer crash"), Intent::BugFix);
    }

    #[test]
    fn fallback_classify_explore() {
        assert_eq!(Intent::classify_fallback("how does the auth flow work"), Intent::Explore);
    }

    #[test]
    fn fallback_classify_unknown() {
        assert_eq!(Intent::classify_fallback("hello"), Intent::Unknown);
    }
}
