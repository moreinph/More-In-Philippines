//! Answers who this server is, so other organizations' servers can prove the address it signed
//! into its registration. Until the operator key and short name are set it answers "This
//! instance's Host identity is not configured.", and the organization stays unproved elsewhere.
//!
//! This runs when another server checks this organization, after the user applies to the
//! directory. Users would report their organization never showing as verified.

use actix_web::HttpResponse;
use nostr_sdk::prelude::*;

use crate::components::errors::ApiError;
use crate::components::services::nostr_keys::host_operator_keys;
use crate::components::structs::host_identity::HostIdentityResponse;

/// Builds the identity answer from the Host's configured slug, directory name and operator key.
pub fn identity_from(
    slug: Option<String>,
    name: Option<String>,
    keys: Option<&Keys>,
) -> Result<HostIdentityResponse, ApiError> {
    let not_ready =
        || ApiError::ServiceUnavailable("This instance's Host identity is not configured.".into());
    let slug = slug
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(not_ready)?;
    let keys = keys.ok_or_else(not_ready)?;
    let operator_npub = keys
        .public_key()
        .to_bech32()
        .map_err(|e| ApiError::Internal(format!("Could not encode the operator key: {e}")))?;
    Ok(HostIdentityResponse {
        slug,
        operator_npub,
        name: name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()),
        kernel_version: Some(moreinlaw_kernel::KERNEL_VERSION.to_string()),
    })
}

/// GET /api/host_identity — public. Who this instance says it is.
pub async fn get_host_identity() -> Result<HttpResponse, ApiError> {
    let identity = identity_from(
        std::env::var("HOST_ORG_SLUG").ok(),
        std::env::var("HOST_ORG_NAME").ok(),
        host_operator_keys().as_ref(),
    )?;
    Ok(HttpResponse::Ok().json(identity))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_identity_returns_slug_and_operator_key() {
        let keys = Keys::generate();
        let got = identity_from(Some(" main-org ".into()), None, Some(&keys)).unwrap();
        assert_eq!(got.slug, "main-org");
        assert_eq!(got.operator_npub, keys.public_key().to_bech32().unwrap());
    }

    #[test]
    fn host_identity_carries_the_directory_name_when_set() {
        let keys = Keys::generate();
        let named = identity_from(
            Some("main-org".into()),
            Some(" main-org ".into()),
            Some(&keys),
        )
        .unwrap();
        assert_eq!(named.name.as_deref(), Some("main-org"));
        let blank = identity_from(Some("main-org".into()), Some("  ".into()), Some(&keys)).unwrap();
        assert_eq!(blank.name, None);
    }

    #[test]
    fn host_identity_is_unavailable_until_the_host_is_configured() {
        let keys = Keys::generate();
        for (slug, keys) in [
            (None, Some(&keys)),
            (Some("   ".to_string()), Some(&keys)),
            (Some("main-org".to_string()), None),
        ] {
            assert!(matches!(
                identity_from(slug, None, keys),
                Err(ApiError::ServiceUnavailable(_))
            ));
        }
    }
}
