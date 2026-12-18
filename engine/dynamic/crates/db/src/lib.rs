//! wrkr-db — local SQLite storage for analysis history, issues, coverage, and test tracking.
//!
//! Provides persistent storage that survives across scans, supports concurrent access,
//! and enables trend analysis and queries over historical data.
//!
//! The schema mirrors the cloud D1 schema where applicable, making sync natural.

pub mod store;
pub mod migrations;

pub use store::{Db, SymbolRecord};
