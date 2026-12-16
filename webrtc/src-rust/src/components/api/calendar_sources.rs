//! `/api/calendar_sources`: a lawyer connects the calendar they already keep (an ICS link from
//! Google Calendar or Outlook, or a CSV or JSON link from the firm's website), lists what is
//! connected, and removes it.
//! The `external_calendar` worker reads each source into `external_blocks`, which the calendar
//! endpoints then return as unavailable time.
//!
//! The link is a secret: it is encrypted before it is stored, never returned (only its host
//! is), and never logged. A source is only ever read from the lawyer's own link, never from one
//! the server is told to fetch on someone else's behalf, so every request acts on
//! `claims.user_id` and nothing else.

use actix_web::{http::StatusCode, middleware::from_fn, web, HttpResponse};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row};
use tracing::error;

use crate::components::authentication::global_auth::bearer_auth_middleware;
use crate::components::errors::ApiError;
use crate::components::services::external_calendar::{link_host, open_link, seal_link};
use crate::components::services::message_crypto::load_key;
use crate::components::structs::auth::Claims;
use crate::components::structs::roles::is_host_role;

/// Calendars one lawyer may connect. Bounds the work the worker does for one person.
const MAX_SOURCES_PER_LAWYER: i64 = 5;
const MAX_LINK_CHARS: usize = 2048;
const MAX_LABEL_CHARS: usize = 60;
const DEFAULT_LABEL: &str = "Calendar";

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(
        web::scope("/calendar_sources")
            .wrap(from_fn(bearer_auth_middleware))
            .route("", web::get().to(list_sources))
            .route("", web::post().to(create_source))
            .route("/{id}", web::delete().to(delete_source)),
    );
}

#[derive(Deserialize)]
pub struct CreateSource {
    /// The calendar's link, `https://…`.
    pub url: String,
    /// `ics` (the default), `csv` or `json`: which reader the worker uses. Fixed once created.
    pub format: Option<String>,
    /// What the lawyer calls it, shown on its blocks. Defaults to "Calendar".
    pub label: Option<String>,
    /// IANA zone for event times that carry none, e.g. `Asia/Manila`. Defaults to UTC.
    pub timezone: Option<String>,
    /// `busy` (times only, the default) or `full` (also title and meeting link).
    pub detail: Option<String>,
}

/// What the lawyer sees of a source. There is no link here, only its host.
#[derive(Serialize)]
pub struct SourceView {
    pub id: i64,
    pub label: String,
    /// The link's host (`calendar.google.com`); the path and query are the secret.
    pub host: Option<String>,
    pub timezone: String,
    pub detail: String,
    /// `ics`, `csv` or `json`.
    pub format: String,
    pub enabled: bool,
    pub last_attempt_at: Option<DateTime<Utc>>,
    /// Last fully successful read. A "last synced" warning is computed from this.
    pub last_ok_at: Option<DateTime<Utc>>,
    /// Short code of the last failed run: `unreachable`, `http`, `invalid`, `too_large`,
    /// `unsafe_url`, `storage` or `config`. Null once a run succeeds.
    pub last_error: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Strips control characters, trims, and enforces 1..=60 characters. Empty becomes the default.
fn clean_label(raw: Option<&str>) -> Result<String, ApiError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_LABEL.to_string());
    };
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    let cleaned = cleaned.trim();
    match cleaned.chars().count() {
        0 => Ok(DEFAULT_LABEL.to_string()),
        n if n > MAX_LABEL_CHARS => Err(ApiError::BadRequest(format!(
            "label must be at most {MAX_LABEL_CHARS} characters"
        ))),
        _ => Ok(cleaned.to_string()),
    }
}

fn clean_detail(raw: Option<&str>) -> Result<&'static str, ApiError> {
    match raw.map(str::trim) {
        None | Some("") | Some("busy") => Ok("busy"),
        Some("full") => Ok("full"),
        Some(_) => Err(ApiError::BadRequest(
            "detail must be \"busy\" or \"full\"".into(),
        )),
    }
}

fn clean_format(raw: Option<&str>) -> Result<&'static str, ApiError> {
    match raw.map(str::trim) {
        None | Some("") | Some("ics") => Ok("ics"),
        Some("csv") => Ok("csv"),
        Some("json") => Ok("json"),
        Some(_) => Err(ApiError::BadRequest(
            "format must be \"ics\", \"csv\" or \"json\"".into(),
        )),
    }
}

fn clean_timezone(raw: Option<&str>) -> Result<String, ApiError> {
    let name = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("UTC");
    calendar_sync::mapping::parse_tz(name)
        .map(|_| name.to_string())
        .map_err(|_| {
            ApiError::BadRequest("timezone must be an IANA name such as Asia/Manila".into())
        })
}

/// Refuses anything that is not a public `https://` calendar address. The same rules run again
/// every time the worker fetches, so this is for a clear message now, not the only defence.
fn clean_link(raw: &str) -> Result<String, ApiError> {
    let link = raw.trim();
    if link.is_empty() || link.chars().count() > MAX_LINK_CHARS {
        return Err(ApiError::BadRequest(format!(
            "url must be 1 to {MAX_LINK_CHARS} characters"
        )));
    }
    calendar_sync::check_url(link).map_err(|_| {
        ApiError::BadRequest(
            "url must be a public https:// calendar address (for Google Calendar, the secret \
             address in iCal format; for CSV or JSON, the address of the file)"
                .into(),
        )
    })?;
    Ok(link.to_string())
}

async fn require_calendar_owner(pool: &PgPool, user_id: i32) -> Result<(), ApiError> {
    let role: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = $1")
        .bind(user_id)
        .fetch_optional(pool)
        .await
        .map_err(|e| {
            error!(error = ?e, "DB error reading role for calendar sources");
            ApiError::Db(e)
        })?;
    if role.as_deref().is_some_and(may_connect_calendar) {
        Ok(())
    } else {
        Err(ApiError::Forbidden(
            "Your account can't connect a calendar".into(),
        ))
    }
}

/// Who may connect a calendar: a lawyer (blocks their bookings), and the Host and paralegals
/// (shown in their own Calendar tab only). A client has nothing to connect.
fn may_connect_calendar(role: &str) -> bool {
    matches!(role, "lawyer" | "paralegal") || is_host_role(role)
}

fn view(row: &sqlx::postgres::PgRow, host: Option<String>) -> SourceView {
    SourceView {
        id: row.get("id"),
        label: row.get("label"),
        host,
        timezone: row.get("fallback_tz"),
        detail: row.get("detail_level"),
        format: row.get("kind"),
        enabled: row.get("enabled"),
        last_attempt_at: row.get("last_attempt_at"),
        last_ok_at: row.get("last_ok_at"),
        last_error: row.get("last_error"),
        created_at: row.get("created_at"),
    }
}

const COLUMNS: &str = "id, label, url_enc, fallback_tz, detail_level, kind, enabled, \
                       last_attempt_at, last_ok_at, last_error, created_at";

/// `GET /api/calendar_sources`: the signed-in lawyer's connected calendars.
pub async fn list_sources(
    claims: Claims,
    pool: web::Data<PgPool>,
) -> Result<HttpResponse, ApiError> {
    require_calendar_owner(pool.get_ref(), claims.user_id).await?;
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM calendar_sources WHERE lawyer_id = $1 ORDER BY id"
    ))
    .bind(claims.user_id)
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "DB error listing calendar sources");
        ApiError::Db(e)
    })?;

    let key = load_key().ok();
    let sources: Vec<SourceView> = rows
        .iter()
        .map(|row| {
            let host = key
                .as_ref()
                .and_then(|k| open_link(k, &row.get::<Vec<u8>, _>("url_enc")).ok())
                .and_then(|link| link_host(&link));
            view(row, host)
        })
        .collect();
    Ok(HttpResponse::Ok().json(sources))
}

/// `POST /api/calendar_sources`: connects a calendar. Nothing is fetched here; the worker reads
/// it within a minute, so a link that doesn't work shows up as `last_error` on the list.
pub async fn create_source(
    claims: Claims,
    pool: web::Data<PgPool>,
    body: web::Json<CreateSource>,
) -> Result<HttpResponse, ApiError> {
    require_calendar_owner(pool.get_ref(), claims.user_id).await?;

    let link = clean_link(&body.url)?;
    let label = clean_label(body.label.as_deref())?;
    let timezone = clean_timezone(body.timezone.as_deref())?;
    let detail = clean_detail(body.detail.as_deref())?;
    let format = clean_format(body.format.as_deref())?;

    let key = load_key().map_err(|_| {
        error!("calendar sources: encryption key unavailable");
        ApiError::ServiceUnavailable("Calendar sync is not configured on this server".into())
    })?;
    let url_enc = seal_link(&key, &link).map_err(|_| {
        error!("calendar sources: could not encrypt a link");
        ApiError::Internal("could not store the calendar link".into())
    })?;

    // The count is in the INSERT, so two quick requests can't both slip past a separate check.
    let row = sqlx::query(&format!(
        "INSERT INTO calendar_sources (lawyer_id, label, url_enc, fallback_tz, detail_level, kind) \
         SELECT $1, $2, $3, $4, $5, $7 \
         WHERE (SELECT count(*) FROM calendar_sources WHERE lawyer_id = $1) < $6 \
         RETURNING {COLUMNS}"
    ))
    .bind(claims.user_id)
    .bind(&label)
    .bind(&url_enc)
    .bind(&timezone)
    .bind(detail)
    .bind(MAX_SOURCES_PER_LAWYER)
    .bind(format)
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| match &e {
        // The owner's account no longer exists.
        sqlx::Error::Database(db) if db.code().as_deref() == Some("23503") => {
            ApiError::BadRequest("Your account was not found; sign in again".into())
        }
        _ => {
            error!(error = ?e, "DB error creating a calendar source");
            ApiError::Db(e)
        }
    })?
    .ok_or_else(|| ApiError::Coded {
        status: StatusCode::CONFLICT,
        code: "calendar_limit",
        message: format!("You can connect up to {MAX_SOURCES_PER_LAWYER} calendars"),
    })?;

    Ok(HttpResponse::Created().json(view(&row, link_host(&link))))
}

/// `DELETE /api/calendar_sources/{id}`: disconnects a calendar and removes its blocks. Someone
/// else's id answers 404, the same as one that doesn't exist.
pub async fn delete_source(
    claims: Claims,
    pool: web::Data<PgPool>,
    path: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    require_calendar_owner(pool.get_ref(), claims.user_id).await?;
    let removed = sqlx::query("DELETE FROM calendar_sources WHERE id = $1 AND lawyer_id = $2")
        .bind(path.into_inner())
        .bind(claims.user_id)
        .execute(pool.get_ref())
        .await
        .map_err(|e| {
            error!(error = ?e, "DB error deleting a calendar source");
            ApiError::Db(e)
        })?
        .rows_affected();
    if removed == 0 {
        return Err(ApiError::NotFound("Calendar not found".into()));
    }
    Ok(HttpResponse::NoContent().finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lawyers_the_host_and_paralegals_may_connect_a_calendar() {
        for role in ["lawyer", "host", "paralegal"] {
            assert!(may_connect_calendar(role), "{role}");
        }
        for role in ["client", "tech", "guest", "super_admin", ""] {
            assert!(!may_connect_calendar(role), "{role}");
        }
    }

    #[test]
    fn clean_format_accepts_ics_csv_json_and_defaults_to_ics() {
        assert_eq!(clean_format(None).unwrap(), "ics");
        assert_eq!(clean_format(Some(" ")).unwrap(), "ics");
        assert_eq!(clean_format(Some("csv")).unwrap(), "csv");
        assert_eq!(clean_format(Some(" json ")).unwrap(), "json");
    }

    #[test]
    fn clean_format_rejects_other() {
        assert!(clean_format(Some("xlsx")).is_err());
        assert!(clean_format(Some("ICS")).is_err());
    }

    #[test]
    fn links_must_be_public_https() {
        assert!(
            clean_link("https://calendar.google.com/calendar/ical/x/private-1/basic.ics").is_ok()
        );
        for bad in [
            "",
            "   ",
            "http://calendar.google.com/x.ics",
            "https://127.0.0.1/x.ics",
            "https://169.254.169.254/latest/meta-data/",
            "https://localhost/x.ics",
            "https://user:pw@calendar.google.com/x.ics",
            "file:///etc/passwd",
        ] {
            assert!(clean_link(bad).is_err(), "{bad:?} must be refused");
        }
        let long = format!("https://cal.example.com/{}", "a".repeat(MAX_LINK_CHARS));
        assert!(clean_link(&long).is_err());
    }

    #[test]
    fn a_refused_link_is_not_echoed_back() {
        let msg = match clean_link("https://user:topsecret@127.0.0.1/private.ics") {
            Err(ApiError::BadRequest(m)) => m,
            other => panic!("expected BadRequest, got {other:?}"),
        };
        assert!(!msg.contains("topsecret") && !msg.contains("127.0.0.1"));
    }

    #[test]
    fn label_defaults_and_is_bounded() {
        assert_eq!(clean_label(None).unwrap(), "Calendar");
        assert_eq!(clean_label(Some("   ")).unwrap(), "Calendar");
        assert_eq!(
            clean_label(Some(" Court\u{7} dates ")).unwrap(),
            "Court dates"
        );
        assert!(clean_label(Some(&"x".repeat(61))).is_err());
        assert!(clean_label(Some(&"x".repeat(60))).is_ok());
    }

    #[test]
    fn detail_is_busy_unless_full_is_asked_for() {
        assert_eq!(clean_detail(None).unwrap(), "busy");
        assert_eq!(clean_detail(Some("")).unwrap(), "busy");
        assert_eq!(clean_detail(Some("full")).unwrap(), "full");
        assert!(clean_detail(Some("everything")).is_err());
    }

    #[test]
    fn timezone_must_be_a_real_zone() {
        assert_eq!(clean_timezone(None).unwrap(), "UTC");
        assert_eq!(clean_timezone(Some("Asia/Manila")).unwrap(), "Asia/Manila");
        assert!(clean_timezone(Some("Mars/Olympus")).is_err());
    }
}

/// Handler tests that need a Postgres with the schema loaded (`webrtc/db/dump.sql`):
/// `DATABASE_URL=... cargo test --bins calendar_sources::db_tests -- --ignored`
#[cfg(test)]
mod db_tests {
    use super::*;

    const GOOD: &str = "https://calendar.google.com/calendar/ical/x/private-SECRETSECRET/basic.ics";

    async fn pool() -> PgPool {
        PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
            .await
            .unwrap()
    }

    fn key_in_env() {
        if std::env::var("CHAT_ENCRYPTION_KEY").is_err() {
            std::env::set_var("CHAT_ENCRYPTION_KEY", "ab".repeat(32));
        }
    }

    fn claims(user_id: i32, role: &str) -> Claims {
        Claims {
            sub: format!("npub-test-{user_id}"),
            user_id,
            role: role.into(),
            token_type: "access".into(),
            jti: None,
            approval_status: "approved".into(),
            exp: usize::MAX,
        }
    }

    async fn two_lawyers_and_a_client(pool: &PgPool) -> (i32, i32, i32) {
        let lawyers: Vec<i32> =
            sqlx::query_scalar("SELECT user_id FROM lawyer_profiles ORDER BY user_id LIMIT 2")
                .fetch_all(pool)
                .await
                .unwrap();
        let client: i32 = sqlx::query_scalar("SELECT id FROM users WHERE role = 'client' LIMIT 1")
            .fetch_one(pool)
            .await
            .unwrap();
        (lawyers[0], lawyers[1], client)
    }

    async fn wipe(pool: &PgPool, lawyers: &[i32]) {
        sqlx::query("DELETE FROM calendar_sources WHERE lawyer_id = ANY($1)")
            .bind(lawyers)
            .execute(pool)
            .await
            .unwrap();
    }

    fn body(url: &str, label: &str) -> web::Json<CreateSource> {
        web::Json(CreateSource {
            url: url.into(),
            label: Some(label.into()),
            timezone: Some("Asia/Manila".into()),
            detail: None,
            format: None,
        })
    }

    async fn text(resp: HttpResponse) -> String {
        String::from_utf8(
            actix_web::body::to_bytes(resp.into_body())
                .await
                .unwrap_or_default()
                .to_vec(),
        )
        .unwrap()
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_lawyer_connects_lists_and_removes_a_calendar_without_the_link_coming_back() {
        key_in_env();
        let pool = pool().await;
        let (me, other, _) = two_lawyers_and_a_client(&pool).await;
        wipe(&pool, &[me, other]).await;
        let data = web::Data::new(pool.clone());

        let created = create_source(claims(me, "lawyer"), data.clone(), body(GOOD, "Website"))
            .await
            .unwrap();
        assert_eq!(created.status(), StatusCode::CREATED);
        let created = text(created).await;
        assert!(created.contains("calendar.google.com"), "the host is shown");
        assert!(
            !created.contains("SECRETSECRET"),
            "the link is never returned"
        );

        let listed = text(
            list_sources(claims(me, "lawyer"), data.clone())
                .await
                .unwrap(),
        )
        .await;
        assert!(listed.contains("Website") && listed.contains("calendar.google.com"));
        assert!(!listed.contains("SECRETSECRET") && !listed.contains("private-"));

        // At rest: not readable, and not the plain link.
        let stored: Vec<u8> =
            sqlx::query_scalar("SELECT url_enc FROM calendar_sources WHERE lawyer_id = $1")
                .bind(me)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!stored.windows(12).any(|w| w == b"SECRETSECRET"));
        let key = load_key().unwrap();
        assert_eq!(open_link(&key, &stored).unwrap(), GOOD);

        // Someone else's list is empty, and their delete of my id is a plain 404.
        let theirs = text(
            list_sources(claims(other, "lawyer"), data.clone())
                .await
                .unwrap(),
        )
        .await;
        assert_eq!(theirs, "[]");
        let id: i64 = sqlx::query_scalar("SELECT id FROM calendar_sources WHERE lawyer_id = $1")
            .bind(me)
            .fetch_one(&pool)
            .await
            .unwrap();
        let denied =
            delete_source(claims(other, "lawyer"), data.clone(), web::Path::from(id)).await;
        assert!(matches!(denied, Err(ApiError::NotFound(_))));

        let gone = delete_source(claims(me, "lawyer"), data.clone(), web::Path::from(id))
            .await
            .unwrap();
        assert_eq!(gone.status(), StatusCode::NO_CONTENT);
        let again = delete_source(claims(me, "lawyer"), data, web::Path::from(id)).await;
        assert!(matches!(again, Err(ApiError::NotFound(_))));
        wipe(&pool, &[me, other]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_lawyer_can_connect_five_calendars_and_no_more() {
        key_in_env();
        let pool = pool().await;
        let (me, other, _) = two_lawyers_and_a_client(&pool).await;
        wipe(&pool, &[me, other]).await;
        let data = web::Data::new(pool.clone());

        for n in 0..MAX_SOURCES_PER_LAWYER {
            create_source(
                claims(me, "lawyer"),
                data.clone(),
                body(GOOD, &format!("cal {n}")),
            )
            .await
            .unwrap();
        }
        let sixth = create_source(
            claims(me, "lawyer"),
            data.clone(),
            body(GOOD, "one too many"),
        )
        .await;
        assert!(matches!(
            sixth,
            Err(ApiError::Coded {
                status: StatusCode::CONFLICT,
                code: "calendar_limit",
                ..
            })
        ));
        // The limit is per lawyer.
        assert!(
            create_source(claims(other, "lawyer"), data, body(GOOD, "mine"))
                .await
                .is_ok()
        );
        wipe(&pool, &[me, other]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn internal_addresses_and_non_lawyers_are_refused_and_nothing_is_stored() {
        key_in_env();
        let pool = pool().await;
        let (me, _, client) = two_lawyers_and_a_client(&pool).await;
        wipe(&pool, &[me, client]).await;
        let data = web::Data::new(pool.clone());

        for bad in [
            "https://169.254.169.254/latest/meta-data/",
            "https://127.0.0.1/x.ics",
            "http://calendar.google.com/x.ics",
            "https://localhost/x.ics",
        ] {
            let r = create_source(claims(me, "lawyer"), data.clone(), body(bad, "x")).await;
            assert!(matches!(r, Err(ApiError::BadRequest(_))), "{bad}");
        }
        let r = create_source(
            claims(me, "lawyer"),
            data.clone(),
            web::Json(CreateSource {
                url: GOOD.into(),
                label: None,
                timezone: Some("Mars/Olympus".into()),
                detail: None,
                format: None,
            }),
        )
        .await;
        assert!(matches!(r, Err(ApiError::BadRequest(_))));
        let stored: i64 =
            sqlx::query_scalar("SELECT count(*) FROM calendar_sources WHERE lawyer_id = $1")
                .bind(me)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(stored, 0, "a refused request must store nothing");

        // A client has no calendar to connect.
        assert!(matches!(
            create_source(claims(client, "client"), data.clone(), body(GOOD, "x")).await,
            Err(ApiError::Forbidden(_))
        ));
        assert!(matches!(
            list_sources(claims(client, "client"), data.clone()).await,
            Err(ApiError::Forbidden(_))
        ));
        assert!(matches!(
            delete_source(claims(client, "client"), data, web::Path::from(1)).await,
            Err(ApiError::Forbidden(_))
        ));
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_host_and_a_paralegal_can_connect_a_calendar_and_see_only_their_own() {
        key_in_env();
        let pool = pool().await;
        let host: i32 = sqlx::query_scalar("SELECT id FROM users WHERE role = 'host' LIMIT 1")
            .fetch_one(&pool)
            .await
            .unwrap();
        let paralegal: i32 =
            sqlx::query_scalar("SELECT id FROM users WHERE role = 'paralegal' LIMIT 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        wipe(&pool, &[host, paralegal]).await;
        let data = web::Data::new(pool.clone());

        let made = create_source(claims(host, "host"), data.clone(), body(GOOD, "host cal")).await;
        assert!(made.is_ok(), "a Host can connect a calendar");
        let made = create_source(
            claims(paralegal, "paralegal"),
            data.clone(),
            body(GOOD, "para cal"),
        )
        .await;
        assert!(made.is_ok(), "a paralegal can connect a calendar");

        let mine: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM calendar_sources WHERE lawyer_id = $1 AND label = 'host cal'",
        )
        .bind(host)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(mine, 1);
        let blocks = crate::components::services::external_calendar::external_slots(
            &pool,
            i64::from(paralegal),
            crate::components::services::external_calendar::Audience::Owner,
            None,
        )
        .await
        .unwrap();
        assert!(
            blocks
                .iter()
                .all(|b| i64::from(b.lawyer_id) == i64::from(paralegal)),
            "blocks are read per owner"
        );
        wipe(&pool, &[host, paralegal]).await;
    }
}
