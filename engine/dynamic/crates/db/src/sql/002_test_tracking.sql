CREATE TABLE IF NOT EXISTS generated_tests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proposal_id TEXT NOT NULL,
    surface_name TEXT NOT NULL,
    surface_fqn TEXT NOT NULL,
    file_path TEXT NOT NULL,
    target_path TEXT,
    language TEXT NOT NULL,
    content TEXT NOT NULL,
    quality_score REAL,
    status TEXT NOT NULL DEFAULT 'staged' CHECK(status IN ('staged','approved','rejected','applied','failed')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    applied_at TEXT,
    applied_commit TEXT
);

CREATE INDEX IF NOT EXISTS idx_gen_tests_proposal ON generated_tests(proposal_id);
CREATE INDEX IF NOT EXISTS idx_gen_tests_surface ON generated_tests(surface_fqn);
CREATE INDEX IF NOT EXISTS idx_gen_tests_status ON generated_tests(status);

CREATE TABLE IF NOT EXISTS test_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_at TEXT NOT NULL DEFAULT (datetime('now')),
    kind TEXT NOT NULL,
    total_tests INTEGER NOT NULL DEFAULT 0,
    passed INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER,
    coverage_pct REAL,
    commit_sha TEXT,
    branch TEXT
);

CREATE INDEX IF NOT EXISTS idx_test_runs_time ON test_runs(run_at);
