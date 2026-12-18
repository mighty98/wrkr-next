CREATE TABLE IF NOT EXISTS notification_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sent_at TEXT NOT NULL DEFAULT (datetime('now')),
    provider TEXT NOT NULL,
    event TEXT NOT NULL,
    title TEXT NOT NULL,
    success INTEGER NOT NULL,
    error TEXT,
    status_code INTEGER
);

CREATE INDEX IF NOT EXISTS idx_notif_time ON notification_log(sent_at);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at);
