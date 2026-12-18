//! Schema migrations — auto-applied on first open.

use rusqlite::Connection;
use tracing::info;

const MIGRATIONS: &[(&str, &str)] = &[
    ("001_initial", include_str!("sql/001_initial.sql")),
    ("002_test_tracking", include_str!("sql/002_test_tracking.sql")),
    ("003_notifications", include_str!("sql/003_notifications.sql")),
    ("004_symbol_graph", include_str!("sql/004_symbol_graph.sql")),
    ("005_context_feedback", include_str!("sql/005_context_feedback.sql")),
];

pub fn run_migrations(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS _migrations (
            name TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        );"
    )?;

    for (name, sql) in MIGRATIONS {
        let already: bool = conn
            .prepare("SELECT COUNT(*) FROM _migrations WHERE name = ?")?
            .query_row([name], |row| row.get::<_, i64>(0))
            .map(|c| c > 0)?;

        if !already {
            conn.execute_batch(sql)?;
            conn.execute("INSERT INTO _migrations (name) VALUES (?)", [name])?;
            info!(migration = name, "applied migration");
        }
    }
    Ok(())
}
