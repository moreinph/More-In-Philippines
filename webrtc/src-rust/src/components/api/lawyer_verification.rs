//! Signed-manifest ingest for lawyer verification (the verification app's side of the contract).
//!
//! VD encrypts three files under one random key, uploads the ciphertext via presigned URLs,
//! wraps the key to the service key, and has the lawyer sign a manifest (kind 4777, never put on
//! a relay) naming the objects, their hashes and the wrapped key's hash. The signature ties the
//! evidence to the lawyer's Nostr identity; this module checks it and every object. The
//! manifest may also carry the phone's own screening result, which the Host list shows; only
//! its shape is checked here, not whether it is true.

use std::sync::OnceLock;

use actix_web::{web, HttpResponse};
use aws_sdk_s3::presigning::PresigningConfig;
use nostr::PublicKey;
use sqlx::PgPool;
use tracing::error;
use zeroize::Zeroizing;

use crate::components::api::lawyer_onboarding::sniff_evidence_type;
use crate::components::authentication::global_auth::bearer_auth_middleware;
use crate::components::errors::ApiError;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::evidence_keys::{
    decrypt_object, is_service_key_version_accepted, service_key_version, service_npub,
    unwrap_from_storage, unwrap_from_vd, wrap_for_storage, wrap_to_recipient, KEY_LEN,
};
use crate::components::services::identity_store::{self, IdentityStoreError};
use crate::components::services::lawyer_renewal::{inactivity_revoke_days, renewal_window_secs};
use crate::components::services::lawyer_scraper::is_covered_by_dedicated_integration;
use crate::components::services::storage;
use crate::components::services::watermark;
use crate::components::structs::auth::Claims;
use moreinlaw_kernel::api::lawyer_verification::{
    revocation, verification_state, watermarked_copy_state, SubmissionBody,
};
use moreinlaw_kernel::manifest::{
    reviewed_hash, sha256_hex, verify_manifest, ManifestObject, ManifestRejection, KINDS,
};

use actix_web::middleware::from_fn;

const DEFAULT_MANIFEST_MAX_AGE_SECS: i64 = 900;
const UPLOAD_TTL_SECS: i64 = 15 * 60;

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(
        web::scope("/lawyer_verification")
            .wrap(from_fn(bearer_auth_middleware))
            .route("/status", web::get().to(get_status))
            .route("/service_key", web::get().to(get_service_key))
            .route("/upload_urls", web::post().to(post_upload_urls))
            .route("/submissions", web::post().to(post_submission))
            .route("/watermarked_copy", web::get().to(get_watermarked_copy))
            .route("/withdraw", web::post().to(post_withdraw)),
    );
}

/// `MANIFEST_MAX_AGE_SECS`, or 15 minutes when unset, empty, unparsable or not positive.
fn manifest_max_age_secs() -> i64 {
    static V: OnceLock<i64> = OnceLock::new();
    *V.get_or_init(|| parse_max_age(std::env::var("MANIFEST_MAX_AGE_SECS").ok().as_deref()))
}

fn parse_max_age(raw: Option<&str>) -> i64 {
    raw.and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(DEFAULT_MANIFEST_MAX_AGE_SECS)
}

// ---------- manifest verification (pure) ----------

// The manifest's format and every check that needs no storage are the kernel's, since every Host
// takes submissions from the same phone app.
impl From<ManifestRejection> for ApiError {
    fn from(r: ManifestRejection) -> Self {
        ApiError::manifest_invalid(r.0)
    }
}

fn key_prefix(user_id: i32) -> String {
    format!("identity-uploads/{user_id}/verification/")
}

/// Checks one downloaded ciphertext against its manifest entry, decrypting under the file key.
/// The plaintext is dropped (zeroized) here; only its hash and sniffed type are compared.
#[cfg(test)]
pub fn verify_object(
    file_key: &[u8; KEY_LEN],
    ciphertext: &[u8],
    obj: &ManifestObject,
) -> Result<(), ManifestRejection> {
    verify_object_plain(file_key, ciphertext, obj).map(|_| ())
}

/// `verify_object`, handing back the verified plaintext for the caller to inspect.
fn verify_object_plain(
    file_key: &[u8; KEY_LEN],
    ciphertext: &[u8],
    obj: &ManifestObject,
) -> Result<Zeroizing<Vec<u8>>, ManifestRejection> {
    if sha256_hex(ciphertext) != obj.sha256_ciphertext {
        return Err(ManifestRejection("ciphertext_hash_mismatch"));
    }
    let plaintext = Zeroizing::new(
        decrypt_object(file_key, ciphertext).map_err(|_| ManifestRejection("decrypt_failed"))?,
    );
    if sha256_hex(&plaintext) != obj.sha256_plaintext {
        return Err(ManifestRejection("plaintext_hash_mismatch"));
    }
    match sniff_evidence_type(&plaintext) {
        Some(t) if t == obj.mime => Ok(plaintext),
        _ => Err(ManifestRejection("type_mismatch")),
    }
}

// ---------- handlers ----------

struct Caller {
    user_id: i32,
    pubkey: PublicKey,
}

/// Reads eligibility from the DB, not the token: a lawyer account that is active and not yet
/// approved.
async fn load_caller(pool: &PgPool, claims: &Claims) -> Result<Caller, ApiError> {
    let row: Option<(String, String, bool, Option<String>, bool)> = sqlx::query_as(
        "SELECT u.npub, u.role, (u.deactivated_at IS NOT NULL), a.approval_status::text,
                EXISTS (SELECT 1 FROM lawyer_approval_requests l
                         WHERE l.user_id = u.id AND l.verification_status = 'compromised')
           FROM users u
           LEFT JOIN account_approval a ON a.user_id = u.id
          WHERE u.id = $1",
    )
    .bind(claims.user_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error loading verification caller");
        ApiError::Db(e)
    })?;
    let Some((npub, role, deactivated, approval, compromised)) = row else {
        return Err(ApiError::Forbidden("Not allowed".into()));
    };
    if role != "lawyer" || deactivated {
        return Err(ApiError::Forbidden("Not allowed".into()));
    }
    if compromised {
        return Err(
            crate::components::services::lost_key::compromised_error(pool, claims.user_id).await,
        );
    }
    if approval.as_deref() == Some("approved") {
        return Err(ApiError::already_verified());
    }
    let pubkey = PublicKey::parse(&npub).map_err(|_| {
        error!(user_id = claims.user_id, "stored npub is not a valid key");
        ApiError::Internal("Invalid stored key".into())
    })?;
    Ok(Caller {
        user_id: claims.user_id,
        pubkey,
    })
}

/// Whether an application may be withdrawn. Pending is left to the reviewer, and a key that was
/// ever approved goes through revocation instead, so withdrawing cannot shed a revocation.
fn may_withdraw(approval: &str, previously_approved: bool, pending_submission: bool) -> bool {
    approval == "rejected" && !previously_approved && !pending_submission
}

/// Why a revoked verification ended, for the lawyer's own status; empty for any other status, so a
/// lawyer back in review or approved again is never shown an old reason. The phone app shows these
/// in a "Why" card. A revoke from before reasons were kept reads as null, which the app treats as
/// unknown.
fn revocation_fields(
    status: &str,
    reason: Option<&str>,
    note: Option<&str>,
    at: Option<chrono::DateTime<chrono::Utc>>,
    inactive_days: i64,
) -> serde_json::Map<String, serde_json::Value> {
    let at = at.map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    match revocation(status, reason, note, at.as_deref(), inactive_days).map(serde_json::to_value) {
        Some(Ok(serde_json::Value::Object(fields))) => fields,
        _ => serde_json::Map::new(),
    }
}

/// GET /api/lawyer_verification/status
/// Unlike the submission endpoints, this also answers for an approved lawyer.
pub async fn get_status(claims: Claims, pool: web::Data<PgPool>) -> Result<HttpResponse, ApiError> {
    #[allow(clippy::type_complexity)]
    let row: Option<(
        String,
        bool,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<chrono::DateTime<chrono::Utc>>,
        bool,
        i64,
        Option<String>,
        Option<String>,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<Vec<String>>,
    )> = sqlx::query_as(
        "SELECT u.role, (u.deactivated_at IS NOT NULL), lar.approval_status::text,
                lar.verification_status::text, lar.rejection_feedback, lar.last_renewed_at,
                EXISTS (SELECT 1 FROM affidavit_screening_submissions s
                         WHERE s.lawyer_id = u.id AND s.status = 'pending'),
                (SELECT COUNT(*) FROM affidavit_screening_submissions s WHERE s.lawyer_id = u.id),
                lar.revoked_reason, lar.revoked_note, lar.revoked_at, lar.rejection_parts
           FROM users u
           LEFT JOIN lawyer_approval_requests lar ON lar.user_id = u.id
          WHERE u.id = $1",
    )
    .bind(claims.user_id)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error loading verification status");
        ApiError::Db(e)
    })?;
    let Some((
        role,
        deactivated,
        approval,
        verification,
        feedback,
        renewed,
        pending,
        count,
        revoked_reason,
        revoked_note,
        revoked_at,
        parts,
    )) = row
    else {
        return Err(ApiError::Forbidden("Not allowed".into()));
    };
    if role != "lawyer" || deactivated {
        return Err(ApiError::Forbidden("Not allowed".into()));
    }

    let window = renewal_window_secs();
    let expires = renewed.map(|t| t + chrono::Duration::seconds(window));
    // No renewal stamp yet counts as current; there is nothing to expire from.
    let within_window = expires.is_none_or(|e| e > chrono::Utc::now());
    let approval = approval.as_deref().unwrap_or("pending");
    let verification = verification.as_deref().unwrap_or("active");
    let status = verification_state(approval, verification, pending, count, within_window);
    let expires_at = matches!(status, "active" | "expired")
        .then_some(expires)
        .flatten()
        .map(|e| e.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    let rejection_feedback = (status == "rejected").then_some(feedback).flatten();
    let resubmit_parts = (status == "rejected").then(|| parts.unwrap_or_default());
    let attempts_left = if status == "rejected" {
        let attempts =
            super::affidavit_screening::attempts_since_approval(pool.get_ref(), claims.user_id)
                .await?;
        Some(super::affidavit_screening::attempts_left(attempts))
    } else {
        None
    };

    let mut watermarked_copy: Option<&'static str> = None;
    let mut fetched_at: Option<String> = None;
    if matches!(status, "active" | "expired") {
        let sub: Option<(bool, bool, Option<chrono::DateTime<chrono::Utc>>)> = sqlx::query_as(
            "SELECT watermark_hash IS NOT NULL,
                    (watermark_file_key IS NOT NULL AND watermark_affidavit_key IS NOT NULL
                     AND watermark_id_card_key IS NOT NULL),
                    watermark_fetched_at
               FROM affidavit_screening_submissions
              WHERE lawyer_id = $1 AND status = 'approved'
              ORDER BY updated_at DESC LIMIT 1",
        )
        .bind(claims.user_id)
        .fetch_optional(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, "DB error loading watermarked copy state");
            ApiError::Db(e)
        })?;
        if let Some((has_hash, keys, fetched)) = sub {
            watermarked_copy = Some(watermarked_copy_state(has_hash, keys));
            fetched_at = fetched.map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
        }
    }
    let mut body = serde_json::json!({
        "status": status,
        "expires_at": expires_at,
        "rejection_feedback": rejection_feedback,
        "resubmit_parts": resubmit_parts,
        "attempts_left": attempts_left,
        "watermarked_copy": watermarked_copy,
        "watermarked_copy_fetched_at": fetched_at,
    });
    if let Some(obj) = body.as_object_mut() {
        obj.extend(revocation_fields(
            status,
            revoked_reason.as_deref(),
            revoked_note.as_deref(),
            revoked_at,
            inactivity_revoke_days(),
        ));
    }
    Ok(HttpResponse::Ok().json(body))
}

/// POST /api/lawyer_verification/withdraw
/// Turns a rejected applicant back into a client. Applying moved the role from client to lawyer
/// and nothing moved it back, so a rejected applicant was locked out of messages and calls until
/// they resubmitted. Removing the request row is what makes `account_approval` read 'approved'
/// again; the decided submission rows stay as the review record, and their evidence is destroyed
/// by `affidavit_evidence_retention` as for any decision.
pub async fn post_withdraw(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    let mut tx = pool.begin().await.map_err(ApiError::Db)?;
    let row: Option<(String, bool, Option<String>, Option<bool>, bool)> = sqlx::query_as(
        "SELECT u.role, (u.deactivated_at IS NOT NULL), lar.approval_status::text,
                lar.previously_approved,
                EXISTS (SELECT 1 FROM affidavit_screening_submissions s
                         WHERE s.lawyer_id = u.id AND s.status = 'pending')
           FROM users u
           LEFT JOIN lawyer_approval_requests lar ON lar.user_id = u.id
          WHERE u.id = $1
          FOR UPDATE OF u",
    )
    .bind(claims.user_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error loading application to withdraw");
        ApiError::Db(e)
    })?;
    let Some((role, deactivated, approval, previously_approved, pending)) = row else {
        return Err(ApiError::Forbidden("Not allowed".into()));
    };
    if role != "lawyer" || deactivated {
        return Err(ApiError::Forbidden("Not allowed".into()));
    }
    if !may_withdraw(
        approval.as_deref().unwrap_or("pending"),
        previously_approved.unwrap_or(false),
        pending,
    ) {
        return Err(ApiError::ConflictWithCode(
            "Only a rejected application can be withdrawn".into(),
            "NOT_WITHDRAWABLE",
        ));
    }

    sqlx::query("UPDATE users SET role = 'client' WHERE id = $1")
        .bind(claims.user_id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Db)?;
    sqlx::query("DELETE FROM lawyer_approval_requests WHERE user_id = $1")
        .bind(claims.user_id)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::Db)?;
    tx.commit().await.map_err(ApiError::Db)?;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "other",
            event_type: "verification.withdrawn",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: "Rejected lawyer application withdrawn; account is a client again",
            details: None,
        },
    )
    .await;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "role": "client" })))
}

/// GET /api/lawyer_verification/service_key
pub async fn get_service_key(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    load_caller(pool.get_ref(), &claims).await?;
    let npub = service_npub().ok_or_else(ApiError::verification_disabled)?;
    Ok(HttpResponse::Ok().json(serde_json::json!({
        "npub": npub,
        "key_version": service_key_version(),
    })))
}

const COPY_URL_TTL_SECS: u64 = 600;

/// GET /api/lawyer_verification/watermarked_copy
///
/// The approved lawyer's stamped affidavit and ID card: ciphertext under a fresh file key, the
/// key NIP-44 wrapped from the service key to the lawyer's own key, and 10-minute download
/// links. Available until the evidence shred destroys the key.
pub async fn get_watermarked_copy(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    let pool = pool.get_ref();
    let who: Option<(String, String, bool, Option<String>)> = sqlx::query_as(
        "SELECT u.npub, u.role, (u.deactivated_at IS NOT NULL), a.approval_status::text
           FROM users u LEFT JOIN account_approval a ON a.user_id = u.id
          WHERE u.id = $1",
    )
    .bind(claims.user_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error loading watermarked copy caller");
        ApiError::Db(e)
    })?;
    let Some((npub, role, deactivated, approval)) = who else {
        return Err(ApiError::Forbidden("Not allowed".into()));
    };
    if role != "lawyer" || deactivated || approval.as_deref() != Some("approved") {
        return Err(ApiError::Forbidden("Not allowed".into()));
    }

    #[allow(clippy::type_complexity)]
    let row: Option<(
        i64,
        Option<Vec<u8>>,
        Option<i16>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<serde_json::Value>,
    )> = sqlx::query_as(
        "SELECT id, watermark_file_key, watermark_key_version, manifest_event_id,
                watermark_affidavit_key, watermark_id_card_key, watermark_files
           FROM affidavit_screening_submissions
          WHERE lawyer_id = $1 AND status = 'approved' AND watermark_hash IS NOT NULL
          ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(claims.user_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error loading watermarked copy");
        ApiError::Db(e)
    })?;
    let Some((submission_id, wrapped, version, binding, affidavit_key, id_card_key, files)) = row
    else {
        return Err(ApiError::watermark_not_ready());
    };
    let (Some(wrapped), Some(version), Some(binding)) = (wrapped, version, binding) else {
        return Err(ApiError::evidence_destroyed());
    };
    let service = service_npub().ok_or_else(ApiError::verification_disabled)?;

    let internal = |what: &'static str| {
        move |e: &dyn std::fmt::Debug| {
            error!(error = ?e, submission_id, "watermarked copy: {what}");
            ApiError::Internal("Failed to prepare the watermarked copy".into())
        }
    };
    let file_key = unwrap_from_storage(&wrapped, version, &binding)
        .map_err(|e| internal("unwrapping stored key")(&e))?;
    let lawyer = PublicKey::parse(&npub).map_err(|e| internal("stored npub")(&e))?;
    let wrapped_file_key =
        wrap_to_recipient(&file_key, &lawyer).map_err(|e| internal("wrapping to lawyer")(&e))?;

    let meta = files
        .as_ref()
        .and_then(|f| f.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::with_capacity(2);
    for (kind, key) in [("affidavit", affidavit_key), ("id_card", id_card_key)] {
        let (Some(key), Some(m)) = (key, meta.iter().find(|m| m["kind"].as_str() == Some(kind)))
        else {
            return Err(ApiError::evidence_destroyed());
        };
        let url = presign_get(&key)
            .await
            .map_err(|e| internal("presigning")(&e))?;
        out.push(serde_json::json!({
            "kind": kind,
            "mime": m["mime"],
            "url": url,
            "sha256": m["sha256"],
        }));
    }

    log_event(
        pool,
        LogEventParams {
            category: "other",
            event_type: "lawyer.watermark_fetched",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: "Lawyer fetched the watermarked copy",
            details: Some(serde_json::json!({ "submission_id": submission_id })),
        },
    )
    .await;

    // The receipt is bookkeeping: a failed write must not cost the lawyer their download.
    if let Err(e) = sqlx::query(
        "UPDATE affidavit_screening_submissions
            SET watermark_fetched_at = COALESCE(watermark_fetched_at, NOW()),
                watermark_last_fetched_at = NOW(),
                watermark_fetch_count = watermark_fetch_count + 1
          WHERE id = $1",
    )
    .bind(submission_id)
    .execute(pool)
    .await
    {
        error!(error = ?e, submission_id, "failed to record watermarked copy receipt");
    }

    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(serde_json::json!({
            "wrapped_file_key": wrapped_file_key,
            "service_npub": service,
            "files": out,
        })))
}

async fn presign_get(key: &str) -> Result<String, String> {
    let cfg = PresigningConfig::expires_in(std::time::Duration::from_secs(COPY_URL_TTL_SECS))
        .map_err(|e| e.to_string())?;
    storage::build_client()
        .await
        .get_object()
        .bucket(storage::identity_bucket())
        .key(key)
        .presigned(cfg)
        .await
        .map(|p| p.uri().to_string())
        .map_err(|e| e.to_string())
}

/// POST /api/lawyer_verification/upload_urls
pub async fn post_upload_urls(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    let caller = load_caller(pool.get_ref(), &claims).await?;
    if service_npub().is_none() {
        return Err(ApiError::verification_disabled());
    }
    let client = storage::build_client().await;
    let expires_at = chrono::Utc::now() + chrono::Duration::seconds(UPLOAD_TTL_SECS);
    let mut uploads = Vec::with_capacity(KINDS.len());
    for kind in KINDS {
        let key = format!("{}{}.bin", key_prefix(caller.user_id), uuid::Uuid::new_v4());
        let cfg =
            PresigningConfig::expires_in(std::time::Duration::from_secs(UPLOAD_TTL_SECS as u64))
                .map_err(|e| {
                    error!(error = ?e, "failed to build presign config for verification upload");
                    ApiError::Internal("Failed to generate upload URL".into())
                })?;
        let presigned = client
            .put_object()
            .bucket(storage::identity_bucket())
            .key(&key)
            .content_type("application/octet-stream")
            .presigned(cfg)
            .await
            .map_err(|e| {
                error!(error = ?e, "failed to presign verification upload");
                ApiError::Internal("Failed to generate upload URL".into())
            })?;
        uploads.push(serde_json::json!({
            "kind": kind,
            "key": key,
            "url": presigned.uri().to_string(),
            "expires_at": expires_at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
        }));
    }
    Ok(HttpResponse::Ok().json(serde_json::json!({ "uploads": uploads })))
}

/// POST /api/lawyer_verification/submissions
pub async fn post_submission(
    claims: Claims,
    pool: web::Data<PgPool>,
    body: web::Json<SubmissionBody>,
) -> Result<HttpResponse, ApiError> {
    let pool = pool.get_ref();
    let caller = load_caller(pool, &claims).await?;
    let now = chrono::Utc::now().timestamp();
    let manifest = verify_manifest(
        &body.event,
        &body.wrapped_file_key,
        &caller.pubkey,
        &key_prefix(caller.user_id),
        now,
        manifest_max_age_secs(),
    )?;
    if service_npub().is_none() {
        return Err(ApiError::verification_disabled());
    }
    if !is_service_key_version_accepted(manifest.service_key_version) {
        return Err(ApiError::service_key_stale());
    }
    let event_id = manifest.event.id.to_hex();

    let replayed: Option<(i64,)> = sqlx::query_as(
        "SELECT id FROM affidavit_screening_submissions WHERE manifest_event_id = $1",
    )
    .bind(&event_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error checking manifest replay");
        ApiError::Db(e)
    })?;
    if replayed.is_some() {
        return Err(ApiError::manifest_replayed());
    }

    let file_key = unwrap_from_vd(
        &manifest.wrap_pubkey,
        &body.wrapped_file_key,
        manifest.service_key_version,
    )
    .map_err(|_| ManifestRejection("unwrap_failed"))?;

    // All storage I/O and decryption happens before the transaction, so no lock is held on it.
    let mut stamped_candidates: Vec<Zeroizing<Vec<u8>>> = Vec::with_capacity(2);
    for (i, obj) in manifest.objects.iter().enumerate() {
        let ciphertext = identity_store::get(&obj.key).await.map_err(|e| match e {
            IdentityStoreError::NotFound => ApiError::manifest_invalid("object_missing"),
            IdentityStoreError::TooLarge(_) => ApiError::manifest_invalid("too_large"),
            other => {
                error!(error = ?other, "identity store read failed during verification ingest");
                ApiError::Upstream("Evidence storage is unavailable".into())
            }
        })?;
        let plain = verify_object_plain(&file_key, &ciphertext, obj)?;
        // Affidavit and ID card only: the selfie is never stamped.
        if i < 2 {
            stamped_candidates.push(plain);
        }
    }

    let reviewed = reviewed_hash(&manifest.objects);
    // Resubmitting a stamped copy this instance handed out: remember which approval it is. An
    // exact copy matches by hash; a re-photographed or re-encoded one by its signed QR. A QR that
    // does not verify counts as no watermark.
    let [affidavit, id_card, _] = &manifest.objects;
    let stamped_hash =
        watermark::combined_hash(&affidavit.sha256_plaintext, &id_card.sha256_plaintext);
    let mut matched_watermark: Option<i64> = sqlx::query_scalar(
        "SELECT id FROM affidavit_screening_submissions
          WHERE watermark_hash = $1 ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(&stamped_hash)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error matching watermark hash");
        ApiError::Db(e)
    })?;
    let qr = web::block(move || {
        stamped_candidates
            .iter()
            .find_map(|p| watermark::recognise(p))
    })
    .await
    .map_err(|e| {
        error!(error = ?e, "stamp QR scan failed to run");
        ApiError::Internal("Failed to inspect evidence".into())
    })?;
    let watermark_issuer = qr.as_ref().map(|q| q.k.clone());
    if let Some(q) = qr.filter(|q| watermark::is_this_instance(&q.k)) {
        if matched_watermark.is_none() {
            matched_watermark = sqlx::query_scalar(
                "SELECT s.id FROM affidavit_screening_submissions s
                   JOIN users u ON u.id = s.lawyer_id
                  WHERE s.id = $1 AND s.watermark_hash IS NOT NULL AND u.npub = $2",
            )
            .bind(q.s)
            .bind(watermark::npub_of(&q.l).unwrap_or_default())
            .fetch_optional(pool)
            .await
            .map_err(|e| {
                error!(error = ?e, "DB error matching stamp QR");
                ApiError::Db(e)
            })?;
        }
    }
    let (wrapped, key_version) = wrap_for_storage(&file_key, &event_id).map_err(|e| {
        error!(error = ?e, "failed to wrap evidence key for storage");
        ApiError::Internal("Failed to store evidence key".into())
    })?;
    let generic_state = if is_covered_by_dedicated_integration(&manifest.country) {
        "not_applicable"
    } else {
        "queued"
    };
    let manifest_json = serde_json::to_value(&manifest.event).map_err(|e| {
        error!(error = ?e, "failed to serialize manifest event");
        ApiError::Internal("Failed to store manifest".into())
    })?;

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "DB error starting verification transaction");
        ApiError::Db(e)
    })?;
    super::affidavit_screening::begin_linked_attempt(&mut tx, caller.user_id).await?;
    let pending: (bool,) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM affidavit_screening_submissions
                         WHERE lawyer_id = $1 AND status = 'pending')",
    )
    .bind(caller.user_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error checking pending submissions");
        ApiError::Db(e)
    })?;
    if pending.0 {
        return Err(ApiError::submission_pending());
    }
    let [affidavit, id_card, selfie] = &manifest.objects;
    let inserted: Result<(i64,), sqlx::Error> = sqlx::query_as(
        "INSERT INTO affidavit_screening_submissions (
            lawyer_id, affidavit_key, id_card_key, selfie_key, full_name, country, address,
            status, generic_verification_state, wrapped_file_key, key_version, reviewed_hash,
            manifest, manifest_event_id, matched_watermark_submission_id, watermark_issuer)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11, $12, $13, $14, $15)
         RETURNING id",
    )
    .bind(caller.user_id)
    .bind(&affidavit.key)
    .bind(&id_card.key)
    .bind(&selfie.key)
    .bind(&manifest.full_name)
    .bind(&manifest.country)
    .bind(&manifest.address)
    .bind(generic_state)
    .bind(&wrapped)
    .bind(key_version)
    .bind(&reviewed)
    .bind(&manifest_json)
    .bind(&event_id)
    .bind(matched_watermark)
    .bind(&watermark_issuer)
    .fetch_one(&mut *tx)
    .await;
    let (submission_id,) = inserted.map_err(|e| {
        let replay = e
            .as_database_error()
            .and_then(|d| d.constraint())
            .is_some_and(|c| c == "idx_affidavit_submission_manifest_event");
        if replay {
            return ApiError::manifest_replayed();
        }
        error!(error = ?e, "DB error inserting verification submission");
        ApiError::Db(e)
    })?;
    tx.commit().await.map_err(|e| {
        error!(error = ?e, "DB error committing verification submission");
        ApiError::Db(e)
    })?;

    log_event(
        pool,
        LogEventParams {
            category: "other",
            event_type: "verification.submitted",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: "Lawyer verification submitted",
            details: Some(serde_json::json!({ "submission_id": submission_id })),
        },
    )
    .await;

    Ok(HttpResponse::Created().json(serde_json::json!({
        "id": submission_id,
        "status": "pending",
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
    use aes_gcm::{Aes256Gcm, Key};
    use nostr::Keys;
    use serde_json::{json, Value};

    #[test]
    fn watermarked_copy_states() {
        assert_eq!(watermarked_copy_state(true, true), "ready");
        assert_eq!(watermarked_copy_state(true, false), "destroyed");
        assert_eq!(watermarked_copy_state(false, false), "preparing");
        assert_eq!(watermarked_copy_state(false, true), "preparing");
    }

    const UID: i32 = 42;

    fn obj(kind: &str, uid: i32, n: u8) -> Value {
        json!({
            "kind": kind,
            "key": format!("identity-uploads/{uid}/verification/obj{n}.bin"),
            "sha256_ciphertext": "a".repeat(64),
            "sha256_plaintext": "b".repeat(64),
            "mime": "application/pdf",
        })
    }

    #[test]
    fn max_age_parsing() {
        assert_eq!(parse_max_age(None), 900);
        assert_eq!(parse_max_age(Some("")), 900);
        assert_eq!(parse_max_age(Some("0")), 900);
        assert_eq!(parse_max_age(Some(" 60 ")), 60);
    }

    fn seal(key: &[u8; KEY_LEN], plaintext: &[u8]) -> Vec<u8> {
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let ct = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key))
            .encrypt(&nonce, plaintext)
            .unwrap();
        [nonce.as_slice(), &ct].concat()
    }

    #[test]
    fn end_to_end_crypto_accepts_good_objects_and_rejects_tampering() {
        let file_key = [11u8; KEY_LEN];
        let service = Keys::generate();
        let one_time = Keys::generate();

        // The wrapped key round-trips from a one-time key to the service key as VD does it.
        let wrapped = nostr::nips::nip44::encrypt(
            one_time.secret_key(),
            &service.public_key(),
            hex::encode(file_key),
            nostr::nips::nip44::Version::V2,
        )
        .unwrap();
        let hex_key = nostr::nips::nip44::decrypt(
            service.secret_key(),
            &one_time.public_key(),
            &wrapped,
        )
        .unwrap();
        let recovered: [u8; KEY_LEN] = hex::decode(hex_key).unwrap().try_into().unwrap();
        assert_eq!(recovered, file_key);

        let files: [(&[u8], &str); 3] = [
            (b"%PDF-1.7 affidavit", "application/pdf"),
            (&[0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3], "image/jpeg"),
            (&[0xFF, 0xD8, 0xFF, 0xE1, 4, 5, 6], "image/jpeg"),
        ];
        for (plain, mime) in files {
            let ct = seal(&recovered, plain);
            let mut o: ManifestObject = serde_json::from_value(obj("affidavit", UID, 1)).unwrap();
            o.sha256_ciphertext = sha256_hex(&ct);
            o.sha256_plaintext = sha256_hex(plain);
            o.mime = mime.into();
            assert_eq!(verify_object(&recovered, &ct, &o), Ok(()));

            let mut bad = ct.clone();
            *bad.last_mut().unwrap() ^= 1;
            assert_eq!(
                verify_object(&recovered, &bad, &o).unwrap_err().0,
                "ciphertext_hash_mismatch"
            );
            // Hash claim matches the tampered bytes, so decryption must catch it.
            o.sha256_ciphertext = sha256_hex(&bad);
            assert_eq!(
                verify_object(&recovered, &bad, &o).unwrap_err().0,
                "decrypt_failed"
            );
            o.sha256_ciphertext = sha256_hex(&ct);

            let mut wrong_plain = o.clone();
            wrong_plain.sha256_plaintext = "0".repeat(64);
            assert_eq!(
                verify_object(&recovered, &ct, &wrong_plain).unwrap_err().0,
                "plaintext_hash_mismatch"
            );
            let mut wrong_mime = o.clone();
            wrong_mime.mime = "image/png".into();
            assert_eq!(
                verify_object(&recovered, &ct, &wrong_mime).unwrap_err().0,
                "type_mismatch"
            );
        }

        // Plaintext that is not an accepted type is refused even when the hashes agree.
        let ct = seal(&recovered, b"<html>");
        let mut o: ManifestObject = serde_json::from_value(obj("selfie", UID, 3)).unwrap();
        o.sha256_ciphertext = sha256_hex(&ct);
        o.sha256_plaintext = sha256_hex(b"<html>");
        assert_eq!(
            verify_object(&recovered, &ct, &o).unwrap_err().0,
            "type_mismatch"
        );
    }

    #[test]
    fn compromised_key_reads_as_revoked() {
        assert_eq!(
            verification_state("pending", "compromised", true, 2, true),
            "revoked"
        );
    }

    #[test]
    fn verification_state_precedence() {
        assert_eq!(
            verification_state("pending", "revoked", true, 2, true),
            "pending"
        );
        assert_eq!(
            verification_state("pending", "revoked", false, 2, true),
            "revoked"
        );
        assert_eq!(
            verification_state("approved", "active", false, 1, true),
            "active"
        );
        assert_eq!(
            verification_state("approved", "active", false, 1, false),
            "expired"
        );
        assert_eq!(
            verification_state("rejected", "active", false, 1, true),
            "rejected"
        );
        assert_eq!(
            verification_state("pending", "active", true, 1, true),
            "pending"
        );
        assert_eq!(
            verification_state("pending", "active", false, 0, true),
            "none"
        );
    }

    #[test]
    fn only_a_rejected_never_approved_application_can_be_withdrawn() {
        assert!(may_withdraw("rejected", false, false));
        assert!(!may_withdraw("pending", false, false));
        assert!(!may_withdraw("approved", false, false));
        assert!(!may_withdraw("rejected", true, false));
        assert!(!may_withdraw("rejected", false, true));
    }

    // The phone shows these in a "Why" card; only a revoked lawyer may see them, so a lawyer back
    // in review or approved again is never shown an old reason.
    #[test]
    fn a_revoked_status_says_why() {
        let at = chrono::DateTime::parse_from_rfc3339("2026-10-15T07:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let inactive = revocation_fields("revoked", Some("inactive"), None, Some(at), 90);
        assert_eq!(inactive["revoked_reason"], "inactive");
        assert_eq!(inactive["revoked_at"], "2026-10-15T07:00:00Z");
        assert_eq!(inactive["inactive_days"], 90);
        assert!(inactive["revoked_note"].is_null());

        let host = revocation_fields(
            "revoked",
            Some("host_revoked"),
            Some("The IBP card has expired."),
            Some(at),
            90,
        );
        assert_eq!(host["revoked_reason"], "host_revoked");
        assert_eq!(host["revoked_note"], "The IBP card has expired.");
        assert!(!host.contains_key("inactive_days"));
    }

    #[test]
    fn a_revoke_from_before_reasons_were_kept_reads_as_unknown() {
        let old = revocation_fields("revoked", None, None, None, 90);
        assert!(old["revoked_reason"].is_null());
        assert!(old["revoked_at"].is_null());
        assert!(!old.contains_key("inactive_days"));
    }

    #[test]
    fn only_a_revoked_status_carries_a_reason() {
        for status in ["pending", "active", "expired", "rejected", "none"] {
            assert!(
                revocation_fields(status, Some("inactive"), Some("note"), None, 90).is_empty(),
                "{status}"
            );
        }
    }
}
