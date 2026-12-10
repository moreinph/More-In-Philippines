//! One-time claim codes a Host hands to lawyers they created in bulk; the lawyer types one at
//! /claim to take the account. A code that is mistyped, expired, used or revoked is refused.
//! This runs when the user opens a claim link or types a code; they would report "the code
//! doesn't work" or "invalid code". Only an HMAC of each code is stored, under
//! `CLAIM_CODE_HMAC_KEY`; unset turns bulk creation and claiming off.

use hmac::{Hmac, Mac};
use rand::Rng;
use sha2::Sha256;
use std::sync::OnceLock;

/// No 0/O, 1/I/L: codes are read off paper and typed by hand.
pub const ALPHABET: &[u8] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";
pub const CODE_LEN: usize = 12;
const KEY_LEN: usize = 32;

static KEY: OnceLock<Option<[u8; KEY_LEN]>> = OnceLock::new();

fn parse_key(hex_key: &str) -> Option<[u8; KEY_LEN]> {
    hex::decode(hex_key.trim()).ok()?.try_into().ok()
}

/// Unset/empty disables the feature; set but malformed is a startup error. Rotating the key
/// kills every unclaimed code, so it is set once.
pub fn init() -> Result<(), String> {
    let key = match std::env::var("CLAIM_CODE_HMAC_KEY")
        .ok()
        .filter(|v| !v.trim().is_empty())
    {
        None => {
            tracing::warn!(
                "[claim_code] CLAIM_CODE_HMAC_KEY not set; bulk lawyer accounts are disabled"
            );
            None
        }
        Some(v) => Some(parse_key(&v).ok_or("CLAIM_CODE_HMAC_KEY must be 64-char hex (32 bytes)")?),
    };
    let _ = KEY.set(key);
    Ok(())
}

pub fn enabled() -> bool {
    matches!(KEY.get(), Some(Some(_)))
}

/// `K7QM-4X2P-9RTD`.
pub fn generate() -> String {
    let mut rng = rand::thread_rng();
    let raw: String = (0..CODE_LEN)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect();
    format!("{}-{}-{}", &raw[0..4], &raw[4..8], &raw[8..12])
}

/// Uppercase, dashes and spaces dropped; `None` unless exactly 12 alphabet characters remain.
pub fn normalize(code: &str) -> Option<String> {
    let s: String = code
        .chars()
        .filter(|c| *c != '-' && !c.is_whitespace())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    (s.len() == CODE_LEN && s.bytes().all(|b| ALPHABET.contains(&b))).then_some(s)
}

fn hmac_with(key: &[u8; KEY_LEN], code: &str) -> Option<String> {
    let norm = normalize(code)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(key).ok()?;
    mac.update(norm.as_bytes());
    Some(hex::encode(mac.finalize().into_bytes()))
}

/// `None` when the feature is off or the code is malformed.
pub fn hmac_hex(code: &str) -> Option<String> {
    hmac_with(KEY.get()?.as_ref()?, code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_alphabet_and_length() {
        for _ in 0..200 {
            let c = generate();
            assert_eq!(c.len(), 14);
            let parts: Vec<&str> = c.split('-').collect();
            assert_eq!(parts.iter().map(|p| p.len()).collect::<Vec<_>>(), [4, 4, 4]);
            assert!(parts.concat().bytes().all(|b| ALPHABET.contains(&b)));
            assert!(normalize(&c).is_some());
        }
        assert_eq!(ALPHABET.len(), 31);
    }

    #[test]
    fn code_normalize_accepts_dashes_and_lowercase() {
        assert_eq!(normalize("k7qm-4x2p-9rtd").as_deref(), Some("K7QM4X2P9RTD"));
        assert_eq!(
            normalize(" K7QM 4X2P 9RTD ").as_deref(),
            Some("K7QM4X2P9RTD")
        );
    }

    #[test]
    fn code_normalize_rejects_lookalikes_and_wrong_length() {
        assert!(normalize("K7QM-4X2P-9RT0").is_none());
        assert!(normalize("K7QM-4X2P-9RTO").is_none());
        assert!(normalize("K7QM-4X2P-9RT1").is_none());
        assert!(normalize("K7QM-4X2P-9RTI").is_none());
        assert!(normalize("K7QM-4X2P-9RTL").is_none());
        assert!(normalize("K7QM-4X2P-9RT").is_none());
        assert!(normalize("K7QM-4X2P-9RTDD").is_none());
        assert!(normalize("").is_none());
    }

    #[test]
    fn hmac_differs_per_key() {
        let k1 = [1u8; KEY_LEN];
        let k2 = [2u8; KEY_LEN];
        let a = hmac_with(&k1, "K7QM-4X2P-9RTD").unwrap();
        assert_eq!(a.len(), 64);
        assert_eq!(a, hmac_with(&k1, "k7qm4x2p9rtd").unwrap());
        assert_ne!(a, hmac_with(&k2, "K7QM-4X2P-9RTD").unwrap());
        assert!(hmac_with(&k1, "bad").is_none());
    }

    #[test]
    fn key_parsing() {
        assert!(parse_key(&"ab".repeat(32)).is_some());
        assert!(parse_key("abcd").is_none());
    }
}
