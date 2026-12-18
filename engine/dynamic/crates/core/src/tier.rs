use serde::{Deserialize, Serialize};

/// Context tier determines how much information about a symbol
/// is included when building context for an LLM request.
///
/// Tier 1: ~2KB per symbol (full source + metadata)
/// Tier 2: ~150B (signature + docstring)
/// Tier 3: ~60B  (type signature only)
/// Tier 4: ~40B  (co-change hint)
/// Tier 5: ~40B  (dead-end warning)
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum Tier {
    Target = 1,
    Direct = 2,
    Transitive = 3,
    Cochange = 4,
    Deadend = 5,
}

impl Tier {
    /// Approximate bytes budget per symbol at this tier.
    pub fn budget(&self) -> usize {
        match self {
            Self::Target => 2048,
            Self::Direct => 150,
            Self::Transitive => 60,
            Self::Cochange => 40,
            Self::Deadend => 40,
        }
    }
}
