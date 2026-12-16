//! Reads each lawyer's connected calendar links (`calendar_sources`) into `external_blocks`, so
//! time already taken in the lawyer's own calendar can't be booked again on web or mobile.
//!
//! The engine is the `calendar-sync` crate: it fetches, parses, diffs and keeps the last good
//! blocks when a source fails. This module supplies what that crate leaves to the caller: a
//! Postgres [`Store`], a worker that runs the sources on a schedule, the encryption of the link,
//! and the rows the calendar endpoints merge in.
//!
//! Safe to run on several replicas: a source is claimed by stamping `last_attempt_at` under
//! `FOR UPDATE SKIP LOCKED`, and a re-run over unchanged data changes nothing. One failing
//! source never stops the others, and none of them stops the process.
//!
//! The link is a secret (Google's "secret address" needs no login), so it is only ever decrypted
//! here, handed to the crate, and never logged. Nothing in this file logs a title, a link or an
//! error text from the source; failures are stored as a short code.

use std::time::Duration;

use calendar_sync::{
    sync_public, Changes, Detail, DetailLevel, Error as SyncError, EventStatus, ExternalEvent,
    SourceConfig, SourceKind, SourceUrl, Store, SyncOutcome, SyncState,
};
use chrono::{DateTime, Utc};
use sqlx::{PgPool, Row};
use tracing::{error, info, warn};

use crate::components::services::message_crypto::{
    decrypt_message, encrypt_message, load_key, CryptoError, ENC_VERSION,
};
use crate::components::structs::database::LawyerTimeSlot;

const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;

/// How often the worker looks for sources that are due.
const DEFAULT_POLL_SECS: u64 = 60;
/// How old a source's last attempt must be before it runs again (FR-7).
const DEFAULT_INTERVAL_SECS: u64 = 5 * 60;
/// Sources one tick will pick up, so a backlog after downtime spreads over several ticks.
const BATCH: i64 = 50;
/// A source that hasn't finished by then counts as unreachable. Above the fetch client's own 30 s.
const RUN_TIMEOUT: Duration = Duration::from_secs(90);

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

// ---------------------------------------------------------------------------------------------
// The link, encrypted at rest
// ---------------------------------------------------------------------------------------------

/// Encrypts a calendar link as `nonce(12) || ciphertext`, the layout the other per-lawyer secrets
/// use (see the paywall's `encrypt.rs`).
pub fn seal_link(key: &[u8; KEY_LEN], link: &str) -> Result<Vec<u8>, CryptoError> {
    let (ciphertext, nonce) = encrypt_message(key, link)?;
    let mut blob = nonce;
    blob.extend_from_slice(&ciphertext);
    Ok(blob)
}

/// Reverses [`seal_link`]. Fails, without saying why, on a blob that is short, altered or was
/// sealed under another key.
pub fn open_link(key: &[u8; KEY_LEN], blob: &[u8]) -> Result<String, CryptoError> {
    if blob.len() <= NONCE_LEN {
        return Err(CryptoError::DecryptFailed);
    }
    let (nonce, ciphertext) = blob.split_at(NONCE_LEN);
    decrypt_message(key, ciphertext, nonce, ENC_VERSION)
}

/// The part of a link that is safe to show back: its host. The path and query are the secret.
pub fn link_host(link: &str) -> Option<String> {
    calendar_sync::check_url(link)
        .ok()
        .and_then(|u| u.domain().map(str::to_owned))
}

// ---------------------------------------------------------------------------------------------
// Storage for the crate
// ---------------------------------------------------------------------------------------------

/// `calendar_sync::Store` over `calendar_sources` and `external_blocks`.
///
/// The crate's `source_id` is the `calendar_sources.id` as text.
#[derive(Clone)]
pub struct PgStore {
    pool: PgPool,
}

impl PgStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

fn source_pk(source_id: &str) -> Result<i64, SyncError> {
    source_id
        .parse()
        .map_err(|_| SyncError::Store("source id is not a number".into()))
}

/// The crate's error text must hold no event text or URLs, so the real error is logged here and
/// only a fixed phrase goes back.
fn store_err(what: &'static str, e: sqlx::Error) -> SyncError {
    warn!(error = ?e, what, "[external_calendar] database error");
    SyncError::Store(what.into())
}

impl Store for PgStore {
    async fn load_blocks(&self, source_id: &str) -> Result<Vec<ExternalEvent>, SyncError> {
        let id = source_pk(source_id)?;
        let rows = sqlx::query(
            "SELECT b.external_id, b.start_time, b.end_time, b.all_day, b.tentative, \
                    b.title, b.link, s.detail_level \
             FROM external_blocks b JOIN calendar_sources s ON s.id = b.source_id \
             WHERE b.source_id = $1",
        )
        .bind(id)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| store_err("could not load blocks", e))?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let full = r.get::<String, _>("detail_level") == "full";
                let tentative: bool = r.get("tentative");
                ExternalEvent {
                    source_id: source_id.to_owned(),
                    external_id: r.get("external_id"),
                    start: r.get("start_time"),
                    end: r.get("end_time"),
                    all_day: r.get("all_day"),
                    status: if tentative {
                        EventStatus::Tentative
                    } else {
                        EventStatus::Confirmed
                    },
                    // The reader always builds a `Detail` in full mode, even with no title or
                    // link, so rebuild one the same way or every run would see a change.
                    detail: full.then(|| Detail {
                        title: r.get("title"),
                        link: r.get("link"),
                    }),
                }
            })
            .collect())
    }

    /// One transaction, so a reader never sees half a schedule. If it fails the next run diffs
    /// against what is stored and repairs it.
    async fn apply(&self, source_id: &str, changes: &Changes) -> Result<(), SyncError> {
        let id = source_pk(source_id)?;
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| store_err("could not start a transaction", e))?;

        if !changes.removed.is_empty() {
            let gone: Vec<&str> = changes
                .removed
                .iter()
                .map(|e| e.external_id.as_str())
                .collect();
            sqlx::query(
                "DELETE FROM external_blocks WHERE source_id = $1 AND external_id = ANY($2)",
            )
            .bind(id)
            .bind(&gone)
            .execute(&mut *tx)
            .await
            .map_err(|e| store_err("could not remove blocks", e))?;
        }

        // A cancelled or empty window never blocks time; the crate already leaves them out.
        let upserts: Vec<&ExternalEvent> = changes
            .added
            .iter()
            .chain(&changes.changed)
            .filter(|e| e.blocks_time())
            .collect();
        if !upserts.is_empty() {
            let external_ids: Vec<&str> = upserts.iter().map(|e| e.external_id.as_str()).collect();
            let starts: Vec<DateTime<Utc>> = upserts.iter().map(|e| e.start).collect();
            let ends: Vec<DateTime<Utc>> = upserts.iter().map(|e| e.end).collect();
            let all_day: Vec<bool> = upserts.iter().map(|e| e.all_day).collect();
            let tentative: Vec<bool> = upserts
                .iter()
                .map(|e| e.status == EventStatus::Tentative)
                .collect();
            let titles: Vec<Option<&str>> = upserts
                .iter()
                .map(|e| e.detail.as_ref().and_then(|d| d.title.as_deref()))
                .collect();
            let links: Vec<Option<&str>> = upserts
                .iter()
                .map(|e| e.detail.as_ref().and_then(|d| d.link.as_deref()))
                .collect();

            // An upsert, not delete-and-insert, so a moved event keeps its row id.
            sqlx::query(
                "INSERT INTO external_blocks \
                     (source_id, external_id, start_time, end_time, all_day, tentative, title, link) \
                 SELECT $1, * FROM UNNEST($2::text[], $3::timestamptz[], $4::timestamptz[], \
                                          $5::bool[], $6::bool[], $7::text[], $8::text[]) \
                 ON CONFLICT (source_id, external_id) DO UPDATE SET \
                     start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, \
                     all_day = EXCLUDED.all_day, tentative = EXCLUDED.tentative, \
                     title = EXCLUDED.title, link = EXCLUDED.link",
            )
            .bind(id)
            .bind(&external_ids)
            .bind(&starts)
            .bind(&ends)
            .bind(&all_day)
            .bind(&tentative)
            .bind(&titles)
            .bind(&links)
            .execute(&mut *tx)
            .await
            .map_err(|e| store_err("could not save blocks", e))?;
        }

        tx.commit()
            .await
            .map_err(|e| store_err("could not commit blocks", e))
    }

    async fn load_state(&self, source_id: &str) -> Result<SyncState, SyncError> {
        let id = source_pk(source_id)?;
        let row = sqlx::query(
            "SELECT etag, last_modified, last_ok_at, last_full_at \
             FROM calendar_sources WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| store_err("could not load sync state", e))?
        // Deleted while the run was in flight.
        .ok_or_else(|| SyncError::Store("source no longer exists".into()))?;

        Ok(SyncState {
            etag: row.get("etag"),
            last_modified: row.get("last_modified"),
            last_ok: row.get("last_ok_at"),
            last_full: row.get("last_full_at"),
        })
    }

    /// Only reached after a successful run, so it also clears the last error.
    async fn save_state(&self, source_id: &str, state: &SyncState) -> Result<(), SyncError> {
        let id = source_pk(source_id)?;
        sqlx::query(
            "UPDATE calendar_sources \
             SET etag = $2, last_modified = $3, last_ok_at = $4, last_full_at = $5, \
                 last_error = NULL \
             WHERE id = $1",
        )
        .bind(id)
        .bind(&state.etag)
        .bind(&state.last_modified)
        .bind(state.last_ok)
        .bind(state.last_full)
        .execute(&self.pool)
        .await
        .map_err(|e| store_err("could not save sync state", e))?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------------------------

/// A source claimed for this tick.
struct Due {
    id: i64,
    lawyer_id: i32,
    url_enc: Vec<u8>,
    fallback_tz: String,
    detail_level: String,
    kind: String,
}

/// Starts the loop. Never fatal and always on: with no sources it only runs one cheap query a
/// minute, and without the encryption key it logs the reason and does nothing.
pub fn start_external_calendar_worker(pool: PgPool) {
    let key = match load_key() {
        Ok(key) => key,
        Err(_) => {
            error!("[external_calendar] no encryption key, worker not started");
            return;
        }
    };
    let poll = Duration::from_secs(env_u64("CALENDAR_SYNC_POLL_SECS", DEFAULT_POLL_SECS));
    let interval = env_u64("CALENDAR_SYNC_INTERVAL_SECS", DEFAULT_INTERVAL_SECS);
    info!(
        poll_secs = poll.as_secs(),
        interval_secs = interval,
        "[external_calendar] worker started"
    );

    tokio::spawn(async move {
        let store = PgStore::new(pool.clone());
        let mut ticker = tokio::time::interval(poll);
        loop {
            ticker.tick().await;
            match claim_due(&pool, interval).await {
                Ok(due) => {
                    for source in due {
                        run_source(&pool, &store, &key, source).await;
                    }
                }
                Err(e) => warn!(error = ?e, "[external_calendar] could not look for due sources"),
            }
        }
    });
}

/// Stamps and returns the sources whose last attempt is older than `interval_secs` (or that
/// never ran), unless its owner is no longer a lawyer, host or paralegal: a source outlives
/// a role change, but syncing it stops. A second replica running the same query skips the rows this one has locked.
async fn claim_due(pool: &PgPool, interval_secs: u64) -> Result<Vec<Due>, sqlx::Error> {
    let rows = sqlx::query(
        "UPDATE calendar_sources s SET last_attempt_at = now() \
         WHERE s.id IN ( \
             SELECT id FROM calendar_sources \
             WHERE enabled \
               AND EXISTS (SELECT 1 FROM users u WHERE u.id = lawyer_id \
                           AND u.role IN ('lawyer', 'host', 'paralegal')) \
               AND (last_attempt_at IS NULL \
                    OR last_attempt_at < now() - make_interval(secs => $1::double precision)) \
             ORDER BY last_attempt_at NULLS FIRST \
             LIMIT $2 \
             FOR UPDATE SKIP LOCKED) \
         RETURNING s.id, s.lawyer_id, s.url_enc, s.fallback_tz, s.detail_level, s.kind",
    )
    .bind(interval_secs as f64)
    .bind(BATCH)
    .fetch_all(pool)
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| Due {
            id: r.get("id"),
            lawyer_id: r.get("lawyer_id"),
            url_enc: r.get("url_enc"),
            fallback_tz: r.get("fallback_tz"),
            detail_level: r.get("detail_level"),
            kind: r.get("kind"),
        })
        .collect())
}

/// Short code stored in `calendar_sources.last_error`. Never text from the source or its link.
pub fn error_code(e: &SyncError) -> &'static str {
    match e {
        SyncError::Fetch { status: None } => "unreachable",
        SyncError::Fetch { .. } => "http",
        SyncError::Limit(_) => "too_large",
        SyncError::UnsafeUrl => "unsafe_url",
        SyncError::Store(_) => "storage",
        // Parse, Time and anything the crate adds later: the source's content is the problem.
        _ => "invalid",
    }
}

async fn run_source(pool: &PgPool, store: &PgStore, key: &[u8; KEY_LEN], due: Due) {
    let id = due.id;
    let lawyer_id = due.lawyer_id;

    let config = match config_for(key, &due) {
        Ok(config) => config,
        Err(code) => {
            warn!(
                source_id = id,
                lawyer_id, code, "[external_calendar] source misconfigured"
            );
            record_error(pool, id, code).await;
            return;
        }
    };

    match tokio::time::timeout(RUN_TIMEOUT, sync_public(&config, store)).await {
        Ok(Ok(SyncOutcome::NotModified)) => {
            info!(
                source_id = id,
                lawyer_id, "[external_calendar] not modified"
            );
        }
        Ok(Ok(SyncOutcome::Updated { changes })) => {
            info!(
                source_id = id,
                lawyer_id,
                added = changes.added.len(),
                changed = changes.changed.len(),
                removed = changes.removed.len(),
                "[external_calendar] synced"
            );
            // A new event in the lawyer's calendar can land on a booking MoreInLaw already holds.
            #[cfg(feature = "sync")]
            if !changes.is_empty() {
                crate::components::services::calendar_writeback::flag_conflicts(pool, lawyer_id)
                    .await;
            }
        }
        Ok(Err(e)) => {
            let code = error_code(&e);
            warn!(
                source_id = id,
                lawyer_id, code, "[external_calendar] sync failed, keeping the last good blocks"
            );
            record_error(pool, id, code).await;
        }
        Err(_) => {
            warn!(
                source_id = id,
                lawyer_id, "[external_calendar] sync timed out, keeping the last good blocks"
            );
            record_error(pool, id, "unreachable").await;
        }
    }
}

/// Reads every enabled source of one lawyer now, outside the schedule, so a booking about to be
/// taken sees an event the firm added a minute ago (FR-39). The caller bounds the wait; sources
/// that don't finish keep their last good blocks like any other failed run.
#[cfg(feature = "sync")]
pub async fn refresh_lawyer_sources(pool: &PgPool, lawyer_id: i32) {
    let Ok(key) = load_key() else {
        return;
    };
    let rows = match sqlx::query(
        "SELECT id, lawyer_id, url_enc, fallback_tz, detail_level, kind \
         FROM calendar_sources WHERE lawyer_id = $1 AND enabled",
    )
    .bind(lawyer_id)
    .fetch_all(pool)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            warn!(error = ?e, lawyer_id, "[external_calendar] could not list sources to refresh");
            return;
        }
    };
    let store = PgStore::new(pool.clone());
    let mut runs = tokio::task::JoinSet::new();
    for r in rows {
        let due = Due {
            id: r.get("id"),
            lawyer_id: r.get("lawyer_id"),
            url_enc: r.get("url_enc"),
            fallback_tz: r.get("fallback_tz"),
            detail_level: r.get("detail_level"),
            kind: r.get("kind"),
        };
        let (pool, store) = (pool.clone(), store.clone());
        runs.spawn(async move { run_source(&pool, &store, &key, due).await });
    }
    // Dropping the set when the caller's timeout fires aborts whatever is still running.
    while runs.join_next().await.is_some() {}
}

/// Decrypts the link and builds the crate's config. The `Err` is a `last_error` code.
fn config_for(key: &[u8; KEY_LEN], due: &Due) -> Result<SourceConfig, &'static str> {
    let link = open_link(key, &due.url_enc).map_err(|_| "config")?;
    let kind = source_kind(&due.kind).ok_or("config")?;
    let mut config = SourceConfig::new(
        due.id.to_string(),
        kind,
        SourceUrl::new(link),
        i64::from(due.lawyer_id),
        &due.fallback_tz,
    )
    .map_err(|_| "config")?;
    config.detail = if due.detail_level == "full" {
        DetailLevel::Full
    } else {
        DetailLevel::BusyOnly
    };
    Ok(config)
}

fn source_kind(kind: &str) -> Option<SourceKind> {
    match kind {
        "ics" => Some(SourceKind::Ics),
        "csv" => Some(SourceKind::Csv),
        "json" => Some(SourceKind::Json),
        _ => None,
    }
}

async fn record_error(pool: &PgPool, id: i64, code: &str) {
    if let Err(e) = sqlx::query("UPDATE calendar_sources SET last_error = $2 WHERE id = $1")
        .bind(id)
        .bind(code)
        .execute(pool)
        .await
    {
        warn!(error = ?e, source_id = id, "[external_calendar] could not record the error");
    }
}

// ---------------------------------------------------------------------------------------------
// What the calendar endpoints return
// ---------------------------------------------------------------------------------------------

/// Who is asking. The public booking page must learn only that the time is taken.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Audience {
    /// A client choosing a time: start and end only, and only from now on.
    Public,
    /// The lawyer's own calendar: the source's label, or the event title in full-detail mode.
    Owner,
}

/// The lawyer's external blocks as calendar rows, ready to merge with their other slots.
///
/// - `id` is negative (`-external_blocks.id`), so it never collides with a `calendar_events` or
///   `lawyer_time_slots` id, which are positive.
/// - `status` is `unavailable`, so every client that blocks time for those blocks it for these
///   without a change. `event_type` is `external`, for a client that wants to label them.
/// - Blocks of a disabled source are left out: it no longer syncs, so they would go stale.
/// - `from` keeps blocks ending at or after it; `Public` always starts at now.
pub async fn external_slots(
    pool: &PgPool,
    lawyer_id: i64,
    audience: Audience,
    from: Option<DateTime<Utc>>,
) -> Result<Vec<LawyerTimeSlot>, sqlx::Error> {
    let from = match audience {
        Audience::Public => Some(from.map_or_else(Utc::now, |f| f.max(Utc::now()))),
        Audience::Owner => from,
    };
    let rows = sqlx::query(
        "SELECT b.id, b.start_time, b.end_time, b.title, s.label, s.detail_level \
         FROM external_blocks b JOIN calendar_sources s ON s.id = b.source_id \
         WHERE s.lawyer_id = $1 AND s.enabled \
           AND ($2::timestamptz IS NULL OR b.end_time >= $2) \
         ORDER BY b.start_time",
    )
    .bind(lawyer_id)
    .bind(from)
    .fetch_all(pool)
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| {
            let label: String = r.get("label");
            let title: Option<String> = r.get("title");
            let full = r.get::<String, _>("detail_level") == "full";
            LawyerTimeSlot {
                id: -r.get::<i64, _>("id"),
                lawyer_id,
                client_id: None,
                start_time: r.get("start_time"),
                end_time: r.get("end_time"),
                status: "unavailable".to_string(),
                reason: None,
                attorney_confirmed: false,
                event_type: Some("external".to_string()),
                title: match audience {
                    Audience::Public => None,
                    Audience::Owner if full => title.filter(|t| !t.is_empty()).or(Some(label)),
                    Audience::Owner => Some(label),
                },
                description: None,
                payment_tier: None,
                lightning_payment_hash: None,
                payment_proof_key: None,
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> [u8; KEY_LEN] {
        [7u8; KEY_LEN]
    }

    #[test]
    fn a_sealed_link_opens_with_the_same_key_only() {
        let link = "https://calendar.google.com/calendar/ical/x/private-abc/basic.ics";
        let blob = seal_link(&key(), link).unwrap();
        assert_eq!(open_link(&key(), &blob).unwrap(), link);
        assert!(open_link(&[8u8; KEY_LEN], &blob).is_err());
    }

    #[test]
    fn sealing_never_repeats_a_nonce_and_hides_the_link() {
        let link = "https://calendar.google.com/calendar/ical/x/private-abc/basic.ics";
        let a = seal_link(&key(), link).unwrap();
        let b = seal_link(&key(), link).unwrap();
        assert_ne!(a, b);
        assert!(!a.windows(10).any(|w| w == b"private-ab"));
    }

    #[test]
    fn an_altered_or_short_blob_is_refused() {
        let mut blob = seal_link(&key(), "https://cal.example.com/a.ics").unwrap();
        let last = blob.len() - 1;
        blob[last] ^= 1;
        assert!(open_link(&key(), &blob).is_err());
        assert!(open_link(&key(), &[]).is_err());
        assert!(open_link(&key(), &[0u8; NONCE_LEN]).is_err());
    }

    #[test]
    fn only_the_host_of_a_link_can_be_shown() {
        assert_eq!(
            link_host("https://calendar.google.com/calendar/ical/x/private-abc/basic.ics"),
            Some("calendar.google.com".into())
        );
        assert_eq!(link_host("https://10.0.0.1/x.ics"), None);
        assert_eq!(link_host("garbage"), None);
    }

    #[test]
    fn failures_are_stored_as_short_codes() {
        use calendar_sync::error::Limit;
        assert_eq!(
            error_code(&SyncError::Fetch { status: None }),
            "unreachable"
        );
        assert_eq!(error_code(&SyncError::Fetch { status: Some(404) }), "http");
        assert_eq!(error_code(&SyncError::Limit(Limit::Bytes)), "too_large");
        assert_eq!(error_code(&SyncError::UnsafeUrl), "unsafe_url");
        assert_eq!(error_code(&SyncError::Store("x".into())), "storage");
        assert_eq!(
            error_code(&SyncError::Parse {
                format: "ics",
                reason: "x"
            }),
            "invalid"
        );
    }

    #[test]
    fn every_code_fits_the_column_check() {
        // calendar_sources_error_check in migration 147.
        let allowed = [
            "unreachable",
            "http",
            "invalid",
            "too_large",
            "unsafe_url",
            "storage",
            "config",
        ];
        use calendar_sync::error::Limit;
        for e in [
            SyncError::Fetch { status: None },
            SyncError::Fetch { status: Some(500) },
            SyncError::Limit(Limit::Events),
            SyncError::UnsafeUrl,
            SyncError::Store("x".into()),
            SyncError::Time { reason: "x" },
        ] {
            assert!(allowed.contains(&error_code(&e)));
        }
    }

    #[test]
    fn a_bad_source_row_is_a_config_error_not_a_crash() {
        let good = Due {
            id: 1,
            lawyer_id: 2,
            url_enc: seal_link(&key(), "https://cal.example.com/a.ics").unwrap(),
            fallback_tz: "Asia/Manila".into(),
            detail_level: "full".into(),
            kind: "ics".into(),
        };
        let config = config_for(&key(), &good).unwrap();
        assert_eq!(config.detail, DetailLevel::Full);
        assert_eq!(config.id, "1");

        let wrong_key = config_for(&[9u8; KEY_LEN], &good).unwrap_err();
        assert_eq!(wrong_key, "config");

        let bad_zone = Due {
            fallback_tz: "Mars/Olympus".into(),
            ..good
        };
        assert_eq!(config_for(&key(), &bad_zone).unwrap_err(), "config");
    }

    #[test]
    fn config_for_maps_kind() {
        for (kind, expected) in [
            ("ics", SourceKind::Ics),
            ("csv", SourceKind::Csv),
            ("json", SourceKind::Json),
        ] {
            let due = Due {
                id: 1,
                lawyer_id: 2,
                url_enc: seal_link(&key(), "https://cal.example.com/a").unwrap(),
                fallback_tz: "UTC".into(),
                detail_level: "busy".into(),
                kind: kind.into(),
            };
            assert_eq!(config_for(&key(), &due).unwrap().kind, expected);
        }
    }

    #[test]
    fn unknown_kind_is_config_error() {
        let due = Due {
            id: 1,
            lawyer_id: 2,
            url_enc: seal_link(&key(), "https://cal.example.com/a").unwrap(),
            fallback_tz: "UTC".into(),
            detail_level: "busy".into(),
            kind: "xlsx".into(),
        };
        assert_eq!(config_for(&key(), &due).unwrap_err(), "config");
    }

    #[test]
    fn source_ids_must_be_numbers() {
        assert_eq!(source_pk("42").unwrap(), 42);
        assert!(source_pk("website").is_err());
    }
}

/// Tests that need a Postgres with the schema loaded (`webrtc/db/dump.sql`):
/// `DATABASE_URL=... cargo test --bins external_calendar::db_tests -- --ignored`
#[cfg(test)]
mod db_tests {
    use super::*;
    use calendar_sync::diff;
    use calendar_sync::source::read;
    use chrono::Duration as Days;

    async fn pool() -> PgPool {
        PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
            .await
            .unwrap()
    }

    async fn a_lawyer(pool: &PgPool) -> i32 {
        sqlx::query_scalar("SELECT user_id FROM lawyer_profiles ORDER BY user_id LIMIT 1")
            .fetch_one(pool)
            .await
            .unwrap()
    }

    /// A source row, as the API would write it. Removed by the test's own cleanup.
    async fn a_source(pool: &PgPool, lawyer: i32, label: &str, detail: &str) -> i64 {
        sqlx::query_scalar(
            "INSERT INTO calendar_sources (lawyer_id, label, url_enc, detail_level) \
             VALUES ($1, $2, $3, $4) RETURNING id",
        )
        .bind(lawyer)
        .bind(label)
        .bind(vec![0u8; 40])
        .bind(detail)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn cleanup(pool: &PgPool, id: i64) {
        sqlx::query("DELETE FROM calendar_sources WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
    }

    fn at(days: i64, hour: i64) -> String {
        (Utc::now()
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_utc()
            + Days::days(days)
            + Days::hours(hour))
        .format("%Y%m%dT%H%M%SZ")
        .to_string()
    }

    /// An ICS body with a titled event with a link, a bare one, a cancelled one, and one
    /// MoreInLaw wrote itself.
    fn ics(second_start_hour: i64) -> Vec<u8> {
        let event = |uid: &str, start: String, end: String, extra: &str| {
            format!(
                "BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTAMP:20261201T000000Z\r\nDTSTART:{start}\r\n\
                 DTEND:{end}\r\n{extra}END:VEVENT\r\n"
            )
        };
        let body = [
            event(
                "hearing@x",
                at(3, 9),
                at(3, 10),
                "SUMMARY:Hearing for a client\r\nURL:https://meet.example.com/h\r\n",
            ),
            event(
                "bare@x",
                at(4, second_start_hour),
                at(4, second_start_hour + 1),
                "",
            ),
            event("gone@x", at(5, 9), at(5, 10), "STATUS:CANCELLED\r\n"),
            event("b42.morein.firm.example@moreinlaw", at(6, 9), at(6, 10), ""),
        ]
        .concat();
        format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n{body}END:VCALENDAR\r\n")
            .into_bytes()
    }

    fn config(id: i64, lawyer: i32, detail: DetailLevel) -> SourceConfig {
        let mut c = SourceConfig::new(
            id.to_string(),
            SourceKind::Ics,
            SourceUrl::new("https://cal.example.com/a.ics"),
            i64::from(lawyer),
            "UTC",
        )
        .unwrap();
        c.detail = detail;
        c
    }

    /// Runs what `sync_source` does after the fetch: read, diff against the store, apply.
    async fn run(store: &PgStore, cfg: &SourceConfig, body: &[u8]) -> Changes {
        let events = read(body, cfg, Utc::now()).unwrap();
        let stored = store.load_blocks(&cfg.id).await.unwrap();
        let changes = diff(&stored, &events);
        store.apply(&cfg.id, &changes).await.unwrap();
        changes
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_second_run_over_the_same_calendar_changes_nothing() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool).await;
        let store = PgStore::new(pool.clone());
        for (detail, level) in [("busy", DetailLevel::BusyOnly), ("full", DetailLevel::Full)] {
            let id = a_source(&pool, lawyer, "idem", detail).await;
            let cfg = config(id, lawyer, level);

            let first = run(&store, &cfg, &ics(11)).await;
            // The cancelled event and MoreInLaw's own event never become blocks.
            assert_eq!(first.added.len(), 2, "{detail}");
            let again = run(&store, &cfg, &ics(11)).await;
            assert!(again.is_empty(), "{detail}: second run changed {again:?}");
            cleanup(&pool, id).await;
        }
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_moved_event_keeps_its_row_and_a_cancelled_one_frees_the_time() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool).await;
        let store = PgStore::new(pool.clone());
        let id = a_source(&pool, lawyer, "moves", "busy").await;
        let cfg = config(id, lawyer, DetailLevel::BusyOnly);

        run(&store, &cfg, &ics(11)).await;
        let before: Vec<(i64, String)> = sqlx::query_as(
            "SELECT id, external_id FROM external_blocks WHERE source_id = $1 ORDER BY external_id",
        )
        .bind(id)
        .fetch_all(&pool)
        .await
        .unwrap();

        // `bare@x` moves from 11:00 to 14:00.
        let changes = run(&store, &cfg, &ics(14)).await;
        assert_eq!(
            (
                changes.added.len(),
                changes.changed.len(),
                changes.removed.len()
            ),
            (0, 1, 0)
        );
        let after: Vec<(i64, String)> = sqlx::query_as(
            "SELECT id, external_id FROM external_blocks WHERE source_id = $1 ORDER BY external_id",
        )
        .bind(id)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(before, after, "a moved event must keep its row id");

        // The firm deletes everything: the blocks go, so the time is free again.
        let empty = b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nEND:VCALENDAR\r\n";
        let changes = run(&store, &cfg, empty).await;
        assert_eq!(changes.removed.len(), 2);
        let left: i64 =
            sqlx::query_scalar("SELECT count(*) FROM external_blocks WHERE source_id = $1")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
        cleanup(&pool, id).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn clients_learn_only_that_the_time_is_taken() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool).await;
        let store = PgStore::new(pool.clone());
        let busy = a_source(&pool, lawyer, "Website", "busy").await;
        let full = a_source(&pool, lawyer, "Office", "full").await;
        run(
            &store,
            &config(busy, lawyer, DetailLevel::BusyOnly),
            &ics(11),
        )
        .await;
        run(&store, &config(full, lawyer, DetailLevel::Full), &ics(11)).await;

        let lawyer64 = i64::from(lawyer);
        let public = external_slots(&pool, lawyer64, Audience::Public, None)
            .await
            .unwrap();
        let mine = external_slots(&pool, lawyer64, Audience::Owner, None)
            .await
            .unwrap();
        let ours = |slots: &[LawyerTimeSlot]| slots.iter().filter(|s| s.id < 0).count();
        assert!(ours(&public) >= 4 && ours(&mine) >= 4);

        // Public: times only, never a title, reason or description.
        for s in &public {
            assert_eq!(s.status, "unavailable");
            assert_eq!(s.event_type.as_deref(), Some("external"));
            assert!(s.title.is_none() && s.reason.is_none() && s.description.is_none());
            assert!(
                s.id < 0,
                "an external block id must never collide with a real slot id"
            );
        }
        // Owner: the source's label for a busy-only source, the event's title for a full one.
        let titles: Vec<&str> = mine.iter().filter_map(|s| s.title.as_deref()).collect();
        assert!(titles.contains(&"Website"));
        assert!(titles.contains(&"Hearing for a client"));
        assert!(
            titles.contains(&"Office"),
            "a full-detail event without a title falls back to the label"
        );

        // A disabled source stops blocking and stops showing.
        sqlx::query("UPDATE calendar_sources SET enabled = FALSE WHERE id = $1")
            .bind(busy)
            .execute(&pool)
            .await
            .unwrap();
        let mine = external_slots(&pool, lawyer64, Audience::Owner, None)
            .await
            .unwrap();
        assert!(!mine.iter().any(|s| s.title.as_deref() == Some("Website")));

        // `from` keeps blocks ending at or after it.
        let far = Utc::now() + Days::days(400);
        assert!(external_slots(&pool, lawyer64, Audience::Owner, Some(far))
            .await
            .unwrap()
            .is_empty());

        cleanup(&pool, busy).await;
        cleanup(&pool, full).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_source_is_claimed_once_per_interval_and_never_when_disabled() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool).await;
        let due = a_source(&pool, lawyer, "claim", "busy").await;
        let off = a_source(&pool, lawyer, "claim-off", "busy").await;
        sqlx::query("UPDATE calendar_sources SET enabled = FALSE WHERE id = $1")
            .bind(off)
            .execute(&pool)
            .await
            .unwrap();

        let first = claim_due(&pool, 300).await.unwrap();
        assert!(
            first.iter().any(|d| d.id == due),
            "a new source runs at once"
        );
        assert!(
            !first.iter().any(|d| d.id == off),
            "a disabled source never runs"
        );
        let second = claim_due(&pool, 300).await.unwrap();
        assert!(
            !second.iter().any(|d| d.id == due),
            "and not again within the interval"
        );

        cleanup(&pool, due).await;
        cleanup(&pool, off).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn host_and_paralegal_sources_sync_but_a_demoted_owners_do_not() {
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
        let client: i32 = sqlx::query_scalar("SELECT id FROM users WHERE role = 'client' LIMIT 1")
            .fetch_one(&pool)
            .await
            .unwrap();
        let h = a_source(&pool, host, "owner-host", "busy").await;
        let p = a_source(&pool, paralegal, "owner-paralegal", "busy").await;
        let c = a_source(&pool, client, "owner-client", "busy").await;

        let claimed = claim_due(&pool, 300).await.unwrap();
        assert!(claimed.iter().any(|d| d.id == h), "a Host's source syncs");
        assert!(
            claimed.iter().any(|d| d.id == p),
            "a paralegal's source syncs"
        );
        assert!(
            !claimed.iter().any(|d| d.id == c),
            "an owner who is not a lawyer, host or paralegal is never fetched"
        );

        for id in [h, p, c] {
            cleanup(&pool, id).await;
        }
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn state_round_trips_and_a_good_run_clears_the_error() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool).await;
        let store = PgStore::new(pool.clone());
        let id = a_source(&pool, lawyer, "state", "busy").await;
        record_error(&pool, id, "http").await;

        let now = Utc::now();
        let state = SyncState {
            etag: Some("\"abc\"".into()),
            last_modified: Some("Wed, 01 Jan 2026 00:00:00 GMT".into()),
            last_ok: Some(now),
            last_full: Some(now),
        };
        store.save_state(&id.to_string(), &state).await.unwrap();
        let back = store.load_state(&id.to_string()).await.unwrap();
        assert_eq!(back.etag, state.etag);
        assert_eq!(back.last_modified, state.last_modified);
        assert_eq!(back.last_ok.map(|t| t.timestamp()), Some(now.timestamp()));

        let err: Option<String> =
            sqlx::query_scalar("SELECT last_error FROM calendar_sources WHERE id = $1")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(err, None, "a successful run clears the last error");

        // A source deleted mid-run is an error the worker logs, not a panic.
        cleanup(&pool, id).await;
        assert!(store.load_state(&id.to_string()).await.is_err());
    }

    /// Needs a database and internet: a link goes in encrypted and comes out as blocks on the public
    /// booking page, through the same claim, decrypt, fetch and store path the worker runs.
    #[tokio::test]
    #[ignore = "needs DATABASE_URL and internet"]
    async fn a_real_public_calendar_goes_from_link_to_blocks() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool).await;
        let key = [7u8; KEY_LEN];
        let link = "https://www.officeholidays.com/ics/philippines";
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO calendar_sources (lawyer_id, label, url_enc, fallback_tz) \
             VALUES ($1, 'e2e', $2, 'Asia/Manila') RETURNING id",
        )
        .bind(lawyer)
        .bind(seal_link(&key, link).unwrap())
        .fetch_one(&pool)
        .await
        .unwrap();

        let store = PgStore::new(pool.clone());
        let due = claim_due(&pool, 300).await.unwrap();
        let mine = due
            .into_iter()
            .find(|d| d.id == id)
            .expect("a new source is claimed");
        run_source(&pool, &store, &key, mine).await;

        let (ok, err): (Option<DateTime<Utc>>, Option<String>) =
            sqlx::query_as("SELECT last_ok_at, last_error FROM calendar_sources WHERE id = $1")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(ok.is_some() && err.is_none(), "run failed: {err:?}");
        let public = external_slots(&pool, i64::from(lawyer), Audience::Public, None)
            .await
            .unwrap();
        assert!(
            public.iter().any(|s| s.id < 0),
            "holidays within the horizon become blocks"
        );

        // A wrong key is a recorded config error, and the blocks already read stay.
        sqlx::query("UPDATE calendar_sources SET last_attempt_at = NULL WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
        let again = claim_due(&pool, 300).await.unwrap();
        let mine = again.into_iter().find(|d| d.id == id).unwrap();
        run_source(&pool, &store, &[9u8; KEY_LEN], mine).await;
        let (err, blocks): (Option<String>, i64) = sqlx::query_as(
            "SELECT last_error, (SELECT count(*) FROM external_blocks WHERE source_id = $1) \
             FROM calendar_sources WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(err.as_deref(), Some("config"));
        assert!(blocks > 0, "a failing source keeps its last good blocks");
        cleanup(&pool, id).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn removing_a_source_removes_its_blocks() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool).await;
        let store = PgStore::new(pool.clone());
        let id = a_source(&pool, lawyer, "cascade", "busy").await;
        run(&store, &config(id, lawyer, DetailLevel::BusyOnly), &ics(11)).await;
        cleanup(&pool, id).await;
        let left: i64 =
            sqlx::query_scalar("SELECT count(*) FROM external_blocks WHERE source_id = $1")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
    }
}
