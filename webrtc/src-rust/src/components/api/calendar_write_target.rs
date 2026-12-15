//! Lets a lawyer connect, check and disconnect the calendar MoreInLaw adds their bookings to. A
//! wrong address or password is refused with a clear message instead of failing later. This runs
//! when the lawyer connects or disconnects a calendar; they would report that they could not
//! connect it, or that their bookings are missing from it.
//!
//! The password is stored encrypted and never returned: the view carries the calendar's host and
//! the state of the connection, nothing else. Connecting tries the calendar once before saving,
//! so a typo is caught here. Every request acts on `claims.user_id` and nothing else, and only
//! an approved lawyer reaches it.

use std::time::Duration;

use actix_web::{http::StatusCode, middleware::from_fn, web, HttpResponse};
use calendar_sync::{CaldavTarget, Error as SyncError, WriteTarget};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row};
use tracing::{error, warn};

use crate::components::authentication::global_auth::bearer_auth_middleware;
use crate::components::authentication::lawyer_auth::require_approved_lawyer_role;
use crate::components::errors::ApiError;
use crate::components::services::calendar_writeback::{
    instance_host, open_credential, seal_credential, Credential,
};
use crate::components::services::message_crypto::load_key;
use crate::components::structs::auth::Claims;

const MAX_FIELD_CHARS: usize = 2048;
/// How long connecting waits for the calendar to answer before saying it can't be reached.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(
        web::scope("/calendar_write_target")
            .wrap(from_fn(require_approved_lawyer_role))
            .wrap(from_fn(bearer_auth_middleware))
            .route("", web::get().to(get_target))
            .route("", web::put().to(connect_target))
            .route("", web::delete().to(disconnect_target)),
    );
}

#[derive(Deserialize)]
pub struct ConnectTarget {
    /// The calendar's own CalDAV address, `https://…` (not the server's front page).
    pub url: String,
    pub username: String,
    /// An app password, not the account password where the provider offers one.
    pub password: String,
}

#[derive(Deserialize)]
pub struct DisconnectQuery {
    /// Also delete the events MoreInLaw wrote into the calendar. Off by default: the events
    /// stay, and MoreInLaw stops touching them.
    pub remove_events: Option<bool>,
}

/// What the lawyer sees. No address, username or password: only the host.
#[derive(Serialize)]
pub struct TargetView {
    pub connected: bool,
    pub kind: Option<String>,
    pub host: Option<String>,
    /// `active`, `paused` or `removing`.
    pub state: Option<String>,
    /// Why it is paused: `auth` (the calendar refused the saved sign-in) or `config`.
    pub paused_reason: Option<String>,
    pub last_ok_at: Option<DateTime<Utc>>,
    /// Short code of the last failed run. Null once a run succeeds.
    pub last_error: Option<String>,
}

impl TargetView {
    fn none() -> Self {
        Self {
            connected: false,
            kind: None,
            host: None,
            state: None,
            paused_reason: None,
            last_ok_at: None,
            last_error: None,
        }
    }
}

fn view(row: &sqlx::postgres::PgRow) -> TargetView {
    TargetView {
        connected: true,
        kind: Some(row.get("kind")),
        host: Some(row.get("target_host")),
        state: Some(row.get("state")),
        paused_reason: row.get("paused_reason"),
        last_ok_at: row.get("last_ok_at"),
        last_error: row.get("last_error"),
    }
}

const COLUMNS: &str = "kind, target_host, state, paused_reason, last_ok_at, last_error";

fn too_long(field: &str) -> ApiError {
    ApiError::BadRequest(format!("{field} must be 1 to {MAX_FIELD_CHARS} characters"))
}

fn in_bounds(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= MAX_FIELD_CHARS
}

/// `GET /api/calendar_write_target`: whether a calendar is connected and how it is doing.
pub async fn get_target(claims: Claims, pool: web::Data<PgPool>) -> Result<HttpResponse, ApiError> {
    let row = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM calendar_write_targets WHERE lawyer_id = $1"
    ))
    .bind(claims.user_id)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error reading the calendar write target");
        ApiError::Db(e)
    })?;
    Ok(HttpResponse::Ok().json(row.as_ref().map(view).unwrap_or_else(TargetView::none)))
}

/// Maps what the calendar answered to a message the lawyer can act on.
fn probe_error(e: &SyncError) -> ApiError {
    match e {
        SyncError::Target {
            status: Some(401 | 403),
        } => ApiError::ConflictWithCode(
            "The calendar refused that username and password.".into(),
            "calendar_auth_failed",
        ),
        SyncError::Target {
            status: Some(404 | 410),
        } => ApiError::ConflictWithCode(
            "No calendar was found at that address.".into(),
            "calendar_not_found",
        ),
        SyncError::Target { status: None } => ApiError::Coded {
            status: StatusCode::BAD_GATEWAY,
            code: "calendar_unreachable",
            message: "Could not reach that calendar. Check the address and try again.".into(),
        },
        _ => ApiError::ConflictWithCode(
            "That address did not answer like a CalDAV calendar.".into(),
            "calendar_unsupported",
        ),
    }
}

/// `PUT /api/calendar_write_target`: connects a calendar, or reconnects it after the saved
/// sign-in stopped working. The calendar is tried once first; nothing is saved if it refuses.
pub async fn connect_target(
    claims: Claims,
    pool: web::Data<PgPool>,
    body: web::Json<ConnectTarget>,
) -> Result<HttpResponse, ApiError> {
    for (name, value) in [
        ("url", &body.url),
        ("username", &body.username),
        ("password", &body.password),
    ] {
        if !in_bounds(value) {
            return Err(too_long(name));
        }
    }
    let url = body.url.trim().to_owned();
    let target = CaldavTarget::new(&url, body.username.trim(), &body.password).map_err(|_| {
        ApiError::Coded {
            status: StatusCode::BAD_REQUEST,
            code: "unsafe_url",
            message: "url must be a public https:// calendar address".into(),
        }
    })?;
    let host = target.host().unwrap_or_default().to_owned();

    let instance = std::env::var("HOST_ORG_URL")
        .ok()
        .and_then(|u| instance_host(&u))
        .ok_or_else(|| {
            error!("calendar write target: no usable HOST_ORG_URL");
            ApiError::ServiceUnavailable("Calendar sync is not configured on this server".into())
        })?;
    let key = load_key().map_err(|_| {
        error!("calendar write target: encryption key unavailable");
        ApiError::ServiceUnavailable("Calendar sync is not configured on this server".into())
    })?;

    match tokio::time::timeout(PROBE_TIMEOUT, target.list_ours(&instance, Utc::now())).await {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => return Err(probe_error(&e)),
        Err(_) => return Err(probe_error(&SyncError::Target { status: None })),
    }

    let credential = Credential {
        url: url.clone(),
        username: body.username.trim().to_owned(),
        password: body.password.clone(),
    };
    let sealed = seal_credential(&key, &credential).map_err(|_| {
        error!("calendar write target: could not encrypt the credential");
        ApiError::Internal("could not store the calendar sign-in".into())
    })?;

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "DB error starting the calendar connect");
        ApiError::Db(e)
    })?;
    // Events written into a different calendar are not this one's: keeping their mappings would
    // read every one of them as "deleted by the firm". Reconnecting the same calendar after a
    // pause keeps them.
    let previous: Option<Vec<u8>> = sqlx::query_scalar(
        "SELECT credential_enc FROM calendar_write_targets WHERE lawyer_id = $1 FOR UPDATE",
    )
    .bind(claims.user_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error reading the calendar write target");
        ApiError::Db(e)
    })?;
    let same_calendar = previous
        .and_then(|blob| open_credential(&key, &blob).ok())
        .is_some_and(|old| old.url == url);

    let row = sqlx::query(&format!(
        "INSERT INTO calendar_write_targets (lawyer_id, kind, credential_enc, target_host) \
         VALUES ($1, 'caldav', $2, $3) \
         ON CONFLICT (lawyer_id) DO UPDATE SET \
             credential_enc = EXCLUDED.credential_enc, target_host = EXCLUDED.target_host, \
             state = 'active', paused_reason = NULL, last_error = NULL, \
             last_attempt_at = NULL, wanted_at = now() \
         RETURNING id, {COLUMNS}"
    ))
    .bind(claims.user_id)
    .bind(&sealed)
    .bind(&host)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| match &e {
        sqlx::Error::Database(db) if db.code().as_deref() == Some("23503") => {
            ApiError::BadRequest("Set up your lawyer profile before connecting a calendar".into())
        }
        _ => {
            error!(error = ?e, "DB error saving the calendar write target");
            ApiError::Db(e)
        }
    })?;
    if !same_calendar {
        let id: i64 = row.get("id");
        sqlx::query("DELETE FROM calendar_written_events WHERE target_id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(|e| {
                error!(error = ?e, "DB error clearing old calendar mappings");
                ApiError::Db(e)
            })?;
    }
    tx.commit().await.map_err(|e| {
        error!(error = ?e, "DB error committing the calendar connect");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(view(&row)))
}

/// `DELETE /api/calendar_write_target`: stops writing. With `?remove_events=true` the events
/// MoreInLaw wrote are deleted from the calendar first, by the worker within a minute or so;
/// without it they stay and MoreInLaw never touches them again.
pub async fn disconnect_target(
    claims: Claims,
    pool: web::Data<PgPool>,
    query: web::Query<DisconnectQuery>,
) -> Result<HttpResponse, ApiError> {
    let affected = if query.remove_events.unwrap_or(false) {
        sqlx::query(
            "UPDATE calendar_write_targets \
             SET state = 'removing', paused_reason = NULL, wanted_at = now() \
             WHERE lawyer_id = $1",
        )
        .bind(claims.user_id)
        .execute(pool.get_ref())
        .await
    } else {
        sqlx::query("DELETE FROM calendar_write_targets WHERE lawyer_id = $1")
            .bind(claims.user_id)
            .execute(pool.get_ref())
            .await
    }
    .map_err(|e| {
        warn!(error = ?e, "DB error disconnecting the calendar");
        ApiError::Db(e)
    })?
    .rows_affected();
    if affected == 0 {
        return Err(ApiError::NotFound("No calendar is connected".into()));
    }
    Ok(HttpResponse::NoContent().finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A pool that never connects: every check that runs before the first query is testable
    /// without a database.
    fn lazy_pool() -> web::Data<PgPool> {
        web::Data::new(
            sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://nobody@127.0.0.1:1/none")
                .unwrap(),
        )
    }

    fn claims() -> Claims {
        Claims {
            sub: "npub-test".into(),
            user_id: 1,
            role: "lawyer".into(),
            token_type: "access".into(),
            jti: None,
            approval_status: "approved".into(),
            exp: 0,
        }
    }

    #[actix_web::test]
    async fn put_refuses_a_non_https_url() {
        for url in [
            "http://cal.example.com/dav/",
            "https://127.0.0.1/dav/",
            "https://user:pw@cal.example.com/dav/",
        ] {
            let err = connect_target(
                claims(),
                lazy_pool(),
                web::Json(ConnectTarget {
                    url: url.into(),
                    username: "u".into(),
                    password: "p".into(),
                }),
            )
            .await
            .unwrap_err();
            assert!(
                matches!(
                    &err,
                    ApiError::Coded {
                        code: "unsafe_url",
                        ..
                    }
                ),
                "{url}: {err:?}"
            );
        }
    }

    #[actix_web::test]
    async fn put_refuses_empty_fields() {
        let err = connect_target(
            claims(),
            lazy_pool(),
            web::Json(ConnectTarget {
                url: "https://cal.example.com/dav/".into(),
                username: " ".into(),
                password: "p".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[test]
    fn the_view_has_no_credential_fields() {
        let json = serde_json::to_value(TargetView {
            connected: true,
            kind: Some("caldav".into()),
            host: Some("cal.example.com".into()),
            state: Some("active".into()),
            paused_reason: None,
            last_ok_at: None,
            last_error: None,
        })
        .unwrap();
        let keys: Vec<&String> = json.as_object().unwrap().keys().collect();
        for secret in ["url", "username", "password", "credential"] {
            assert!(!keys.iter().any(|k| k.contains(secret)), "{secret}");
        }
    }

    #[test]
    fn what_the_calendar_answered_becomes_a_message_to_act_on() {
        let code = |s: Option<u16>| match probe_error(&SyncError::Target { status: s }) {
            ApiError::ConflictWithCode(_, c) => c,
            ApiError::Coded { code, .. } => code,
            _ => "other",
        };
        assert_eq!(code(Some(401)), "calendar_auth_failed");
        assert_eq!(code(Some(404)), "calendar_not_found");
        assert_eq!(code(None), "calendar_unreachable");
        assert_eq!(code(Some(405)), "calendar_unsupported");
    }
}
