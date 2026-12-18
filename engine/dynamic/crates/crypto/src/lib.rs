//! Encrypted persistence for wrkr.
//!
//! All `.wrkr/` files can be transparently encrypted at rest using
//! XChaCha20-Poly1305 (AEAD) with keys derived via Argon2id.
//! Keys are stored in the OS keychain (macOS Keychain, Linux Secret Service,
//! Windows Credential Manager) — zero plaintext keys on disk.

mod encrypt;
mod keychain;

pub use encrypt::{decrypt_file, encrypt_file, CryptoError};
pub use keychain::{delete_key, get_or_create_key, has_key, KeySource};

use std::path::Path;

/// Encrypted wrapper around `std::fs::write` — if a key is available, encrypts;
/// otherwise writes plaintext. This is the primary API for `.wrkr/` IO.
pub fn write_encrypted(path: &Path, data: &[u8]) -> Result<(), CryptoError> {
    match get_or_create_key() {
        Ok(key) => {
            let ciphertext = encrypt::encrypt(data, &key)?;
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| CryptoError::Io(e.to_string()))?;
            }
            std::fs::write(path, ciphertext).map_err(|e| CryptoError::Io(e.to_string()))?;
            tracing::debug!(path = %path.display(), "wrote encrypted file");
            Ok(())
        }
        Err(e) => {
            tracing::debug!(error = %e, "no encryption key available, writing plaintext");
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| CryptoError::Io(e.to_string()))?;
            }
            std::fs::write(path, data).map_err(|e| CryptoError::Io(e.to_string()))?;
            Ok(())
        }
    }
}

/// Encrypted wrapper around `std::fs::read` — detects whether the file is
/// encrypted (by magic header) and decrypts if needed.
pub fn read_encrypted(path: &Path) -> Result<Vec<u8>, CryptoError> {
    let data = std::fs::read(path).map_err(|e| CryptoError::Io(e.to_string()))?;

    if encrypt::is_encrypted(&data) {
        let key = get_or_create_key()?;
        encrypt::decrypt(&data, &key)
    } else {
        Ok(data)
    }
}

/// Check if encryption is configured (key exists in keychain).
pub fn is_encryption_enabled() -> bool {
    has_key()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_encrypt_decrypt() {
        let data = b"hello wrkr encrypted world";
        let key = encrypt::derive_key(b"test-passphrase", b"fixed-salt-16!!");
        let encrypted = encrypt::encrypt(data, &key).unwrap();
        assert!(encrypt::is_encrypted(&encrypted));
        let decrypted = encrypt::decrypt(&encrypted, &key).unwrap();
        assert_eq!(decrypted, data);
    }

    #[test]
    fn plaintext_passthrough() {
        let data = b"not encrypted";
        assert!(!encrypt::is_encrypted(data));
    }

    #[test]
    fn tampered_ciphertext_fails() {
        let data = b"secret data";
        let key = encrypt::derive_key(b"test-passphrase", b"fixed-salt-16!!");
        let mut encrypted = encrypt::encrypt(data, &key).unwrap();
        if let Some(last) = encrypted.last_mut() {
            *last ^= 0xFF;
        }
        assert!(encrypt::decrypt(&encrypted, &key).is_err());
    }
}
