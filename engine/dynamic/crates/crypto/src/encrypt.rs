//! XChaCha20-Poly1305 encryption with Argon2id key derivation.

use chacha20poly1305::{
    aead::{Aead, KeyInit, OsRng},
    XChaCha20Poly1305, XNonce,
};
use rand::RngCore;

/// Magic header to identify wrkr-encrypted files.
const MAGIC: &[u8; 4] = b"DM0E";
/// Version byte for forward compatibility.
const VERSION: u8 = 2;
/// Nonce length for XChaCha20-Poly1305.
const NONCE_LEN: usize = 24;

#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    #[error("encryption failed: {0}")]
    Encrypt(String),
    #[error("decryption failed: authentication error")]
    Decrypt,
    #[error("invalid encrypted file format")]
    InvalidFormat,
    #[error("keychain error: {0}")]
    Keychain(String),
    #[error("io error: {0}")]
    Io(String),
}

/// Derive a 256-bit key from a passphrase using Argon2id.
pub fn derive_key(passphrase: &[u8], salt: &[u8]) -> [u8; 32] {
    use argon2::Argon2;

    let params = argon2::Params::new(
        19456,  // 19 MiB memory
        2,      // 2 iterations
        1,      // 1 degree of parallelism
        Some(32),
    )
    .expect("valid argon2 params");

    let argon2 = Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = [0u8; 32];
    argon2
        .hash_password_into(passphrase, salt, &mut key)
        .expect("argon2 hash");
    key
}

/// Encrypt data using XChaCha20-Poly1305.
///
/// Output format (v2):
///   MAGIC(4) | VERSION(1) | NONCE(24) | CIPHERTEXT(variable, includes 16-byte AEAD tag)
///
/// The key must be a pre-derived 256-bit key (from keychain or Argon2id).
pub fn encrypt(plaintext: &[u8], key: &[u8; 32]) -> Result<Vec<u8>, CryptoError> {
    let cipher = XChaCha20Poly1305::new(key.into());

    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = XNonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| CryptoError::Encrypt(e.to_string()))?;

    let mut output = Vec::with_capacity(4 + 1 + NONCE_LEN + ciphertext.len());
    output.extend_from_slice(MAGIC);
    output.push(VERSION);
    output.extend_from_slice(&nonce_bytes);
    output.extend_from_slice(&ciphertext);

    Ok(output)
}

/// Decrypt data encrypted by `encrypt()`.
pub fn decrypt(data: &[u8], key: &[u8; 32]) -> Result<Vec<u8>, CryptoError> {
    if data.len() < 4 {
        return Err(CryptoError::InvalidFormat);
    }
    if &data[0..4] != MAGIC {
        return Err(CryptoError::InvalidFormat);
    }

    let version = data[4];

    match version {
        // v2: MAGIC(4) | VERSION(1) | NONCE(24) | CIPHERTEXT
        2 => {
            let header_len = 4 + 1 + NONCE_LEN;
            if data.len() < header_len {
                return Err(CryptoError::InvalidFormat);
            }
            let nonce_bytes = &data[5..5 + NONCE_LEN];
            let ciphertext = &data[header_len..];
            let cipher = XChaCha20Poly1305::new(key.into());
            let nonce = XNonce::from_slice(nonce_bytes);
            cipher.decrypt(nonce, ciphertext).map_err(|_| CryptoError::Decrypt)
        }
        // v1 (legacy): MAGIC(4) | VERSION(1) | SALT(16) | NONCE(24) | CIPHERTEXT
        1 => {
            let salt_len = 16;
            let header_len = 4 + 1 + salt_len + NONCE_LEN;
            if data.len() < header_len {
                return Err(CryptoError::InvalidFormat);
            }
            let nonce_bytes = &data[5 + salt_len..5 + salt_len + NONCE_LEN];
            let ciphertext = &data[header_len..];
            let cipher = XChaCha20Poly1305::new(key.into());
            let nonce = XNonce::from_slice(nonce_bytes);
            cipher.decrypt(nonce, ciphertext).map_err(|_| CryptoError::Decrypt)
        }
        _ => Err(CryptoError::InvalidFormat),
    }
}

/// Check if data starts with the wrkr encryption magic header.
pub fn is_encrypted(data: &[u8]) -> bool {
    data.len() >= 5 && &data[0..4] == MAGIC && (data[4] == 1 || data[4] == 2)
}

/// Encrypt a file on disk in-place.
pub fn encrypt_file(path: &std::path::Path, key: &[u8; 32]) -> Result<(), CryptoError> {
    let plaintext = std::fs::read(path).map_err(|e| CryptoError::Io(e.to_string()))?;
    if is_encrypted(&plaintext) {
        return Ok(());
    }
    let ciphertext = encrypt(&plaintext, key)?;
    std::fs::write(path, ciphertext).map_err(|e| CryptoError::Io(e.to_string()))?;
    Ok(())
}

/// Decrypt a file on disk in-place.
pub fn decrypt_file(path: &std::path::Path, key: &[u8; 32]) -> Result<(), CryptoError> {
    let data = std::fs::read(path).map_err(|e| CryptoError::Io(e.to_string()))?;
    if !is_encrypted(&data) {
        return Ok(());
    }
    let plaintext = decrypt(&data, key)?;
    std::fs::write(path, plaintext).map_err(|e| CryptoError::Io(e.to_string()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derive_key_deterministic() {
        let salt = [42u8; 16];
        let k1 = derive_key(b"passphrase", &salt);
        let k2 = derive_key(b"passphrase", &salt);
        assert_eq!(k1, k2);
    }

    #[test]
    fn derive_key_different_salts_differ() {
        let k1 = derive_key(b"passphrase", &[1u8; 16]);
        let k2 = derive_key(b"passphrase", &[2u8; 16]);
        assert_ne!(k1, k2);
    }

    #[test]
    fn encrypt_decrypt_roundtrip() {
        let key = derive_key(b"test", b"fixed-salt-16!!");
        let data = b"the quick brown fox";
        let enc = encrypt(data, &key).unwrap();
        assert!(is_encrypted(&enc));
        let dec = decrypt(&enc, &key).unwrap();
        assert_eq!(dec, data);
    }

    #[test]
    fn wrong_key_fails() {
        let key1 = derive_key(b"correct", &[0u8; 16]);
        let key2 = derive_key(b"wrong", &[0u8; 16]);
        let enc = encrypt(b"secret", &key1).unwrap();
        assert!(decrypt(&enc, &key2).is_err());
    }

    #[test]
    fn empty_plaintext() {
        let key = derive_key(b"test", b"fixed-salt-16!!");
        let enc = encrypt(b"", &key).unwrap();
        let dec = decrypt(&enc, &key).unwrap();
        assert!(dec.is_empty());
    }

    #[test]
    fn large_data() {
        let key = derive_key(b"test", b"fixed-salt-16!!");
        let data = vec![0xABu8; 1024 * 1024]; // 1 MiB
        let enc = encrypt(&data, &key).unwrap();
        let dec = decrypt(&enc, &key).unwrap();
        assert_eq!(dec, data);
    }

    #[test]
    fn env_key_deterministic_roundtrip() {
        let salt = b"wrkr-env-key-v01";
        let key = derive_key(b"my-ci-secret", salt);
        let data = b"enterprise data";
        let enc = encrypt(data, &key).unwrap();
        // Simulate a separate process deriving the same key
        let key2 = derive_key(b"my-ci-secret", salt);
        let dec = decrypt(&enc, &key2).unwrap();
        assert_eq!(dec, data);
    }

    #[test]
    fn is_encrypted_checks_version() {
        assert!(!is_encrypted(b"DM0E\x03rest")); // unknown version
        assert!(is_encrypted(b"DM0E\x01rest_of_data_here"));
        assert!(is_encrypted(b"DM0E\x02rest_of_data_here"));
        assert!(!is_encrypted(b"XXXX\x01"));
        assert!(!is_encrypted(b"DM0")); // too short
    }
}
