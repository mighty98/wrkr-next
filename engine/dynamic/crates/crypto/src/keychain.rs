//! OS keychain integration for encryption key storage.
//!
//! Stores the wrkr encryption key in:
//! - macOS: Keychain
//! - Linux: Secret Service (GNOME Keyring / KDE Wallet)
//! - Windows: Credential Manager

use crate::encrypt::{derive_key, CryptoError};
use rand::RngCore;

const SERVICE_NAME: &str = "wrkr";
const KEY_NAME: &str = "encryption-key";

/// Fixed salt for WRKR_KEY env var derivation. Using a deterministic salt
/// ensures the same passphrase always produces the same key, so data
/// encrypted in one process can be decrypted in another.
const ENV_KEY_SALT: &[u8; 16] = b"wrkr-env-key-v01";

/// Where the key came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeySource {
    Keychain,
    Generated,
    EnvVar,
}

/// Get the encryption key from the OS keychain, or generate and store a new one.
/// Also checks the `WRKR_KEY` environment variable as a fallback for CI/headless.
pub fn get_or_create_key() -> Result<[u8; 32], CryptoError> {
    // First check environment variable (for CI / headless environments).
    // Uses a fixed salt so the derived key is deterministic for a given passphrase.
    if let Ok(env_key) = std::env::var("WRKR_KEY") {
        return Ok(derive_key(env_key.as_bytes(), ENV_KEY_SALT));
    }

    // Try OS keychain
    match load_from_keychain() {
        Ok(key) => Ok(key),
        Err(_) => {
            let key = generate_and_store()?;
            Ok(key)
        }
    }
}

/// Check if a key exists in the keychain (without loading it).
pub fn has_key() -> bool {
    std::env::var("WRKR_KEY").is_ok() || load_from_keychain().is_ok()
}

/// Delete the key from the OS keychain.
pub fn delete_key() -> Result<(), CryptoError> {
    let entry = keyring::Entry::new(SERVICE_NAME, KEY_NAME)
        .map_err(|e| CryptoError::Keychain(e.to_string()))?;
    entry
        .delete_credential()
        .map_err(|e| CryptoError::Keychain(e.to_string()))?;
    tracing::info!("deleted wrkr encryption key from keychain");
    Ok(())
}

fn load_from_keychain() -> Result<[u8; 32], CryptoError> {
    let entry = keyring::Entry::new(SERVICE_NAME, KEY_NAME)
        .map_err(|e| CryptoError::Keychain(e.to_string()))?;

    let secret = entry
        .get_secret()
        .map_err(|e| CryptoError::Keychain(e.to_string()))?;

    if secret.len() != 32 {
        return Err(CryptoError::Keychain(format!(
            "stored key has wrong length: {} (expected 32)",
            secret.len()
        )));
    }

    let mut key = [0u8; 32];
    key.copy_from_slice(&secret);
    Ok(key)
}

fn generate_and_store() -> Result<[u8; 32], CryptoError> {
    let mut key = [0u8; 32];
    chacha20poly1305::aead::OsRng.fill_bytes(&mut key);

    let entry = keyring::Entry::new(SERVICE_NAME, KEY_NAME)
        .map_err(|e| CryptoError::Keychain(e.to_string()))?;

    entry
        .set_secret(&key)
        .map_err(|e| CryptoError::Keychain(e.to_string()))?;

    tracing::info!("generated and stored new wrkr encryption key in OS keychain");
    Ok(key)
}
