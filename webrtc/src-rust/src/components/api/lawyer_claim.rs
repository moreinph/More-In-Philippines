//! A lawyer the Host created in bulk takes their account here with the one-time code, their IBP
//! card and their own key, and lands logged in as an approved lawyer. Fails when the code is
//! wrong, expired, used or revoked, the roll number belongs to another account, or the key is
//! already registered. This runs when the user submits the claim page; they would report "the
//! code doesn't work", "my roll number is taken" or "IBP check failed".

use actix_web::http::StatusCode;
use actix_web::{web, HttpResponse};
use chrono::{DateTime, Utc};
use moreinlaw_kernel::api::auth::canonical_npub;
use sqlx::PgPool;
use tracing::error;

use crate::components::authentication::global_auth::{
    add_native_refresh_token, set_refresh_cookie, verify_challenge,
};
use crate::components::authentication::lawyer_auth::lookup_ibp;
use crate::components::authentication::unified_auth::{fetch_login_user, gate_and_issue_session};
use crate::components::errors::ApiError;
use crate::components::services::approval_cache::ApprovalCache;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::badge_issuance::attempt_account_badge;
use crate::components::services::nostr_roster::mark_roster_dirty;
use crate::components::services::{claim_code, lost_key, roll_number};
use crate::components::structs::auth::ChallengeStore;
use crate::components::structs::lawyer_batches::ClaimRequest;

/// The awaiting row a code points at.
#[derive(sqlx::FromRow)]
struct CodeRow {
    id: i64,
    batch_id: i64,
    full_name: String,
    status: String,
    code_expires_at: DateTime<Utc>,
}

fn db_err(context: &'static str) -> impl Fn(sqlx::Error) -> ApiError {
    move |e| {
        error!(error = ?e, "[LAWYER_CLAIM] {context}");
        ApiError::Db(e)
    }
}

fn code_invalid() -> ApiError {
    coded(
        StatusCode::NOT_FOUND,
        "CODE_INVALID",
        "That code is not valid. Check it and try again.",
    )
}

fn roll_taken() -> ApiError {
    coded(
        StatusCode::CONFLICT,
        "ROLL_NUMBER_TAKEN",
        "This roll number already belongs to another account. Your code still works; contact the Host.",
    )
}

fn npub_in_use() -> ApiError {
    coded(
        StatusCode::CONFLICT,
        "NPUB_IN_USE",
        "This key already has a MoreInLaw account. Create a new key for your lawyer account.",
    )
}

fn violates(e: &sqlx::Error, constraint: &str) -> bool {
    matches!(e, sqlx::Error::Database(d) if d.constraint() == Some(constraint))
}

async fn find_code(pool: &PgPool, code_hmac: &str) -> Result<CodeRow, ApiError> {
    sqlx::query_as::<_, CodeRow>(
        "SELECT id, batch_id, full_name, status, code_expires_at
         FROM provisioned_lawyer_accounts WHERE code_hmac = $1",
    )
    .bind(code_hmac)
    .fetch_optional(pool)
    .await
    .map_err(db_err("failed to look up code"))?
    .ok_or_else(code_invalid)
}

/// Maps `lookup_ibp`: a bad photo and an IBP outage both let the lawyer fall back to typing.
async fn check_ibp(image: String) -> IbpOutcome {
    match lookup_ibp(image).await {
        Ok(r) if r.valid => IbpOutcome::Found {
            name: r.name,
            roll_number: r.roll_number,
        },
        Ok(_) => IbpOutcome::NotFound,
        Err(_) => IbpOutcome::Unavailable,
    }
}

/// POST /api/lawyer_claim — public, rate-limited with `/idp_verify`. The code is checked before
/// the challenge is spent or IBP is called, so a guessed code costs neither.
pub async fn claim_lawyer_account(
    pool: web::Data<PgPool>,
    store: web::Data<ChallengeStore>,
    cache: web::Data<ApprovalCache>,
    body: web::Json<ClaimRequest>,
) -> Result<HttpResponse, ApiError> {
    if !claim_code::enabled() {
        return Err(ApiError::claim_codes_disabled());
    }
    if !roll_number::enabled() {
        return Err(ApiError::roll_linking_disabled());
    }
    let body = body.into_inner();
    let code_hmac = claim_code::hmac_hex(&body.code).ok_or_else(code_invalid)?;
    let row = find_code(pool.get_ref(), &code_hmac).await?;
    check_code_state(&row.status, row.code_expires_at, Utc::now())?;

    verify_challenge(&store, &body.login).await?;
    let npub = canonical_npub(&body.login.npub);
    lost_key::ensure_key_not_retired(pool.get_ref(), &npub, true).await?;
    let in_use: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE npub = $1)")
        .bind(&npub)
        .fetch_one(pool.get_ref())
        .await
        .map_err(db_err("failed to check npub"))?;
    if in_use {
        return Err(npub_in_use());
    }

    let ibp = match body.ibp_qr_image {
        Some(image) if !image.trim().is_empty() => Some(check_ibp(image).await),
        _ => None,
    };
    let roll = choose_roll(ibp, body.roll_number.as_deref())?;
    let roll_hmac =
        roll_number::hmac_hex(&roll.roll_number).ok_or_else(ApiError::roll_linking_disabled)?;
    let mismatch = name_mismatch(&row.full_name, roll.ibp_name.as_deref());

    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM lawyer_profiles WHERE roll_number_hmac = $1)",
    )
    .bind(&roll_hmac)
    .fetch_one(pool.get_ref())
    .await
    .map_err(db_err("failed to check roll number"))?;
    if taken {
        flag_roll_conflict(pool.get_ref(), row.id).await;
        return Err(roll_taken());
    }

    let user_id = match create_lawyer(
        pool.get_ref(),
        &row,
        &npub,
        &roll_hmac,
        roll.source,
        mismatch.as_deref(),
    )
    .await
    {
        Ok(id) => id,
        // Lost a race with another claim or signup between the checks above and the insert.
        Err(e) if violates_tx(&e, "uq_lawyer_profiles_roll_number_hmac") => {
            flag_roll_conflict(pool.get_ref(), row.id).await;
            return Err(roll_taken());
        }
        Err(e) if violates_tx(&e, "users_npubkey_key") => return Err(npub_in_use()),
        Err(ClaimTxError::Refused(e)) => return Err(e),
        Err(ClaimTxError::Db(e)) => {
            error!(error = ?e, "[LAWYER_CLAIM] failed to create lawyer");
            return Err(ApiError::Db(e));
        }
    };

    cache.mark_approved(user_id);
    attempt_account_badge(pool.get_ref(), &npub, "lawyer").await;
    mark_roster_dirty(pool.get_ref()).await;
    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "account_admin",
            event_type: "account_admin.lawyer_claimed",
            severity: "info",
            actor_user_id: Some(user_id),
            actor_npub: Some(&npub),
            actor_role: Some("lawyer"),
            message: "Lawyer account claimed",
            details: Some(serde_json::json!({
                "account_id": row.id,
                "batch_id": row.batch_id,
                "roll_source": roll.source.as_str(),
                "name_differs": mismatch.is_some(),
            })),
        },
    )
    .await;

    let user = fetch_login_user(pool.get_ref(), &npub)
        .await?
        .ok_or_else(|| ApiError::Internal("Claimed account not found".into()))?;
    let grant = gate_and_issue_session(pool.get_ref(), &user, "lawyer").await?;
    let mut json = serde_json::json!({
        "status": "ok",
        "role": grant.role,
        "message": "Login successful",
        "npub": user.npub,
        "token": grant.access_token,
        "approval_status": grant.approval_status,
        "rejection_feedback": grant.rejection_feedback,
        "verification_revoked": false,
        "roll_verified": roll.source == RollSource::Ibp,
    });
    add_native_refresh_token(&mut json, body.login.client, grant.refresh_cookie.as_ref());
    let mut response = HttpResponse::Ok();
    if let Some(cookie) = grant.refresh_cookie {
        set_refresh_cookie(&mut response, &cookie);
    }
    Ok(response.json(json))
}

/// Best-effort: the claim is refused either way, the flag only tells the Host.
async fn flag_roll_conflict(pool: &PgPool, account_id: i64) {
    if let Err(e) = sqlx::query(
        "UPDATE provisioned_lawyer_accounts SET roll_conflict_at = now()
         WHERE id = $1 AND status = 'awaiting'",
    )
    .bind(account_id)
    .execute(pool)
    .await
    {
        error!(error = ?e, account_id, "[LAWYER_CLAIM] failed to flag roll conflict");
    }
}

enum ClaimTxError {
    Refused(ApiError),
    Db(sqlx::Error),
}

impl From<sqlx::Error> for ClaimTxError {
    fn from(e: sqlx::Error) -> Self {
        ClaimTxError::Db(e)
    }
}

fn violates_tx(e: &ClaimTxError, constraint: &str) -> bool {
    matches!(e, ClaimTxError::Db(d) if violates(d, constraint))
}

/// Mirrors signup (`register_user`) then approval (`approve_lawyer`) in one transaction: the
/// users row, the profile with the Host's name and the roll hash, an approved request and the
/// lawyer's room. The code row is locked and re-checked so two claims can't both win.
async fn create_lawyer(
    pool: &PgPool,
    row: &CodeRow,
    npub: &str,
    roll_hmac: &str,
    source: RollSource,
    ibp_name_mismatch: Option<&str>,
) -> Result<i32, ClaimTxError> {
    let mut tx = pool.begin().await?;
    let (status, expires_at): (String, DateTime<Utc>) = sqlx::query_as(
        "SELECT status, code_expires_at FROM provisioned_lawyer_accounts WHERE id = $1 FOR UPDATE",
    )
    .bind(row.id)
    .fetch_one(&mut *tx)
    .await?;
    check_code_state(&status, expires_at, Utc::now()).map_err(ClaimTxError::Refused)?;

    let user_id: i32 =
        sqlx::query_scalar("INSERT INTO users (npub, role) VALUES ($1, 'lawyer') RETURNING id")
            .bind(npub)
            .fetch_one(&mut *tx)
            .await?;
    let (verified_roll, unverified_roll) = if reserves_roll(source, ibp_name_mismatch.is_some()) {
        (Some(roll_hmac), None)
    } else {
        (None, Some(roll_hmac))
    };
    sqlx::query(
        "INSERT INTO lawyer_profiles (user_id, verified_name, roll_number_hmac) VALUES ($1, $2, $3)",
    )
    .bind(user_id)
    .bind(&row.full_name)
    .bind(verified_roll)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO lawyer_approval_requests
             (user_id, approval_status, previously_approved, reviewed_at, verification_status)
         VALUES ($1, 'approved', true, now(), 'active')",
    )
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO rooms (room_id, room_name, user_count, active) VALUES ($1, $2, 0, false)
         ON CONFLICT (room_id) DO NOTHING",
    )
    .bind(user_id)
    .bind(npub)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE provisioned_lawyer_accounts
         SET status = 'claimed', user_id = $2, claimed_at = now(),
             roll_source = $3, ibp_name_mismatch = $4, unverified_roll_hmac = $5
         WHERE id = $1",
    )
    .bind(row.id)
    .bind(user_id)
    .bind(source.as_str())
    .bind(ibp_name_mismatch)
    .bind(unverified_roll)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(user_id)
}

/// What the IBP check said about the card's QR.
#[derive(Debug, Clone, PartialEq)]
pub enum IbpOutcome {
    Found {
        name: Option<String>,
        roll_number: Option<String>,
    },
    NotFound,
    /// The QR could not be read or IBP could not be reached.
    Unavailable,
}

/// Whether the roll goes on the profile, where its unique index reserves it. Anyone with a code
/// can type another lawyer's number or photograph their card (then IBP's name differs), so those
/// rolls stay on the claim row: reserving them would lock the real lawyer out.
fn reserves_roll(source: RollSource, ibp_name_differs: bool) -> bool {
    source == RollSource::Ibp && !ibp_name_differs
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RollSource {
    Ibp,
    Typed,
}

impl RollSource {
    pub fn as_str(self) -> &'static str {
        match self {
            RollSource::Ibp => "ibp",
            RollSource::Typed => "typed",
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct RollChoice {
    pub roll_number: String,
    pub source: RollSource,
    pub ibp_name: Option<String>,
}

/// The stored `status` and expiry of a code, checked before anything else is done.
fn check_code_state(
    status: &str,
    expires_at: DateTime<Utc>,
    now: DateTime<Utc>,
) -> Result<(), ApiError> {
    match status {
        "awaiting" if expires_at > now => Ok(()),
        "awaiting" => Err(coded(
            StatusCode::GONE,
            "CODE_EXPIRED",
            "This code has expired. Ask for a new one.",
        )),
        "claimed" => Err(coded(
            StatusCode::GONE,
            "CODE_ALREADY_USED",
            "This code was already used.",
        )),
        _ => Err(coded(
            StatusCode::FORBIDDEN,
            "CODE_REVOKED",
            "This code was cancelled. Ask for a new one.",
        )),
    }
}

/// The roll number to register and where it came from. With a card photo only IBP's record
/// counts; the typed number is used only on a request without one.
fn choose_roll(ibp: Option<IbpOutcome>, typed: Option<&str>) -> Result<RollChoice, ApiError> {
    let unavailable = || {
        coded(
            StatusCode::SERVICE_UNAVAILABLE,
            "IBP_UNAVAILABLE",
            "Your IBP card could not be checked. Type your roll number instead.",
        )
    };
    let valid = |r: &str| roll_number::normalize(r).map(|_| r.trim().to_string());
    match ibp {
        Some(IbpOutcome::Found { name, roll_number }) => {
            let roll = roll_number
                .as_deref()
                .and_then(valid)
                .ok_or_else(unavailable)?;
            Ok(RollChoice {
                roll_number: roll,
                source: RollSource::Ibp,
                ibp_name: name,
            })
        }
        Some(IbpOutcome::NotFound) => Err(coded(
            StatusCode::BAD_REQUEST,
            "IBP_NOT_FOUND",
            "IBP has no record for this card.",
        )),
        Some(IbpOutcome::Unavailable) => Err(unavailable()),
        None => {
            let roll = typed.and_then(valid).ok_or_else(|| {
                coded(
                    StatusCode::BAD_REQUEST,
                    "ROLL_NUMBER_INVALID",
                    "Scan your IBP card or type your roll number.",
                )
            })?;
            Ok(RollChoice {
                roll_number: roll,
                source: RollSource::Typed,
                ibp_name: None,
            })
        }
    }
}

fn name_key(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Case, spaces and punctuation ignored: "JUAN D. CRUZ" is "Juan D Cruz".
fn names_match(a: &str, b: &str) -> bool {
    name_key(a) == name_key(b)
}

/// IBP's name, kept only when it differs from the Host's.
fn name_mismatch(host_name: &str, ibp_name: Option<&str>) -> Option<String> {
    let ibp = ibp_name.map(str::trim).filter(|n| !n.is_empty())?;
    (!names_match(host_name, ibp)).then(|| ibp.to_string())
}

fn coded(status: StatusCode, code: &'static str, message: &str) -> ApiError {
    ApiError::Coded {
        status,
        code,
        message: message.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    fn code_of(e: ApiError) -> (StatusCode, &'static str) {
        match e {
            ApiError::Coded { status, code, .. } => (status, code),
            other => panic!("expected a coded error, got {other:?}"),
        }
    }

    #[test]
    fn only_an_ibp_roll_under_the_hosts_name_is_reserved() {
        assert!(reserves_roll(RollSource::Ibp, false));
        assert!(
            !reserves_roll(RollSource::Ibp, true),
            "someone else's card must not lock its owner out"
        );
        assert!(!reserves_roll(RollSource::Typed, false));
        assert!(!reserves_roll(RollSource::Typed, true));
    }

    #[test]
    fn code_state_errors() {
        let now = Utc::now();
        let later = now + Duration::days(1);
        let earlier = now - Duration::seconds(1);
        assert!(check_code_state("awaiting", later, now).is_ok());
        assert_eq!(
            code_of(check_code_state("awaiting", earlier, now).unwrap_err()),
            (StatusCode::GONE, "CODE_EXPIRED")
        );
        assert_eq!(
            code_of(check_code_state("claimed", later, now).unwrap_err()),
            (StatusCode::GONE, "CODE_ALREADY_USED")
        );
        assert_eq!(
            code_of(check_code_state("revoked", later, now).unwrap_err()),
            (StatusCode::FORBIDDEN, "CODE_REVOKED")
        );
    }

    #[test]
    fn claim_with_ibp_qr_sets_roll_source_ibp() {
        let found = IbpOutcome::Found {
            name: Some("JUAN D. CRUZ".into()),
            roll_number: Some("00123".into()),
        };
        // A typed number alongside a card photo is ignored: IBP's record wins.
        let c = choose_roll(Some(found), Some("99999")).unwrap();
        assert_eq!(c.roll_number, "00123");
        assert_eq!(c.source, RollSource::Ibp);
        assert_eq!(c.ibp_name.as_deref(), Some("JUAN D. CRUZ"));
    }

    #[test]
    fn ibp_down_answers_unavailable_then_typed_roll_is_unverified() {
        assert_eq!(
            code_of(choose_roll(Some(IbpOutcome::Unavailable), None).unwrap_err()),
            (StatusCode::SERVICE_UNAVAILABLE, "IBP_UNAVAILABLE")
        );
        let no_roll = IbpOutcome::Found {
            name: Some("A".into()),
            roll_number: None,
        };
        assert_eq!(
            code_of(choose_roll(Some(no_roll), None).unwrap_err()).1,
            "IBP_UNAVAILABLE"
        );

        let c = choose_roll(None, Some(" 12345 ")).unwrap();
        assert_eq!(
            (c.roll_number.as_str(), c.source, c.ibp_name),
            ("12345", RollSource::Typed, None)
        );
    }

    #[test]
    fn ibp_without_a_record_is_refused() {
        assert_eq!(
            code_of(choose_roll(Some(IbpOutcome::NotFound), None).unwrap_err()),
            (StatusCode::BAD_REQUEST, "IBP_NOT_FOUND")
        );
    }

    #[test]
    fn missing_or_blank_roll_refused() {
        for typed in [None, Some(""), Some("  -  ")] {
            assert_eq!(
                code_of(choose_roll(None, typed).unwrap_err()),
                (StatusCode::BAD_REQUEST, "ROLL_NUMBER_INVALID"),
                "{typed:?}"
            );
        }
    }

    #[test]
    fn claim_name_mismatch_flagged_not_refused() {
        assert!(names_match("Juan D Cruz", "JUAN D. CRUZ"));
        assert!(names_match("Dela Cruz, Ana", "dela cruz ana"));
        assert!(!names_match("Juan Cruz", "JUAN D. CRUZ"));

        assert_eq!(name_mismatch("Juan D Cruz", Some("JUAN D. CRUZ")), None);
        assert_eq!(
            name_mismatch("Juan Cruz", Some("JUAN D. CRUZ")).as_deref(),
            Some("JUAN D. CRUZ")
        );
        assert_eq!(name_mismatch("Juan Cruz", None), None);
        assert_eq!(name_mismatch("Juan Cruz", Some("  ")), None);
    }
}
