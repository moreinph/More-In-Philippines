//! Per-submission keys for lawyer verification evidence.
//!
//! VD encrypts each file under a random 256-bit file key and wraps that key with NIP-44 to
//! AD's service key (`EVIDENCE_SERVICE_NSEC`). AD re-wraps it under `EVIDENCE_MASTER_KEY` and
//! stores only that. The identity bucket's retention is locked, so destroying the wrapped key is
//! what makes a decided submission unreadable before its bytes can be deleted.
//!
//! Wrapped keys and evidence objects share one layout: 12-byte nonce, then AES-256-GCM
//! ciphertext and tag. A wrapped key is bound (as AAD) to its submission's manifest event id, so a
//! key moved to another row won't open. The binding carries the key version of the row.
//!
//! Rotation (no re-wrap; wrapped keys live at most a week past a decision):
//! - Master: `EVIDENCE_MASTER_KEY` is current at `EVIDENCE_MASTER_KEY_VERSION` (default 1) and
//!   is what new rows are wrapped under and stamped with. Each older version stays readable as
//!   `EVIDENCE_MASTER_KEY_V<n>`. An old version may be dropped once this returns no rows:
//!   `SELECT 1 FROM affidavit_screening_submissions
//!    WHERE (key_version = <old> AND wrapped_file_key IS NOT NULL)
//!       OR (watermark_key_version = <old> AND watermark_file_key IS NOT NULL)`.
//! - Service: `EVIDENCE_SERVICE_NSEC` is current at `EVIDENCE_SERVICE_KEY_VERSION` (default 1).
//!   `EVIDENCE_SERVICE_NSEC_PREV` (version current-1) is kept for one manifest window plus
//!   upload time so in-flight uploads finish; remove it afterwards. Anything older is stale.

use std::collections::HashMap;
use std::sync::OnceLock;

use aes_gcm::{
    aead::{Aead, AeadCore, KeyInit, OsRng, Payload},
    Aes256Gcm, Key, Nonce,
};
use nostr::nips::nip19::ToBech32;
use nostr::{Keys, PublicKey};
use tracing::warn;
use zeroize::Zeroizing;

pub const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

#[derive(Debug, thiserror::Error)]
pub enum EvidenceKeyError {
    #[error("evidence keys are not configured")]
    Unconfigured,
    #[error("unsupported key version {0}")]
    UnsupportedVersion(i16),
    /// Malformed input or failed authentication; deliberately says nothing more.
    #[error("evidence could not be decrypted")]
    Invalid,
}

struct Config {
    /// Master keys by version; contains `master_version` when the current key is set.
    masters: HashMap<i16, [u8; KEY_LEN]>,
    master_version: i16,
    service: Option<Keys>,
    service_version: i64,
    service_prev: Option<Keys>,
}

static CONFIG: OnceLock<Config> = OnceLock::new();

fn parse_key(hex_key: &str) -> Option<[u8; KEY_LEN]> {
    let bytes = Zeroizing::new(hex::decode(hex_key.trim()).ok()?);
    bytes.as_slice().try_into().ok()
}

fn key_binding(version: i16, manifest_event_id: &str) -> Vec<u8> {
    format!("moreinlaw/evidence-key/v{version}/{manifest_event_id}").into_bytes()
}

/// Builds the key set from environment-style pairs. Empty counts as unset: docker-compose.deploy.yaml
/// passes `${VAR:-}`, which sets it to "". Set but malformed is an error, so a typo can't
/// silently disable verification or drop an old key.
fn parse_config(vars: &[(String, String)]) -> Result<Config, String> {
    let read = |name: &str| {
        vars.iter()
            .find(|(k, v)| k == name && !v.trim().is_empty())
            .map(|(_, v)| v.trim().to_string())
    };
    let version = |name: &str| -> Result<Option<i64>, String> {
        match read(name) {
            None => Ok(None),
            Some(v) => v
                .parse::<i64>()
                .ok()
                .filter(|n| *n >= 1)
                .map(Some)
                .ok_or(format!("{name} must be a positive integer")),
        }
    };

    let master_version = match version("EVIDENCE_MASTER_KEY_VERSION")? {
        None => 1,
        Some(n) => i16::try_from(n).map_err(|_| "EVIDENCE_MASTER_KEY_VERSION is too large")?,
    };
    let mut masters = HashMap::new();
    if let Some(v) = read("EVIDENCE_MASTER_KEY") {
        let key = parse_key(&v).ok_or("EVIDENCE_MASTER_KEY must be 64-char hex (32 bytes)")?;
        masters.insert(master_version, key);
    }
    for (name, value) in vars {
        let Some(n) = name.strip_prefix("EVIDENCE_MASTER_KEY_V") else {
            continue;
        };
        if n == "ERSION" || value.trim().is_empty() {
            continue;
        }
        let old: i16 = n
            .parse()
            .ok()
            .filter(|n| *n >= 1)
            .ok_or(format!("{name}: version suffix must be a positive integer"))?;
        if old >= master_version {
            return Err(format!(
                "{name} must be older than EVIDENCE_MASTER_KEY_VERSION ({master_version})"
            ));
        }
        let key = parse_key(value).ok_or(format!("{name} must be 64-char hex (32 bytes)"))?;
        masters.insert(old, key);
    }

    let parse_nsec = |name: &str| -> Result<Option<Keys>, String> {
        match read(name) {
            None => Ok(None),
            Some(v) => Keys::parse(&v)
                .map(Some)
                .map_err(|_| format!("{name} is not a valid secret key")),
        }
    };
    let service = parse_nsec("EVIDENCE_SERVICE_NSEC")?;
    let service_prev = parse_nsec("EVIDENCE_SERVICE_NSEC_PREV")?;
    let service_version = version("EVIDENCE_SERVICE_KEY_VERSION")?.unwrap_or(1);
    if service_prev.is_some() && service_version < 2 {
        return Err("EVIDENCE_SERVICE_NSEC_PREV needs EVIDENCE_SERVICE_KEY_VERSION >= 2".into());
    }
    Ok(Config {
        masters,
        master_version,
        service,
        service_version,
        service_prev,
    })
}

/// Loads the keys once. Unset is allowed (nothing encrypted can exist without them).
pub fn init() -> Result<(), String> {
    let vars: Vec<(String, String)> = std::env::vars().collect();
    let cfg = parse_config(&vars)?;
    if !cfg.masters.contains_key(&cfg.master_version) || cfg.service.is_none() {
        warn!("[evidence_keys] EVIDENCE_MASTER_KEY or EVIDENCE_SERVICE_NSEC not set; lawyer verification submissions are disabled");
    }
    CONFIG.get_or_init(|| cfg);
    Ok(())
}

fn config() -> Option<&'static Config> {
    CONFIG.get()
}

fn master_key_in(cfg: &Config, version: i16) -> Result<&[u8; KEY_LEN], EvidenceKeyError> {
    if let Some(k) = cfg.masters.get(&version) {
        return Ok(k);
    }
    // Unconfigured only when no key is set at all; a missing key for a row's version is a version error.
    if cfg.masters.is_empty() {
        Err(EvidenceKeyError::Unconfigured)
    } else {
        Err(EvidenceKeyError::UnsupportedVersion(version))
    }
}

fn master_key(version: i16) -> Result<&'static [u8; KEY_LEN], EvidenceKeyError> {
    master_key_in(config().ok_or(EvidenceKeyError::Unconfigured)?, version)
}

fn current_master_version() -> Result<i16, EvidenceKeyError> {
    let cfg = config().ok_or(EvidenceKeyError::Unconfigured)?;
    if cfg.masters.contains_key(&cfg.master_version) {
        Ok(cfg.master_version)
    } else {
        Err(EvidenceKeyError::Unconfigured)
    }
}

pub fn service_keys() -> Result<&'static Keys, EvidenceKeyError> {
    config()
        .and_then(|c| c.service.as_ref())
        .ok_or(EvidenceKeyError::Unconfigured)
}

/// Version of the current service key; manifests name the version they wrapped to.
pub fn service_key_version() -> i64 {
    config().map_or(1, |c| c.service_version)
}

/// Whether a manifest's `service_key_version` is still accepted: the current one, or the one
/// before it while `EVIDENCE_SERVICE_NSEC_PREV` is set.
fn service_version_accepted(cfg: &Config, version: i64) -> bool {
    version == cfg.service_version
        || (cfg.service_prev.is_some() && version == cfg.service_version - 1)
}

pub fn is_service_key_version_accepted(version: i64) -> bool {
    config().is_some_and(|c| service_version_accepted(c, version))
}

/// The service key VD wraps to, as an npub. `None` when submissions are disabled.
pub fn service_npub() -> Option<String> {
    current_master_version().ok()?;
    service_keys().ok()?.public_key().to_bech32().ok()
}

fn seal(key: &[u8; KEY_LEN], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, EvidenceKeyError> {
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key))
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| EvidenceKeyError::Invalid)?;
    Ok([nonce.as_slice(), &ciphertext].concat())
}

fn open(key: &[u8; KEY_LEN], blob: &[u8], aad: &[u8]) -> Result<Vec<u8>, EvidenceKeyError> {
    if blob.len() < NONCE_LEN + TAG_LEN {
        return Err(EvidenceKeyError::Invalid);
    }
    let (nonce, ciphertext) = blob.split_at(NONCE_LEN);
    Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key))
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad,
            },
        )
        .map_err(|_| EvidenceKeyError::Invalid)
}

/// Recovers the file key VD wrapped with NIP-44 v2 from its one-time `wrap_pubkey`. The
/// NIP-44 plaintext is the key as 64-char hex.
pub fn unwrap_from_vd(
    wrap_pubkey_hex: &str,
    payload: &str,
    service_key_version: i64,
) -> Result<Zeroizing<[u8; KEY_LEN]>, EvidenceKeyError> {
    let sender = PublicKey::from_hex(wrap_pubkey_hex).map_err(|_| EvidenceKeyError::Invalid)?;
    let cfg = config().ok_or(EvidenceKeyError::Unconfigured)?;
    let keys = if service_key_version == cfg.service_version {
        cfg.service.as_ref()
    } else if service_version_accepted(cfg, service_key_version) {
        cfg.service_prev.as_ref()
    } else {
        return Err(EvidenceKeyError::Invalid);
    }
    .ok_or(EvidenceKeyError::Unconfigured)?;
    let secret = keys
        .secret_key();
    let hex_key = Zeroizing::new(
        nostr::nips::nip44::decrypt(secret, &sender, payload)
            .map_err(|_| EvidenceKeyError::Invalid)?,
    );
    parse_key(&hex_key)
        .map(Zeroizing::new)
        .ok_or(EvidenceKeyError::Invalid)
}

/// Wraps a file key under the current master key (stamping its version), bound to the submission's manifest event id.
pub fn wrap_for_storage(
    file_key: &[u8; KEY_LEN],
    manifest_event_id: &str,
) -> Result<(Vec<u8>, i16), EvidenceKeyError> {
    let version = current_master_version()?;
    let wrapped = seal(
        master_key(version)?,
        file_key,
        &key_binding(version, manifest_event_id),
    )?;
    Ok((wrapped, version))
}

/// A fresh random file key for an object AD itself encrypts.
pub fn generate_file_key() -> Zeroizing<[u8; KEY_LEN]> {
    let key = Aes256Gcm::generate_key(&mut OsRng);
    Zeroizing::new(key.into())
}

/// Encrypts one object under a file key: 12-byte nonce, then ciphertext and tag (empty AAD),
/// the layout VD uses for what it sends us.
pub fn encrypt_object(
    file_key: &[u8; KEY_LEN],
    plaintext: &[u8],
) -> Result<Vec<u8>, EvidenceKeyError> {
    seal(file_key, plaintext, b"")
}

/// Wraps a file key with NIP-44 v2 from the service key to `recipient` (VD's wrapping in
/// reverse); the NIP-44 plaintext is the key as 64-char hex.
pub fn wrap_to_recipient(
    file_key: &[u8; KEY_LEN],
    recipient: &PublicKey,
) -> Result<String, EvidenceKeyError> {
    let secret = service_keys()?
        .secret_key();
    let hex_key = Zeroizing::new(hex::encode(file_key));
    nostr::nips::nip44::encrypt(
        secret,
        recipient,
        hex_key.as_str(),
        nostr::nips::nip44::Version::V2,
    )
    .map_err(|_| EvidenceKeyError::Invalid)
}

/// Unwraps a file key stored by `wrap_for_storage`.
pub fn unwrap_from_storage(
    wrapped_key: &[u8],
    key_version: i16,
    manifest_event_id: &str,
) -> Result<Zeroizing<[u8; KEY_LEN]>, EvidenceKeyError> {
    let raw = Zeroizing::new(open(
        master_key(key_version)?,
        wrapped_key,
        &key_binding(key_version, manifest_event_id),
    )?);
    raw.as_slice()
        .try_into()
        .map(Zeroizing::new)
        .map_err(|_| EvidenceKeyError::Invalid)
}

/// Decrypts one evidence object with its (unwrapped) file key.
pub fn decrypt_object(
    file_key: &[u8; KEY_LEN],
    object: &[u8],
) -> Result<Vec<u8>, EvidenceKeyError> {
    open(file_key, object, b"")
}

/// Unwraps a stored file key and decrypts one of its evidence objects.
pub fn decrypt_evidence(
    wrapped_key: &[u8],
    key_version: i16,
    manifest_event_id: &str,
    object: &[u8],
) -> Result<Vec<u8>, EvidenceKeyError> {
    let file_key = unwrap_from_storage(wrapped_key, key_version, manifest_event_id)?;
    open(&file_key, object, b"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_tamper_detection() {
        let master = [7u8; KEY_LEN];
        let file_key = [9u8; KEY_LEN];
        let binding = key_binding(1, "event-a");
        let wrapped = seal(&master, &file_key, &binding).unwrap();
        let object = seal(&file_key, b"%PDF-1.7 affidavit", b"").unwrap();

        let unwrapped: [u8; KEY_LEN] = open(&master, &wrapped, &binding)
            .unwrap()
            .try_into()
            .unwrap();
        assert_eq!(
            open(&unwrapped, &object, b"").unwrap(),
            b"%PDF-1.7 affidavit"
        );

        // A wrapped key copied onto another submission's row doesn't open there.
        assert!(matches!(
            open(&master, &wrapped, &key_binding(1, "event-b")),
            Err(EvidenceKeyError::Invalid)
        ));

        let mut tampered = object.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(matches!(
            open(&file_key, &tampered, b""),
            Err(EvidenceKeyError::Invalid)
        ));
        assert!(matches!(
            open(&[8u8; KEY_LEN], &object, b""),
            Err(EvidenceKeyError::Invalid)
        ));
        assert!(matches!(
            open(&file_key, &[0u8; 10], b""),
            Err(EvidenceKeyError::Invalid)
        ));
    }

    #[test]
    fn wrap_to_recipient_round_trips_to_the_lawyer() {
        // `wrap_to_recipient` reads the configured service key, so this exercises the same
        // primitive directly: service -> lawyer wrap, lawyer unwraps with the service pubkey.
        let service = Keys::generate();
        let lawyer = Keys::generate();
        let file_key = [3u8; KEY_LEN];
        let payload = nostr::nips::nip44::encrypt(
            service.secret_key(),
            &lawyer.public_key(),
            hex::encode(file_key),
            nostr::nips::nip44::Version::V2,
        )
        .unwrap();
        let hex_key = nostr::nips::nip44::decrypt(
            lawyer.secret_key(),
            &service.public_key(),
            &payload,
        )
        .unwrap();
        assert_eq!(parse_key(&hex_key), Some(file_key));
    }

    #[test]
    fn generated_keys_are_fresh_and_objects_round_trip() {
        let (a, b) = (generate_file_key(), generate_file_key());
        assert_ne!(*a, *b);
        let object = encrypt_object(&a, b"stamped").unwrap();
        assert_eq!(decrypt_object(&a, &object).unwrap(), b"stamped");
        assert!(decrypt_object(&b, &object).is_err());
    }

    #[test]
    fn rejects_malformed_keys() {
        assert!(parse_key("abcd").is_none());
        assert!(parse_key(&"zz".repeat(32)).is_none());
        assert!(parse_key(&"ab".repeat(32)).is_some());
    }

    fn vars(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn hexkey(b: u8) -> String {
        hex::encode([b; KEY_LEN])
    }

    #[test]
    fn rotated_master_wraps_under_new_version_and_old_rows_still_open() {
        let (k1, k2) = (hexkey(1), hexkey(2));
        let file_key = [4u8; KEY_LEN];

        // A v1 row written before rotation.
        let before = parse_config(&vars(&[("EVIDENCE_MASTER_KEY", &k1)])).unwrap();
        let old_row = seal(
            master_key_in(&before, 1).unwrap(),
            &file_key,
            &key_binding(1, "ev"),
        )
        .unwrap();

        // After rotation: v2 current, v1 kept as _V1.
        let after = parse_config(&vars(&[
            ("EVIDENCE_MASTER_KEY", &k2),
            ("EVIDENCE_MASTER_KEY_VERSION", "2"),
            ("EVIDENCE_MASTER_KEY_V1", &k1),
        ]))
        .unwrap();
        assert_eq!(after.master_version, 2);
        let new_row = seal(
            master_key_in(&after, 2).unwrap(),
            &file_key,
            &key_binding(2, "ev"),
        )
        .unwrap();
        let open_row = |version: i16, blob: &[u8]| {
            open(
                master_key_in(&after, version).unwrap(),
                blob,
                &key_binding(version, "ev"),
            )
            .unwrap()
        };
        assert_eq!(open_row(2, &new_row), file_key);
        assert_eq!(open_row(1, &old_row), file_key);
        // The version is part of the binding: a v1 row doesn't open as v2.
        assert!(open(
            master_key_in(&after, 2).unwrap(),
            &old_row,
            &key_binding(2, "ev")
        )
        .is_err());
    }

    #[test]
    fn missing_old_key_and_bad_config_are_errors() {
        let k2 = hexkey(2);
        let cfg = parse_config(&vars(&[
            ("EVIDENCE_MASTER_KEY", &k2),
            ("EVIDENCE_MASTER_KEY_VERSION", "2"),
        ]))
        .unwrap();
        assert!(matches!(
            master_key_in(&cfg, 1),
            Err(EvidenceKeyError::UnsupportedVersion(1))
        ));
        assert!(matches!(
            master_key_in(&cfg, 3),
            Err(EvidenceKeyError::UnsupportedVersion(3))
        ));
        let empty = parse_config(&vars(&[])).unwrap();
        assert!(matches!(
            master_key_in(&empty, 1),
            Err(EvidenceKeyError::Unconfigured)
        ));
        // Malformed old key, old key not older than current, bad version.
        assert!(parse_config(&vars(&[
            ("EVIDENCE_MASTER_KEY", &k2),
            ("EVIDENCE_MASTER_KEY_VERSION", "2"),
            ("EVIDENCE_MASTER_KEY_V1", "nothex"),
        ]))
        .is_err());
        assert!(parse_config(&vars(&[
            ("EVIDENCE_MASTER_KEY", &k2),
            ("EVIDENCE_MASTER_KEY_V1", &k2),
        ]))
        .is_err());
        assert!(parse_config(&vars(&[("EVIDENCE_MASTER_KEY_VERSION", "0")])).is_err());
        // Empty values (compose `${VAR:-}`) count as unset.
        assert!(parse_config(&vars(&[("EVIDENCE_MASTER_KEY", "")])).is_ok());
    }

    #[test]
    fn service_version_selection() {
        let nsec = Keys::generate().secret_key().to_secret_hex();
        let prev = Keys::generate().secret_key().to_secret_hex();
        let with_prev = parse_config(&vars(&[
            ("EVIDENCE_SERVICE_NSEC", &nsec),
            ("EVIDENCE_SERVICE_KEY_VERSION", "3"),
            ("EVIDENCE_SERVICE_NSEC_PREV", &prev),
        ]))
        .unwrap();
        assert!(service_version_accepted(&with_prev, 3));
        assert!(service_version_accepted(&with_prev, 2));
        assert!(!service_version_accepted(&with_prev, 1));
        assert!(!service_version_accepted(&with_prev, 4));

        let no_prev = parse_config(&vars(&[
            ("EVIDENCE_SERVICE_NSEC", &nsec),
            ("EVIDENCE_SERVICE_KEY_VERSION", "3"),
        ]))
        .unwrap();
        assert!(service_version_accepted(&no_prev, 3));
        assert!(!service_version_accepted(&no_prev, 2));

        // PREV without a version above 1 is a misconfiguration.
        assert!(parse_config(&vars(&[
            ("EVIDENCE_SERVICE_NSEC", &nsec),
            ("EVIDENCE_SERVICE_NSEC_PREV", &prev),
        ]))
        .is_err());
    }

    #[test]
    fn nip44_wrap_from_a_one_time_key_round_trips() {
        // What VD does: wrap the hex file key from a throwaway key to the service pubkey.
        let service = Keys::generate();
        let one_time = Keys::generate();
        let file_key = [5u8; KEY_LEN];
        let payload = nostr::nips::nip44::encrypt(
            one_time.secret_key(),
            &service.public_key(),
            hex::encode(file_key),
            nostr::nips::nip44::Version::V2,
        )
        .unwrap();

        let hex_key = nostr::nips::nip44::decrypt(
            service.secret_key(),
            &one_time.public_key(),
            &payload,
        )
        .unwrap();
        assert_eq!(parse_key(&hex_key), Some(file_key));

        // The wrong service key can't unwrap it.
        let other = Keys::generate();
        assert!(nostr::nips::nip44::decrypt(
            other.secret_key(),
            &one_time.public_key(),
            &payload
        )
        .is_err());
    }
}
