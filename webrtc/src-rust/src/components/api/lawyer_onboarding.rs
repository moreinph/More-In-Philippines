//! Lets a Host review, approve, reject, revoke or delete a lawyer's application. It goes wrong as
//! a missing or wrongly labelled application, or a removed lawyer the phone still treats as
//! approved. This runs when a Host opens Lawyer onboarding or acts on an application.

use actix_web::{web, HttpRequest, HttpResponse};
use base64::{engine::general_purpose, Engine as _};
use sqlx::PgPool;
use tracing::error;

use crate::components::api::aws::presign_document_key;
use crate::components::authentication::global_auth::check_auth_bearer;
use crate::components::authentication::lawyer_auth::lookup_ibp;
use crate::components::errors::ApiError;
use crate::components::services::account_lifecycle::{check_removal_guards, hard_delete_account};
use crate::components::services::approval_cache::ApprovalCache;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::badge_issuance::{attempt_account_badge, has_active_badge};
use crate::components::services::badge_request;
use crate::components::services::evidence_keys::{self, EvidenceKeyError};
use crate::components::services::identity_store;
use crate::components::services::lawyer_renewal::renewal_window_secs;
use crate::components::services::lawyer_revocation::{revoke_lawyer, RevocationActor};
use crate::components::services::nostr_roster::mark_roster_dirty;
use crate::components::services::roll_number;
use crate::components::services::storage;
use crate::components::services::watermark;
use crate::components::structs::auth::{
    AffidavitSubmissionHistoryItem, Claims, LawyerStatusCounts, PendingLawyerItem,
    PendingLawyerPage, ReviewLawyerRequest,
};

/// Returns the image URL for Super Admin display.
///
/// TEMPORARY — AWS S3 DISABLED:
/// While PostgreSQL placeholder mode is active, image keys are base64 data URLs
/// (start with "data:"). These are returned directly — presigning makes no sense for
/// inline data. When S3 is restored, keys will be plain S3 object paths and the else
/// branch handles them via presigned GET URL (10-min expiry). No other code needs to
/// change on S3 restore.
async fn resolve_image_key(key: &Option<String>) -> Option<String> {
    match key.as_deref() {
        Some(k) if k.starts_with("data:") => Some(k.to_string()),
        Some(k) if !k.is_empty() => presign_document_key(k, storage::identity_bucket())
            .await
            .ok(),
        _ => None,
    }
}

const LIST_PAGE_DEFAULT: i64 = 6;
const LIST_PAGE_MAX: i64 = 50;
/// Far past any real queue; bounds OFFSET so a crafted page number can't make the
/// database step over the whole table.
const LIST_PAGE_NUMBER_MAX: i64 = 10_000;
/// Characters of a search kept; a name or an npub is far shorter.
const LIST_SEARCH_MAX: usize = 100;

#[derive(Debug, PartialEq)]
struct ListPage {
    /// `None` lists every status.
    status: Option<&'static str>,
    /// `Some(true)`: only lawyers with a submission; `Some(false)`: only those without.
    has_submission: Option<bool>,
    /// The review queue serves whoever has waited longest first.
    oldest_first: bool,
    /// An ILIKE pattern matching the name or npub, wildcards in the input escaped.
    search: Option<String>,
    limit: i64,
    offset: i64,
}

/// `%input%` for ILIKE, with the input's own `%`, `_` and `\` matched literally, so a
/// search for "50%" doesn't turn into "everything containing 50".
pub(crate) fn contains_pattern(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('%');
    for c in input.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// Reads `status`, `q`, `page` and `limit` for the applications list. `None` when none of
/// them is present, so a tab still running a build from before paging gets the full array
/// it expects. An unknown status is refused: silently listing everything would read as
/// "these are the pending ones".
fn parse_list_page(
    query: &std::collections::HashMap<String, String>,
) -> Result<Option<ListPage>, ApiError> {
    if !["status", "q", "page", "limit"]
        .iter()
        .any(|k| query.contains_key(*k))
    {
        return Ok(None);
    }
    let (status, has_submission, oldest_first) =
        match query.get("status").map(String::as_str) {
            None | Some("all") => (None, None, false),
            Some("needs_review") => (Some("pending"), Some(true), true),
            Some("no_submission") => (Some("pending"), Some(false), false),
            Some("pending") => (Some("pending"), None, false),
            Some("approved") => (Some("approved"), None, false),
            Some("rejected") => (Some("rejected"), None, false),
            Some(_) => return Err(ApiError::BadRequest(
                "status must be all, needs_review, no_submission, pending, approved or rejected"
                    .into(),
            )),
        };
    let search = query
        .get("q")
        .map(|q| q.trim().chars().take(LIST_SEARCH_MAX).collect::<String>())
        .filter(|q| !q.is_empty())
        .map(|q| contains_pattern(&q));
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(LIST_PAGE_DEFAULT)
        .clamp(1, LIST_PAGE_MAX);
    let page = query
        .get("page")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0)
        .clamp(0, LIST_PAGE_NUMBER_MAX);
    Ok(Some(ListPage {
        status,
        has_submission,
        oldest_first,
        search,
        limit,
        offset: page * limit,
    }))
}

/// `rows` are (approval status, has a submission, lawyers).
fn tally_counts(rows: &[(String, bool, i64)], badge_requests: i64) -> LawyerStatusCounts {
    let mut counts = LawyerStatusCounts {
        badge_requests,
        ..Default::default()
    };
    for (status, has_submission, n) in rows {
        counts.all += n;
        match status.as_str() {
            "pending" => {
                counts.pending += n;
                if *has_submission {
                    counts.needs_review += n;
                } else {
                    counts.no_submission += n;
                }
            }
            "approved" => counts.approved += n,
            "rejected" => counts.rejected += n,
            _ => {}
        }
    }
    counts
}

/// GET /api/host/lawyers — the lawyer applications list behind the Host's Lawyer
/// onboarding tab.
///
/// With `status`, `q`, `page` or `limit` it answers one page plus every tab's count
/// (`PendingLawyerPage`); with none of them, every lawyer as an array.
///
/// Auth is enforced by `require_tab_lawyers` on the enclosing scope.
pub async fn list_pending(
    _req: HttpRequest,
    pool: web::Data<PgPool>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> Result<HttpResponse, ApiError> {
    let page = parse_list_page(&query)?;
    let (status, has_submission, oldest_first, search, limit, offset) = match &page {
        Some(p) => (
            p.status,
            p.has_submission,
            p.oldest_first,
            p.search.as_deref(),
            Some(p.limit),
            p.offset,
        ),
        None => (None, None, false, None, None, 0),
    };

    let result = sqlx::query_as::<_, PendingLawyerItem>(
        "SELECT
            u.id AS user_id,
            u.npub,
            aa.approval_status,
            aa.rejection_feedback,
            aa.reviewed_at,
            u.profile_pic_url,
            u.created_at AS account_created_at,
            u.last_login_at,
            s.full_name,
            s.country,
            s.lawyer_registry_website,
            s.created_at,
            s.id AS submission_id,
            s.status AS submission_status,
            EXISTS (
                SELECT 1 FROM account_badges ab
                WHERE ab.npub = u.npub AND ab.badge_type = 'lawyer' AND ab.revoked_at IS NULL
            ) AS has_badge,
            CASE br.event_type
                WHEN 'badge.requested' THEN 'pending'
                WHEN 'badge.request_rejected' THEN 'rejected'
                ELSE NULL
            END AS badge_request_status,
            s.screening ->> 'label' AS classification_label,
            CASE WHEN jsonb_typeof(s.screening -> 'confidence') = 'number'
                 THEN (s.screening ->> 'confidence')::float8 END AS classification_confidence
         FROM users u
         JOIN account_approval aa ON aa.user_id = u.id
         LEFT JOIN LATERAL (
             SELECT id, full_name, country, lawyer_registry_website, created_at, status,
                    -- The manifest event's content is a JSON string. The guard keeps one
                    -- unparseable row from failing the whole list for every Host.
                    CASE WHEN pg_input_is_valid(manifest ->> 'content', 'jsonb')
                         THEN (manifest ->> 'content')::jsonb -> 'client_screening' END AS screening
             FROM affidavit_screening_submissions
             WHERE lawyer_id = u.id
             ORDER BY created_at DESC
             LIMIT 1
         ) s ON true
         -- Derived badge-request lifecycle state (no dedicated table — see
         -- services::badge_request docs). Only the single latest badge.* event for
         -- this lawyer matters; older events are superseded.
         LEFT JOIN LATERAL (
             SELECT event_type
             FROM audit_logs
             WHERE category = 'badge'
               AND event_type IN ('badge.requested', 'badge.request_approved', 'badge.request_rejected')
               AND details ->> 'lawyer_npub' = u.npub
             ORDER BY occurred_at DESC
             LIMIT 1
         ) br ON true
         WHERE u.role = 'lawyer'
           AND ($1::text IS NULL OR aa.approval_status = $1)
           AND ($4::bool IS NULL OR (s.id IS NOT NULL) = $4)
           AND ($5::text IS NULL OR s.full_name ILIKE $5 OR u.npub ILIKE $5)
         -- A pending badge request needs review whatever the lawyer's own approval
         -- state, so those rows lead every page and filter. The review queue then runs
         -- oldest first; every other tab, newest first.
         ORDER BY CASE WHEN br.event_type = 'badge.requested' THEN 0 ELSE 1 END,
                  CASE WHEN $6 THEN s.created_at END ASC,
                  s.created_at DESC NULLS LAST, u.id DESC
         LIMIT $2 OFFSET $3",
    )
    .bind(status)
    .bind(limit)
    .bind(offset)
    .bind(has_submission)
    .bind(search)
    .bind(oldest_first)
    .fetch_all(pool.get_ref())
    .await;

    let items = result.map_err(|e| {
        error!(error = ?e, "DB error fetching pending lawyers");
        ApiError::Db(e)
    })?;

    if page.is_none() {
        return Ok(HttpResponse::Ok().json(items));
    }

    // Same filter and search as the page, so the pager is right even when the page
    // asked for lies past the end (the last row of the last page was just deleted).
    let (total,) = sqlx::query_as::<_, (i64,)>(
        "SELECT COUNT(*)
         FROM users u
         JOIN account_approval aa ON aa.user_id = u.id
         LEFT JOIN LATERAL (
             SELECT id, full_name
             FROM affidavit_screening_submissions
             WHERE lawyer_id = u.id
             ORDER BY created_at DESC
             LIMIT 1
         ) s ON true
         WHERE u.role = 'lawyer'
           AND ($1::text IS NULL OR aa.approval_status = $1)
           AND ($2::bool IS NULL OR (s.id IS NOT NULL) = $2)
           AND ($3::text IS NULL OR s.full_name ILIKE $3 OR u.npub ILIKE $3)",
    )
    .bind(status)
    .bind(has_submission)
    .bind(search)
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error counting the lawyer list");
        ApiError::Db(e)
    })?;

    let rows = sqlx::query_as::<_, (String, bool, i64)>(
        "SELECT aa.approval_status,
                EXISTS (SELECT 1 FROM affidavit_screening_submissions a WHERE a.lawyer_id = u.id),
                COUNT(*)
         FROM users u
         JOIN account_approval aa ON aa.user_id = u.id
         WHERE u.role = 'lawyer'
         GROUP BY 1, 2",
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error counting lawyer applications");
        ApiError::Db(e)
    })?;

    let (badge_requests,) = sqlx::query_as::<_, (i64,)>(
        "SELECT COUNT(*)
         FROM users u
         JOIN LATERAL (
             SELECT event_type
             FROM audit_logs
             WHERE category = 'badge'
               AND event_type IN ('badge.requested', 'badge.request_approved', 'badge.request_rejected')
               AND details ->> 'lawyer_npub' = u.npub
             ORDER BY occurred_at DESC
             LIMIT 1
         ) br ON true
         WHERE u.role = 'lawyer' AND br.event_type = 'badge.requested'",
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error counting badge requests");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(PendingLawyerPage {
        total,
        items,
        counts: tally_counts(&rows, badge_requests),
    }))
}

/// GET /api/host/lawyers/{npub} — returns full detail for one lawyer, including
/// presigned image URLs and their complete submission history (most recent first),
/// so a resubmission after rejection doesn't erase the prior attempt's context.
pub async fn get_detail(
    _req: HttpRequest,
    pool: web::Data<PgPool>,
    path: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    let npub = path.into_inner();

    let user_row = sqlx::query!(
        "SELECT u.id, u.npub, aa.approval_status AS \"approval_status!\", aa.rejection_feedback,
                aa.reviewed_at, u.profile_pic_url,
                u.created_at AS account_created_at, u.last_login_at
         FROM users u JOIN account_approval aa ON aa.user_id = u.id WHERE u.npub = $1",
        npub
    )
    .fetch_optional(pool.get_ref())
    .await;

    let user = match user_row {
        Ok(Some(user)) => user,
        Ok(None) => return Err(ApiError::NotFound("User not found".into())),
        Err(e) => {
            error!(error = ?e, "DB error fetching lawyer detail");
            return Err(ApiError::Db(e));
        }
    };

    type Verification = (
        String,
        Option<chrono::DateTime<chrono::Utc>>,
        Option<String>,
        Option<String>,
        Option<chrono::DateTime<chrono::Utc>>,
    );
    let verification: Option<Verification> = sqlx::query_as(
        "SELECT verification_status, last_renewed_at, revoked_reason, revoked_note, revoked_at
           FROM lawyer_approval_requests WHERE user_id = $1",
    )
    .bind(user.id)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error fetching lawyer verification state");
        ApiError::Db(e)
    })?;
    let (verification_status, last_renewed_at, revoked_reason, revoked_note, revoked_at) =
        match verification {
            Some((status, renewed, reason, note, at)) => (Some(status), renewed, reason, note, at),
            None => (None, None, None, None, None),
        };
    // Only meaningful while approved: the window the renewal worker and guards enforce.
    let verification_expires_at = last_renewed_at
        .filter(|_| user.approval_status == "approved")
        .map(|t| t + chrono::Duration::seconds(renewal_window_secs()));

    // The newest lost-key report, so a compromised lawyer's review links to it.
    let lost_key_report: Option<(i64, String)> = sqlx::query_as(
        "SELECT id, status FROM lost_key_reports WHERE user_id = $1 ORDER BY id DESC LIMIT 1",
    )
    .bind(user.id)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error fetching lost-key report for lawyer detail");
        ApiError::Db(e)
    })?;

    let submissions_result = sqlx::query_as::<_, AffidavitSubmissionHistoryItem>(
        "SELECT id, status, reviewer_notes, full_name, country, lawyer_registry_website,
                created_at, affidavit_key, id_card_key, selfie_key,
                face_match_distance, verified_registry_url,
                generic_verification_state, generic_verification_matched, generic_verification_confidence,
                generic_verification_source_url, generic_verification_checked_at,
                wrapped_file_key IS NOT NULL AS encrypted
         FROM affidavit_screening_submissions
         WHERE lawyer_id = $1
         ORDER BY created_at DESC",
    )
    .bind(user.id)
    .fetch_all(pool.get_ref())
    .await;

    let submissions = submissions_result.map_err(|e| {
        error!(error = ?e, "DB error fetching submission history");
        ApiError::Db(e)
    })?;

    let submission_history: Vec<_> = submissions
        .iter()
        .map(|s| {
            serde_json::json!({
                "id": s.id,
                "status": s.status,
                "reviewer_notes": s.reviewer_notes,
                "created_at": s.created_at,
                "face_match_distance": s.face_match_distance,
                "verified_registry_url": s.verified_registry_url,
                "generic_verification_state": s.generic_verification_state,
                "generic_verification_matched": s.generic_verification_matched,
                "generic_verification_confidence": s.generic_verification_confidence,
                "generic_verification_source_url": s.generic_verification_source_url,
                "generic_verification_checked_at": s.generic_verification_checked_at,
            })
        })
        .collect();

    // `submissions` is ORDER BY created_at DESC, so the first entry is the latest — image
    // resolution (a presign + fresh S3 client per key once S3 is restored) only ever needs
    // to happen for that one, not the whole history.
    let latest_submission = submissions.first();
    // Approved files were released to the lawyer as the watermarked copy: no viewer links.
    let evidence_released = latest_submission.is_some_and(|s| s.status == "approved");
    let (id_card_url, affidavit_url, selfie_url) = match latest_submission {
        _ if evidence_released => (None, None, None),
        // Ciphertext can't be presigned; point at the decrypting endpoint instead.
        Some(s) if s.encrypted => {
            let url = |key: &Option<String>, kind: &str| {
                key.as_ref()
                    .map(|_| format!("/api/host/lawyers/{npub}/evidence/{}/{kind}", s.id))
            };
            (
                url(&s.id_card_key, "id_card"),
                url(&s.affidavit_key, "affidavit"),
                url(&s.selfie_key, "selfie"),
            )
        }
        Some(s) => (
            resolve_image_key(&s.id_card_key).await,
            resolve_image_key(&s.affidavit_key).await,
            resolve_image_key(&s.selfie_key).await,
        ),
        None => (None, None, None),
    };

    // What AD keeps of an approved submission: the watermarked copy's hash, else the reviewed hash.
    let approved_hash: Option<String> = match latest_submission {
        Some(s) if evidence_released => sqlx::query_scalar(
            "SELECT COALESCE(watermark_hash, reviewed_hash) FROM affidavit_screening_submissions
              WHERE id = $1",
        )
        .bind(s.id)
        .fetch_one(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, "DB error fetching approved submission hash");
            ApiError::Db(e)
        })?,
        _ => None,
    };

    // When (and how often) the lawyer collected the watermarked copy.
    let (watermark_fetched_at, watermark_fetch_count): (
        Option<chrono::DateTime<chrono::Utc>>,
        Option<i32>,
    ) = match latest_submission {
        Some(s) if evidence_released => sqlx::query_as(
            "SELECT watermark_fetched_at, watermark_fetch_count
               FROM affidavit_screening_submissions WHERE id = $1",
        )
        .bind(s.id)
        .fetch_one(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, "DB error fetching watermark receipt");
            ApiError::Db(e)
        })?,
        _ => (None, None),
    };

    // The approved copy this submission's affidavit and ID card match: an exact hash match, or
    // a stamp QR that verified. `issuer_this_instance` is false when the QR names a key that is
    // not ours, in which case there is no local account to point at.
    let watermark_match = match latest_submission {
        Some(s) => {
            #[allow(clippy::type_complexity)]
            let row: Option<(
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                Option<bool>,
            )> = sqlx::query_as(
                "SELECT sub.watermark_issuer, mu.npub, a.approval_status::text,
                        lar.verification_status, mu.id = sub.lawyer_id
                   FROM affidavit_screening_submissions sub
                   LEFT JOIN affidavit_screening_submissions m
                          ON m.id = sub.matched_watermark_submission_id
                   LEFT JOIN users mu ON mu.id = m.lawyer_id
                   LEFT JOIN account_approval a ON a.user_id = mu.id
                   LEFT JOIN lawyer_approval_requests lar ON lar.user_id = mu.id
                  WHERE sub.id = $1",
            )
            .bind(s.id)
            .fetch_optional(pool.get_ref())
            .await
            .map_err(|e| {
                error!(error = ?e, "DB error fetching watermark match");
                ApiError::Db(e)
            })?;
            row.and_then(|(issuer, npub, approval, verification, same)| {
                let ours = issuer.as_deref().is_none_or(watermark::is_this_instance);
                match (npub, ours) {
                    (Some(npub), true) => Some(serde_json::json!({
                        "npub": npub,
                        "approval_status": approval,
                        "verification_status": verification,
                        "same_account": same.unwrap_or(false),
                        "issuer": issuer,
                        "issuer_this_instance": true,
                    })),
                    _ if !ours => Some(serde_json::json!({
                        "npub": null,
                        "approval_status": null,
                        "verification_status": null,
                        "same_account": false,
                        "issuer": issuer,
                        "issuer_this_instance": false,
                    })),
                    _ => None,
                }
            })
        }
        None => None,
    };

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "user_id": user.id,
        "npub": user.npub,
        "approval_status": user.approval_status,
        "rejection_feedback": user.rejection_feedback,
        "reviewed_at": user.reviewed_at,
        "verification_status": verification_status,
        "revoked_reason": revoked_reason,
        "revoked_note": revoked_note,
        "revoked_at": revoked_at,
        "lost_key_report_id": lost_key_report.as_ref().map(|r| r.0),
        "lost_key_report_status": lost_key_report.as_ref().map(|r| r.1.clone()),
        "last_renewed_at": last_renewed_at,
        "verification_expires_at": verification_expires_at,
        "account_created_at": user.account_created_at,
        "last_login_at": user.last_login_at,
        "full_name": latest_submission.map(|s| s.full_name.clone()),
        "country": latest_submission.map(|s| s.country.clone()),
        "lawyer_registry_website": latest_submission.and_then(|s| s.lawyer_registry_website.clone()),
        "created_at": latest_submission.map(|s| s.created_at),
        "submission_id": latest_submission.map(|s| s.id),
        "submission_status": latest_submission.map(|s| s.status.clone()),
        "generic_verification_state": latest_submission.map(|s| s.generic_verification_state.clone()),
        "generic_verification_matched": latest_submission.and_then(|s| s.generic_verification_matched),
        "generic_verification_confidence": latest_submission.and_then(|s| s.generic_verification_confidence),
        "generic_verification_source_url": latest_submission.and_then(|s| s.generic_verification_source_url.clone()),
        "generic_verification_checked_at": latest_submission.and_then(|s| s.generic_verification_checked_at),
        "profile_pic_url": user.profile_pic_url,
        "id_card_url": id_card_url,
        "affidavit_url": affidavit_url,
        "selfie_url": selfie_url,
        "evidence_encrypted": latest_submission.is_some_and(|s| s.encrypted),
        "evidence_released": evidence_released,
        "approved_hash": approved_hash,
        "face_match_distance": latest_submission.and_then(|s| s.face_match_distance),
        "verified_registry_url": latest_submission.and_then(|s| s.verified_registry_url.clone()),
        "watermark_match": watermark_match,
        "watermark_fetched_at": watermark_fetched_at,
        "watermark_fetch_count": watermark_fetch_count,
        "submissions": submission_history,
    })))
}

/// The image/PDF types the identity upload allow-list accepts, sniffed from the decrypted bytes
/// so a stored file can never be served as HTML or script.
pub(crate) fn sniff_evidence_type(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [b'%', b'P', b'D', b'F', ..] => Some("application/pdf"),
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

/// Reads one encrypted evidence object and decrypts it in memory.
pub(crate) async fn read_evidence(
    submission_id: i64,
    object_key: &str,
    wrapped: &[u8],
    version: i16,
    binding: &str,
) -> Result<Vec<u8>, ApiError> {
    let object = identity_store::get(object_key).await.map_err(|e| {
        error!(submission_id, error = %e, "failed to read encrypted evidence");
        ApiError::Upstream("Evidence storage is unavailable".into())
    })?;
    evidence_keys::decrypt_evidence(wrapped, version, binding, &object).map_err(|e| {
        error!(submission_id, error = %e, "failed to decrypt evidence");
        match e {
            EvidenceKeyError::Unconfigured => {
                ApiError::ServiceUnavailable("Encrypted evidence is not configured".into())
            }
            _ => ApiError::Internal("Evidence could not be decrypted".into()),
        }
    })
}

/// GET /api/host/lawyers/{npub}/evidence/{submission_id}/{kind} — decrypts one evidence
/// file in memory for the reviewer. The bucket holds only ciphertext, so presigned links can't
/// serve it. Auth: `require_tab_lawyers` on the enclosing scope.
pub async fn get_evidence(
    claims: Claims,
    pool: web::Data<PgPool>,
    path: web::Path<(String, i64, String)>,
) -> Result<HttpResponse, ApiError> {
    let (npub, submission_id, kind) = path.into_inner();
    let column = match kind.as_str() {
        "affidavit" => "affidavit_key",
        "id_card" => "id_card_key",
        "selfie" => "selfie_key",
        _ => return Err(ApiError::NotFound("Unknown evidence kind".into())),
    };

    // `column` comes from the fixed match above, never from the request.
    #[allow(clippy::type_complexity)]
    let row = sqlx::query_as::<
        _,
        (
            Option<String>,
            Option<Vec<u8>>,
            Option<i16>,
            Option<String>,
            bool,
            bool,
        ),
    >(&format!(
        "SELECT s.{column}, s.wrapped_file_key, s.key_version, s.manifest_event_id,
                s.key_destroyed_at IS NOT NULL, s.status = 'approved'
           FROM affidavit_screening_submissions s
           JOIN users u ON u.id = s.lawyer_id
          WHERE s.id = $1 AND u.npub = $2"
    ))
    .bind(submission_id)
    .bind(&npub)
    .fetch_optional(pool.get_ref())
    .await?
    .ok_or_else(|| ApiError::NotFound("Submission not found".into()))?;

    // Approved evidence went to the lawyer as the watermarked copy; reviewers no longer see it.
    let (object_key, wrapped, version, binding) = match row {
        (_, _, _, _, true, _) => return Err(ApiError::evidence_destroyed()),
        (_, _, _, _, _, true) => return Err(ApiError::evidence_released()),
        (Some(k), Some(w), Some(v), Some(b), false, false) => (k, w, v, b),
        _ => {
            return Err(ApiError::NotFound(
                "No encrypted evidence of this kind".into(),
            ))
        }
    };

    let plaintext = read_evidence(submission_id, &object_key, &wrapped, version, &binding).await?;
    let content_type = sniff_evidence_type(&plaintext).ok_or_else(|| {
        error!(
            submission_id,
            "decrypted evidence is not an accepted file type"
        );
        ApiError::Internal("Evidence is not a supported file type".into())
    })?;

    // Identity documents are the most sensitive thing held; every decrypted view is recorded.
    let message = format!("Viewed {kind} evidence for submission #{submission_id}");
    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "other",
            event_type: "evidence.viewed",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: &message,
            details: Some(serde_json::json!({ "submission_id": submission_id, "kind": kind })),
        },
    )
    .await;

    Ok(HttpResponse::Ok()
        .content_type(content_type)
        .insert_header(("Cache-Control", "no-store"))
        .insert_header(("X-Content-Type-Options", "nosniff"))
        .insert_header(("Content-Security-Policy", "default-src 'none'; sandbox"))
        .body(plaintext))
}

/// Resolves the most recent submission id for a lawyer by user id. Used as the implicit
/// approve/reject target when the request body is absent: `Option<web::Json<_>>` silently
/// coerces a missing or malformed body to `None` (actix-web-4.14.0/src/extract.rs:176-181),
/// so without this the submission-side write would be silently skipped instead of falling
/// back to "most recent", which is what an admin clicking approve/reject with no explicit
/// submission actually means.
async fn resolve_latest_submission_id<'e, E>(
    user_id: i32,
    executor: E,
) -> Result<Option<i64>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let row = sqlx::query!(
        "SELECT id FROM affidavit_screening_submissions
         WHERE lawyer_id = $1
         ORDER BY created_at DESC
         LIMIT 1",
        user_id
    )
    .fetch_optional(executor)
    .await?;

    Ok(row.map(|r| r.id))
}

/// POST /api/host/lawyers/{npub}/approve
/// Records the name verified at approval, from the approved submission's `full_name`. Runs
/// inside the approval transaction; an empty name leaves any earlier one in place.
async fn store_verified_name(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i32,
    submission_id: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO lawyer_profiles (user_id, verified_name)
         SELECT $1, btrim(full_name) FROM affidavit_screening_submissions
          WHERE id = $2 AND lawyer_id = $1 AND btrim(full_name) <> ''
         ON CONFLICT (user_id) DO UPDATE
            SET verified_name = EXCLUDED.verified_name, updated_at = NOW()",
    )
    .bind(user_id)
    .bind(submission_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn key_compromised_conflict() -> ApiError {
    ApiError::ConflictWithCode(
        "This key was reported lost and can't be verified again".into(),
        "KEY_COMPROMISED",
    )
}

async fn key_is_compromised(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: i32,
) -> Result<bool, ApiError> {
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM lawyer_approval_requests
                         WHERE user_id = $1 AND verification_status = 'compromised')",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "DB error checking compromised key");
        ApiError::Db(e)
    })
}

pub async fn approve_lawyer(
    _req: HttpRequest,
    pool: web::Data<PgPool>,
    cache: web::Data<ApprovalCache>,
    path: web::Path<String>,
    body: Option<web::Json<ReviewLawyerRequest>>,
) -> Result<HttpResponse, ApiError> {
    let npub = path.into_inner();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "DB error starting transaction");
        ApiError::Db(e)
    })?;

    // `previously_approved` is a latch on the lawyer's request row. A plain SELECT finds the lawyer
    // (404 for anyone who is not one); the request row is then the only thing written.
    let user_id = sqlx::query_scalar!(
        "SELECT id FROM users WHERE npub = $1 AND role = 'lawyer'",
        npub
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error approving lawyer");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("User not found".into()))?;

    if key_is_compromised(&mut tx, user_id).await? {
        return Err(key_compromised_conflict());
    }

    let submission_id = match &body {
        Some(b) => b.submission_id,
        None => resolve_latest_submission_id(user_id, &mut *tx)
            .await
            .map_err(|e| {
                error!(error = ?e, user_id, "DB error resolving latest submission for approval");
                ApiError::Db(e)
            })?,
    };

    // A revoked lawyer is re-approved only on a new pending submission, never on the evidence
    // (or key) that was revoked. "New" means sent after their last verification: the old
    // approval flow never closed submissions, so a pre-approval one can still be `pending`.
    // Checked before the upsert below, whose trigger restamps `last_renewed_at`. A lawyer with
    // no request row yet can't have been revoked.
    let revoked_without_new: bool = sqlx::query_scalar(
        "SELECT lar.verification_status = 'revoked'
                AND NOT EXISTS (SELECT 1 FROM affidavit_screening_submissions s
                                 WHERE s.id = $2 AND s.lawyer_id = lar.user_id
                                   AND s.status = 'pending'
                                   AND s.created_at > COALESCE(lar.last_renewed_at, '-infinity'))
           FROM lawyer_approval_requests lar WHERE lar.user_id = $1",
    )
    .bind(user_id)
    .bind(submission_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "DB error checking revoked lawyer before approval");
        ApiError::Db(e)
    })?
    .unwrap_or(false);
    if revoked_without_new {
        return Err(ApiError::ConflictWithCode(
            "A revoked lawyer needs a new submission before approval".into(),
            "NEW_SUBMISSION_REQUIRED",
        ));
    }

    // Upsert, not UPDATE: a lawyer is guaranteed a request row, but approval must not 404 on a
    // missing one -- that would leave the account unapprovable by anyone.
    sqlx::query!(
        "INSERT INTO lawyer_approval_requests (user_id, approval_status, previously_approved, reviewed_at)
         VALUES ($1, 'approved', true, NOW())
         ON CONFLICT (user_id) DO UPDATE
            SET approval_status = 'approved', previously_approved = true,
                reviewed_at = NOW(), updated_at = NOW()",
        user_id
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "DB error approving lawyer");
        ApiError::Db(e)
    })?;

    // The roll number on the approved submission must not already belong to another account;
    // that account is linked to this key instead (`link_lawyer_key`).
    if let Some(sid) = submission_id {
        let hash: Option<String> = sqlx::query_scalar(
            "SELECT roll_number_hmac FROM affidavit_screening_submissions
              WHERE id = $1 AND lawyer_id = $2",
        )
        .bind(sid)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, user_id, "DB error reading submission roll number hash");
            ApiError::Db(e)
        })?
        .flatten();
        if let Some(hash) = hash {
            let taken: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM lawyer_profiles
                                 WHERE roll_number_hmac = $1 AND user_id <> $2)",
            )
            .bind(&hash)
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| {
                error!(error = ?e, user_id, "DB error checking roll number owner");
                ApiError::Db(e)
            })?;
            if taken {
                return Err(ApiError::ConflictWithCode(
                    "This roll number belongs to another account; link it instead".into(),
                    "POSSIBLE_EXISTING_ACCOUNT",
                ));
            }
            sqlx::query(
                "INSERT INTO lawyer_profiles (user_id, roll_number_hmac) VALUES ($1, $2)
                 ON CONFLICT (user_id) DO UPDATE
                    SET roll_number_hmac = EXCLUDED.roll_number_hmac, updated_at = NOW()",
            )
            .bind(user_id)
            .bind(&hash)
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                error!(error = ?e, user_id, "DB error storing roll number hash");
                ApiError::Db(e)
            })?;
        }
    }

    sqlx::query(
        "UPDATE lawyer_approval_requests SET verification_status = 'active' WHERE user_id = $1",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "DB error restoring lawyer verification");
        ApiError::Db(e)
    })?;

    if let Some(submission_id) = submission_id {
        sqlx::query!(
            "UPDATE affidavit_screening_submissions SET status = 'approved', updated_at = NOW() WHERE id = $1 AND lawyer_id = $2",
            submission_id,
            user_id
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, submission_id, "DB error approving submission");
            ApiError::Db(e)
        })?;
        store_verified_name(&mut tx, user_id, submission_id)
            .await
            .map_err(|e| {
                error!(error = ?e, submission_id, "DB error storing verified name");
                ApiError::Db(e)
            })?;
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "DB error committing approval");
        ApiError::Db(e)
    })?;

    cache.mark_approved(user_id);

    // The lawyer's stamped copy and its hash, before the badge so its first publish carries them.
    if let Some(sid) = submission_id {
        watermark::issue_on_approval(pool.get_ref(), user_id, &npub, sid).await;
    }

    // Issue the platform badge from this approval chokepoint (best-effort,
    // non-fatal). Both Super Admin and Paralegal approvals reach here, so both
    // issue the lawyer badge (the route's role guard is the gate). The new row
    // starts `nostr_delivery_status = 'pending'` — services::nostr_badge_outbox
    // picks it up and publishes it to Nostr with retry/backoff, so a relay
    // failure or unconfigured Host key at this exact moment doesn't
    // permanently lose the publish the way a single inline attempt would.
    attempt_account_badge(pool.get_ref(), &npub, "lawyer").await;
    // Newly-approved lawyer just became roster-eligible (kind-30000 host-group roster is
    // staff/lawyer-only) — keep it in sync. Best-effort, same non-fatal philosophy as the
    // badge issuance above.
    mark_roster_dirty(pool.get_ref()).await;
    // Approval/rejection is surfaced to the lawyer via the existing
    // GET /api/lawyers/approval-status polling. The former Nostr NIP-04
    // DM notification was removed with the relay-based chat.
    Ok(HttpResponse::Ok().json(serde_json::json!({
        "status": "ok",
        "message": "Lawyer approved"
    })))
}

/// POST /api/host/lawyers/{npub}/submissions/{submission_id}/ibp_check
///
/// Reads the roll number off the submission's ID card via the IBP registry, stores its keyed
/// hash on the submission and reports any other account holding the same roll number. The
/// number itself is returned to the reviewer but never stored or logged.
pub async fn ibp_check(
    claims: Claims,
    pool: web::Data<PgPool>,
    path: web::Path<(String, i64)>,
) -> Result<HttpResponse, ApiError> {
    let (npub, submission_id) = path.into_inner();

    #[allow(clippy::type_complexity)]
    let row: Option<(
        i32,
        Option<String>,
        Option<Vec<u8>>,
        Option<i16>,
        Option<String>,
        bool,
    )> = sqlx::query_as(
        "SELECT u.id, s.id_card_key, s.wrapped_file_key, s.key_version, s.manifest_event_id,
                s.key_destroyed_at IS NOT NULL
           FROM affidavit_screening_submissions s
           JOIN users u ON u.id = s.lawyer_id
          WHERE s.id = $1 AND u.npub = $2 AND u.role = 'lawyer'",
    )
    .bind(submission_id)
    .bind(&npub)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error loading submission for IBP check");
        ApiError::Db(e)
    })?;
    let (lawyer_id, object_key, wrapped, version, binding) = match row {
        None => return Err(ApiError::NotFound("Submission not found".into())),
        Some((_, _, _, _, _, true)) => return Err(ApiError::evidence_destroyed()),
        Some((id, Some(k), Some(w), Some(v), Some(b), false)) => (id, k, w, v, b),
        Some(_) => {
            return Err(ApiError::NotFound(
                "No encrypted evidence of this kind".into(),
            ))
        }
    };

    let image = read_evidence(submission_id, &object_key, &wrapped, version, &binding).await?;
    let result = lookup_ibp(general_purpose::STANDARD.encode(&image)).await?;

    let hash = if result.valid {
        result
            .roll_number
            .as_deref()
            .and_then(roll_number::hmac_hex)
    } else {
        None
    };
    let mut existing: Option<(String, String, String)> = None;
    if let Some(hash) = &hash {
        sqlx::query(
            "UPDATE affidavit_screening_submissions SET roll_number_hmac = $1 WHERE id = $2",
        )
        .bind(hash)
        .bind(submission_id)
        .execute(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, submission_id, "DB error storing roll number hash");
            ApiError::Db(e)
        })?;
        existing = sqlx::query_as(
            "SELECT u.npub, COALESCE(lar.approval_status::text, 'pending'),
                    COALESCE(lar.verification_status::text, 'active')
               FROM lawyer_profiles lp
               JOIN users u ON u.id = lp.user_id AND u.role = 'lawyer'
               LEFT JOIN lawyer_approval_requests lar ON lar.user_id = u.id
              WHERE lp.roll_number_hmac = $1 AND lp.user_id <> $2",
        )
        .bind(hash)
        .bind(lawyer_id)
        .fetch_optional(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, "DB error looking up roll number owner");
            ApiError::Db(e)
        })?;
    }
    let existing_npub = existing.as_ref().map(|e| e.0.clone());

    let message = format!("IBP check on submission #{submission_id}");
    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "account_admin",
            event_type: "lawyer.ibp_checked",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: &message,
            details: Some(serde_json::json!({
                "lawyer_user_id": lawyer_id,
                "submission_id": submission_id,
                "valid": result.valid,
                "existing_account_npub": existing_npub,
            })),
        },
    )
    .await;

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "valid": result.valid,
        "name": result.name,
        "roll_number": result.roll_number,
        "photo_base64": result.photo_base64,
        "registry_url": result.registry_url,
        "linking_enabled": roll_number::enabled(),
        "existing_account": existing.map(|(npub, approval, verification)| serde_json::json!({
            "npub": npub,
            "approval_status": approval,
            "verification_status": verification,
        })),
    })))
}

#[derive(serde::Deserialize)]
pub struct LinkKeyRequest {
    pub new_npub: String,
    pub submission_id: i64,
}

/// What a link needs. `approve` is the Host's call; a self-link never grants approval, so the
/// moved submission keeps its own status.
pub(crate) struct LinkRequest<'a> {
    pub old_npub: &'a str,
    pub new_npub: &'a str,
    pub submission_id: i64,
    pub approve: bool,
    /// Who decided the settled lost-key report; `None` for a self-link.
    pub decided_by: Option<i32>,
}

pub(crate) struct LinkOutcome {
    pub old_id: i32,
    pub moved_report: Option<i64>,
    pub matched_by: &'static str,
    pub approved: bool,
}

/// True when the account was approved before or holds any bookings, matters or invoices: what
/// makes a new account non-empty for linking.
pub(crate) async fn account_has_activity<'e, E>(
    executor: E,
    user_id: i32,
) -> Result<bool, sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query_scalar(
        "SELECT COALESCE((SELECT previously_approved FROM lawyer_approval_requests
                           WHERE user_id = $1), false)
             OR EXISTS (SELECT 1 FROM lawyer_time_slots WHERE lawyer_id = $1 OR client_id = $1)
             OR EXISTS (SELECT 1 FROM matters WHERE lawyer_id = $1 OR client_id = $1)
             OR EXISTS (SELECT 1 FROM invoices WHERE lawyer_id = $1 OR client_id = $1)",
    )
    .bind(user_id as i64)
    .fetch_one(executor)
    .await
}

/// POST /api/host/lawyers/{old_npub}/link
///
/// Moves a lawyer's account onto the key they re-registered with. The new account must be empty;
/// its pending submission (matched to the old account by roll number) becomes the old account's
/// approved one, the old key's badge is retired for revocation, and the old row takes the new npub.
pub async fn link_lawyer_key(
    claims: Claims,
    pool: web::Data<PgPool>,
    cache: web::Data<ApprovalCache>,
    path: web::Path<String>,
    body: web::Json<LinkKeyRequest>,
) -> Result<HttpResponse, ApiError> {
    let old_npub = path.into_inner();
    let new_npub = body.new_npub.trim().to_string();
    let submission_id = body.submission_id;
    let LinkOutcome {
        old_id,
        moved_report,
        matched_by,
        ..
    } = perform_link(
        pool.get_ref(),
        cache.get_ref(),
        &LinkRequest {
            old_npub: &old_npub,
            new_npub: &new_npub,
            submission_id,
            approve: true,
            decided_by: Some(claims.user_id),
        },
    )
    .await?;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "account_admin",
            event_type: "lawyer.key_linked",
            severity: "warning",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: "Lawyer account linked to a new key",
            details: Some(serde_json::json!({
                "user_id": old_id,
                "old_npub": old_npub,
                "new_npub": new_npub,
                "submission_id": submission_id,
                "matched_by": matched_by,
            })),
        },
    )
    .await;

    if let Some(report_id) = moved_report {
        log_event(
            pool.get_ref(),
            LogEventParams {
                category: "account_admin",
                event_type: "lost_key.moved",
                severity: "warning",
                actor_user_id: Some(claims.user_id),
                actor_npub: Some(&claims.sub),
                actor_role: Some(&claims.role),
                message: "Lost-key report settled: account moved to a new key",
                details: Some(serde_json::json!({
                    "report_id": report_id,
                    "lawyer_user_id": old_id,
                    "old_npub": old_npub,
                    "new_npub": new_npub,
                    "decided_by_npub": claims.sub,
                })),
            },
        )
        .await;
    }

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "linked", "npub": new_npub })))
}

/// The shared core of a Host link and a lawyer's self-link; one transaction, then the cache,
/// badge and roster follow-ups.
pub(crate) async fn perform_link(
    pool: &PgPool,
    cache: &ApprovalCache,
    req: &LinkRequest<'_>,
) -> Result<LinkOutcome, ApiError> {
    let (old_npub, new_npub, submission_id) = (
        req.old_npub.to_string(),
        req.new_npub.to_string(),
        req.submission_id,
    );
    if old_npub == new_npub {
        return Err(ApiError::BadRequest(
            "The new key must differ from the old one".into(),
        ));
    }
    let db = |what: &'static str| {
        move |e: sqlx::Error| {
            error!(error = ?e, "DB error {what}");
            ApiError::Db(e)
        }
    };

    let mut tx = pool
        .begin()
        .await
        .map_err(db("starting link transaction"))?;

    let users: Vec<(i32, String)> = sqlx::query_as(
        "SELECT id, npub
           FROM users
          WHERE npub = ANY($1) AND role = 'lawyer' ORDER BY id FOR UPDATE",
    )
    .bind(vec![old_npub.clone(), new_npub.clone()])
    .fetch_all(&mut *tx)
    .await
    .map_err(db("locking accounts to link"))?;
    let find = |npub: &str| users.iter().find(|u| u.1 == npub);
    let (Some(old), Some(new)) = (find(&old_npub), find(&new_npub)) else {
        return Err(ApiError::NotFound("Lawyer account not found".into()));
    };
    if !roll_number::enabled() {
        return Err(ApiError::roll_linking_disabled());
    }
    let (old_id, new_id) = (old.0, new.0);
    if key_is_compromised(&mut tx, new_id).await? {
        return Err(key_compromised_conflict());
    }
    // The old account may be compromised: that is the point of a move.
    let old_compromised = key_is_compromised(&mut tx, old_id).await?;

    sqlx::query(
        "SELECT user_id FROM lawyer_approval_requests
          WHERE user_id = ANY($1) ORDER BY user_id FOR UPDATE",
    )
    .bind(vec![old_id, new_id])
    .fetch_all(&mut *tx)
    .await
    .map_err(db("locking approval rows to link"))?;

    let not_linkable = || {
        ApiError::ConflictWithCode(
            "That submission can't be used to link accounts".into(),
            "NOT_LINKABLE",
        )
    };
    let sub: Option<(Option<String>, Option<String>, bool)> = sqlx::query_as(
        "SELECT status::text, roll_number_hmac, wrapped_file_key IS NOT NULL
           FROM affidavit_screening_submissions WHERE id = $1 AND lawyer_id = $2",
    )
    .bind(submission_id)
    .bind(new_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db("loading linking submission"))?;
    // The Host links a pending submission; a lawyer only an approved one, so a self-link never
    // moves history onto a key no Host has vouched for (approved evidence may be released).
    let sub_hash = match sub {
        Some((Some(status), Some(hash), has_key))
            if (req.approve && status == "pending" && has_key)
                || (!req.approve && status == "approved") =>
        {
            hash
        }
        _ => return Err(not_linkable()),
    };
    let approved = true;

    let old_hash: Option<String> =
        sqlx::query_scalar("SELECT roll_number_hmac FROM lawyer_profiles WHERE user_id = $1")
            .bind(old_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db("reading old roll number hash"))?
            .flatten();
    let matched_by = match old_hash {
        Some(h) if h != sub_hash => {
            return Err(ApiError::ConflictWithCode(
                "The roll numbers of the two accounts differ".into(),
                "ROLL_NUMBER_MISMATCH",
            ))
        }
        Some(_) => "roll_number",
        None => "reviewer",
    };

    if account_has_activity(&mut *tx, new_id)
        .await
        .map_err(db("probing new account history"))?
    {
        return Err(ApiError::ConflictWithCode(
            "The new account already has activity".into(),
            "NEW_ACCOUNT_NOT_EMPTY",
        ));
    }

    // The old key's badge is retired, not dropped: the outbox still publishes its revocation.
    let reviewed: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(watermark_hash, reviewed_hash) FROM affidavit_screening_submissions
          WHERE lawyer_id = $1 AND status = 'approved'
            AND COALESCE(watermark_hash, reviewed_hash) IS NOT NULL
          ORDER BY updated_at DESC LIMIT 1",
    )
    .bind(old_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db("reading old reviewed hash"))?;
    sqlx::query(
        "UPDATE account_badges
            SET revoked_at = now(), retired_npub = $2, retired_reviewed_hash = $3,
                nostr_delivery_status = 'pending', nostr_delivery_attempts = 0,
                nostr_next_attempt_at = now(), nostr_last_error = NULL
          WHERE npub = $1 AND badge_type = 'lawyer' AND revoked_at IS NULL",
    )
    .bind(&old_npub)
    .bind(&old_npub)
    .bind(&reviewed)
    .execute(&mut *tx)
    .await
    .map_err(db("retiring old badge"))?;

    sqlx::query("UPDATE affidavit_screening_submissions SET lawyer_id = $1 WHERE lawyer_id = $2")
        .bind(old_id)
        .bind(new_id)
        .execute(&mut *tx)
        .await
        .map_err(db("moving submissions"))?;
    // The new row goes first: users.npub is unique.
    sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(new_id)
        .execute(&mut *tx)
        .await
        .map_err(db("removing the new account"))?;
    sqlx::query("UPDATE users SET npub = $1 WHERE id = $2")
        .bind(&new_npub)
        .bind(old_id)
        .execute(&mut *tx)
        .await
        .map_err(db("re-keying the account"))?;
    sqlx::query(
        "UPDATE lawyer_approval_requests
            SET approval_status = 'approved', verification_status = 'active',
                last_renewed_at = now(), reviewed_at = now(), rejection_feedback = NULL,
                updated_at = now()
          WHERE user_id = $1",
    )
    .bind(old_id)
    .execute(&mut *tx)
    .await
    .map_err(db("approving the linked account"))?;
    sqlx::query(
        "UPDATE affidavit_screening_submissions SET status = 'approved', updated_at = now()
          WHERE id = $1",
    )
    .bind(submission_id)
    .execute(&mut *tx)
    .await
    .map_err(db("approving the linking submission"))?;
    store_verified_name(&mut tx, old_id, submission_id)
        .await
        .map_err(db("storing verified name"))?;
    sqlx::query(
        "INSERT INTO lawyer_profiles (user_id, roll_number_hmac) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE
            SET roll_number_hmac = EXCLUDED.roll_number_hmac, updated_at = now()",
    )
    .bind(old_id)
    .bind(&sub_hash)
    .execute(&mut *tx)
    .await
    .map_err(db("storing roll number hash"))?;
    sqlx::query("DELETE FROM refresh_tokens WHERE user_id = $1")
        .bind(old_id as i64)
        .execute(&mut *tx)
        .await
        .map_err(db("ending old sessions"))?;

    // A pending (or declined) lost-key report is settled by the move. A compromised key with no
    // report (revoked by the Host) gets one recorded, so the retired key is still recognised.
    let moved_report: Option<i64> = sqlx::query_scalar(
        "UPDATE lost_key_reports
            SET status = 'moved', new_npub = $2, decided_by_user_id = $3, decided_at = now()
          WHERE id = (SELECT id FROM lost_key_reports
                       WHERE user_id = $1 AND status IN ('pending', 'declined')
                       ORDER BY (status = 'pending') DESC, id DESC LIMIT 1)
          RETURNING id",
    )
    .bind(old_id)
    .bind(&new_npub)
    .bind(req.decided_by)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db("settling lost-key report"))?;
    let moved_report = match moved_report {
        Some(id) => Some(id),
        // A self-link always leaves a report behind: it retires the old key and gives the
        // Host's notification something to point at.
        None if old_compromised || !req.approve => Some(
            sqlx::query_scalar(
                "INSERT INTO lost_key_reports
                    (user_id, reported_npub, status, new_npub, decided_by_user_id, decided_at)
                 VALUES ($1, $2, 'moved', $3, $4, now()) RETURNING id",
            )
            .bind(old_id)
            .bind(&old_npub)
            .bind(&new_npub)
            .bind(req.decided_by)
            .fetch_one(&mut *tx)
            .await
            .map_err(db("recording moved lost-key report"))?,
        ),
        None => None,
    };
    if let Some(report_id) = moved_report {
        crate::components::services::lost_key::notify_user(
            &mut *tx,
            old_id,
            crate::components::services::notifications::NotifType::LostKeyDecided,
            &crate::components::services::lost_key::decided_body("moved", Some(&new_npub)),
            report_id,
        )
        .await
        .map_err(db("notifying moved lawyer"))?;
    }

    tx.commit().await.map_err(db("committing link"))?;

    cache.remove(old_id);
    if approved {
        watermark::issue_on_approval(pool, old_id, &new_npub, submission_id).await;
        attempt_account_badge(pool, &new_npub, "lawyer").await;
    }
    mark_roster_dirty(pool).await;

    Ok(LinkOutcome {
        old_id,
        moved_report,
        matched_by,
        approved,
    })
}

/// Why the Host revokes a lawyer: a required category plus optional details.
#[derive(serde::Deserialize, Default)]
pub struct RevokeLawyerRequest {
    /// Free text: the details, or the whole reason for `other`.
    #[serde(default)]
    pub reason: Option<String>,
    /// Legacy flag, read as category `lost_device` when no category is sent.
    #[serde(default)]
    pub lost_device: bool,
    #[serde(default)]
    pub category: Option<String>,
}

const MAX_REVOKE_NOTE_LEN: usize = 500;

/// Allowed revoke categories and the label stored in `revoked_note`.
const REVOKE_CATEGORIES: [(&str, &str); 9] = [
    ("licence_suspended", "Licence suspended"),
    ("licence_revoked", "Licence revoked"),
    ("disbarred", "Disbarred"),
    ("forged_documents", "Forged documents"),
    ("identity_unconfirmed", "Identity not confirmed"),
    ("misconduct", "Misconduct"),
    ("requested_by_lawyer", "Requested by the lawyer"),
    ("lost_device", "Lost or stolen key"),
    ("other", "Other"),
];

fn revoke_reason_required(msg: &str) -> ApiError {
    ApiError::Coded {
        status: actix_web::http::StatusCode::BAD_REQUEST,
        code: "REVOKE_REASON_REQUIRED",
        message: msg.into(),
    }
}

/// Trims the note; blank becomes `None`, over `MAX_REVOKE_NOTE_LEN` chars is a 400.
fn clean_revoke_note(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    let note = raw.map(str::trim).filter(|s| !s.is_empty());
    match note {
        Some(n) if n.chars().count() > MAX_REVOKE_NOTE_LEN => Err(ApiError::BadRequest(format!(
            "Reason must be at most {MAX_REVOKE_NOTE_LEN} characters"
        ))),
        other => Ok(other.map(str::to_string)),
    }
}

/// Validates the request and returns `(category, revoked_reason, revoked_note)`. The stored
/// reason keeps its old two values; the category is readable in the note.
fn build_revoke(
    req: &RevokeLawyerRequest,
) -> Result<(&'static str, &'static str, String), ApiError> {
    let raw = req
        .category
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty());
    let raw = raw.or(req.lost_device.then_some("lost_device"));
    let (slug, label) = raw
        .and_then(|c| REVOKE_CATEGORIES.iter().find(|(s, _)| *s == c))
        .copied()
        .ok_or_else(|| revoke_reason_required("Choose a reason for the revocation"))?;
    let details = clean_revoke_note(req.reason.as_deref())?;
    if slug == "other" && details.is_none() {
        return Err(revoke_reason_required(
            "Describe the reason for the revocation",
        ));
    }
    let note = match details {
        Some(d) => format!("{label}: {d}"),
        None => label.to_string(),
    };
    if note.chars().count() > MAX_REVOKE_NOTE_LEN {
        return Err(ApiError::BadRequest(format!(
            "Reason must be at most {MAX_REVOKE_NOTE_LEN} characters"
        )));
    }
    let reason = if slug == "lost_device" {
        "lost_device"
    } else {
        "host_revoked"
    };
    Ok((slug, reason, note))
}

/// POST /api/host/lawyers/{npub}/revoke
pub async fn revoke_lawyer_verification(
    claims: Claims,
    pool: web::Data<PgPool>,
    cache: web::Data<ApprovalCache>,
    path: web::Path<String>,
    body: Option<web::Json<RevokeLawyerRequest>>,
) -> Result<HttpResponse, ApiError> {
    let npub = path.into_inner();
    let (category, reason_code, note) =
        build_revoke(&body.map(|b| b.into_inner()).unwrap_or_default())?;

    let user_id: i32 =
        sqlx::query_scalar("SELECT id FROM users WHERE npub = $1 AND role = 'lawyer'")
            .bind(&npub)
            .fetch_optional(pool.get_ref())
            .await
            .map_err(|e| {
                error!(error = ?e, "DB error looking up lawyer to revoke");
                ApiError::Db(e)
            })?
            .ok_or_else(|| ApiError::NotFound("User not found".into()))?;

    let actor = RevocationActor {
        user_id: claims.user_id,
        npub: &claims.sub,
        role: &claims.role,
    };
    let bookings = revoke_lawyer(
        pool.get_ref(),
        cache.get_ref(),
        user_id,
        reason_code,
        Some(actor),
        Some(&note),
        Some(category),
    )
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "DB error revoking lawyer");
        ApiError::Db(e)
    })?
    .ok_or_else(|| {
        ApiError::ConflictWithCode("Lawyer is not currently verified".into(), "NOT_VERIFIED")
    })?;
    // Bookings are held; the Host handles them by hand.
    Ok(HttpResponse::Ok().json(serde_json::json!({
        "status": "revoked",
        "upcoming_bookings": bookings,
    })))
}

/// DELETE /api/host/lawyers/{npub}/delete
///
/// Refused (409 `LAWYER_APPROVED`, `APPLICATION_UNDER_REVIEW`) for an approved lawyer and for an
/// application under review; see `refuse_delete`. Revoke and reject are the ways to remove those.
///
/// **Super-Admin-only, enforced inline here rather than by the scope.** The enclosing
/// `/host/lawyers` scope is wrapped in `require_tab_lawyers`, and `paralegal` sits inside
/// the `lawyers` eligibility ceiling — so the scope guard alone would let a paralegal delete
/// lawyer accounts. That was latent-harmless while this endpoint was broken by the missing FK
/// actions; repairing it in migration 022 makes the gap live, so deletion is narrowed to
/// super_admin explicitly. Paralegals keep the rest of the tab (listing, detail, approve,
/// reject) — firm-wide vetting is their job; erasing accounts is not.
///
/// Delegates to `account_lifecycle::hard_delete_account`, which refuses (409
/// `ACCOUNT_HAS_HISTORY`) when the lawyer filed a support ticket, and otherwise lets migration
/// 022's cascades remove everything the account owns. The previous version hand-deleted the
/// `rooms` row and asserted every other FK was already CASCADE or SET NULL; that was true when
/// written but stopped being true once migrations 007–013 landed the `NO ACTION` FKs, at which
/// point this handler was silently broken until 022 fixed it.
/// Only the bulk-cleanup worker goes through `user_deletion::delete_user_cascade`. This path
/// issues a bare `DELETE FROM users` inside `hard_delete_account` and relies on the foreign keys,
/// so anything that must stop a delete has to be checked there: the history probe, and -- since
/// migration 076 -- `ACCOUNT_HAS_MATTERS`, because `matters.lawyer_id` is RESTRICT.
pub async fn delete_lawyer(
    req: HttpRequest,
    pool: web::Data<PgPool>,
    path: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    let claims = check_auth_bearer(&req)?;
    if !crate::components::structs::roles::is_host_role(&claims.role) {
        return Err(ApiError::Forbidden(
            "Super admin access required to delete an account".into(),
        ));
    }
    let npub = path.into_inner();

    let row = sqlx::query!(
        "SELECT u.id, aa.approval_status AS \"approval_status!\",
                EXISTS (SELECT 1 FROM affidavit_screening_submissions s
                         WHERE s.lawyer_id = u.id) AS \"has_submission!\"
           FROM users u JOIN account_approval aa ON aa.user_id = u.id
          WHERE u.npub = $1 AND u.role = 'lawyer'",
        npub
    )
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error looking up lawyer");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("User not found".into()))?;

    refuse_delete(&row.approval_status, row.has_submission)?;
    check_removal_guards(row.id, claims.user_id)?;

    hard_delete_account(pool.get_ref(), row.id, &npub, &claims).await?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })))
}

/// The parts a reviewer may ask a rejected lawyer to change; the phone app resumes at the first.
const REJECTION_PARTS: [&str; 3] = ["affidavit", "id_card", "details"];

/// Checks the reviewer's parts against `REJECTION_PARTS`, dropping repeats, so the database
/// constraint is never what refuses them.
fn rejection_parts(parts: &[String]) -> Result<Vec<String>, ApiError> {
    let mut kept: Vec<String> = Vec::new();
    for p in parts {
        if !REJECTION_PARTS.contains(&p.as_str()) {
            return Err(ApiError::BadRequest(format!("Unknown part to change: {p}")));
        }
        if !kept.contains(p) {
            kept.push(p.clone());
        }
    }
    Ok(kept)
}

/// POST /api/host/lawyers/{npub}/reject
pub async fn reject_lawyer(
    _req: HttpRequest,
    pool: web::Data<PgPool>,
    path: web::Path<String>,
    body: Option<web::Json<ReviewLawyerRequest>>,
) -> Result<HttpResponse, ApiError> {
    let npub = path.into_inner();
    let feedback = body
        .as_deref()
        .and_then(|b| b.feedback.as_deref())
        .unwrap_or("");
    let parts = rejection_parts(body.as_deref().map_or(&[][..], |b| &b.parts))?;

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "DB error starting transaction");
        ApiError::Db(e)
    })?;

    // An approved lawyer is revoked (`/revoke`), never rejected. Checked inside the same
    // transaction before writing.
    let current_status = sqlx::query_scalar!(
        "SELECT lar.approval_status
         FROM users u JOIN lawyer_approval_requests lar ON lar.user_id = u.id
         WHERE u.npub = $1 AND u.role = 'lawyer'
         FOR UPDATE OF lar",
        npub
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error checking current approval status");
        ApiError::Db(e)
    })?;

    match current_status {
        None => return Err(ApiError::NotFound("User not found".into())),
        Some(status) if status == "approved" => {
            return Err(ApiError::Conflict(
                "Cannot reject an already-approved lawyer".into(),
            ));
        }
        Some(_) => {}
    }

    let updated_user = sqlx::query!(
        "UPDATE lawyer_approval_requests lar
         SET approval_status = 'rejected', rejection_feedback = $2, reviewed_at = NOW(),
             updated_at = NOW()
         FROM users u
         WHERE u.id = lar.user_id AND u.npub = $1 AND u.role = 'lawyer'
         RETURNING lar.user_id AS \"id!\"",
        npub,
        feedback
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error rejecting lawyer");
        ApiError::Db(e)
    })?;

    let user_id = match updated_user {
        Some(r) => r.id,
        None => return Err(ApiError::NotFound("User not found".into())),
    };
    // Runtime query, so the `.sqlx` cache needs no new entry. Every rejection writes it, so an
    // earlier rejection's parts never show.
    sqlx::query("UPDATE lawyer_approval_requests SET rejection_parts = $2 WHERE user_id = $1")
        .bind(user_id)
        .bind(&parts)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, user_id, "DB error storing the parts to change");
            ApiError::Db(e)
        })?;

    let submission_id = match &body {
        Some(b) => b.submission_id,
        None => resolve_latest_submission_id(user_id, &mut *tx)
            .await
            .map_err(|e| {
                error!(error = ?e, user_id, "DB error resolving latest submission for rejection");
                ApiError::Db(e)
            })?,
    };

    if let Some(submission_id) = submission_id {
        sqlx::query!(
            "UPDATE affidavit_screening_submissions SET status = 'rejected', reviewer_notes = $3, updated_at = NOW() WHERE id = $1 AND lawyer_id = $2",
            submission_id,
            user_id,
            feedback
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, submission_id, "DB error rejecting submission");
            ApiError::Db(e)
        })?;
        // The key is kept for the appeal window (`/reopen`); the retention worker's
        // `shred_decided_keys` destroys it after the grace period, as for approvals.
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "DB error committing rejection");
        ApiError::Db(e)
    })?;

    // Rejection (with feedback) is surfaced via GET /api/lawyers/approval-status
    // polling. The former Nostr NIP-04 DM notification was removed with the
    // relay-based chat.
    Ok(HttpResponse::Ok().json(serde_json::json!({
        "status": "ok",
        "message": "Lawyer rejected"
    })))
}

/// POST /api/host/lawyers/{npub}/submissions/{submission_id}/reopen
///
/// Appeal window: puts a rejected submission and its lawyer back to `pending` while the
/// evidence key still exists (`shred_decided_keys` destroys it after the grace period). Only
/// the lawyer's latest submission, so a reopen never jumps a newer one.
pub async fn reopen_submission(
    claims: Claims,
    pool: web::Data<PgPool>,
    path: web::Path<(String, i64)>,
) -> Result<HttpResponse, ApiError> {
    let (npub, submission_id) = path.into_inner();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "DB error starting transaction");
        ApiError::Db(e)
    })?;

    // (user_id, submission status, key destroyed, is latest, lawyer approval status)
    let row: Option<(i32, String, bool, bool, String)> = sqlx::query_as(
        "SELECT u.id, s.status::text, s.key_destroyed_at IS NOT NULL,
                s.id = (SELECT MAX(l.id) FROM affidavit_screening_submissions l
                         WHERE l.lawyer_id = u.id),
                lar.approval_status::text
           FROM users u
           JOIN affidavit_screening_submissions s ON s.lawyer_id = u.id AND s.id = $2
           JOIN lawyer_approval_requests lar ON lar.user_id = u.id
          WHERE u.npub = $1 AND u.role = 'lawyer'
          FOR UPDATE OF s, lar",
    )
    .bind(&npub)
    .bind(submission_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error loading submission to reopen");
        ApiError::Db(e)
    })?;

    let Some((user_id, status, destroyed, latest, approval)) = row else {
        return Err(ApiError::NotFound("Submission not found".into()));
    };
    if key_is_compromised(&mut tx, user_id).await? {
        return Err(key_compromised_conflict());
    }
    if destroyed {
        return Err(ApiError::evidence_destroyed());
    }
    if status != "rejected" || !latest || approval != "rejected" {
        return Err(ApiError::ConflictWithCode(
            "Only the lawyer's latest rejected submission can be reopened".into(),
            "NOT_REOPENABLE",
        ));
    }

    sqlx::query(
        "UPDATE affidavit_screening_submissions SET status = 'pending', updated_at = NOW()
          WHERE id = $1",
    )
    .bind(submission_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, submission_id, "DB error reopening submission");
        ApiError::Db(e)
    })?;
    sqlx::query(
        "UPDATE lawyer_approval_requests
            SET approval_status = 'pending', rejection_feedback = NULL, updated_at = NOW()
          WHERE user_id = $1",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "DB error reopening lawyer approval");
        ApiError::Db(e)
    })?;

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "DB error committing reopen");
        ApiError::Db(e)
    })?;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "account_admin",
            event_type: "lawyer.submission_reopened",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: "Rejected verification submission reopened",
            details: Some(serde_json::json!({
                "lawyer_user_id": user_id,
                "submission_id": submission_id,
            })),
        },
    )
    .await;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "pending" })))
}

#[derive(serde::Deserialize)]
pub struct RejectBadgeRequestBody {
    pub feedback: String,
}

/// POST /api/host/lawyers/{npub}/badge_request/approve
///
/// Approves a pending self-service badge request (see `services::badge_request`)
/// for a lawyer who predates badge issuance. Registered under the same
/// `/host/lawyers` scope as `approve_lawyer` (`require_tab_lawyers` +
/// `bearer_auth_middleware`) — no new tab, no new permission row.
pub async fn approve_badge_request(
    req: HttpRequest,
    pool: web::Data<PgPool>,
    path: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    let claims = check_auth_bearer(&req)?;
    let npub = path.into_inner();

    let badged = has_active_badge(pool.get_ref(), &npub).await.map_err(|e| {
        error!(error = ?e, npub, "DB error checking active badge");
        ApiError::Db(e)
    })?;
    if badged {
        return Err(ApiError::Conflict(
            "This lawyer already has an active badge.".into(),
        ));
    }

    // Same chokepoint `approve_lawyer` uses — issues the platform badge and
    // publishes the Nostr layer, then logs admin attribution.
    badge_request::approve(pool.get_ref(), claims.user_id, &claims.sub, &npub).await;

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "status": "ok",
        "message": "Badge request approved"
    })))
}

/// POST /api/host/lawyers/{npub}/badge_request/reject
pub async fn reject_badge_request(
    req: HttpRequest,
    pool: web::Data<PgPool>,
    path: web::Path<String>,
    body: web::Json<RejectBadgeRequestBody>,
) -> Result<HttpResponse, ApiError> {
    let claims = check_auth_bearer(&req)?;
    let npub = path.into_inner();
    let feedback = body.feedback.trim();

    if feedback.is_empty() {
        return Err(ApiError::BadRequest(
            "Feedback is required to reject a badge request.".into(),
        ));
    }

    badge_request::reject(pool.get_ref(), claims.user_id, &claims.sub, &npub, feedback).await;

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "status": "ok",
        "message": "Badge request rejected"
    })))
}

#[cfg(test)]
mod rejection_parts_tests {
    use super::*;

    fn owned(xs: &[&str]) -> Vec<String> {
        xs.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn known_parts_are_kept_once_in_order() {
        let kept = rejection_parts(&owned(&["id_card", "affidavit", "id_card"])).unwrap();
        assert_eq!(kept, owned(&["id_card", "affidavit"]));
        assert!(rejection_parts(&[]).unwrap().is_empty());
    }

    #[test]
    fn an_unknown_part_is_refused() {
        assert!(rejection_parts(&owned(&["affidavit", "selfie"])).is_err());
        assert!(rejection_parts(&owned(&["Affidavit"])).is_err());
    }
}

#[cfg(test)]
mod revoke_note_tests {
    use super::*;

    fn req(category: Option<&str>, reason: Option<&str>, lost: bool) -> RevokeLawyerRequest {
        RevokeLawyerRequest {
            reason: reason.map(Into::into),
            lost_device: lost,
            category: category.map(Into::into),
        }
    }

    fn code(e: ApiError) -> &'static str {
        match e {
            ApiError::Coded { code, .. } => code,
            _ => "other",
        }
    }

    #[test]
    fn category_is_required_and_known() {
        assert_eq!(
            code(build_revoke(&req(None, None, false)).unwrap_err()),
            "REVOKE_REASON_REQUIRED"
        );
        assert_eq!(
            code(build_revoke(&req(Some("nope"), Some("x"), false)).unwrap_err()),
            "REVOKE_REASON_REQUIRED"
        );
    }

    #[test]
    fn other_needs_text() {
        assert!(build_revoke(&req(Some("other"), Some("  "), false)).is_err());
        let (_, reason, note) = build_revoke(&req(Some("other"), Some("Fake ID"), false)).unwrap();
        assert_eq!((reason, note.as_str()), ("host_revoked", "Other: Fake ID"));
    }

    #[test]
    fn note_is_label_with_optional_details() {
        let (slug, reason, note) = build_revoke(&req(Some("disbarred"), None, false)).unwrap();
        assert_eq!(
            (slug, reason, note.as_str()),
            ("disbarred", "host_revoked", "Disbarred")
        );
        let (_, _, note) =
            build_revoke(&req(Some("misconduct"), Some(" see file "), false)).unwrap();
        assert_eq!(note, "Misconduct: see file");
    }

    #[test]
    fn lost_device_flag_and_category_map_to_lost_device() {
        for r in [req(None, None, true), req(Some("lost_device"), None, false)] {
            let (slug, reason, note) = build_revoke(&r).unwrap();
            assert_eq!(
                (slug, reason, note.as_str()),
                ("lost_device", "lost_device", "Lost or stolen key")
            );
        }
    }

    #[test]
    fn whole_note_is_length_bounded() {
        let near = "a".repeat(MAX_REVOKE_NOTE_LEN);
        assert!(build_revoke(&req(Some("misconduct"), Some(&near), false)).is_err());
        assert!(build_revoke(&req(Some("other"), Some(&near), false)).is_err());
    }

    #[test]
    fn note_is_trimmed_and_bounded() {
        assert_eq!(clean_revoke_note(None).unwrap(), None);
        assert_eq!(clean_revoke_note(Some("  ")).unwrap(), None);
        assert_eq!(
            clean_revoke_note(Some(" x ")).unwrap().as_deref(),
            Some("x")
        );
        assert!(clean_revoke_note(Some(&"a".repeat(500))).is_ok());
        assert!(clean_revoke_note(Some(&"a".repeat(501))).is_err());
    }
}

#[cfg(test)]
mod list_page_tests {
    use super::*;
    use std::collections::HashMap;

    fn query(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn page_of(pairs: &[(&str, &str)]) -> ListPage {
        parse_list_page(&query(pairs)).unwrap().unwrap()
    }

    #[test]
    fn no_paging_parameters_keeps_the_full_list() {
        assert_eq!(parse_list_page(&query(&[])).unwrap(), None);
    }

    #[test]
    fn a_search_alone_also_answers_a_page() {
        assert!(parse_list_page(&query(&[("q", "santos")]))
            .unwrap()
            .is_some());
    }

    #[test]
    fn a_page_number_alone_asks_for_six_of_every_status() {
        assert_eq!(
            page_of(&[("page", "2")]),
            ListPage {
                status: None,
                has_submission: None,
                oldest_first: false,
                search: None,
                limit: 6,
                offset: 12
            }
        );
    }

    #[test]
    fn needs_review_is_pending_with_a_submission_oldest_first() {
        let page = page_of(&[("status", "needs_review")]);
        assert_eq!(page.status, Some("pending"));
        assert_eq!(page.has_submission, Some(true));
        assert!(page.oldest_first);
    }

    #[test]
    fn no_submission_is_pending_without_one_in_the_usual_order() {
        let page = page_of(&[("status", "no_submission")]);
        assert_eq!(page.status, Some("pending"));
        assert_eq!(page.has_submission, Some(false));
        assert!(!page.oldest_first);
    }

    #[test]
    fn all_means_no_filter_and_a_plain_status_filters_only_on_itself() {
        let all = page_of(&[("status", "all")]);
        assert_eq!((all.status, all.has_submission), (None, None));
        for s in ["pending", "approved", "rejected"] {
            let page = page_of(&[("status", s)]);
            assert_eq!((page.status, page.has_submission), (Some(s), None));
            assert!(!page.oldest_first);
        }
    }

    #[test]
    fn an_unknown_status_is_refused_rather_than_ignored() {
        let err = parse_list_page(&query(&[("status", "bogus")])).unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[test]
    fn search_is_trimmed_and_its_wildcards_match_literally() {
        assert_eq!(
            page_of(&[("q", "  50%_off\\ ")]).search.as_deref(),
            Some("%50\\%\\_off\\\\%")
        );
        assert_eq!(page_of(&[("q", "   ")]).search, None);
    }

    #[test]
    fn search_is_capped_so_a_huge_query_stays_cheap() {
        let long = "a".repeat(150);
        let pattern = page_of(&[("q", &long)]).search.unwrap();
        assert_eq!(pattern.len(), LIST_SEARCH_MAX + 2);
    }

    #[test]
    fn page_size_is_clamped_so_one_request_cannot_read_the_whole_table() {
        let size = |v: &str| page_of(&[("limit", v)]).limit;
        assert_eq!(size("1000"), LIST_PAGE_MAX);
        assert_eq!(size("0"), 1);
        assert_eq!(size("not-a-number"), LIST_PAGE_DEFAULT);
    }

    #[test]
    fn page_number_is_bounded_both_ways() {
        let offset = |v: &str| page_of(&[("page", v)]).offset;
        assert_eq!(offset("-3"), 0);
        assert_eq!(
            offset("999999999"),
            LIST_PAGE_NUMBER_MAX * LIST_PAGE_DEFAULT
        );
    }

    #[test]
    fn counts_split_pending_by_whether_a_submission_exists() {
        let counts = tally_counts(
            &[
                ("pending".to_string(), true, 6),
                ("pending".to_string(), false, 12),
                ("approved".to_string(), true, 14),
                ("approved".to_string(), false, 20),
                ("rejected".to_string(), true, 2),
                ("rejected".to_string(), false, 2),
            ],
            2,
        );
        assert_eq!(
            (counts.all, counts.pending, counts.approved, counts.rejected),
            (56, 18, 34, 4)
        );
        assert_eq!((counts.needs_review, counts.no_submission), (6, 12));
        assert_eq!(counts.badge_requests, 2);
    }
}

/// Only a rejected application, or a pending account that never submitted anything, may be
/// deleted. An approved lawyer is removed with Revoke, and an application under review is
/// rejected: a deleted lawyer is re-created as a client by the phone's next sign-in, which would
/// show an approved lawyer "Your application needs changes" and a pending one a rejection they
/// never got from a reviewer.
fn refuse_delete(approval: &str, has_submission: bool) -> Result<(), ApiError> {
    match (approval, has_submission) {
        ("approved", _) => Err(ApiError::ConflictWithCode(
            "This lawyer is approved. Revoke their verification instead of deleting them.".into(),
            "LAWYER_APPROVED",
        )),
        ("pending", true) => Err(ApiError::ConflictWithCode(
            "This application is under review. Reject it instead of deleting it.".into(),
            "APPLICATION_UNDER_REVIEW",
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod delete_guard_tests {
    use super::*;

    fn code(r: Result<(), ApiError>) -> Option<&'static str> {
        match r {
            Err(ApiError::ConflictWithCode(_, code)) => Some(code),
            _ => None,
        }
    }

    #[test]
    fn deleting_an_application_under_review_is_refused() {
        assert_eq!(
            code(refuse_delete("pending", true)),
            Some("APPLICATION_UNDER_REVIEW")
        );
    }

    #[test]
    fn deleting_an_approved_lawyer_is_refused() {
        for has_submission in [true, false] {
            assert_eq!(
                code(refuse_delete("approved", has_submission)),
                Some("LAWYER_APPROVED")
            );
        }
    }

    #[test]
    fn deleting_a_rejected_application_is_allowed() {
        assert!(refuse_delete("rejected", true).is_ok());
        assert!(refuse_delete("rejected", false).is_ok());
    }

    #[test]
    fn deleting_a_pending_account_with_nothing_submitted_is_allowed() {
        assert!(refuse_delete("pending", false).is_ok());
    }
}
