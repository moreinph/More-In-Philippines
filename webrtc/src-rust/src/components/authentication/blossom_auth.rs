//! BUD-01/02/06/11 authorization for the Blossom endpoints (AD-101 M5).
//!
//! Distinct from `global_auth`'s JWT bearer scheme: Blossom clients authenticate per-request
//! with a signed kind-24242 Nostr event carried in the `Authorization` header, not a JWT. There
//! is no `bearer_auth_middleware` wrapping these routes -- each handler calls
//! [`authorize_blossom_request`] directly, since upload/preflight/mirror only need "is this a
//! known user", while `GET` additionally needs the conversation-scoped check (`api/blossom.rs`).

use actix_web::HttpRequest;
use base64::Engine;
use std::str::FromStr;

use crate::components::authentication::chat_auth::chat_party_of;
use crate::components::authentication::global_auth::verify_signature;
use crate::components::errors::ApiError;
use crate::components::structs::auth::NostrEventPayload;

/// A verified Blossom auth event, resolved to one of our own users.
pub struct BlossomAuth {
    pub user_id: i32,
    /// The signed event's tags, so callers can pull out request-specific ones (e.g. the `p`
    /// tag on upload, carrying the conversation peer) without re-parsing the header.
    pub tags: Vec<Vec<String>>,
}

#[derive(serde::Deserialize)]
struct SignedNostrAuthEvent {
    kind: u32,
    created_at: u64,
    tags: Vec<Vec<String>>,
    content: String,
    pubkey: String,
    sig: String,
}

/// Reads the first value of the first tag named `name`, e.g. `tag_value(tags, "x")` for an
/// `["x", "<sha256>"]` tag. Public so `api/blossom.rs` can pull request-specific tags (the `p`
/// tag on upload, the `x` tag on a mirror where auth didn't check it) without re-parsing.
pub fn tag_value<'a>(tags: &'a [Vec<String>], name: &str) -> Option<&'a str> {
    tags.iter()
        .find(|t| t.first().map(String::as_str) == Some(name))
        .and_then(|t| t.get(1))
        .map(String::as_str)
}

/// Converts a hex Nostr pubkey (as carried in an event's `pubkey` field, or a `p` tag) to its
/// bech32 `npub1...` form, matching what's stored in `users.npub`.
pub fn hex_pubkey_to_npub(hex: &str) -> Result<String, ApiError> {
    use nostr::nips::nip19::ToBech32;
    nostr::PublicKey::from_str(hex)
        .map_err(|_| ApiError::BadRequest("Invalid Nostr pubkey".into()))?
        .to_bech32()
        .map_err(|_| ApiError::Internal("Failed to encode pubkey as npub".into()))
}

/// The longest a Blossom auth token may stay valid, from now. The frontend signs every token for
/// exactly one hour (`AUTH_TTL_SECONDS` in `Utils/blossomAuth.ts`); without a cap, a token signed
/// to expire decades out could be replayed indefinitely.
const DEFAULT_MAX_AUTH_TTL_SECS: u64 = 3600;

/// `BLOSSOM_MAX_AUTH_TTL_SECS`, or the 1-hour default when unset, empty or unparsable (empty
/// matters: compose's `${VAR:-}` passes an empty string, not an unset one). Raised only by the
/// CI/test compose, because `postman/collections/blossom.json` carries tokens pre-signed to
/// expire in 2100 -- Postman can't Schnorr-sign fresh ones. Never set it in a deployed
/// environment.
fn max_auth_ttl_secs() -> u64 {
    parse_max_auth_ttl(std::env::var("BLOSSOM_MAX_AUTH_TTL_SECS").ok().as_deref())
}

fn parse_max_auth_ttl(raw: Option<&str>) -> u64 {
    raw.and_then(|v| v.trim().parse().ok())
        .unwrap_or(DEFAULT_MAX_AUTH_TTL_SECS)
}

/// Requires the token's `x` tag to name `sha_hex`. For upload, which authorizes BEFORE reading
/// the body (so an unauthenticated request never costs us the memory) and so can only check
/// the hash once the bytes have been read and hashed.
pub fn require_x_tag(tags: &[Vec<String>], sha_hex: &str) -> Result<(), ApiError> {
    let x = tag_value(tags, "x")
        .ok_or_else(|| ApiError::Unauthorized("Blossom auth event missing x tag".into()))?;
    if !x.eq_ignore_ascii_case(sha_hex) {
        return Err(ApiError::Unauthorized(
            "Blossom auth event x tag does not match the request".into(),
        ));
    }
    Ok(())
}

/// A structurally and cryptographically valid Blossom auth event, not yet resolved to a user.
#[derive(Debug)]
struct VerifiedBlossomEvent {
    pubkey: String,
    tags: Vec<Vec<String>>,
}

/// Everything about `authorize_blossom_request` that doesn't touch the database: header parsing,
/// BUD-11 tag validation, and signature verification. Split out purely so it's unit-testable
/// without a live `PgPool` or an `HttpRequest` -- this repo has no `sqlx::test`/`TestRequest`
/// harness yet, and every one of these checks is pure/sync.
fn validate_blossom_token(
    auth_header: Option<&str>,
    expected_verb: &str,
    expected_hash: Option<&str>,
    our_host: &str,
) -> Result<VerifiedBlossomEvent, ApiError> {
    validate_blossom_token_with_ttl(
        auth_header,
        expected_verb,
        expected_hash,
        our_host,
        max_auth_ttl_secs(),
    )
}

/// [`validate_blossom_token`] with the lifetime cap passed in, so tests don't depend on the env.
fn validate_blossom_token_with_ttl(
    auth_header: Option<&str>,
    expected_verb: &str,
    expected_hash: Option<&str>,
    our_host: &str,
    max_ttl_secs: u64,
) -> Result<VerifiedBlossomEvent, ApiError> {
    let header =
        auth_header.ok_or_else(|| ApiError::Unauthorized("Missing Authorization header".into()))?;

    let token = header.strip_prefix("Nostr ").ok_or_else(|| {
        ApiError::Unauthorized("Authorization header must be 'Nostr <token>'".into())
    })?;

    // Accept both plain and URL-safe base64 -- clients may emit either.
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(token)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(token))
        .map_err(|_| ApiError::Unauthorized("Malformed Blossom authorization token".into()))?;

    let event: SignedNostrAuthEvent = serde_json::from_slice(&decoded)
        .map_err(|_| ApiError::Unauthorized("Malformed Blossom authorization event".into()))?;

    if event.kind != 24242 {
        return Err(ApiError::Unauthorized(
            "Blossom auth event must be kind 24242".into(),
        ));
    }

    let now = chrono::Utc::now().timestamp() as u64;
    // Small clock-skew allowance rather than a strict `created_at <= now`.
    if event.created_at > now + 60 {
        return Err(ApiError::Unauthorized(
            "Blossom auth event created_at is in the future".into(),
        ));
    }

    let expiration: u64 = tag_value(&event.tags, "expiration")
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| {
            ApiError::Unauthorized("Blossom auth event missing expiration tag".into())
        })?;
    if expiration <= now {
        return Err(ApiError::Unauthorized(
            "Blossom auth event has expired".into(),
        ));
    }
    // Same 60s skew allowance as `created_at` above.
    if expiration > now.saturating_add(max_ttl_secs).saturating_add(60) {
        return Err(ApiError::Unauthorized(
            "Blossom auth event expires too far in the future".into(),
        ));
    }

    let t = tag_value(&event.tags, "t")
        .ok_or_else(|| ApiError::Unauthorized("Blossom auth event missing t tag".into()))?;
    if t != expected_verb {
        return Err(ApiError::Unauthorized(format!(
            "Blossom auth event t tag ({t}) does not match this endpoint ({expected_verb})"
        )));
    }

    if let Some(expected_hash) = expected_hash {
        require_x_tag(&event.tags, expected_hash)?;
    }

    // Per-blob grant only -- deliberately not accepting BUD-11's server-wide grant, which would
    // hand out a token good for every blob on this host until it expires.
    let server = tag_value(&event.tags, "server")
        .ok_or_else(|| ApiError::Unauthorized("Blossom auth event missing server tag".into()))?;
    if !server.eq_ignore_ascii_case(our_host) {
        return Err(ApiError::Unauthorized(
            "Blossom auth event server tag does not match this host".into(),
        ));
    }

    let payload = NostrEventPayload {
        kind: event.kind,
        created_at: event.created_at,
        tags: event.tags.clone(),
        content: event.content.clone(),
        pubkey: event.pubkey.clone(),
    };

    if !verify_signature(&payload, &event.sig) {
        return Err(ApiError::Unauthorized(
            "Blossom auth event signature is invalid".into(),
        ));
    }

    Ok(VerifiedBlossomEvent {
        pubkey: event.pubkey,
        tags: event.tags,
    })
}

/// Parses, verifies, and BUD-11-validates the `Authorization` header, then resolves the signing
/// pubkey to a known MoreInLaw user who is allowed to chat -- the same rule as the 1:1 chat
/// itself (`chat_auth::chat_party_of`: an active client or approved lawyer). Unknown key: 401.
/// Known but not allowed (staff, a pending/rejected lawyer, a deactivated account): 403.
///
/// - `expected_verb` is the value the event's `t` tag must carry (`"upload"`, `"get"`, or the
///   `"upload"` verb again for a mirror -- BUD-04 mirror auth reuses the same upload-scoped
///   token per this plan's design, since the token was minted for the same underlying blob).
/// - `expected_hash`, if given, is the ciphertext sha256 the `x` tag must match. Required for
///   upload/get; the mirror handler also passes it once it knows the fetched bytes' hash.
/// - `our_host` is this server's own `host` (matching the client's `.host`-based `server` tag,
///   including a non-default dev port -- see `blossomAuth.ts` on the frontend).
pub async fn authorize_blossom_request(
    req: &HttpRequest,
    pool: &sqlx::PgPool,
    expected_verb: &str,
    expected_hash: Option<&str>,
    our_host: &str,
) -> Result<BlossomAuth, ApiError> {
    let auth_header = req
        .headers()
        .get("Authorization")
        .and_then(|v| v.to_str().ok());
    let verified = validate_blossom_token(auth_header, expected_verb, expected_hash, our_host)?;

    let npub = hex_pubkey_to_npub(&verified.pubkey)
        .map_err(|_| ApiError::Unauthorized("Blossom auth event has an invalid pubkey".into()))?;

    let user = sqlx::query!(
        r#"SELECT u.id, u.deactivated_at IS NULL AS "active!", u.role = 'lawyer' AS "is_lawyer!",
                  aa.approval_status AS "approval_status!",
                  u.role = 'host' AS "is_super_admin!",
                  u.role IN ('paralegal', 'tech') AS "is_paralegal!"
           FROM users u JOIN account_approval aa ON aa.user_id = u.id
           WHERE u.npub = $1"#,
        npub
    )
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::Unauthorized("Unknown MoreInLaw user".into()))?;

    if chat_party_of(
        user.active,
        user.is_lawyer,
        &user.approval_status,
        user.is_super_admin,
        user.is_paralegal,
    )
    .is_none()
    {
        tracing::warn!(user_id = user.id, verb = %expected_verb, "[blossom] denied: account is not eligible for chat");
        return Err(ApiError::Forbidden(
            "Your account can't use chat attachments".into(),
        ));
    }

    tracing::info!(user_id = user.id, npub = %npub, verb = %expected_verb, "[blossom] request authorized");

    Ok(BlossomAuth {
        user_id: user.id,
        tags: verified.tags,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::{EventBuilder, Keys, Kind, Tag, Timestamp};

    const HOST: &str = "backend:6969";
    const HASH: &str = "9f2c1e7b3d4a5f6e7c8b9a0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f";

    /// Builds a real, correctly-signed kind-24242 event and returns it as the `Nostr <base64>`
    /// header value `validate_blossom_token` expects. `mutate` runs on the tag list before
    /// signing, so callers can drop/replace a tag without hand-rolling event JSON -- the
    /// signature is always genuinely valid for whatever tags/timestamp end up on the wire,
    /// which is what actually exercises the tag-validation checks in isolation from signature
    /// verification.
    fn build_token(
        keys: &Keys,
        verb: &str,
        hash: Option<&str>,
        server: &str,
        expiration_secs_from_now: i64,
        created_at_offset_secs: i64,
        mutate: impl FnOnce(Vec<Tag>) -> Vec<Tag>,
    ) -> String {
        let now = chrono::Utc::now().timestamp();
        let expiration = (now + expiration_secs_from_now).to_string();
        let mut tags = vec![
            Tag::parse(["t", verb]).unwrap(),
            Tag::parse(["server", server]).unwrap(),
            Tag::parse(["expiration", expiration.as_str()]).unwrap(),
        ];
        if let Some(hash) = hash {
            tags.push(Tag::parse(["x", hash]).unwrap());
        }
        tags = mutate(tags);

        let event = EventBuilder::new(Kind::Custom(24242), "")
            .tags(tags)
            .custom_created_at(Timestamp::from((now + created_at_offset_secs) as u64))
            .sign_with_keys(keys)
            .expect("test event should sign successfully");

        let json = serde_json::to_string(&event).expect("event should serialize");
        format!(
            "Nostr {}",
            base64::engine::general_purpose::STANDARD.encode(json)
        )
    }

    #[test]
    fn accepts_a_correctly_signed_token() {
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), HOST, 60, 0, |t| t);
        let verified = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap();
        assert_eq!(verified.pubkey, keys.public_key().to_string());
    }

    #[test]
    fn rejects_missing_authorization_header() {
        let err = validate_blossom_token(None, "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_header_without_nostr_prefix() {
        let err =
            validate_blossom_token(Some("Bearer abc123"), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_malformed_base64() {
        let err =
            validate_blossom_token(Some("Nostr not-valid-base64!!!"), "get", Some(HASH), HOST)
                .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_missing_expiration_tag() {
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), HOST, 60, 0, |tags| {
            tags.into_iter()
                .filter(|t| t.as_slice().first().map(String::as_str) != Some("expiration"))
                .collect()
        });
        let err = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_an_already_expired_token() {
        let keys = Keys::generate();
        // expiration 60s in the *past*.
        let header = build_token(&keys, "get", Some(HASH), HOST, -60, 0, |t| t);
        let err = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_created_at_beyond_the_skew_allowance() {
        let keys = Keys::generate();
        // created_at 120s in the future -- past the 60s clock-skew allowance.
        let header = build_token(&keys, "get", Some(HASH), HOST, 60, 120, |t| t);
        let err = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn accepts_created_at_within_the_skew_allowance() {
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), HOST, 60, 30, |t| t);
        assert!(validate_blossom_token(Some(&header), "get", Some(HASH), HOST).is_ok());
    }

    #[test]
    fn rejects_a_get_token_replayed_against_restore() {
        // The dedicated `t=restore` verb exists specifically so a `get` token can't be replayed
        // at the restore endpoint -- see `restore_blob`'s doc comment.
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), HOST, 60, 0, |t| t);
        let err = validate_blossom_token(Some(&header), "restore", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_missing_x_tag_when_a_hash_is_expected() {
        let keys = Keys::generate();
        let header = build_token(&keys, "get", None, HOST, 60, 0, |t| t);
        let err = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_x_tag_mismatch() {
        let keys = Keys::generate();
        let other_hash = "0000000000000000000000000000000000000000000000000000000000000000";
        let header = build_token(&keys, "get", Some(other_hash), HOST, 60, 0, |t| t);
        let err = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_wrong_server_host() {
        let keys = Keys::generate();
        let header = build_token(
            &keys,
            "get",
            Some(HASH),
            "some-other-host:1234",
            60,
            0,
            |t| t,
        );
        let err = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_a_server_wide_grant_masquerading_as_a_correct_host() {
        // Anti-BUD-11: the server tag must match exactly, so a token minted for the right host
        // but missing/blank still fails rather than being treated as a wildcard grant.
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), "", 60, 0, |t| t);
        let err = validate_blossom_token(Some(&header), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn rejects_a_tampered_signature() {
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), HOST, 60, 0, |t| t);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(header.strip_prefix("Nostr ").unwrap())
            .unwrap();
        let mut json: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
        // Flip one hex character of the signature -- still well-formed hex, just wrong.
        let sig = json["sig"].as_str().unwrap().to_string();
        let mut chars: Vec<char> = sig.chars().collect();
        chars[0] = if chars[0] == 'a' { 'b' } else { 'a' };
        json["sig"] = serde_json::Value::String(chars.into_iter().collect());
        let tampered = format!(
            "Nostr {}",
            base64::engine::general_purpose::STANDARD.encode(json.to_string())
        );
        let err = validate_blossom_token(Some(&tampered), "get", Some(HASH), HOST).unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[test]
    fn accepts_both_standard_and_url_safe_base64() {
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), HOST, 60, 0, |t| t);
        let json_b64 = header.strip_prefix("Nostr ").unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(json_b64)
            .unwrap();
        let url_safe_header = format!(
            "Nostr {}",
            base64::engine::general_purpose::URL_SAFE.encode(&decoded)
        );
        assert!(validate_blossom_token(Some(&url_safe_header), "get", Some(HASH), HOST).is_ok());
        assert!(validate_blossom_token(Some(&header), "get", Some(HASH), HOST).is_ok());
    }

    // --- token lifetime cap ---------------------------------------------------------------
    // The frontend signs every token for one hour; a token signed to expire far out would
    // otherwise be replayable for as long as it says.

    #[test]
    fn accepts_a_token_at_the_frontends_one_hour_lifetime() {
        let keys = Keys::generate();
        let header = build_token(&keys, "get", Some(HASH), HOST, 3600, 0, |t| t);
        assert!(
            validate_blossom_token_with_ttl(Some(&header), "get", Some(HASH), HOST, 3600).is_ok()
        );
    }

    #[test]
    fn rejects_a_token_that_expires_too_far_in_the_future() {
        let keys = Keys::generate();
        let week = 7 * 24 * 3600;
        let header = build_token(&keys, "get", Some(HASH), HOST, week, 0, |t| t);
        let err = validate_blossom_token_with_ttl(Some(&header), "get", Some(HASH), HOST, 3600)
            .unwrap_err();
        assert!(
            matches!(err, ApiError::Unauthorized(ref m) if m.contains("too far in the future")),
            "{err:?}"
        );
    }

    #[test]
    fn a_raised_cap_accepts_the_committed_long_lived_postman_tokens() {
        // What the CI compose's BLOSSOM_MAX_AUTH_TTL_SECS exists for.
        let keys = Keys::generate();
        let header = build_token(
            &keys,
            "get",
            Some(HASH),
            HOST,
            75 * 365 * 24 * 3600,
            0,
            |t| t,
        );
        assert!(validate_blossom_token_with_ttl(
            Some(&header),
            "get",
            Some(HASH),
            HOST,
            3_000_000_000
        )
        .is_ok());
    }

    #[test]
    fn max_auth_ttl_defaults_to_one_hour_when_unset_empty_or_garbage() {
        assert_eq!(parse_max_auth_ttl(None), 3600);
        assert_eq!(parse_max_auth_ttl(Some("")), 3600); // compose's `${VAR:-}`
        assert_eq!(parse_max_auth_ttl(Some("soon")), 3600);
        assert_eq!(parse_max_auth_ttl(Some("-5")), 3600);
        assert_eq!(parse_max_auth_ttl(Some(" 7200 ")), 7200);
    }

    // --- x tag, checked after the body on upload ------------------------------------------

    #[test]
    fn require_x_tag_matches_case_insensitively_and_rejects_missing_or_wrong() {
        let tags = |x: Option<&str>| -> Vec<Vec<String>> {
            let mut t = vec![vec!["t".to_owned(), "upload".to_owned()]];
            if let Some(x) = x {
                t.push(vec!["x".to_owned(), x.to_owned()]);
            }
            t
        };
        assert!(require_x_tag(&tags(Some(HASH)), HASH).is_ok());
        assert!(require_x_tag(&tags(Some(&HASH.to_uppercase())), HASH).is_ok());
        assert!(matches!(
            require_x_tag(&tags(Some("deadbeef")), HASH),
            Err(ApiError::Unauthorized(_))
        ));
        assert!(matches!(
            require_x_tag(&tags(None), HASH),
            Err(ApiError::Unauthorized(_))
        ));
    }
}
