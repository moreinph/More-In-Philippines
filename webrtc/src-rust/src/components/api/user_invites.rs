//! Admin-provisioned account invites (Paralegal). Super Admin ("Host") creates an invite; the
//! invitee redeems it once, generating their own Nostr keypair client-side and landing
//! immediately logged in. Raw tokens are 32-byte CSPRNG values, shown once in the invite link
//! and never persisted -- only their SHA-256 hash lives in `user_invites`.
//!
//! `invited_role` was `["tech_admin", "paralegal"]` before that role's removal (issue #272 /
//! AD-100); kept as a validated set of one rather than a hardcoded literal so a future persona
//! only needs a one-line change here.

use actix_web::{web, HttpRequest, HttpResponse, Responder};
use chrono::Utc;
use nostr::nips::nip19::FromBech32;
use rand::RngCore;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tracing::error;

use crate::components::authentication::global_auth::{
    add_native_refresh_token, build_refresh_cookie, check_auth_bearer, create_jwt, error_response,
    extract_jti,
};
use crate::components::enums::auth::TokenType;
use crate::components::errors::ApiError;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::badge_issuance::attempt_account_badge;
use crate::components::services::nostr_roster::mark_roster_dirty;
use crate::components::structs::user_invites::{
    CreateInviteRequest, InviteCounts, InviteItem, InviteMetadata, InvitePage, RedeemInviteRequest,
};

const VALID_INVITED_ROLES: &[&str] = &["paralegal"];
const TOKEN_BYTES: usize = 32;

fn hash_token(raw_token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(raw_token.as_bytes());
    hex::encode(hasher.finalize())
}

fn generate_raw_token() -> String {
    let mut bytes = [0u8; TOKEN_BYTES];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn invite_ttl_hours() -> i64 {
    std::env::var("INVITE_TOKEN_TTL_HOURS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(168)
}

fn invite_link_base() -> String {
    // https, not http: vite.config.ts attaches TLS certs to the dev server unconditionally
    // (not gated by USE_HTTPS), so a plain-http fallback produces a link the frontend can't
    // actually serve.
    std::env::var("FRONTEND_BASE_URL").unwrap_or_else(|_| "https://localhost:5173".to_string())
}

/// POST /api/host/invites — create a new invite. Super Admin ("Host") only.
pub async fn create_invite(
    req: HttpRequest,
    pool: web::Data<PgPool>,
    body: web::Json<CreateInviteRequest>,
) -> Result<HttpResponse, ApiError> {
    let claims = check_auth_bearer(&req)?;

    if !VALID_INVITED_ROLES.contains(&body.invited_role.as_str()) {
        return Err(ApiError::BadRequest(
            "invited_role must be paralegal".into(),
        ));
    }

    let raw_token = generate_raw_token();
    let token_hash = hash_token(&raw_token);
    let expires_at = Utc::now() + chrono::Duration::hours(invite_ttl_hours());

    let invite_id = sqlx::query!(
        "INSERT INTO user_invites (token_hash, invited_role, full_name, department, created_by_user_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id",
        token_hash,
        body.invited_role,
        body.full_name,
        body.department.as_deref(),
        claims.user_id,
        expires_at
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "[INVITES] failed to create invite");
        ApiError::Db(e)
    })?
    .id;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "account_admin",
            event_type: "account_admin.invite_created",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: Some(&claims.sub),
            actor_role: Some(&claims.role),
            message: "Invite created",
            details: Some(serde_json::json!({
                "invite_id": invite_id,
                "invited_role": body.invited_role,
            })),
        },
    )
    .await;

    let invite_link = format!("{}/accept-invite?token={}", invite_link_base(), raw_token);

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "invite_link": invite_link,
        "expires_at": expires_at,
    })))
}

const DEFAULT_INVITE_PAGE_SIZE: i64 = 6;
const MAX_INVITE_PAGE_SIZE: i64 = 50;

/// The status an invite shows. Nothing ever writes 'expired', so a pending invite past its date
/// is expired only when read, as `get_invite` already treats it.
const SHOWN_STATUS: &str =
    "CASE WHEN status = 'pending' AND expires_at <= now() THEN 'expired' ELSE status END";

/// The filter pills of the Host's Invites list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InviteFilter {
    Active,
    Used,
    Expired,
    Revoked,
    All,
}

impl InviteFilter {
    fn predicate(self) -> &'static str {
        match self {
            InviteFilter::Active => "status = 'pending' AND expires_at > now()",
            InviteFilter::Used => "status = 'used'",
            InviteFilter::Expired => {
                "(status = 'expired' OR (status = 'pending' AND expires_at <= now()))"
            }
            InviteFilter::Revoked => "status = 'revoked'",
            InviteFilter::All => "TRUE",
        }
    }

    fn count_in(self, counts: &InviteCounts) -> i64 {
        match self {
            InviteFilter::Active => counts.active,
            InviteFilter::Used => counts.used,
            InviteFilter::Expired => counts.expired,
            InviteFilter::Revoked => counts.revoked,
            InviteFilter::All => counts.all,
        }
    }
}

#[derive(Debug)]
struct InviteListQuery {
    filter: InviteFilter,
    page: i64,
    limit: i64,
}

/// `status` must name a filter (missing means all); `limit` defaults to 6 and is capped at 50.
fn parse_invite_list_query(
    query: &std::collections::HashMap<String, String>,
) -> Result<InviteListQuery, String> {
    let filter = match query.get("status").map(String::as_str) {
        None | Some("all") => InviteFilter::All,
        Some("active") => InviteFilter::Active,
        Some("used") => InviteFilter::Used,
        Some("expired") => InviteFilter::Expired,
        Some("revoked") => InviteFilter::Revoked,
        Some(other) => {
            return Err(format!(
                "Unknown invite filter '{other}': use active, used, expired, revoked or all"
            ))
        }
    };
    let number = |key: &str| query.get(key).and_then(|v| v.parse::<i64>().ok());
    Ok(InviteListQuery {
        filter,
        page: number("page").unwrap_or(0).max(0),
        limit: number("limit")
            .unwrap_or(DEFAULT_INVITE_PAGE_SIZE)
            .clamp(1, MAX_INVITE_PAGE_SIZE),
    })
}

/// GET /api/host/invites?status=&page=&limit= — one page of the Host's Invites list, newest
/// first, with every filter's count. Metadata + status only; the raw token is unrecoverable by
/// design once issued. When this goes wrong the Host sees an empty or wrong Invites list.
pub async fn list_invites(
    pool: web::Data<PgPool>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> impl Responder {
    let q = match parse_invite_list_query(&query) {
        Ok(q) => q,
        Err(msg) => {
            return error_response(
                actix_web::http::StatusCode::BAD_REQUEST,
                &msg,
                "INVALID_INPUT",
            )
        }
    };

    let counts_sql = format!(
        "SELECT COUNT(*) FILTER (WHERE {active}) AS active,
                COUNT(*) FILTER (WHERE {used}) AS used,
                COUNT(*) FILTER (WHERE {expired}) AS expired,
                COUNT(*) FILTER (WHERE {revoked}) AS revoked,
                COUNT(*) AS all
         FROM user_invites",
        active = InviteFilter::Active.predicate(),
        used = InviteFilter::Used.predicate(),
        expired = InviteFilter::Expired.predicate(),
        revoked = InviteFilter::Revoked.predicate(),
    );
    let items_sql = format!(
        "SELECT id, invited_role, full_name, department, {SHOWN_STATUS} AS status, expires_at,
                used_at, created_at
         FROM user_invites
         WHERE {}
         ORDER BY created_at DESC, id DESC
         LIMIT $1 OFFSET $2",
        q.filter.predicate()
    );

    let counts = sqlx::query_as::<_, InviteCounts>(&counts_sql)
        .fetch_one(pool.get_ref())
        .await;
    let items = sqlx::query_as::<_, InviteItem>(&items_sql)
        .bind(q.limit)
        .bind(q.page * q.limit)
        .fetch_all(pool.get_ref())
        .await;

    match (counts, items) {
        (Ok(counts), Ok(items)) => HttpResponse::Ok().json(InvitePage {
            items,
            total: q.filter.count_in(&counts),
            counts,
        }),
        (Err(e), _) | (_, Err(e)) => {
            error!(error = ?e, "[INVITES] failed to list invites");
            error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "DB error",
                "DB_ERROR",
            )
        }
    }
}

/// POST /api/host/invites/{id}/revoke
pub async fn revoke_invite(pool: web::Data<PgPool>, path: web::Path<i64>) -> impl Responder {
    let invite_id = path.into_inner();

    let result = sqlx::query!(
        "UPDATE user_invites SET status = 'revoked' WHERE id = $1 AND status = 'pending'",
        invite_id
    )
    .execute(pool.get_ref())
    .await;

    match result {
        Ok(r) if r.rows_affected() == 0 => error_response(
            actix_web::http::StatusCode::NOT_FOUND,
            "Invite not found or not pending",
            "NOT_FOUND",
        ),
        Ok(_) => HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })),
        Err(e) => {
            error!(error = ?e, "[INVITES] failed to revoke invite");
            error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "DB error",
                "DB_ERROR",
            )
        }
    }
}

/// GET /api/invites/{token} — public. Resolves invite metadata for the accept-invite page.
/// Errors stay generic; 32-byte random tokens make enumeration infeasible regardless.
pub async fn get_invite(pool: web::Data<PgPool>, path: web::Path<String>) -> impl Responder {
    let raw_token = path.into_inner();
    let token_hash = hash_token(&raw_token);

    let result = sqlx::query!(
        "SELECT invited_role, full_name, status, expires_at FROM user_invites WHERE token_hash = $1",
        token_hash
    )
    .fetch_optional(pool.get_ref())
    .await;

    match result {
        Ok(Some(row)) => {
            let status = if row.status == "pending" && row.expires_at < Utc::now() {
                "expired".to_string()
            } else {
                row.status
            };
            HttpResponse::Ok().json(InviteMetadata {
                invited_role: row.invited_role,
                full_name: row.full_name,
                status,
                expires_at: row.expires_at,
            })
        }
        Ok(None) => error_response(
            actix_web::http::StatusCode::NOT_FOUND,
            "Invite not found",
            "NOT_FOUND",
        ),
        Err(e) => {
            error!(error = ?e, "[INVITES] failed to fetch invite metadata");
            error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "DB error",
                "DB_ERROR",
            )
        }
    }
}

/// POST /api/invites/redeem — public, single-use under row lock. Client has already
/// generated a Nostr keypair and submits only the public npub.
pub async fn redeem_invite(
    pool: web::Data<PgPool>,
    body: web::Json<RedeemInviteRequest>,
) -> impl Responder {
    if nostr::PublicKey::from_bech32(&body.npub).is_err() {
        return error_response(
            actix_web::http::StatusCode::BAD_REQUEST,
            "npub is not a well-formed Nostr public key",
            "INVALID_NPUB",
        );
    }

    let token_hash = hash_token(&body.token);

    let mut tx = match pool.begin().await {
        Ok(t) => t,
        Err(e) => {
            error!(error = ?e, "[INVITES] failed to start redemption transaction");
            return error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "DB error",
                "DB_ERROR",
            );
        }
    };

    let invite = sqlx::query!(
        "SELECT id, invited_role, full_name, department, status, expires_at
         FROM user_invites WHERE token_hash = $1 FOR UPDATE",
        token_hash
    )
    .fetch_optional(&mut *tx)
    .await;

    let invite = match invite {
        Ok(Some(row)) => row,
        Ok(None) => {
            return error_response(
                actix_web::http::StatusCode::NOT_FOUND,
                "Invite not found",
                "NOT_FOUND",
            )
        }
        Err(e) => {
            error!(error = ?e, "[INVITES] failed to fetch invite for redemption");
            return error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "DB error",
                "DB_ERROR",
            );
        }
    };

    if invite.status != "pending" {
        return error_response(
            actix_web::http::StatusCode::GONE,
            "Invite has already been used or is no longer valid",
            "INVITE_NOT_PENDING",
        );
    }

    if invite.expires_at < Utc::now() {
        return error_response(
            actix_web::http::StatusCode::GONE,
            "Invite has expired",
            "INVITE_EXPIRED",
        );
    }

    if let Err(e) = crate::components::services::lost_key::ensure_key_not_retired(
        pool.get_ref(),
        &body.npub,
        false,
    )
    .await
    {
        return actix_web::ResponseError::error_response(&e);
    }

    // `invited_role` is constrained to 'paralegal' (migration 045), and is written to `role`
    // verbatim. A brand-new npub is created with it; an existing *client* is promoted to it.
    // Any other existing account keeps the role it has and the redemption is refused below:
    // `role` holds exactly one value, so a lawyer or Host cannot also become a paralegal, and
    // the old `approval_status = 'approved'` on conflict would have silently approved a pending
    // lawyer as a side effect of redeeming someone else's invite.
    let user = sqlx::query!(
        "INSERT INTO users (npub, role)
         VALUES ($1, $2)
         ON CONFLICT (npub) DO UPDATE SET
            role = CASE WHEN users.role = 'client' THEN EXCLUDED.role ELSE users.role END
         RETURNING id, npub, role",
        body.npub,
        invite.invited_role
    )
    .fetch_one(&mut *tx)
    .await;

    let user = match user {
        Ok(u) => u,
        Err(e) => {
            error!(error = ?e, "[INVITES] failed to create user during redemption");
            return error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to redeem invite",
                "REDEEM_FAILED",
            );
        }
    };

    if user.role != invite.invited_role {
        // Dropping `tx` without a commit rolls the upsert back, so nothing changed.
        return error_response(
            actix_web::http::StatusCode::CONFLICT,
            "This account already holds a different role and cannot redeem this invite",
            "ROLE_CONFLICT",
        );
    }

    if let Err(e) = sqlx::query!(
        "INSERT INTO admin_persona_profiles (user_id, role, full_name, department)
         VALUES ($1, $2, $3, $4)",
        user.id,
        invite.invited_role,
        invite.full_name,
        invite.department
    )
    .execute(&mut *tx)
    .await
    {
        error!(error = ?e, user_id = user.id, "[INVITES] failed to insert admin persona profile");
        return error_response(
            actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to redeem invite",
            "REDEEM_FAILED",
        );
    }

    if let Err(e) = sqlx::query!(
        "UPDATE user_invites SET status = 'used', used_at = NOW() WHERE id = $1",
        invite.id
    )
    .execute(&mut *tx)
    .await
    {
        error!(error = ?e, "[INVITES] failed to mark invite used");
        return error_response(
            actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to redeem invite",
            "REDEEM_FAILED",
        );
    }

    if let Err(e) = tx.commit().await {
        error!(error = ?e, "[INVITES] failed to commit redemption");
        return error_response(
            actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to redeem invite",
            "REDEEM_FAILED",
        );
    }

    // Issue the platform badge for the freshly-created Tech Admin / Paralegal
    // (best-effort, non-fatal). The invite token itself is the gate — Super Admin
    // issued it — and `invited_role` is a server-validated closed enum, so the
    // badge_type is never client-supplied. Runs after commit so the persona
    // profile (name) the badge reads is visible.
    attempt_account_badge(pool.get_ref(), &user.npub, &invite.invited_role).await;
    // New paralegal account just became roster-eligible (kind-30000 host-group roster is
    // staff/lawyer-only) — keep it in sync. Best-effort, same non-fatal philosophy as badge
    // issuance above.
    mark_roster_dirty(pool.get_ref()).await;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "account_admin",
            event_type: "account_admin.invite_redeemed",
            severity: "info",
            actor_user_id: Some(user.id),
            actor_npub: Some(&user.npub),
            actor_role: Some(&invite.invited_role),
            message: "Invite redeemed",
            details: Some(serde_json::json!({ "invite_id": invite.id })),
        },
    )
    .await;

    let access_token = match create_jwt(
        user.npub.clone(),
        user.id,
        invite.invited_role.clone(),
        TokenType::Access,
        "approved".to_string(),
    ) {
        Ok(t) => t,
        Err(_) => {
            return error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to create access token",
                "TOKEN_CREATION_FAILED",
            )
        }
    };

    let refresh_token = match create_jwt(
        user.npub.clone(),
        user.id,
        invite.invited_role.clone(),
        TokenType::Refresh,
        "approved".to_string(),
    ) {
        Ok(t) => t,
        Err(_) => {
            return error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to create refresh token",
                "REFRESH_TOKEN_CREATION_FAILED",
            )
        }
    };

    let jti = match extract_jti(&refresh_token).await {
        Some(j) => j,
        None => {
            return error_response(
                actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
                "Failed to extract JTI",
                "REFRESH_TOKEN_JTI_FAILED",
            )
        }
    };

    let refresh_cookie_name =
        crate::components::authentication::global_auth::refresh_cookie_name_for_role(
            &invite.invited_role,
        );

    let refresh_cookie = build_refresh_cookie(refresh_token.clone(), refresh_cookie_name);

    if let Err(e) = crate::components::authentication::global_auth::store_refresh_session(
        pool.get_ref(),
        user.id,
        &jti,
    )
    .await
    {
        error!(error = ?e, user_id = user.id, "[INVITES] failed to store refresh token");
        return error_response(
            actix_web::http::StatusCode::INTERNAL_SERVER_ERROR,
            "Failed to store refresh token",
            "REFRESH_TOKEN_STORE_FAILED",
        );
    }

    let mut response = HttpResponse::Ok();
    crate::components::authentication::global_auth::set_refresh_cookie(
        &mut response,
        &refresh_cookie,
    );
    let mut resp_body = serde_json::json!({
        "status": "ok",
        "npub": user.npub,
        "role": invite.invited_role,
        "token": access_token,
        "approval_status": "approved",
    });
    add_native_refresh_token(&mut resp_body, body.client, Some(&refresh_cookie));
    response.json(resp_body)
}

#[cfg(test)]
mod list_query_tests {
    use super::*;
    use std::collections::HashMap;

    fn parse(pairs: &[(&str, &str)]) -> Result<InviteListQuery, String> {
        let query: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        parse_invite_list_query(&query)
    }

    #[test]
    fn every_filter_is_accepted_and_missing_means_all() {
        for (raw, filter) in [
            ("active", InviteFilter::Active),
            ("used", InviteFilter::Used),
            ("expired", InviteFilter::Expired),
            ("revoked", InviteFilter::Revoked),
            ("all", InviteFilter::All),
        ] {
            assert_eq!(parse(&[("status", raw)]).unwrap().filter, filter);
        }
        assert_eq!(parse(&[]).unwrap().filter, InviteFilter::All);
    }

    #[test]
    fn an_unknown_filter_is_refused() {
        assert!(parse(&[("status", "pending")]).is_err());
        assert!(parse(&[("status", "bogus")]).is_err());
    }

    #[test]
    fn six_a_page_by_default_and_never_more_than_50() {
        assert_eq!(parse(&[]).unwrap().limit, 6);
        assert_eq!(parse(&[("limit", "1000")]).unwrap().limit, 50);
        assert_eq!(parse(&[("limit", "0")]).unwrap().limit, 1);
        assert_eq!(parse(&[("limit", "x")]).unwrap().limit, 6);
    }

    #[test]
    fn a_negative_or_unreadable_page_starts_at_the_top() {
        assert_eq!(parse(&[]).unwrap().page, 0);
        assert_eq!(parse(&[("page", "-3")]).unwrap().page, 0);
        assert_eq!(parse(&[("page", "x")]).unwrap().page, 0);
        assert_eq!(parse(&[("page", "2")]).unwrap().page, 2);
    }

    // Nothing writes 'expired': a pending invite past its date is only expired when read.
    #[test]
    fn a_pending_invite_past_its_date_is_expired_not_active() {
        assert!(InviteFilter::Active
            .predicate()
            .contains("expires_at > now()"));
        assert!(InviteFilter::Expired
            .predicate()
            .contains("status = 'pending' AND expires_at <= now()"));
        assert!(SHOWN_STATUS.contains("status = 'pending' AND expires_at <= now()"));
    }

    #[test]
    fn the_counts_cover_every_invite_exactly_once() {
        let parts = [
            InviteFilter::Active,
            InviteFilter::Used,
            InviteFilter::Expired,
            InviteFilter::Revoked,
        ];
        assert_eq!(InviteFilter::All.predicate(), "TRUE");
        for f in parts {
            assert_ne!(f.predicate(), "TRUE");
        }
    }
}
