//! Shared accessor for the per-Host operator Nostr key (`HOST_OPERATOR_NSEC`), used to sign
//! every Host-authored event: the kind-30777 lawyer badge (`nostr_badge.rs`) and the kind-30000
//! host-group roster (`nostr_roster.rs`). Extracted once a second caller needed the same
//! read-env/parse/warn-on-failure logic `nostr_badge.rs` already had inline.
//!
//! Also the accessor for the maintainer key (`AUTODRAFTER_SECRET`), used only for the
//! kind-30778 org directory (`nostr_org_directory.rs`) — see the two-tier signing decision in
//! `webrtc/docs/badges/lawyer-badge-architecture.md`.

use std::str::FromStr;

use nostr_sdk::prelude::*;
use tracing::warn;

/// Parses `HOST_OPERATOR_NSEC` into a `Keys`. Returns `None` (warn-logged) if the env var is
/// unset, blank, or not a valid key -- callers should treat that as "skip this Nostr publish",
/// never as a hard error, since an unconfigured Host must still be able to run.
pub fn host_operator_keys() -> Option<Keys> {
    let operator_nsec = match std::env::var("HOST_OPERATOR_NSEC") {
        Ok(v) if !v.trim().is_empty() => v,
        _ => {
            warn!("HOST_OPERATOR_NSEC not set — skipping Host-signed Nostr publish");
            return None;
        }
    };

    match Keys::parse(&operator_nsec) {
        Ok(k) => Some(k),
        Err(e) => {
            warn!(error = %e, "HOST_OPERATOR_NSEC is not a valid key — skipping publish");
            None
        }
    }
}

/// Parses `AUTODRAFTER_SECRET` (the maintainer key) into a `Keys`. Startup already validates
/// this env var's format (`main.rs`), so this should never fail at runtime — but kept `None`-
/// on-failure, same as `host_operator_keys()`, rather than panicking, for consistency.
pub fn maintainer_keys() -> Option<Keys> {
    let maintainer_secret = match std::env::var("AUTODRAFTER_SECRET") {
        Ok(v) if !v.trim().is_empty() => v,
        _ => {
            warn!("AUTODRAFTER_SECRET not set — skipping maintainer-signed Nostr publish");
            return None;
        }
    };

    match Keys::parse(&maintainer_secret) {
        Ok(k) => Some(k),
        Err(e) => {
            warn!(error = %e, "AUTODRAFTER_SECRET is not a valid key — skipping publish");
            None
        }
    }
}

/// Pubkey readers trust for the kind-30778 organization directory: `MAINTAINER_NPUB` (public,
/// set on every instance), else the pubkey of `AUTODRAFTER_SECRET` on the maintainer instance.
/// An invalid `MAINTAINER_NPUB` is ignored with a single warning.
pub fn maintainer_pubkey() -> Option<PublicKey> {
    static WARNED: std::sync::Once = std::sync::Once::new();
    match std::env::var("MAINTAINER_NPUB") {
        Ok(v) if !v.trim().is_empty() => match PublicKey::parse(v.trim()) {
            Ok(pk) => return Some(pk),
            Err(e) => WARNED.call_once(|| {
                warn!(error = %e, "MAINTAINER_NPUB is not a valid npub; ignoring it");
            }),
        },
        _ => {}
    }
    let secret = std::env::var("AUTODRAFTER_SECRET").ok()?;
    if secret.trim().is_empty() {
        return None;
    }
    Keys::parse(secret.trim()).ok().map(|k| k.public_key())
}

/// Whether this instance is the maintainer instance, judged from `AUTODRAFTER_SECRET`. An
/// ordinary Host leaves it unset and boots normally; one that sets it to something that is not a
/// key is refused at startup rather than failing quietly on the first publish.
pub fn maintainer_secret_state(value: Option<&str>) -> Result<bool, String> {
    let Some(secret) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(false);
    };
    SecretKey::from_str(secret).map(|_| true).map_err(|_| {
        "AUTODRAFTER_SECRET is invalid. Expected a 32-byte secp256k1 private key in hex format."
            .to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boot_without_autodrafter_secret_is_allowed() {
        assert_eq!(maintainer_secret_state(None), Ok(false));
        assert_eq!(maintainer_secret_state(Some("   ")), Ok(false));
    }

    #[test]
    fn boot_with_invalid_autodrafter_secret_fails() {
        assert!(maintainer_secret_state(Some("not-a-key")).is_err());
    }

    #[test]
    fn a_valid_autodrafter_secret_marks_the_maintainer_instance() {
        let hex = Keys::generate().secret_key().to_secret_hex();
        assert_eq!(maintainer_secret_state(Some(&hex)), Ok(true));
    }
}
