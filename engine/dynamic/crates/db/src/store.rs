//! Core database operations — wraps rusqlite with typed queries.

use crate::migrations;
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tracing::info;

pub struct Db {
    conn: Mutex<Connection>,
}

// ─── Data types ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanRecord {
    pub id: i64,
    pub scanned_at: String,
    pub total_files: i64,
    pub total_symbols: i64,
    pub total_issues: i64,
    pub errors: i64,
    pub warnings: i64,
    pub infos: i64,
    pub proven: i64,
    pub failed: i64,
    pub safety_score: Option<f64>,
    pub duration_ms: Option<i64>,
    pub commit_sha: Option<String>,
    pub branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssueRecord {
    pub id: i64,
    pub file_path: String,
    pub line: i64,
    pub severity: String,
    pub code: String,
    pub message: String,
    pub category: String,
    pub status: String,
    pub first_seen: String,
    pub last_seen: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageRecord {
    pub id: i64,
    pub captured_at: String,
    pub total_surfaces: i64,
    pub tested_surfaces: i64,
    pub coverage_pct: f64,
    pub grade: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestRunRecord {
    pub id: i64,
    pub run_at: String,
    pub kind: String,
    pub total_tests: i64,
    pub passed: i64,
    pub failed: i64,
    pub skipped: i64,
    pub duration_ms: Option<i64>,
    pub coverage_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrendPoint {
    pub date: String,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymbolRecord {
    pub hash: i64,
    pub name: String,
    pub fqn: String,
    pub kind: String,
    pub file_path: String,
    pub repo: String,
    pub line_start: i64,
    pub line_end: i64,
    pub source_hash: i64,
    pub dependencies: String,
    pub dependents: String,
    pub last_accessed_ms: i64,
    pub access_count: i64,
}

// ─── Core ───────────────────────────────────────────────────────────────────

impl Db {
    /// Open or create the database at `path`. Runs migrations automatically.
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
        }

        let conn = Connection::open(path).map_err(|e| format!("sqlite open: {}", e))?;

        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;")
            .map_err(|e| format!("pragma: {}", e))?;

        migrations::run_migrations(&conn).map_err(|e| format!("migrations: {}", e))?;

        info!(path = %path.display(), "database opened");
        Ok(Self { conn: Mutex::new(conn) })
    }

    /// Open an in-memory database (for tests).
    pub fn open_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("sqlite: {}", e))?;
        migrations::run_migrations(&conn).map_err(|e| format!("migrations: {}", e))?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    // ─── Scan History ───────────────────────────────────────────────────────

    pub fn record_scan(
        &self,
        total_files: i64, total_symbols: i64, total_issues: i64,
        errors: i64, warnings: i64, infos: i64,
        proven: i64, failed: i64,
        safety_score: Option<f64>, duration_ms: Option<i64>,
        commit_sha: Option<&str>, branch: Option<&str>,
    ) -> Result<i64, String> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO scan_history (total_files, total_symbols, total_issues, errors, warnings, infos, proven, failed, safety_score, duration_ms, commit_sha, branch)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![total_files, total_symbols, total_issues, errors, warnings, infos, proven, failed, safety_score, duration_ms, commit_sha, branch],
        ).map_err(|e| format!("insert scan: {}", e))?;
        Ok(conn.last_insert_rowid())
    }

    pub fn recent_scans(&self, limit: i64) -> Vec<ScanRecord> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT id, scanned_at, total_files, total_symbols, total_issues, errors, warnings, infos, proven, failed, safety_score, duration_ms, commit_sha, branch
             FROM scan_history ORDER BY scanned_at DESC LIMIT ?"
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([limit], |row| Ok(ScanRecord {
            id: row.get(0)?,
            scanned_at: row.get(1)?,
            total_files: row.get(2)?,
            total_symbols: row.get(3)?,
            total_issues: row.get(4)?,
            errors: row.get(5)?,
            warnings: row.get(6)?,
            infos: row.get(7)?,
            proven: row.get(8)?,
            failed: row.get(9)?,
            safety_score: row.get(10)?,
            duration_ms: row.get(11)?,
            commit_sha: row.get(12)?,
            branch: row.get(13)?,
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    // ─── Issues ─────────────────────────────────────────────────────────────

    pub fn upsert_issue(
        &self, scan_id: i64,
        file_path: &str, line: i64, end_line: i64,
        severity: &str, code: &str, message: &str,
        category: &str, level: &str,
    ) -> Result<i64, String> {
        let conn = self.conn.lock();
        // Check for existing issue with same file+code+line
        let existing: Option<i64> = conn.prepare(
            "SELECT id FROM issues WHERE file_path = ? AND code = ? AND line = ? AND status = 'open'"
        ).ok().and_then(|mut s| s.query_row(params![file_path, code, line], |r| r.get(0)).optional().ok().flatten());

        if let Some(id) = existing {
            conn.execute(
                "UPDATE issues SET last_seen = datetime('now'), scan_id = ? WHERE id = ?",
                params![scan_id, id],
            ).map_err(|e| format!("update issue: {}", e))?;
            Ok(id)
        } else {
            conn.execute(
                "INSERT INTO issues (scan_id, file_path, line, end_line, severity, code, message, category, level)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![scan_id, file_path, line, end_line, severity, code, message, category, level],
            ).map_err(|e| format!("insert issue: {}", e))?;
            Ok(conn.last_insert_rowid())
        }
    }

    pub fn open_issues(&self, limit: i64) -> Vec<IssueRecord> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT id, file_path, line, severity, code, message, category, status, first_seen, last_seen
             FROM issues WHERE status = 'open' ORDER BY severity, last_seen DESC LIMIT ?"
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([limit], |row| Ok(IssueRecord {
            id: row.get(0)?,
            file_path: row.get(1)?,
            line: row.get(2)?,
            severity: row.get(3)?,
            code: row.get(4)?,
            message: row.get(5)?,
            category: row.get(6)?,
            status: row.get(7)?,
            first_seen: row.get(8)?,
            last_seen: row.get(9)?,
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    pub fn mark_fixed(&self, file_path: &str, code: &str, commit: Option<&str>) -> i64 {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE issues SET status = 'fixed', fix_commit = ? WHERE file_path = ? AND code = ? AND status = 'open'",
            params![commit, file_path, code],
        ).unwrap_or(0) as i64
    }

    pub fn issue_counts(&self) -> (i64, i64, i64, i64) {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT
                SUM(CASE WHEN severity = 'Error' THEN 1 ELSE 0 END),
                SUM(CASE WHEN severity = 'Warning' THEN 1 ELSE 0 END),
                SUM(CASE WHEN severity = 'Info' THEN 1 ELSE 0 END),
                COUNT(*)
             FROM issues WHERE status = 'open'"
        ).unwrap();
        stmt.query_row([], |row| Ok((
            row.get::<_, i64>(0).unwrap_or(0),
            row.get::<_, i64>(1).unwrap_or(0),
            row.get::<_, i64>(2).unwrap_or(0),
            row.get::<_, i64>(3).unwrap_or(0),
        ))).unwrap_or((0, 0, 0, 0))
    }

    // ─── Coverage ───────────────────────────────────────────────────────────

    pub fn record_coverage(
        &self, total: i64, tested: i64, pct: f64, grade: Option<&str>,
        branch: Option<&str>, commit: Option<&str>,
    ) -> Result<i64, String> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO coverage_snapshots (total_surfaces, tested_surfaces, coverage_pct, grade, branch, commit_sha)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![total, tested, pct, grade, branch, commit],
        ).map_err(|e| format!("insert coverage: {}", e))?;
        Ok(conn.last_insert_rowid())
    }

    pub fn coverage_trend(&self, days: i64) -> Vec<TrendPoint> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT date(captured_at) as d, AVG(coverage_pct)
             FROM coverage_snapshots
             WHERE captured_at > datetime('now', '-' || ? || ' days')
             GROUP BY d ORDER BY d"
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([days], |row| Ok(TrendPoint {
            date: row.get(0)?,
            value: row.get(1)?,
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    // ─── Test Runs ──────────────────────────────────────────────────────────

    pub fn record_test_run(
        &self, kind: &str, total: i64, passed: i64, failed: i64, skipped: i64,
        duration_ms: Option<i64>, coverage_pct: Option<f64>,
        commit: Option<&str>, branch: Option<&str>,
    ) -> Result<i64, String> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO test_runs (kind, total_tests, passed, failed, skipped, duration_ms, coverage_pct, commit_sha, branch)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![kind, total, passed, failed, skipped, duration_ms, coverage_pct, commit, branch],
        ).map_err(|e| format!("insert test_run: {}", e))?;
        Ok(conn.last_insert_rowid())
    }

    pub fn recent_test_runs(&self, limit: i64) -> Vec<TestRunRecord> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT id, run_at, kind, total_tests, passed, failed, skipped, duration_ms, coverage_pct
             FROM test_runs ORDER BY run_at DESC LIMIT ?"
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([limit], |row| Ok(TestRunRecord {
            id: row.get(0)?,
            run_at: row.get(1)?,
            kind: row.get(2)?,
            total_tests: row.get(3)?,
            passed: row.get(4)?,
            failed: row.get(5)?,
            skipped: row.get(6)?,
            duration_ms: row.get(7)?,
            coverage_pct: row.get(8)?,
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    // ─── Generated Tests ────────────────────────────────────────────────────

    pub fn record_generated_test(
        &self, proposal_id: &str, surface_name: &str, surface_fqn: &str,
        file_path: &str, target_path: Option<&str>, language: &str,
        content: &str, quality_score: Option<f64>,
    ) -> Result<i64, String> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO generated_tests (proposal_id, surface_name, surface_fqn, file_path, target_path, language, content, quality_score)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![proposal_id, surface_name, surface_fqn, file_path, target_path, language, content, quality_score],
        ).map_err(|e| format!("insert gen_test: {}", e))?;
        Ok(conn.last_insert_rowid())
    }

    pub fn update_test_status(&self, id: i64, status: &str, commit: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE generated_tests SET status = ?, applied_at = datetime('now'), applied_commit = ? WHERE id = ?",
            params![status, commit, id],
        ).map_err(|e| format!("update gen_test: {}", e))?;
        Ok(())
    }

    // ─── Audit Log ──────────────────────────────────────────────────────────

    pub fn audit(&self, action: &str, data: &serde_json::Value) {
        let conn = self.conn.lock();
        let _ = conn.execute(
            "INSERT INTO audit_log (action, data) VALUES (?, ?)",
            params![action, data.to_string()],
        );
    }

    // ─── Memory (persistent key-value) ──────────────────────────────────────

    pub fn memory_set(&self, kind: &str, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO memory (kind, key, value) VALUES (?1, ?2, ?3)
             ON CONFLICT(kind, key) DO UPDATE SET value = ?3, updated_at = datetime('now')",
            params![kind, key, value],
        ).map_err(|e| format!("memory set: {}", e))?;
        Ok(())
    }

    pub fn memory_get(&self, kind: &str, key: &str) -> Option<String> {
        let conn = self.conn.lock();
        conn.prepare("SELECT value FROM memory WHERE kind = ? AND key = ?")
            .ok()?
            .query_row(params![kind, key], |r| r.get(0))
            .optional()
            .ok()?
    }

    pub fn memory_list(&self, kind: &str) -> Vec<(String, String)> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare("SELECT key, value FROM memory WHERE kind = ? ORDER BY updated_at DESC") {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([kind], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    // ─── Symbol Graph (warm tier) ──────────────────────────────────────────

    pub fn upsert_symbol(
        &self,
        hash: i64, name: &str, fqn: &str, kind: &str,
        file_path: &str, repo: &str, line_start: i64, line_end: i64,
        source_hash: i64, dependencies: &str, dependents: &str,
        last_accessed_ms: i64, access_count: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO symbols (hash, name, fqn, kind, file_path, repo, line_start, line_end, source_hash, dependencies, dependents, last_accessed_ms, access_count)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(hash) DO UPDATE SET
                name=?2, fqn=?3, kind=?4, file_path=?5, repo=?6, line_start=?7, line_end=?8,
                source_hash=?9, dependencies=?10, dependents=?11, last_accessed_ms=?12, access_count=?13",
            params![hash, name, fqn, kind, file_path, repo, line_start, line_end, source_hash, dependencies, dependents, last_accessed_ms, access_count],
        ).map_err(|e| format!("upsert symbol: {}", e))?;
        Ok(())
    }

    pub fn get_symbol(&self, hash: i64) -> Option<SymbolRecord> {
        let conn = self.conn.lock();
        conn.prepare(
            "SELECT hash, name, fqn, kind, file_path, repo, line_start, line_end, source_hash, dependencies, dependents, last_accessed_ms, access_count FROM symbols WHERE hash = ?"
        ).ok()?.query_row([hash], |row| Ok(SymbolRecord {
            hash: row.get(0)?,
            name: row.get(1)?,
            fqn: row.get(2)?,
            kind: row.get(3)?,
            file_path: row.get(4)?,
            repo: row.get(5)?,
            line_start: row.get(6)?,
            line_end: row.get(7)?,
            source_hash: row.get(8)?,
            dependencies: row.get(9)?,
            dependents: row.get(10)?,
            last_accessed_ms: row.get(11)?,
            access_count: row.get(12)?,
        })).optional().ok()?
    }

    pub fn get_symbols_batch(&self, hashes: &[i64]) -> Vec<SymbolRecord> {
        if hashes.is_empty() { return vec![]; }
        let conn = self.conn.lock();
        let placeholders: String = hashes.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT hash, name, fqn, kind, file_path, repo, line_start, line_end, source_hash, dependencies, dependents, last_accessed_ms, access_count FROM symbols WHERE hash IN ({})",
            placeholders
        );
        let mut stmt = match conn.prepare(&sql) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        let params: Vec<Box<dyn rusqlite::types::ToSql>> = hashes.iter().map(|h| Box::new(*h) as Box<dyn rusqlite::types::ToSql>).collect();
        let param_refs: Vec<&dyn rusqlite::types::ToSql> = params.iter().map(|p| p.as_ref()).collect();
        stmt.query_map(param_refs.as_slice(), |row| Ok(SymbolRecord {
            hash: row.get(0)?,
            name: row.get(1)?,
            fqn: row.get(2)?,
            kind: row.get(3)?,
            file_path: row.get(4)?,
            repo: row.get(5)?,
            line_start: row.get(6)?,
            line_end: row.get(7)?,
            source_hash: row.get(8)?,
            dependencies: row.get(9)?,
            dependents: row.get(10)?,
            last_accessed_ms: row.get(11)?,
            access_count: row.get(12)?,
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    pub fn symbols_for_repo(&self, repo: &str) -> Vec<SymbolRecord> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT hash, name, fqn, kind, file_path, repo, line_start, line_end, source_hash, dependencies, dependents, last_accessed_ms, access_count FROM symbols WHERE repo = ?"
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([repo], |row| Ok(SymbolRecord {
            hash: row.get(0)?,
            name: row.get(1)?,
            fqn: row.get(2)?,
            kind: row.get(3)?,
            file_path: row.get(4)?,
            repo: row.get(5)?,
            line_start: row.get(6)?,
            line_end: row.get(7)?,
            source_hash: row.get(8)?,
            dependencies: row.get(9)?,
            dependents: row.get(10)?,
            last_accessed_ms: row.get(11)?,
            access_count: row.get(12)?,
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    pub fn delete_symbols_for_repo(&self, repo: &str) -> Result<i64, String> {
        let conn = self.conn.lock();
        let count = conn.execute("DELETE FROM symbols WHERE repo = ?", [repo])
            .map_err(|e| format!("delete symbols: {}", e))? as i64;
        Ok(count)
    }

    pub fn symbol_count(&self) -> i64 {
        let conn = self.conn.lock();
        conn.prepare("SELECT COUNT(*) FROM symbols").ok()
            .and_then(|mut s| s.query_row([], |r| r.get(0)).ok())
            .unwrap_or(0)
    }

    pub fn all_symbol_hashes(&self) -> Vec<i64> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare("SELECT hash FROM symbols") {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([], |row| row.get(0))
            .ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    // ─── Trends ─────────────────────────────────────────────────────────────

    pub fn issue_trend(&self, days: i64) -> Vec<TrendPoint> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT date(scanned_at) as d, total_issues
             FROM scan_history
             WHERE scanned_at > datetime('now', '-' || ? || ' days')
             ORDER BY d"
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([days], |row| Ok(TrendPoint {
            date: row.get(0)?,
            value: row.get::<_, i64>(1)? as f64,
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    pub fn safety_trend(&self, days: i64) -> Vec<TrendPoint> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT date(scanned_at) as d, safety_score
             FROM scan_history
             WHERE safety_score IS NOT NULL
               AND scanned_at > datetime('now', '-' || ? || ' days')
             ORDER BY d"
        ) {
            Ok(s) => s,
            Err(_) => return vec![],
        };
        stmt.query_map([days], |row| Ok(TrendPoint {
            date: row.get(0)?,
            value: row.get::<_, f64>(1).unwrap_or(0.0),
        })).ok().map(|rows| rows.filter_map(|r| r.ok()).collect()).unwrap_or_default()
    }

    // ─── Context feedback (learning loop) ─────────────────────────────────────

    /// Record feedback for a symbol used in a context injection.
    pub fn record_feedback(
        &self,
        request_id: &str,
        symbol_hash: i64,
        symbol_name: &str,
        tier: &str,
        was_useful: bool,
        confidence: f64,
    ) -> Result<i64, rusqlite::Error> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO context_feedback (request_id, symbol_hash, symbol_name, tier, was_useful, confidence)
             VALUES (?, ?, ?, ?, ?, ?)",
            params![request_id, symbol_hash, symbol_name, tier, was_useful as i32, confidence],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// Recompute aggregate scores from recent feedback (last N days).
    pub fn recompute_scores(&self, lookback_days: i64) {
        let conn = self.conn.lock();
        let _ = conn.execute_batch(&format!(
            "INSERT OR REPLACE INTO context_scores (symbol_hash, symbol_name, total_uses, useful_count, score, updated_at)
             SELECT
                 symbol_hash,
                 symbol_name,
                 COUNT(*) as total_uses,
                 SUM(CASE WHEN was_useful = 1 THEN 1 ELSE 0 END) as useful_count,
                 CAST(SUM(CASE WHEN was_useful = 1 THEN confidence ELSE 0 END) AS REAL) /
                     CAST(MAX(COUNT(*), 1) AS REAL) as score,
                 datetime('now')
             FROM context_feedback
             WHERE created_at >= datetime('now', '-{lookback_days} days')
             GROUP BY symbol_hash"
        ));
    }

    /// Get the learning score for a symbol (0.0 to 1.0). Returns None if no data.
    pub fn symbol_score(&self, symbol_hash: i64) -> Option<f64> {
        let conn = self.conn.lock();
        conn.prepare("SELECT score FROM context_scores WHERE symbol_hash = ?")
            .ok()?
            .query_row([symbol_hash], |row| row.get(0))
            .optional()
            .ok()?
    }

    /// Get scores for multiple symbols at once (batch lookup).
    pub fn symbol_scores_batch(&self, hashes: &[i64]) -> Vec<(i64, f64)> {
        if hashes.is_empty() { return Vec::new(); }
        let conn = self.conn.lock();
        let placeholders: String = hashes.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!("SELECT symbol_hash, score FROM context_scores WHERE symbol_hash IN ({})", placeholders);
        let mut stmt = match conn.prepare(&sql) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let params: Vec<&dyn rusqlite::types::ToSql> = hashes.iter().map(|h| h as &dyn rusqlite::types::ToSql).collect();
        let rows = stmt.query_map(params.as_slice(), |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, f64>(1)?))
        });
        match rows {
            Ok(mapped) => mapped.filter_map(|r| r.ok()).collect(),
            Err(_) => Vec::new(),
        }
    }

    /// Get top N most useful symbols overall.
    pub fn top_symbols(&self, limit: usize) -> Vec<(i64, String, f64, i64)> {
        let conn = self.conn.lock();
        let mut stmt = match conn.prepare(
            "SELECT symbol_hash, symbol_name, score, total_uses FROM context_scores
             ORDER BY score DESC, total_uses DESC LIMIT ?"
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let rows = stmt.query_map([limit as i64], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, f64>(2)?, row.get::<_, i64>(3)?))
        });
        match rows {
            Ok(mapped) => mapped.filter_map(|r| r.ok()).collect(),
            Err(_) => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_memory_and_migrate() {
        let db = Db::open_memory().unwrap();
        let scans = db.recent_scans(10);
        assert!(scans.is_empty());
    }

    #[test]
    fn record_and_query_scan() {
        let db = Db::open_memory().unwrap();
        let id = db.record_scan(100, 500, 10, 2, 5, 3, 8, 1, Some(85.0), Some(1200), Some("abc123"), Some("main")).unwrap();
        assert!(id > 0);

        let scans = db.recent_scans(10);
        assert_eq!(scans.len(), 1);
        assert_eq!(scans[0].total_files, 100);
        assert_eq!(scans[0].errors, 2);
    }

    #[test]
    fn upsert_issue_deduplicates() {
        let db = Db::open_memory().unwrap();
        let scan_id = db.record_scan(1, 1, 1, 1, 0, 0, 0, 0, None, None, None, None).unwrap();
        let id1 = db.upsert_issue(scan_id, "src/main.rs", 10, 10, "Error", "DIM-001", "test", "Bug", "L1").unwrap();
        let id2 = db.upsert_issue(scan_id, "src/main.rs", 10, 10, "Error", "DIM-001", "test", "Bug", "L1").unwrap();
        assert_eq!(id1, id2);
    }

    #[test]
    fn mark_fixed() {
        let db = Db::open_memory().unwrap();
        let scan_id = db.record_scan(1, 1, 1, 1, 0, 0, 0, 0, None, None, None, None).unwrap();
        db.upsert_issue(scan_id, "a.rs", 1, 1, "Error", "X", "msg", "Bug", "L1").unwrap();
        let fixed = db.mark_fixed("a.rs", "X", Some("def456"));
        assert_eq!(fixed, 1);
        let open = db.open_issues(10);
        assert!(open.is_empty());
    }

    #[test]
    fn coverage_trend() {
        let db = Db::open_memory().unwrap();
        db.record_coverage(100, 80, 80.0, Some("B"), Some("main"), None).unwrap();
        db.record_coverage(100, 90, 90.0, Some("A"), Some("main"), None).unwrap();
        let trend = db.coverage_trend(30);
        assert!(!trend.is_empty());
    }

    #[test]
    fn memory_roundtrip() {
        let db = Db::open_memory().unwrap();
        db.memory_set("style", "indent", "4 spaces").unwrap();
        assert_eq!(db.memory_get("style", "indent"), Some("4 spaces".into()));
        db.memory_set("style", "indent", "2 spaces").unwrap();
        assert_eq!(db.memory_get("style", "indent"), Some("2 spaces".into()));
    }

    #[test]
    fn audit_log() {
        let db = Db::open_memory().unwrap();
        db.audit("test_action", &serde_json::json!({"key": "value"}));
    }

    #[test]
    fn test_run_tracking() {
        let db = Db::open_memory().unwrap();
        let id = db.record_test_run("unit", 50, 48, 2, 0, Some(1500), Some(85.0), None, None).unwrap();
        assert!(id > 0);
        let runs = db.recent_test_runs(10);
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].passed, 48);
    }
}
