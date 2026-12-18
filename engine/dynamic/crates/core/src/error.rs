use thiserror::Error as ThisError;

#[derive(Debug, ThisError)]
pub enum Error {
    #[error("symbol not found: {0}")]
    SymbolNotFound(u64),

    #[error("file not tracked: {0}")]
    FileNotTracked(String),

    #[error("memory budget exceeded: {used} bytes / {budget} bytes")]
    MemoryBudgetExceeded { used: usize, budget: usize },

    #[error("compression failed: {0}")]
    Compression(String),

    #[error("io: {0}")]
    Io(#[from] std::io::Error),

    #[error("serialization: {0}")]
    Serde(#[from] serde_json::Error),
}

pub type Result<T> = std::result::Result<T, Error>;
