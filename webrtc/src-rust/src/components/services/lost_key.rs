//! Lost-key reports (`lost_key_reports`, migration 110). A lawyer's "lost device" report revokes
//! them at once (see `lawyer_revocation`); this module records the report for review and tells
//! the Host and paralegals. It also answers "where does the review stand?" for the
//! `KEY_COMPROMISED` error, and keeps a key that was moved to a new account refused.
//!
//! Runtime queries only (no `query!`), so nothing here touches `.sqlx/`.

use chrono::{DateTime, Utc};
use serde_json::json;
use sqlx::PgPool;

use crate::components::errors::ApiError;
use crate::components::services::notifications::NotifType;
use crate::components::structs::roles::HOST_ROLE;

/// Longest decision note, matching the table's CHECK.
pub const MAX_NOTE_LEN: usize = 500;

/// Where the review of a lost-key report stands, as the `KEY_COMPROMISED` details carry it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyReview {
    pub review: &'static str,
    pub new_npub: Option<String>,
}

impl KeyReview {
    pub fn into_error(self) -> ApiError {
        ApiError::key_compromised(self.review, self.new_npub)
    }
}

/// `lost_key_reports.status` -> `details.review`.
pub fn review_label(status: &str) -> &'static str {
    match status {
        "reinstated" | "moved" => "approved",
        "declined" => "declined",
        _ => "pending",
    }
}

/// Review for a status row; `new_npub` only travels with a move.
pub fn review_from_row(status: &str, new_npub: Option<String>) -> KeyReview {
    KeyReview {
        review: review_label(status),
        new_npub: if status == "moved" { new_npub } else { None },
    }
}

/// Trims the note; blank becomes `None`, over `MAX_NOTE_LEN` chars is a 400.
pub fn clean_note(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    let note = raw.map(str::trim).filter(|n| !n.is_empty());
    if note.is_some_and(|n| n.chars().count() > MAX_NOTE_LEN) {
        return Err(ApiError::BadRequest(format!(
            "The note must be at most {MAX_NOTE_LEN} characters"
        )));
    }
    Ok(note.map(str::to_owned))
}

/// Review state for a compromised account. With no report on file (e.g. the Host revoked the
/// key as lost) the review is simply undecided, so `pending`.
pub async fn review_for_user(pool: &PgPool, user_id: i32) -> Result<KeyReview, sqlx::Error> {
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT status, new_npub FROM lost_key_reports WHERE user_id = $1 ORDER BY id DESC LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    // A reinstated key is no longer compromised, so a compromise on top of it has no report yet.
    Ok(match row {
        Some((status, _)) if status == "reinstated" => review_from_row("pending", None),
        Some((status, new_npub)) => review_from_row(&status, new_npub),
        None => review_from_row("pending", None),
    })
}

/// `KEY_COMPROMISED` for a compromised account, carrying its review state.
pub async fn compromised_error(pool: &PgPool, user_id: i32) -> ApiError {
    match review_for_user(pool, user_id).await {
        Ok(r) => r.into_error(),
        Err(e) => {
            tracing::error!(error = ?e, user_id, "DB error loading lost-key review");
            ApiError::Db(e)
        }
    }
}

/// A key whose account moved to a new key no longer belongs to any `users` row, so login and
/// signup must still refuse it. Reports left pending or declined with no account on the key are
/// refused the same way.
pub async fn refused_old_key(pool: &PgPool, npub: &str) -> Result<Option<KeyReview>, sqlx::Error> {
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "SELECT r.status, r.new_npub FROM lost_key_reports r
          WHERE r.reported_npub = $1
            AND (r.status = 'moved'
                 OR (r.status IN ('pending', 'declined')
                     AND NOT EXISTS (SELECT 1 FROM users u WHERE u.npub = $1)))
          ORDER BY r.id DESC LIMIT 1",
    )
    .bind(npub)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(status, new_npub)| review_from_row(&status, new_npub)))
}

/// Strips `new_npub` unless the caller has just proven it holds the old key: unsigned paths
/// (signup, invite redemption) would otherwise map any known npub to the lawyer's new one.
pub fn for_caller(mut review: KeyReview, signed: bool) -> KeyReview {
    if !signed {
        review.new_npub = None;
    }
    review
}

/// `Err(KEY_COMPROMISED)` when `npub` is a retired lost key, `Err(KEY_REPLACED)` when a lawyer
/// changed away from it; used before a user row is created.
/// `signed`: the request carried a verified challenge signature for `npub`.
pub async fn ensure_key_not_retired(
    pool: &PgPool,
    npub: &str,
    signed: bool,
) -> Result<(), ApiError> {
    match refused_old_key(pool, npub).await {
        Ok(None) => {}
        Ok(Some(review)) => return Err(for_caller(review, signed).into_error()),
        Err(e) => {
            tracing::error!(error = ?e, "DB error checking for a retired lost key");
            return Err(ApiError::Db(e));
        }
    }
    let replaced: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM retired_lawyer_keys WHERE npub = $1)")
            .bind(npub)
            .fetch_one(pool)
            .await
            .map_err(|e| {
                tracing::error!(error = ?e, "DB error checking for a replaced key");
                ApiError::Db(e)
            })?;
    if replaced {
        return Err(ApiError::key_replaced());
    }
    Ok(())
}

/// Notification body: a JSON object string, like the other kinds.
pub fn reported_body(name: &str, npub: &str, reported_at: DateTime<Utc>) -> String {
    json!({
        "lawyer_name": name,
        "lawyer_npub": npub,
        "role": "lawyer",
        "reported_at": reported_at,
    })
    .to_string()
}

/// Notification body for the lawyer once a report is decided.
pub fn decided_body(decision: &str, new_npub: Option<&str>) -> String {
    json!({ "decision": decision, "new_npub": new_npub }).to_string()
}

/// Inserts a notification for one user (idempotent on the dedupe index).
pub async fn notify_user<'e, E>(
    executor: E,
    recipient_user_id: i32,
    notif_type: NotifType,
    body: &str,
    reference_id: i64,
) -> Result<(), sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query(
        "INSERT INTO notifications (recipient_user_id, notif_type, title, body, reference_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (recipient_user_id, notif_type, reference_id) DO NOTHING",
    )
    .bind(recipient_user_id)
    .bind(notif_type.as_str())
    .bind(notif_type.title())
    .bind(body)
    .bind(reference_id)
    .execute(executor)
    .await?;
    Ok(())
}

/// Tells every active Host and paralegal about a report once (idempotent per report).
pub async fn notify_reviewers(
    pool: &PgPool,
    report_id: i64,
    body: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO notifications (recipient_user_id, notif_type, title, body, reference_id)
         SELECT id, $1, $2, $3, $4 FROM users
          WHERE role = ANY($5) AND deactivated_at IS NULL
         ON CONFLICT (recipient_user_id, notif_type, reference_id) DO NOTHING",
    )
    .bind(NotifType::LostKeyReported.as_str())
    .bind(NotifType::LostKeyReported.title())
    .bind(body)
    .bind(report_id)
    .bind(vec![HOST_ROLE.to_string(), "paralegal".to_string()])
    .execute(pool)
    .await?;
    Ok(())
}

/// Records a pending report for a lawyer whose key is now `compromised` and notifies every
/// active Host and paralegal once. `Ok(None)` when nothing new was recorded (already pending,
/// or the key is not marked compromised), in which case nobody is notified.
pub async fn record_report(pool: &PgPool, user_id: i32) -> Result<Option<i64>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let inserted: Option<(i64, DateTime<Utc>, String)> = sqlx::query_as(
        "INSERT INTO lost_key_reports (user_id, reported_npub)
         SELECT u.id, u.npub FROM users u
           JOIN lawyer_approval_requests l ON l.user_id = u.id
          WHERE u.id = $1 AND l.verification_status = 'compromised'
         ON CONFLICT (user_id) WHERE status = 'pending' DO NOTHING
         RETURNING id, reported_at, reported_npub",
    )
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((id, reported_at, npub)) = inserted else {
        tx.rollback().await?;
        return Ok(None);
    };

    let name: Option<String> = sqlx::query_scalar(
        "SELECT COALESCE(NULLIF(btrim(verified_name), ''), NULLIF(btrim(nostr_display_name), ''))
           FROM lawyer_profiles WHERE user_id = $1",
    )
    .bind(user_id)
    .fetch_optional(&mut *tx)
    .await?
    .flatten();
    let body = reported_body(name.as_deref().unwrap_or(&npub), &npub, reported_at);

    sqlx::query(
        "INSERT INTO notifications (recipient_user_id, notif_type, title, body, reference_id)
         SELECT id, $1, $2, $3, $4 FROM users
          WHERE role = ANY($5) AND deactivated_at IS NULL
         ON CONFLICT (recipient_user_id, notif_type, reference_id) DO NOTHING",
    )
    .bind(NotifType::LostKeyReported.as_str())
    .bind(NotifType::LostKeyReported.title())
    .bind(&body)
    .bind(id)
    .bind(vec![HOST_ROLE.to_string(), "paralegal".to_string()])
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaced_key_is_a_coded_409() {
        match ApiError::key_replaced() {
            ApiError::Coded { status, code, .. } => {
                assert_eq!(status, actix_web::http::StatusCode::CONFLICT);
                assert_eq!(code, "KEY_REPLACED");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn statuses_map_to_the_review_word() {
        assert_eq!(review_label("pending"), "pending");
        assert_eq!(review_label("reinstated"), "approved");
        assert_eq!(review_label("moved"), "approved");
        assert_eq!(review_label("declined"), "declined");
    }

    #[test]
    fn only_a_move_carries_the_new_key() {
        let moved = review_from_row("moved", Some("npub1new".into()));
        assert_eq!(moved.new_npub.as_deref(), Some("npub1new"));
        assert!(review_from_row("declined", Some("npub1new".into()))
            .new_npub
            .is_none());
        assert!(review_from_row("pending", None).new_npub.is_none());
    }

    #[test]
    fn unsigned_callers_never_learn_the_new_key() {
        let moved = review_from_row("moved", Some("npub1new".into()));
        assert_eq!(
            for_caller(moved.clone(), true).new_npub.as_deref(),
            Some("npub1new")
        );
        let unsigned = for_caller(moved, false);
        assert_eq!(unsigned.review, "approved");
        assert!(unsigned.new_npub.is_none());
    }

    #[test]
    fn note_is_trimmed_and_bounded() {
        assert_eq!(clean_note(None).unwrap(), None);
        assert_eq!(clean_note(Some("   ")).unwrap(), None);
        assert_eq!(clean_note(Some("  ok ")).unwrap().as_deref(), Some("ok"));
        assert!(clean_note(Some(&"x".repeat(MAX_NOTE_LEN))).is_ok());
        assert!(clean_note(Some(&"x".repeat(MAX_NOTE_LEN + 1))).is_err());
    }

    #[test]
    fn key_compromised_details_by_state() {
        use actix_web::ResponseError;
        let resp = review_from_row("declined", None)
            .into_error()
            .error_response();
        assert_eq!(resp.status(), 403);
        let moved = review_from_row("moved", Some("npub1new".into())).into_error();
        match moved {
            ApiError::CodedWithDetails { code, details, .. } => {
                assert_eq!(code, "KEY_COMPROMISED");
                assert_eq!(details["review"], "approved");
                assert_eq!(details["new_npub"], "npub1new");
            }
            _ => panic!("expected CodedWithDetails"),
        }
        match review_from_row("pending", None).into_error() {
            ApiError::CodedWithDetails { details, .. } => {
                assert_eq!(details["review"], "pending");
                assert!(details.get("new_npub").is_none());
            }
            _ => panic!("expected CodedWithDetails"),
        }
    }

    #[test]
    fn reported_body_names_lawyer_npub_role_and_time() {
        let at = Utc::now();
        let v: serde_json::Value =
            serde_json::from_str(&reported_body("Jane Doe", "npub1abc", at)).unwrap();
        assert_eq!(v["lawyer_name"], "Jane Doe");
        assert_eq!(v["lawyer_npub"], "npub1abc");
        assert_eq!(v["role"], "lawyer");
        assert!(v["reported_at"].is_string());
    }
}
