//! Lets a lawyer share one link into their video room that anyone can open, no sign-up needed. Each
//! guest knocks and is admitted by the lawyer, can rejoin within 15 minutes after a reload, and is
//! signed out on leaving. Fails as "This link has expired" or "no longer works", or, while a client
//! who paid is booked in the room, as "This consultation is private to the client who booked it".
//! This runs when a lawyer makes, lists or cancels the link, or a guest opens it, pings or leaves.

use actix_web::{web, HttpResponse};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use sqlx::{PgPool, Row};
use tracing::{error, info};

use crate::components::authentication::global_auth::{create_jwt, verify_challenge};
use crate::components::authentication::room_auth::current_paid_booking;
use crate::components::enums::auth::TokenType;
use crate::components::errors::ApiError;
use crate::components::services::guest_link::{
    clean_display_name, decide_redeem, guest_may_stay, hash_token, link_lifetime_hours, new_token,
    LinkFacts, Redeem, Refusal, SessionFacts, REJOIN_WINDOW_MINUTES,
};
use crate::components::structs::auth::{ChallengeStore, Claims, VerifyLoginRequest};

pub const GUEST_ROLE: &str = "guest";

fn refused(r: Refusal) -> ApiError {
    ApiError::Coded {
        status: actix_web::http::StatusCode::GONE,
        code: r.code(),
        message: r.message().into(),
    }
}

fn db(e: sqlx::Error) -> ApiError {
    error!(error = ?e, "[guest-link] database error");
    ApiError::Db(e)
}

fn link_facts(row: &sqlx::postgres::PgRow) -> LinkFacts {
    LinkFacts {
        expires_at: row.get("expires_at"),
        closed: row.get::<Option<DateTime<Utc>>, _>("closed_at").is_some(),
    }
}

fn session_facts(row: &sqlx::postgres::PgRow) -> SessionFacts {
    SessionFacts {
        last_seen_at: row.get("s_last_seen_at"),
        closed: row.get::<Option<DateTime<Utc>>, _>("s_closed_at").is_some(),
    }
}

#[derive(Deserialize)]
pub struct CreateGuestLink {
    pub expires_in_hours: i64,
}

/// POST /api/guest_links — the token is returned once and only its hash is kept.
pub async fn create_guest_link(
    claims: Claims,
    pool: web::Data<PgPool>,
    body: web::Json<CreateGuestLink>,
) -> Result<HttpResponse, ApiError> {
    let hours = link_lifetime_hours(body.expires_in_hours)
        .ok_or_else(|| ApiError::BadRequest("expires_in_hours must be 1, 24 or 168".into()))?;
    // A paid consultation holds only its client and the lawyer. A link made earlier stops
    // working too: its guest is refused at the door by `room_access`.
    if current_paid_booking(pool.get_ref(), claims.user_id)
        .await?
        .is_some()
    {
        return Err(ApiError::ConflictWithCode(
            "This consultation is private to the client who booked it. Guest links are off until it ends."
                .into(),
            "PAID_SESSION_PRIVATE",
        ));
    }
    let token = new_token();
    let row = sqlx::query(
        "INSERT INTO room_guest_links (room_id, token_hash, created_by, expires_at)
         SELECT room_id, $2, $1, now() + make_interval(hours => $3::int)
         FROM rooms WHERE room_id = $1
         RETURNING id, expires_at",
    )
    .bind(claims.user_id)
    .bind(hash_token(&token))
    .bind(hours as i32)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(db)?
    .ok_or_else(|| ApiError::NotFound("You have no room yet.".into()))?;
    let id: i64 = row.get("id");
    info!(
        link_id = id,
        room_id = claims.user_id,
        hours,
        "[guest-link] created"
    );
    Ok(HttpResponse::Created().json(json!({
        "id": id,
        "token": token,
        "path": format!("/join/{token}"),
        "expires_at": row.get::<DateTime<Utc>, _>("expires_at"),
    })))
}

/// GET /api/guest_links — the caller's links that can still be used, newest first. An expired
/// link stays while a guest is inside, or the lawyer could no longer cancel it to sign them out.
pub async fn list_guest_links(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    let rows = sqlx::query(
        "SELECT l.id, l.created_at, l.expires_at,
                (SELECT count(*) FROM room_guest_sessions s
                  WHERE s.link_id = l.id AND s.closed_at IS NULL
                    AND s.last_seen_at > now() - make_interval(mins => $2::int)) AS guests_inside
         FROM room_guest_links l
         WHERE l.room_id = $1 AND l.closed_at IS NULL
           AND (l.expires_at > now() OR EXISTS (
                SELECT 1 FROM room_guest_sessions s
                 WHERE s.link_id = l.id AND s.closed_at IS NULL
                   AND s.last_seen_at > now() - make_interval(mins => $2::int)))
         ORDER BY l.created_at DESC LIMIT 50",
    )
    .bind(claims.user_id)
    .bind(REJOIN_WINDOW_MINUTES as i32)
    .fetch_all(pool.get_ref())
    .await
    .map_err(db)?;
    let links: Vec<_> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<i64, _>("id"),
                "created_at": r.get::<DateTime<Utc>, _>("created_at"),
                "expires_at": r.get::<DateTime<Utc>, _>("expires_at"),
                "guests_inside": r.get::<i64, _>("guests_inside"),
            })
        })
        .collect();
    Ok(HttpResponse::Ok().json(json!({ "links": links })))
}

/// DELETE /api/guest_links/{id} — only the room's own lawyer can cancel it; every guest inside
/// is signed out with it.
pub async fn revoke_guest_link(
    claims: Claims,
    pool: web::Data<PgPool>,
    path: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let id = path.into_inner();
    let closed = sqlx::query(
        "UPDATE room_guest_links SET closed_at = now(), closed_reason = 'revoked'
         WHERE id = $1 AND room_id = $2 AND closed_at IS NULL
         RETURNING id",
    )
    .bind(id)
    .bind(claims.user_id)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(db)?;
    if closed.is_none() {
        return Err(ApiError::NotFound("No open link with that id.".into()));
    }
    close_sessions_of_links(pool.get_ref(), &[id], "revoked")
        .await
        .map_err(db)?;
    Ok(HttpResponse::NoContent().finish())
}

#[derive(Deserialize)]
pub struct RedeemGuestLink {
    pub token: String,
    #[serde(default)]
    pub display_name: String,
    /// The throwaway key's signed challenge, exactly as a normal login sends it.
    pub login: VerifyLoginRequest,
}

/// POST /api/guest/redeem — no bearer: the signed challenge proves the throwaway key, the
/// token proves the link. Locked row, so two people opening it at once cannot both win.
pub async fn redeem_guest_link(
    pool: web::Data<PgPool>,
    store: web::Data<ChallengeStore>,
    body: web::Json<RedeemGuestLink>,
) -> Result<HttpResponse, ApiError> {
    verify_challenge(&store, &body.login).await?;
    let npub = body.login.npub.clone();
    let mut tx = pool.begin().await.map_err(db)?;
    let row = sqlx::query(
        "SELECT id, room_id, expires_at, closed_at
         FROM room_guest_links WHERE token_hash = $1 FOR UPDATE",
    )
    .bind(hash_token(body.token.trim()))
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(|| refused(Refusal::Closed))?;
    let link_id: i64 = row.get("id");
    let room_id: i32 = row.get("room_id");
    let now = Utc::now();

    let session = sqlx::query(
        "SELECT guest_user_id, last_seen_at AS s_last_seen_at, closed_at AS s_closed_at
         FROM room_guest_sessions WHERE link_id = $1 AND guest_npub = $2",
    )
    .bind(link_id)
    .bind(&npub)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;

    let user_id = match decide_redeem(
        &link_facts(&row),
        session.as_ref().map(session_facts).as_ref(),
        now,
    ) {
        Err(r) => return Err(refused(r)),
        Ok(Redeem::Rejoin) => {
            let user_id = session
                .as_ref()
                .and_then(|s| s.get::<Option<i32>, _>("guest_user_id"))
                .ok_or_else(|| refused(Refusal::Closed))?;
            sqlx::query(
                "UPDATE room_guest_sessions SET last_seen_at = now()
                 WHERE link_id = $1 AND guest_npub = $2",
            )
            .bind(link_id)
            .bind(&npub)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            user_id
        }
        Ok(Redeem::FirstUse) => {
            let user_id: i32 = sqlx::query_scalar(
                "INSERT INTO users (npub, role) VALUES ($1, 'guest') RETURNING id",
            )
            .bind(&npub)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| {
                // A key that already has an account is not a throwaway one.
                if format!("{e:?}").contains("unique") {
                    ApiError::Conflict("Use a new guest key for this link.".into())
                } else {
                    db(e)
                }
            })?;
            sqlx::query(
                "INSERT INTO room_guest_sessions (link_id, guest_user_id, guest_npub)
                 VALUES ($1, $2, $3)",
            )
            .bind(link_id)
            .bind(user_id)
            .bind(&npub)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            user_id
        }
    };
    tx.commit().await.map_err(db)?;

    let token = create_jwt(
        npub.clone(),
        user_id,
        GUEST_ROLE.into(),
        TokenType::Access,
        "approved".into(),
    )
    .map_err(|e| ApiError::Internal(format!("could not sign the guest session: {e}")))?;
    info!(link_id, room_id, user_id, "[guest-link] redeemed");
    Ok(HttpResponse::Ok().json(json!({
        "token": token,
        "room_id": room_id,
        "npub": npub,
        "display_name": clean_display_name(&body.display_name),
    })))
}

/// POST /api/guest/renew — the guest page's one-minute ping. Keeps the 15-minute window open
/// and hands back a fresh session; once the window has lapsed the guest's visit is over.
pub async fn renew_guest_session(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    if claims.role != GUEST_ROLE {
        return Err(ApiError::Forbidden(
            "Only a guest session can be renewed here.".into(),
        ));
    }
    let row = sqlx::query(
        "SELECT s.id AS session_id, l.room_id, l.expires_at, l.closed_at,
                s.last_seen_at AS s_last_seen_at, s.closed_at AS s_closed_at
         FROM room_guest_sessions s JOIN room_guest_links l ON l.id = s.link_id
         WHERE s.guest_user_id = $1 ORDER BY s.id DESC LIMIT 1",
    )
    .bind(claims.user_id)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(db)?
    .ok_or_else(|| refused(Refusal::Closed))?;
    let session_id: i64 = row.get("session_id");
    if !guest_may_stay(&link_facts(&row), &session_facts(&row), Utc::now()) {
        close_guest_visit(pool.get_ref(), claims.user_id, "left")
            .await
            .map_err(db)?;
        return Err(refused(Refusal::Closed));
    }
    sqlx::query("UPDATE room_guest_sessions SET last_seen_at = now() WHERE id = $1")
        .bind(session_id)
        .execute(pool.get_ref())
        .await
        .map_err(db)?;
    let token = create_jwt(
        claims.sub.clone(),
        claims.user_id,
        GUEST_ROLE.into(),
        TokenType::Access,
        "approved".into(),
    )
    .map_err(|e| ApiError::Internal(format!("could not sign the guest session: {e}")))?;
    Ok(HttpResponse::Ok().json(json!({ "token": token, "room_id": row.get::<i32, _>("room_id") })))
}

/// POST /api/guest/leave — the guest pressed Leave: their visit ends and the throwaway account
/// is switched off. Leaving twice is harmless.
pub async fn leave_guest_session(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    if claims.role != GUEST_ROLE {
        return Err(ApiError::Forbidden(
            "Only a guest session can leave here.".into(),
        ));
    }
    close_guest_visit(pool.get_ref(), claims.user_id, "left")
        .await
        .map_err(db)?;
    Ok(HttpResponse::NoContent().finish())
}

/// Whether a guest account may use `room_id` right now: its link is for that room and its visit
/// is open and inside the rejoin window.
pub async fn guest_may_use_room(
    pool: &PgPool,
    claims: &Claims,
    room_id: i32,
) -> Result<bool, ApiError> {
    let row = sqlx::query(
        "SELECT l.expires_at, l.closed_at,
                s.last_seen_at AS s_last_seen_at, s.closed_at AS s_closed_at
         FROM room_guest_sessions s JOIN room_guest_links l ON l.id = s.link_id
         WHERE s.guest_user_id = $1 AND l.room_id = $2 ORDER BY s.id DESC LIMIT 1",
    )
    .bind(claims.user_id)
    .bind(room_id)
    .fetch_optional(pool)
    .await
    .map_err(db)?;
    Ok(row.is_some_and(|r| guest_may_stay(&link_facts(&r), &session_facts(&r), Utc::now())))
}

/// Ending a session closes every guest link of the room and signs out its guests, so none can
/// be reused afterwards.
pub async fn close_room_guest_links(pool: &PgPool, room_id: i32) -> Result<(), sqlx::Error> {
    let ids: Vec<i64> = sqlx::query_scalar(
        "UPDATE room_guest_links SET closed_at = now(), closed_reason = 'session_ended'
         WHERE room_id = $1 AND closed_at IS NULL RETURNING id",
    )
    .bind(room_id)
    .fetch_all(pool)
    .await?;
    close_sessions_of_links(pool, &ids, "session_ended").await
}

async fn close_sessions_of_links(
    pool: &PgPool,
    link_ids: &[i64],
    reason: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH closed AS (
             UPDATE room_guest_sessions SET closed_at = now(), closed_reason = $2
             WHERE link_id = ANY($1) AND closed_at IS NULL RETURNING guest_user_id)
         UPDATE users SET deactivated_at = now()
         WHERE id IN (SELECT guest_user_id FROM closed) AND role = 'guest'",
    )
    .bind(link_ids)
    .bind(reason)
    .execute(pool)
    .await?;
    Ok(())
}

async fn close_guest_visit(pool: &PgPool, user_id: i32, reason: &str) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE room_guest_sessions SET closed_at = now(), closed_reason = $2
         WHERE guest_user_id = $1 AND closed_at IS NULL",
    )
    .bind(user_id)
    .bind(reason)
    .execute(pool)
    .await?;
    sqlx::query("UPDATE users SET deactivated_at = now() WHERE id = $1 AND role = 'guest'")
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(())
}
