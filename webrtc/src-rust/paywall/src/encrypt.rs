//! Encrypt/decrypt-at-rest for per-lawyer secrets (AES-256-GCM).
//!
//! Every blob is laid out as `nonce(12 bytes) || ciphertext(+GCM tag)`, the same
//! format the main backend writes (see the main crate's
//! `components/services/message_crypto.rs` and migration 016).
//!
//! - **Decrypt:** the main backend encrypts a lawyer's BTCPay Greenfield API key and
//!   stores it in `users.btcpay_api_key_enc`; the paywall reads that column directly
//!   when creating an on-chain invoice on the lawyer's own store. The paywall also
//!   decrypts the bridge code and invoice macaroon in `lawyer_bridge_settings`, and
//!   NWC secrets (`services/nwc.rs`).
//! - **Encrypt:** the paywall writes the lawyer's bridge code and invoice-only
//!   macaroon itself when the lawyer saves bridge settings (`/bridge-settings`).
//!
//! The only secret is `CHAT_ENCRYPTION_KEY` (env, 64-char hex → 32 bytes), shared with
//! the main backend. The nonce is not secret; it is stored alongside the ciphertext and
//! must be unique per encryption, so every encryption draws a fresh random one.

use aes_gcm::{
    aead::{Aead, AeadCore, KeyInit, OsRng},
    Aes256Gcm, Key, Nonce,
};

const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;

#[derive(Debug)]
pub enum EncryptError {
    /// `CHAT_ENCRYPTION_KEY` env var is not set.
    KeyMissing,
    /// Key is not valid hex decoding to exactly 32 bytes.
    KeyInvalid,
    /// Stored blob is shorter than the 12-byte nonce prefix, or auth/decrypt failed.
    DecryptFailed,
    /// AES-GCM encryption failed.
    EncryptFailed,
}

impl std::fmt::Display for EncryptError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let msg = match self {
            EncryptError::KeyMissing => "CHAT_ENCRYPTION_KEY not set",
            EncryptError::KeyInvalid => "CHAT_ENCRYPTION_KEY must be 64-char hex (32 bytes)",
            EncryptError::DecryptFailed => "Key decryption failed",
            EncryptError::EncryptFailed => "Key encryption failed",
        };
        write!(f, "{}", msg)
    }
}

/// Loads and validates the 32-byte key from `CHAT_ENCRYPTION_KEY` (64-char hex).
///
/// Mirrors the main backend's `message_crypto::load_key` so both processes derive the
/// same key from the same env var.
pub fn load_key() -> Result<[u8; KEY_LEN], EncryptError> {
    let hex_key = std::env::var("CHAT_ENCRYPTION_KEY").map_err(|_| EncryptError::KeyMissing)?;
    let bytes = hex::decode(hex_key.trim()).map_err(|_| EncryptError::KeyInvalid)?;
    bytes
        .as_slice()
        .try_into()
        .map_err(|_| EncryptError::KeyInvalid)
}

/// Decrypts a `nonce(12) || ciphertext` blob (written by the main backend or by
/// [`encrypt_api_key`]), returning the plaintext secret. Never logs key or ciphertext material.
pub fn decrypt_api_key(key: &[u8; KEY_LEN], blob: &[u8]) -> Result<String, EncryptError> {
    if blob.len() <= NONCE_LEN {
        return Err(EncryptError::DecryptFailed);
    }
    let (nonce_bytes, ciphertext) = blob.split_at(NONCE_LEN);

    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let nonce = Nonce::from_slice(nonce_bytes);
    let plaintext = cipher
        .decrypt(nonce, ciphertext)
        .map_err(|_| EncryptError::DecryptFailed)?;

    String::from_utf8(plaintext).map_err(|_| EncryptError::DecryptFailed)
}

/// Encrypts a secret into the `nonce(12) || ciphertext` layout the main backend writes,
/// with a fresh random nonce each call. Never logs key or plaintext material.
pub fn encrypt_api_key(key: &[u8; KEY_LEN], plaintext: &str) -> Result<Vec<u8>, EncryptError> {
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(&nonce, plaintext.as_bytes())
        .map_err(|_| EncryptError::EncryptFailed)?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&ciphertext);
    Ok(blob)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::{AeadCore, OsRng};

    // Reproduce the main backend's encrypt (ciphertext, nonce) + `nonce || ciphertext`
    // packing, then confirm the paywall reverses it.
    fn encrypt_like_backend(key: &[u8; KEY_LEN], plaintext: &str) -> Vec<u8> {
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key));
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ciphertext = cipher.encrypt(&nonce, plaintext.as_bytes()).unwrap();
        let mut blob = nonce.to_vec();
        blob.extend_from_slice(&ciphertext);
        blob
    }

    #[test]
    fn roundtrip_succeeds() {
        let key = [9u8; 32];
        let blob = encrypt_like_backend(&key, "greenfield-api-key-abc123");
        assert_eq!(
            decrypt_api_key(&key, &blob).unwrap(),
            "greenfield-api-key-abc123"
        );
    }

    #[test]
    fn wrong_key_fails() {
        let blob = encrypt_like_backend(&[1u8; 32], "secret");
        assert!(decrypt_api_key(&[2u8; 32], &blob).is_err());
    }

    #[test]
    fn short_blob_fails() {
        assert!(decrypt_api_key(&[3u8; 32], &[0u8; 8]).is_err());
    }

    #[test]
    fn encrypt_round_trips_and_uses_fresh_nonces() {
        let key = [7u8; 32];
        let a = encrypt_api_key(&key, "secret").unwrap();
        let b = encrypt_api_key(&key, "secret").unwrap();
        assert_ne!(a, b); // new nonce each time
        assert_eq!(decrypt_api_key(&key, &a).unwrap(), "secret");
    }
}
