//! Encrypted persistence for graph and proof data.
//!
//! Wraps wrkr-crypto's transparent encryption around the standard
//! save/load paths. Falls back to plaintext gracefully when no
//! encryption key is configured.

use wrkr_core::graph::Graph;
use std::path::Path;

/// Save a graph with encryption. Serializes via the standard Graph::save
/// path (zlib-compressed JSON), then encrypts the resulting bytes.
pub fn save_graph_encrypted(graph: &Graph, path: &Path) -> Result<(), String> {
    // Use a temp file for the standard save, then encrypt the bytes
    let tmp = path.with_extension("bin.tmp");
    graph.save(&tmp).map_err(|e| format!("graph save: {e}"))?;

    let raw_bytes = std::fs::read(&tmp)
        .map_err(|e| format!("read tmp: {e}"))?;
    let _ = std::fs::remove_file(&tmp);

    wrkr_crypto::write_encrypted(path, &raw_bytes)
        .map_err(|e| format!("encrypt write: {e}"))?;

    // Handle WAL: the standard save may have written a .wal file alongside tmp;
    // move it next to the final path.
    let tmp_wal = tmp.with_extension("wal");
    let final_wal = path.with_extension("wal");
    if tmp_wal.exists() {
        let _ = std::fs::rename(&tmp_wal, &final_wal);
    }

    Ok(())
}

/// Load a graph with transparent decryption.
/// Auto-detects whether the file is encrypted (magic header) or plaintext zlib.
pub fn load_graph_encrypted(path: &Path, budget_mb: usize) -> Result<Graph, String> {
    let raw_bytes = wrkr_crypto::read_encrypted(path)
        .map_err(|e| format!("decrypt read: {e}"))?;

    // Write decrypted bytes to a temp file so Graph::load can parse them
    let tmp = path.with_extension("bin.tmp");
    std::fs::write(&tmp, &raw_bytes)
        .map_err(|e| format!("write tmp: {e}"))?;

    // Copy WAL if it exists
    let wal_path = path.with_extension("wal");
    let tmp_wal = tmp.with_extension("wal");
    if wal_path.exists() {
        let _ = std::fs::copy(&wal_path, &tmp_wal);
    }

    let graph = Graph::load(&tmp, budget_mb)
        .map_err(|e| format!("graph load: {e}"))?;

    let _ = std::fs::remove_file(&tmp);
    let _ = std::fs::remove_file(&tmp_wal);
    // Clean up original WAL after successful replay
    if wal_path.exists() {
        let _ = std::fs::remove_file(&wal_path);
    }

    Ok(graph)
}

/// Save arbitrary data (proof store, contracts, etc.) with encryption.
pub fn save_data_encrypted(path: &Path, data: &[u8]) -> Result<(), String> {
    wrkr_crypto::write_encrypted(path, data)
        .map_err(|e| format!("write: {e}"))
}

/// Load arbitrary data with transparent decryption.
pub fn load_data_encrypted(path: &Path) -> Result<Vec<u8>, String> {
    wrkr_crypto::read_encrypted(path)
        .map_err(|e| format!("read: {e}"))
}
