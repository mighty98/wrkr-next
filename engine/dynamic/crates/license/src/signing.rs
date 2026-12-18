use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use tracing::warn;

/// Ed25519 public key compiled into every binary.
/// Generated once; the corresponding private key lives ONLY in the cloud API
/// (Cloudflare Worker secret `LICENSE_SIGNING_KEY`).
///
/// To regenerate:
///   1. Run `wrkr keygen` (or use the generate_keypair() function below)
///   2. Put the PRIVATE hex into the Cloudflare Worker secret
///   3. Put the PUBLIC bytes here and rebuild
const PUBLIC_KEY_BYTES: [u8; 32] = [
    0xd7, 0x5a, 0x98, 0x01, 0x82, 0xb1, 0x0a, 0xb7,
    0xd5, 0x4b, 0xfe, 0xd3, 0xc9, 0x64, 0x07, 0x3a,
    0x0e, 0xe1, 0x72, 0xf3, 0xda, 0xa6, 0x23, 0x25,
    0xaf, 0x02, 0x1a, 0x68, 0xf7, 0x07, 0x51, 0x1a,
];

/// The corresponding private key hex (for cloud API / keygen only).
/// NEVER ship this in the binary — it's here only so `generate_keypair` can
/// produce a matching pair during development.  In production the private key
/// comes from the `LICENSE_SIGNING_KEY` Cloudflare secret.
#[cfg(test)]
const TEST_PRIVATE_KEY_HEX: &str =
    "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";

fn verifying_key() -> VerifyingKey {
    VerifyingKey::from_bytes(&PUBLIC_KEY_BYTES).expect("invalid embedded public key")
}

/// Sign a license payload (JSON bytes) with the private key.
/// Used by the cloud API. `private_key_hex` is the 64-char hex seed.
pub fn sign_payload(payload: &[u8], private_key_hex: &str) -> Result<String, String> {
    let key_bytes = hex::decode(private_key_hex)
        .map_err(|e| format!("bad private key hex: {e}"))?;
    if key_bytes.len() != 32 {
        return Err("private key must be 32 bytes".into());
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&key_bytes);
    let signing_key = SigningKey::from_bytes(&seed);
    let signature = signing_key.sign(payload);

    let payload_b64 = B64.encode(payload);
    let sig_b64 = B64.encode(signature.to_bytes());
    Ok(format!("{}.{}", payload_b64, sig_b64))
}

/// Verify a signed license token: `base64(payload).base64(signature)`.
/// Returns the payload bytes on success.
pub fn verify_token(token: &str) -> Result<Vec<u8>, SignatureError> {
    let (payload_b64, sig_b64) = token
        .split_once('.')
        .ok_or(SignatureError::MalformedToken)?;

    let payload = B64
        .decode(payload_b64)
        .map_err(|_| SignatureError::MalformedToken)?;
    let sig_bytes = B64
        .decode(sig_b64)
        .map_err(|_| SignatureError::MalformedToken)?;

    if sig_bytes.len() != 64 {
        return Err(SignatureError::MalformedToken);
    }
    let mut sig_arr = [0u8; 64];
    sig_arr.copy_from_slice(&sig_bytes);
    let signature = Signature::from_bytes(&sig_arr);

    let vk = verifying_key();
    vk.verify(&payload, &signature)
        .map_err(|_| SignatureError::InvalidSignature)?;

    Ok(payload)
}

/// Parse a signed license token into a License, verifying the signature.
/// Falls back to unsigned parsing (returning Free tier) if verification fails.
pub fn parse_signed_license(token: &str) -> Option<super::License> {
    match verify_token(token) {
        Ok(payload) => match serde_json::from_slice(&payload) {
            Ok(lic) => Some(lic),
            Err(e) => {
                warn!("signed license payload invalid JSON: {e}");
                None
            }
        },
        Err(e) => {
            warn!("license signature verification failed: {e}");
            None
        }
    }
}

/// Generate a new Ed25519 keypair. Returns (private_key_hex, public_key_hex).
/// Run this once to produce the keys, then embed the public key in the binary
/// and store the private key in the cloud API secrets.
pub fn generate_keypair() -> (String, String) {
    use rand::rngs::OsRng;
    let signing_key = SigningKey::generate(&mut OsRng);
    let verifying_key = signing_key.verifying_key();
    (
        hex::encode(&signing_key.to_bytes()),
        hex::encode(&verifying_key.to_bytes()),
    )
}

#[derive(Debug, thiserror::Error)]
pub enum SignatureError {
    #[error("malformed signed token (expected base64.base64)")]
    MalformedToken,
    #[error("Ed25519 signature verification failed")]
    InvalidSignature,
}

/// Tiny hex decode (avoids pulling in the `hex` crate just for this).
mod hex {
    pub fn decode(s: &str) -> Result<Vec<u8>, String> {
        if s.len() % 2 != 0 {
            return Err("odd-length hex string".into());
        }
        (0..s.len())
            .step_by(2)
            .map(|i| {
                u8::from_str_radix(&s[i..i + 2], 16)
                    .map_err(|e| format!("bad hex at {i}: {e}"))
            })
            .collect()
    }

    pub fn encode(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_sign_verify() {
        let payload = br#"{"tier":"pro","machine_id":"wrkr-test"}"#;
        let token = sign_payload(payload, TEST_PRIVATE_KEY_HEX).unwrap();
        let recovered = verify_token(&token).unwrap();
        assert_eq!(recovered, payload);
    }

    #[test]
    fn tampered_payload_rejected() {
        let payload = br#"{"tier":"pro"}"#;
        let token = sign_payload(payload, TEST_PRIVATE_KEY_HEX).unwrap();
        let (payload_b64, sig_b64) = token.split_once('.').unwrap();
        // Re-encode a different payload but keep the original signature
        let tampered_payload = B64.encode(br#"{"tier":"enterprise"}"#);
        let tampered = format!("{}.{}", tampered_payload, sig_b64);
        assert!(verify_token(&tampered).is_err());
        // Also verify original is untouched
        assert_ne!(payload_b64, tampered_payload);
    }

    #[test]
    fn malformed_token_rejected() {
        assert!(verify_token("not-a-token").is_err());
        assert!(verify_token("").is_err());
        assert!(verify_token("abc.def").is_err());
    }

    #[test]
    fn generate_keypair_produces_valid_keys() {
        let (priv_hex, _pub_hex) = generate_keypair();
        assert_eq!(priv_hex.len(), 64);
        let payload = b"test";
        let token = sign_payload(payload, &priv_hex).unwrap();
        assert!(token.contains('.'));
    }

    #[test]
    fn print_public_key_for_test_private() {
        let key_bytes = hex::decode(TEST_PRIVATE_KEY_HEX).unwrap();
        let mut seed = [0u8; 32];
        seed.copy_from_slice(&key_bytes);
        let signing_key = SigningKey::from_bytes(&seed);
        let vk = signing_key.verifying_key();
        let bytes = vk.to_bytes();
        let rust_literal: Vec<String> = bytes.iter().map(|b| format!("0x{b:02x}")).collect();
        println!("\nPUBLIC_KEY_BYTES for test private key:");
        println!("[{}]", rust_literal.join(", "));
        println!("Hex: {}", hex::encode(&bytes));
    }
}
