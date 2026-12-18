CREATE TABLE IF NOT EXISTS symbols (
    hash INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    fqn TEXT NOT NULL,
    kind TEXT NOT NULL,
    file_path TEXT NOT NULL,
    repo TEXT NOT NULL,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    source_hash INTEGER NOT NULL,
    dependencies TEXT NOT NULL DEFAULT '[]',
    dependents TEXT NOT NULL DEFAULT '[]',
    last_accessed_ms INTEGER NOT NULL DEFAULT 0,
    access_count INTEGER NOT NULL DEFAULT 0,
    stored_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_symbols_repo ON symbols(repo);
CREATE INDEX IF NOT EXISTS idx_symbols_fqn ON symbols(fqn);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);
CREATE INDEX IF NOT EXISTS idx_symbols_accessed ON symbols(last_accessed_ms);
