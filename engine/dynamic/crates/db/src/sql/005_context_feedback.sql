-- Context feedback for learning loop: tracks which symbols were useful in LLM responses.
CREATE TABLE IF NOT EXISTS context_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL,
    symbol_hash INTEGER NOT NULL,
    symbol_name TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'unknown',
    was_useful INTEGER NOT NULL DEFAULT 0,
    confidence REAL NOT NULL DEFAULT 0.5,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_feedback_symbol ON context_feedback(symbol_hash);
CREATE INDEX IF NOT EXISTS idx_feedback_useful ON context_feedback(was_useful);

-- Aggregated success rates per symbol, updated periodically.
CREATE TABLE IF NOT EXISTS context_scores (
    symbol_hash INTEGER PRIMARY KEY,
    symbol_name TEXT NOT NULL,
    total_uses INTEGER NOT NULL DEFAULT 0,
    useful_count INTEGER NOT NULL DEFAULT 0,
    score REAL NOT NULL DEFAULT 0.5,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
