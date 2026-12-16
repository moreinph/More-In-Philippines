//! Adds a lawyer's MoreInLaw bookings to the calendar they connected, and moves or removes them when
//! the booking changes. If the calendar refuses the saved sign-in, writing pauses and the lawyer is
//! told. This runs after any booking change and every few minutes; a lawyer would report a booking
//! missing from their calendar, or a paused-sync alert.
//!
//! The engine is the `calendar-sync` crate's `sync` feature: it decides what to write and never
//! touches an event this instance did not write. This module supplies what that crate leaves to
//! the caller: a Postgres [`WriteStore`], the worker, the hook that wakes it when a booking
//! changes (FR-38), the encryption of the credential, and the alerts.
//!
//! Safe on several replicas: a target is claimed by stamping `last_attempt_at` under
//! `FOR UPDATE SKIP LOCKED`, and a re-run over unchanged data writes nothing. One failing target
//! never stops the others, and nothing here stops reading the lawyer's calendar: that is the
//! separate `external_calendar` worker.
//!
//! The credential is a password, so it is only decrypted here, handed to the crate, and never
//! logged. Failures are stored as a short code, never as text from the calendar.

use std::sync::Arc;
use std::time::Duration;

use calendar_sync::{
    reconcile, remove_all_ours, Alert, Booking, BookingStatus, CaldavTarget, Error as SyncError,
    Fingerprint, Mapping, ReconcileConfig, RemoteRef, WriteStore, WriteTarget,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row};
use tokio::sync::{broadcast::error::RecvError, Notify};
use tracing::{error, info, warn};

use crate::components::realtime::{EventHub, HubMessage};
use crate::components::services::external_calendar::{
    open_link, refresh_lawyer_sources, seal_link,
};
use crate::components::services::message_crypto::{load_key, CryptoError};
use crate::components::services::notifications::NotifType;
use crate::components::structs::roles::HOST_ROLE;

const KEY_LEN: usize = 32;

/// How often the worker looks for targets that are due.
const DEFAULT_POLL_SECS: u64 = 60;
/// How old a target's last attempt must be before the periodic pass runs it again (FR-38).
const DEFAULT_INTERVAL_SECS: u64 = 5 * 60;
const BATCH: i64 = 20;
/// A run that hasn't finished by then counts as unreachable.
const RUN_TIMEOUT: Duration = Duration::from_secs(120);
/// How long a booking waits for a fresh read of the lawyer's calendar (FR-39). Past it the
/// booking goes ahead on the last good data.
const FRESH_TIMEOUT: Duration = Duration::from_secs(5);

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

// ---------------------------------------------------------------------------------------------
// The credential, encrypted at rest
// ---------------------------------------------------------------------------------------------

/// What a lawyer typed to connect a calendar. `Debug` hides every field.
#[derive(Clone, Serialize, Deserialize)]
pub struct Credential {
    pub url: String,
    pub username: String,
    pub password: String,
}

impl std::fmt::Debug for Credential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Credential(<redacted>)")
    }
}

pub fn seal_credential(key: &[u8; KEY_LEN], c: &Credential) -> Result<Vec<u8>, CryptoError> {
    let json = serde_json::to_string(c).map_err(|_| CryptoError::EncryptFailed)?;
    seal_link(key, &json)
}

pub fn open_credential(key: &[u8; KEY_LEN], blob: &[u8]) -> Result<Credential, CryptoError> {
    serde_json::from_str(&open_link(key, blob)?).map_err(|_| CryptoError::DecryptFailed)
}

/// The host half of every event's marker: this instance's own name, from its public address.
pub fn instance_host(portal_url: &str) -> Option<String> {
    url::Url::parse(portal_url.trim())
        .ok()?
        .host_str()
        .map(str::to_ascii_lowercase)
}

// ---------------------------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------------------------

/// `calendar_sync::WriteStore` over `lawyer_time_slots` and `calendar_written_events`.
///
/// The crate's `target_id` is the `calendar_write_targets.id` as text, and a booking's id is its
/// `lawyer_time_slots.id`.
#[derive(Clone)]
pub struct PgWriteStore {
    pool: PgPool,
}

impl PgWriteStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

fn target_pk(target_id: &str) -> Result<i64, SyncError> {
    target_id
        .parse()
        .map_err(|_| SyncError::Store("target id is not a number".into()))
}

/// The crate's error text must hold no event text, so the real error is logged here and only a
/// fixed phrase goes back.
fn store_err(what: &'static str, e: sqlx::Error) -> SyncError {
    warn!(error = ?e, what, "[calendar_writeback] database error");
    SyncError::Store(what.into())
}

impl WriteStore for PgWriteStore {
    async fn bookings(
        &self,
        target_id: &str,
        window: (DateTime<Utc>, DateTime<Utc>),
        also: &[String],
    ) -> Result<Vec<Booking>, SyncError> {
        let tid = target_pk(target_id)?;
        let ids: Vec<i64> = also.iter().filter_map(|s| s.parse().ok()).collect();
        // Cancelled rows are only fetched by id: most of them are expired holds that never
        // reached a calendar.
        let rows = sqlx::query(
            "SELECT s.id, s.start_time, s.end_time, s.status \
             FROM lawyer_time_slots s \
             JOIN calendar_write_targets t ON t.lawyer_id = s.lawyer_id \
             WHERE t.id = $1 \
               AND ((s.status = 'booked' AND s.end_time >= $2 AND s.start_time < $3) \
                    OR s.id = ANY($4))",
        )
        .bind(tid)
        .bind(window.0)
        .bind(window.1)
        .bind(&ids)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| store_err("could not load bookings", e))?;

        Ok(rows
            .into_iter()
            .map(|r| {
                let status: String = r.get("status");
                Booking {
                    id: r.get::<i64, _>("id").to_string(),
                    start: r.get("start_time"),
                    end: r.get("end_time"),
                    status: if status == "booked" {
                        BookingStatus::Active
                    } else {
                        BookingStatus::Cancelled
                    },
                    // Busy-only: the title and meeting link of a booking never leave MoreInLaw
                    // until a firm opts in (FR-37).
                    detail: None,
                }
            })
            .collect())
    }

    async fn load_mappings(&self, target_id: &str) -> Result<Vec<Mapping>, SyncError> {
        let tid = target_pk(target_id)?;
        let rows = sqlx::query(
            "SELECT booking_id, remote_href, etag, start_time, end_time, title_hash, link_hash, \
                    gone_at_target IS NOT NULL AS gone \
             FROM calendar_written_events WHERE target_id = $1",
        )
        .bind(tid)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| store_err("could not load mappings", e))?;

        Ok(rows
            .into_iter()
            .map(|r| Mapping {
                booking_id: r.get::<i64, _>("booking_id").to_string(),
                remote: RemoteRef {
                    href: r.get("remote_href"),
                    etag: r.get("etag"),
                },
                written: Fingerprint {
                    start: r.get("start_time"),
                    end: r.get("end_time"),
                    title_hash: r.get::<i64, _>("title_hash") as u64,
                    link_hash: r.get::<i64, _>("link_hash") as u64,
                },
                gone_at_target: r.get("gone"),
            })
            .collect())
    }

    async fn save_mapping(&self, target_id: &str, m: &Mapping) -> Result<(), SyncError> {
        let tid = target_pk(target_id)?;
        let booking_id: i64 = m
            .booking_id
            .parse()
            .map_err(|_| SyncError::Store("booking id is not a number".into()))?;
        sqlx::query(
            "INSERT INTO calendar_written_events \
                 (target_id, booking_id, remote_href, etag, start_time, end_time, \
                  title_hash, link_hash, gone_at_target) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9 THEN now() END) \
             ON CONFLICT (target_id, booking_id) DO UPDATE SET \
                 remote_href = EXCLUDED.remote_href, etag = EXCLUDED.etag, \
                 start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, \
                 title_hash = EXCLUDED.title_hash, link_hash = EXCLUDED.link_hash, \
                 gone_at_target = CASE WHEN $9 \
                     THEN COALESCE(calendar_written_events.gone_at_target, now()) END, \
                 updated_at = now()",
        )
        .bind(tid)
        .bind(booking_id)
        .bind(&m.remote.href)
        .bind(&m.remote.etag)
        .bind(m.written.start)
        .bind(m.written.end)
        .bind(m.written.title_hash as i64)
        .bind(m.written.link_hash as i64)
        .bind(m.gone_at_target)
        .execute(&self.pool)
        .await
        .map_err(|e| store_err("could not save the mapping", e))?;
        Ok(())
    }

    async fn remove_mapping(&self, target_id: &str, booking_id: &str) -> Result<(), SyncError> {
        let tid = target_pk(target_id)?;
        let booking_id: i64 = booking_id
            .parse()
            .map_err(|_| SyncError::Store("booking id is not a number".into()))?;
        sqlx::query("DELETE FROM calendar_written_events WHERE target_id = $1 AND booking_id = $2")
            .bind(tid)
            .bind(booking_id)
            .execute(&self.pool)
            .await
            .map_err(|e| store_err("could not remove the mapping", e))?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------------------------

const REARM: &str = "DO UPDATE SET read_at = NULL, created_at = now(), body = EXCLUDED.body";
const KEEP: &str = "DO NOTHING";

/// Tells one lawyer. `rearm` brings an already-read alert back; without it, the first alert for
/// `(kind, reference_id)` is the only one.
async fn notify_lawyer(
    pool: &PgPool,
    lawyer_id: i32,
    kind: NotifType,
    reference_id: i64,
    body: &str,
    rearm: bool,
) {
    let sql = format!(
        "INSERT INTO notifications (recipient_user_id, notif_type, title, body, reference_id) \
         VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (recipient_user_id, notif_type, reference_id) {}",
        if rearm { REARM } else { KEEP }
    );
    if let Err(e) = sqlx::query(&sql)
        .bind(lawyer_id)
        .bind(kind.as_str())
        .bind(kind.title())
        .bind(body)
        .bind(reference_id)
        .execute(pool)
        .await
    {
        warn!(error = ?e, lawyer_id, "[calendar_writeback] could not alert the lawyer");
    }
}

/// Tells every active Host and paralegal (the firm's admins, FR-32 and FR-40).
async fn notify_admins(pool: &PgPool, kind: NotifType, reference_id: i64, body: &str, rearm: bool) {
    let sql = format!(
        "INSERT INTO notifications (recipient_user_id, notif_type, title, body, reference_id) \
         SELECT id, $1, $2, $3, $4 FROM users \
          WHERE role = ANY($5) AND deactivated_at IS NULL \
         ON CONFLICT (recipient_user_id, notif_type, reference_id) {}",
        if rearm { REARM } else { KEEP }
    );
    if let Err(e) = sqlx::query(&sql)
        .bind(kind.as_str())
        .bind(kind.title())
        .bind(body)
        .bind(reference_id)
        .bind(vec![HOST_ROLE.to_string(), "paralegal".to_string()])
        .execute(pool)
        .await
    {
        warn!(error = ?e, "[calendar_writeback] could not alert the admins");
    }
}

async fn alert_paused(pool: &PgPool, target_id: i64, lawyer_id: i32) {
    notify_lawyer(
        pool,
        lawyer_id,
        NotifType::CalendarWritePaused,
        target_id,
        "MoreInLaw can no longer add bookings to your connected calendar, because it refused \
         the saved sign-in. Connect the calendar again to resume. Your calendar is still being \
         read, so times already taken in it stay blocked.",
        true,
    )
    .await;
    notify_admins(
        pool,
        NotifType::CalendarWritePaused,
        target_id,
        "A lawyer's connected calendar refused the saved sign-in, so MoreInLaw stopped adding \
         bookings to it. The lawyer needs to connect it again.",
        true,
    )
    .await;
}

async fn alert_deleted(pool: &PgPool, lawyer_id: i32, booking_id: i64) {
    notify_lawyer(
        pool,
        lawyer_id,
        NotifType::CalendarEventRemoved,
        booking_id,
        "A MoreInLaw booking was deleted from your connected calendar. The booking is still on \
         and MoreInLaw did not put it back. If you meant to cancel it, cancel it in MoreInLaw.",
        false,
    )
    .await;
}

// ---------------------------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------------------------

/// A target claimed for this tick.
struct Due {
    id: i64,
    lawyer_id: i32,
    state: String,
    credential_enc: Vec<u8>,
}

/// Starts the worker and the hook that wakes it. Never fatal: without the encryption key or the
/// instance's public address it logs the reason and does nothing, like the read worker.
pub fn start_calendar_writeback_worker(pool: PgPool, hub: EventHub) {
    let key = match load_key() {
        Ok(key) => key,
        Err(_) => {
            error!("[calendar_writeback] no encryption key, worker not started");
            return;
        }
    };
    let Some(host) = std::env::var("HOST_ORG_URL")
        .ok()
        .and_then(|u| instance_host(&u))
    else {
        error!("[calendar_writeback] no usable HOST_ORG_URL, worker not started");
        return;
    };
    let poll = Duration::from_secs(env_u64("CALENDAR_WRITE_POLL_SECS", DEFAULT_POLL_SECS));
    let interval = env_u64("CALENDAR_WRITE_INTERVAL_SECS", DEFAULT_INTERVAL_SECS);
    info!(
        poll_secs = poll.as_secs(),
        interval_secs = interval,
        "[calendar_writeback] worker started"
    );

    let wake = Arc::new(Notify::new());
    start_booking_hook(pool.clone(), &hub, Arc::clone(&wake));

    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(poll);
        loop {
            tokio::select! {
                _ = ticker.tick() => {}
                _ = wake.notified() => {}
            }
            match claim_due(&pool, interval).await {
                Ok(due) => {
                    for target in due {
                        run_target(&pool, &key, &host, target).await;
                    }
                }
                Err(e) => warn!(error = ?e, "[calendar_writeback] could not look for due targets"),
            }
        }
    });
}

/// Wakes the worker when a booking changes (FR-38). The database announces every change to
/// `lawyer_time_slots` after it commits; this marks the lawyers' targets wanted so the next
/// claim picks them up without waiting for the periodic pass. The hub is lossy, which is why the
/// periodic pass exists.
fn start_booking_hook(pool: PgPool, hub: &EventHub, wake: Arc<Notify>) {
    let mut rx = hub.subscribe();
    tokio::spawn(async move {
        loop {
            let users: Option<Vec<i64>> = match rx.recv().await {
                Ok(HubMessage::Event(ev)) if ev.kind == "booking.updated" => Some(ev.user_ids),
                Ok(HubMessage::Event(_)) => continue,
                Ok(HubMessage::ResyncAll) | Err(RecvError::Lagged(_)) => None,
                Err(RecvError::Closed) => break,
            };
            match mark_wanted(&pool, users.as_deref()).await {
                Ok(n) if n > 0 => wake.notify_one(),
                Ok(_) => {}
                Err(e) => warn!(error = ?e, "[calendar_writeback] could not mark targets wanted"),
            }
        }
    });
}

/// Stamps `wanted_at` on the unpaused targets of `users` (every unpaused target when `None`).
/// Returns how many were stamped.
async fn mark_wanted(pool: &PgPool, users: Option<&[i64]>) -> Result<u64, sqlx::Error> {
    let res = sqlx::query(
        "UPDATE calendar_write_targets SET wanted_at = now() \
         WHERE state <> 'paused' \
           AND ($1::bigint[] IS NULL OR lawyer_id::bigint = ANY($1))",
    )
    .bind(users)
    .execute(pool)
    .await?;
    Ok(res.rows_affected())
}

/// Stamps and returns the targets that are wanted, never ran, or whose last attempt is older than
/// `interval_secs`. A second replica running the same query skips the rows this one has locked.
async fn claim_due(pool: &PgPool, interval_secs: u64) -> Result<Vec<Due>, sqlx::Error> {
    let rows = sqlx::query(
        "UPDATE calendar_write_targets t SET last_attempt_at = now() \
         WHERE t.id IN ( \
             SELECT id FROM calendar_write_targets \
             WHERE state <> 'paused' \
               AND (last_attempt_at IS NULL \
                    OR wanted_at > last_attempt_at \
                    OR last_attempt_at < now() - make_interval(secs => $1::double precision)) \
             ORDER BY last_attempt_at NULLS FIRST \
             LIMIT $2 \
             FOR UPDATE SKIP LOCKED) \
         RETURNING t.id, t.lawyer_id, t.state, t.credential_enc",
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
            state: r.get("state"),
            credential_enc: r.get("credential_enc"),
        })
        .collect())
}

/// Short code stored in `calendar_write_targets.last_error`. Never text from the calendar.
pub fn error_code(e: &SyncError) -> &'static str {
    match e {
        SyncError::Target {
            status: Some(401 | 403),
        } => "auth",
        SyncError::Target {
            status: Some(429), ..
        } => "rate_limited",
        SyncError::Target { status: Some(_) } => "http",
        SyncError::Target { status: None } => "unreachable",
        SyncError::Limit(_) => "too_large",
        SyncError::Parse { .. } | SyncError::Time { .. } => "invalid",
        SyncError::UnsafeUrl => "config",
        SyncError::Store(_) => "storage",
        _ => "http",
    }
}

/// Decrypts the credential and builds the target, then runs it. A credential that cannot be
/// opened or an address that is no longer allowed never works on a retry, so it pauses the
/// target instead of failing every few minutes.
async fn run_target(pool: &PgPool, key: &[u8; KEY_LEN], host: &str, due: Due) {
    let target = open_credential(key, &due.credential_enc)
        .ok()
        .and_then(|c| CaldavTarget::new(&c.url, &c.username, &c.password).ok());
    match target {
        Some(target) => run_with(pool, host, &due, &target).await,
        None => {
            warn!(
                target_id = due.id,
                lawyer_id = due.lawyer_id,
                "[calendar_writeback] credential unusable, pausing"
            );
            pause(pool, &due, "config").await;
        }
    }
}

/// One run for one target. Split from [`run_target`] so tests can use a target that needs no
/// network.
async fn run_with<T: WriteTarget>(pool: &PgPool, host: &str, due: &Due, target: &T) {
    let store = PgWriteStore::new(pool.clone());
    let tid = due.id.to_string();

    if due.state == "removing" {
        match tokio::time::timeout(RUN_TIMEOUT, remove_all_ours(target, &store, &tid, host)).await {
            Ok(Ok(n)) => {
                info!(
                    target_id = due.id,
                    removed = n,
                    "[calendar_writeback] removed"
                );
                delete_target(pool, due.id).await;
            }
            // The lawyer asked to disconnect and the calendar no longer accepts the sign-in, so
            // the events can never be removed. Retrying every few minutes would not change that.
            Ok(Err(e)) if e.is_credential_rejected() => {
                warn!(
                    target_id = due.id,
                    "[calendar_writeback] cannot remove events, sign-in refused; disconnecting"
                );
                delete_target(pool, due.id).await;
            }
            Ok(Err(e)) => record_error(pool, due.id, error_code(&e)).await,
            Err(_) => record_error(pool, due.id, "unreachable").await,
        }
        return;
    }

    let cfg = ReconcileConfig::new(host);
    match tokio::time::timeout(
        RUN_TIMEOUT,
        reconcile(target, &store, &tid, &cfg, Utc::now()),
    )
    .await
    {
        Ok(Ok(report)) => {
            info!(
                target_id = due.id,
                lawyer_id = due.lawyer_id,
                created = report.created,
                updated = report.updated,
                deleted = report.deleted,
                failed = report.failed,
                deferred = report.deferred,
                "[calendar_writeback] reconciled"
            );
            for Alert::DeletedAtTarget { booking_id } in report.alerts {
                if let Ok(id) = booking_id.parse() {
                    alert_deleted(pool, due.lawyer_id, id).await;
                }
            }
            // Writes still waiting for a later run, or events the target refused one by one,
            // are not a clean run: the next claim retries them soon.
            let error = (report.failed > 0).then_some("http");
            mark_ok(pool, due.id, error).await;
            flag_conflicts(pool, due.lawyer_id).await;
        }
        Ok(Err(e)) if e.is_credential_rejected() => pause(pool, due, "auth").await,
        Ok(Err(e)) => {
            let code = error_code(&e);
            warn!(
                target_id = due.id,
                lawyer_id = due.lawyer_id,
                code,
                "[calendar_writeback] run failed"
            );
            record_error(pool, due.id, code).await;
        }
        Err(_) => {
            warn!(
                target_id = due.id,
                lawyer_id = due.lawyer_id,
                "[calendar_writeback] run timed out"
            );
            record_error(pool, due.id, "unreachable").await;
        }
    }
}

async fn delete_target(pool: &PgPool, id: i64) {
    if let Err(e) = sqlx::query("DELETE FROM calendar_write_targets WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await
    {
        warn!(error = ?e, target_id = id, "[calendar_writeback] could not delete the target");
    }
}

/// Stops outbound writes for a target and alerts once (FR-32). Reading the lawyer's calendar is
/// a different worker and keeps going. Connecting again clears the pause.
async fn pause(pool: &PgPool, due: &Due, reason: &str) {
    let res = sqlx::query(
        "UPDATE calendar_write_targets \
         SET state = 'paused', paused_reason = $2, last_error = $2 \
         WHERE id = $1 AND state = 'active'",
    )
    .bind(due.id)
    .bind(reason)
    .execute(pool)
    .await;
    match res {
        Ok(r) if r.rows_affected() > 0 => {
            warn!(
                target_id = due.id,
                lawyer_id = due.lawyer_id,
                reason,
                "[calendar_writeback] paused"
            );
            alert_paused(pool, due.id, due.lawyer_id).await;
        }
        Ok(_) => record_error(pool, due.id, reason).await,
        Err(e) => warn!(error = ?e, target_id = due.id, "[calendar_writeback] could not pause"),
    }
}

async fn mark_ok(pool: &PgPool, id: i64, error: Option<&str>) {
    if let Err(e) = sqlx::query(
        "UPDATE calendar_write_targets SET last_ok_at = now(), last_error = $2 WHERE id = $1",
    )
    .bind(id)
    .bind(error)
    .execute(pool)
    .await
    {
        warn!(error = ?e, target_id = id, "[calendar_writeback] could not record the run");
    }
}

async fn record_error(pool: &PgPool, id: i64, code: &str) {
    if let Err(e) = sqlx::query("UPDATE calendar_write_targets SET last_error = $2 WHERE id = $1")
        .bind(id)
        .bind(code)
        .execute(pool)
        .await
    {
        warn!(error = ?e, target_id = id, "[calendar_writeback] could not record the error");
    }
}

// ---------------------------------------------------------------------------------------------
// Conflicts and the pre-booking refresh
// ---------------------------------------------------------------------------------------------

async fn has_target(pool: &PgPool, lawyer_id: i64) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM calendar_write_targets \
                        WHERE lawyer_id::bigint = $1 AND state <> 'removing')",
    )
    .bind(lawyer_id)
    .fetch_one(pool)
    .await
    .unwrap_or(false)
}

/// Flags every future booking of a two-way lawyer that overlaps an event in their own calendar
/// (FR-40), once per booking. Nothing is moved or cancelled: which of the two gives way is the
/// lawyer's call. The booking pages already refuse a time that is taken when it is booked, so
/// this catches an event the firm added afterwards.
pub async fn flag_conflicts(pool: &PgPool, lawyer_id: i32) {
    if !has_target(pool, i64::from(lawyer_id)).await {
        return;
    }
    let ids: Vec<i64> = match sqlx::query_scalar(
        "SELECT s.id FROM lawyer_time_slots s \
         WHERE s.lawyer_id = $1 AND s.status = 'booked' AND s.end_time > now() \
           AND EXISTS (SELECT 1 FROM external_blocks b \
                       JOIN calendar_sources cs ON cs.id = b.source_id \
                       WHERE cs.lawyer_id = $1 AND cs.enabled \
                         AND b.start_time < s.end_time AND s.start_time < b.end_time)",
    )
    .bind(i64::from(lawyer_id))
    .fetch_all(pool)
    .await
    {
        Ok(ids) => ids,
        Err(e) => {
            warn!(error = ?e, lawyer_id, "[calendar_writeback] could not look for conflicts");
            return;
        }
    };
    for id in ids {
        notify_lawyer(
            pool,
            lawyer_id,
            NotifType::CalendarConflict,
            id,
            "A MoreInLaw booking overlaps an event in your connected calendar. Neither was \
             changed. Decide which one to move.",
            false,
        )
        .await;
        notify_admins(
            pool,
            NotifType::CalendarConflict,
            id,
            "A lawyer's MoreInLaw booking overlaps an event in their connected calendar. \
             Neither was changed.",
            false,
        )
        .await;
    }
}

/// Reads the lawyer's own calendar again right before a booking is taken (FR-39), so an event the
/// firm added a minute ago is seen. Bounded by [`FRESH_TIMEOUT`]; past it, or on any failure, the
/// booking goes ahead on the last good data. Call it before a transaction is opened: it waits on
/// the network.
pub async fn refresh_before_booking(pool: &PgPool, lawyer_id: i64) {
    if !has_target(pool, lawyer_id).await {
        return;
    }
    let Ok(lawyer_id) = i32::try_from(lawyer_id) else {
        return;
    };
    let _ = tokio::time::timeout(FRESH_TIMEOUT, refresh_lawyer_sources(pool, lawyer_id)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> [u8; KEY_LEN] {
        [7u8; KEY_LEN]
    }

    fn credential() -> Credential {
        Credential {
            url: "https://cal.example.com/dav/work".into(),
            username: "lawyer".into(),
            password: "hunter2".into(),
        }
    }

    #[test]
    fn a_credential_opens_with_the_same_key_only() {
        let blob = seal_credential(&key(), &credential()).unwrap();
        let back = open_credential(&key(), &blob).unwrap();
        assert_eq!(back.password, "hunter2");
        assert!(open_credential(&[8u8; KEY_LEN], &blob).is_err());
    }

    #[test]
    fn a_sealed_credential_hides_the_password() {
        let blob = seal_credential(&key(), &credential()).unwrap();
        assert!(!blob.windows(7).any(|w| w == b"hunter2"));
        assert!(!format!("{:?}", credential()).contains("hunter2"));
    }

    #[test]
    fn every_write_error_code_fits_the_column_check() {
        // calendar_write_targets_error_check in migration 149.
        let allowed = [
            "auth",
            "unreachable",
            "http",
            "rate_limited",
            "invalid",
            "too_large",
            "storage",
            "config",
        ];
        use calendar_sync::error::Limit;
        for e in [
            SyncError::Target { status: Some(401) },
            SyncError::Target { status: Some(403) },
            SyncError::Target { status: Some(429) },
            SyncError::Target { status: Some(500) },
            SyncError::Target { status: None },
            SyncError::Limit(Limit::Bytes),
            SyncError::UnsafeUrl,
            SyncError::Store("x".into()),
            SyncError::Time { reason: "x" },
            SyncError::Fetch { status: None },
        ] {
            assert!(allowed.contains(&error_code(&e)), "{e:?}");
        }
    }

    #[test]
    fn a_rejected_sign_in_is_auth_and_a_rate_limit_is_not() {
        assert_eq!(error_code(&SyncError::Target { status: Some(401) }), "auth");
        assert_eq!(
            error_code(&SyncError::Target { status: Some(429) }),
            "rate_limited"
        );
    }

    #[test]
    fn the_instance_host_comes_from_the_public_address() {
        assert_eq!(
            instance_host("https://MoreIn.PH:8443/app").as_deref(),
            Some("morein.ph")
        );
        assert_eq!(instance_host("not a url"), None);
    }
}

/// Tests that need a Postgres with the schema loaded (`webrtc/db/dump.sql`):
/// `DATABASE_URL=... cargo test --features sync --bins calendar_writeback::db_tests -- --ignored`
#[cfg(test)]
mod db_tests {
    use super::*;
    use calendar_sync::MemoryTarget;
    use chrono::Duration as Days;

    const HOST: &str = "morein.test";

    async fn pool() -> PgPool {
        PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
            .await
            .unwrap()
    }

    /// The `n`th lawyer in the fixture, so tests running side by side never share a lawyer (a
    /// lawyer has at most one target, and alerts are counted per lawyer).
    async fn a_lawyer(pool: &PgPool, n: i64) -> i32 {
        sqlx::query_scalar("SELECT user_id FROM lawyer_profiles ORDER BY user_id OFFSET $1 LIMIT 1")
            .bind(n)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    async fn a_target(pool: &PgPool, lawyer: i32) -> i64 {
        sqlx::query("DELETE FROM calendar_write_targets WHERE lawyer_id = $1")
            .bind(lawyer)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query_scalar(
            "INSERT INTO calendar_write_targets (lawyer_id, credential_enc, target_host) \
             VALUES ($1, $2, 'cal.example.com') RETURNING id",
        )
        .bind(lawyer)
        .bind(vec![0u8; 40])
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn a_booking(pool: &PgPool, lawyer: i32, days: i64, hour: i64) -> i64 {
        let start = Utc::now()
            .date_naive()
            .and_hms_opt(0, 0, 0)
            .unwrap()
            .and_utc()
            + Days::days(days)
            + Days::hours(hour);
        sqlx::query_scalar(
            "INSERT INTO lawyer_time_slots (lawyer_id, start_time, end_time, status) \
             VALUES ($1, $2, $3, 'booked') RETURNING id",
        )
        .bind(i64::from(lawyer))
        .bind(start)
        .bind(start + Days::minutes(50))
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn due(pool: &PgPool, id: i64) -> Due {
        let r = sqlx::query(
            "SELECT id, lawyer_id, state, credential_enc FROM calendar_write_targets WHERE id = $1",
        )
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
        Due {
            id: r.get("id"),
            lawyer_id: r.get("lawyer_id"),
            state: r.get("state"),
            credential_enc: r.get("credential_enc"),
        }
    }

    async fn alerts(pool: &PgPool, lawyer: i32, kind: NotifType) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM notifications WHERE recipient_user_id = $1 AND notif_type = $2",
        )
        .bind(lawyer)
        .bind(kind.as_str())
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn cleanup(pool: &PgPool, lawyer: i32, target: i64, bookings: &[i64]) {
        sqlx::query("DELETE FROM calendar_write_targets WHERE id = $1")
            .bind(target)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM lawyer_time_slots WHERE id = ANY($1)")
            .bind(bookings)
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM notifications WHERE recipient_user_id = $1 AND notif_type LIKE 'calendar_%'")
            .bind(lawyer)
            .execute(pool)
            .await
            .unwrap();
    }

    fn uid(booking: i64) -> String {
        format!("{booking}.{HOST}@moreinlaw")
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn mappings_round_trip() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool, 0).await;
        let target = a_target(&pool, lawyer).await;
        let store = PgWriteStore::new(pool.clone());
        let tid = target.to_string();
        let m = Mapping {
            booking_id: "7001".into(),
            remote: RemoteRef {
                href: "https://cal.example.com/dav/7001.ics".into(),
                etag: Some("\"e1\"".into()),
            },
            written: Fingerprint {
                start: Utc::now(),
                end: Utc::now() + Days::minutes(50),
                title_hash: u64::MAX - 3,
                link_hash: 0,
            },
            gone_at_target: false,
        };
        store.save_mapping(&tid, &m).await.unwrap();
        let loaded = store.load_mappings(&tid).await.unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].remote, m.remote);
        assert_eq!(loaded[0].written.title_hash, u64::MAX - 3);
        assert!(!loaded[0].gone_at_target);

        let gone = Mapping {
            gone_at_target: true,
            ..m
        };
        store.save_mapping(&tid, &gone).await.unwrap();
        assert!(store.load_mappings(&tid).await.unwrap()[0].gone_at_target);
        store.remove_mapping(&tid, "7001").await.unwrap();
        assert!(store.load_mappings(&tid).await.unwrap().is_empty());
        cleanup(&pool, lawyer, target, &[]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_booking_change_marks_its_lawyers_target_wanted() {
        let pool = pool().await;
        let (a, b) = (a_lawyer(&pool, 1).await, a_lawyer(&pool, 2).await);
        let (ta, tb) = (a_target(&pool, a).await, a_target(&pool, b).await);
        sqlx::query("UPDATE calendar_write_targets SET wanted_at = now() - interval '1 hour', last_attempt_at = now() WHERE id = ANY($1)")
            .bind(vec![ta, tb])
            .execute(&pool)
            .await
            .unwrap();

        // Both are quiet: nothing is due until a booking changes.
        let quiet = claim_due(&pool, 3600).await.unwrap();
        assert!(!quiet.iter().any(|d| d.id == ta || d.id == tb));

        mark_wanted(&pool, Some(&[i64::from(a)])).await.unwrap();
        let due = claim_due(&pool, 3600).await.unwrap();
        assert!(due.iter().any(|d| d.id == ta));
        assert!(!due.iter().any(|d| d.id == tb));

        // A paused target is never claimed, whatever happens to its lawyer's bookings.
        sqlx::query("UPDATE calendar_write_targets SET state = 'paused', paused_reason = 'auth' WHERE id = $1")
            .bind(tb)
            .execute(&pool)
            .await
            .unwrap();
        mark_wanted(&pool, None).await.unwrap();
        let due = claim_due(&pool, 3600).await.unwrap();
        assert!(!due.iter().any(|d| d.id == tb));
        cleanup(&pool, a, ta, &[]).await;
        cleanup(&pool, b, tb, &[]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_booking_is_written_then_moved_then_removed() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool, 3).await;
        let target = a_target(&pool, lawyer).await;
        let booking = a_booking(&pool, lawyer, 3, 9).await;
        let cal = MemoryTarget::new();
        let d = due(&pool, target).await;

        run_with(&pool, HOST, &d, &cal).await;
        assert_eq!(cal.uids(), vec![uid(booking)]);
        assert_eq!(
            cal.title_of(&uid(booking)).unwrap(),
            calendar_sync::write::BUSY_TITLE
        );

        sqlx::query("UPDATE lawyer_time_slots SET start_time = start_time + interval '2 hours', end_time = end_time + interval '2 hours' WHERE id = $1")
            .bind(booking)
            .execute(&pool)
            .await
            .unwrap();
        run_with(&pool, HOST, &d, &cal).await;
        assert_eq!(cal.uids().len(), 1);

        sqlx::query("UPDATE lawyer_time_slots SET status = 'cancelled' WHERE id = $1")
            .bind(booking)
            .execute(&pool)
            .await
            .unwrap();
        run_with(&pool, HOST, &d, &cal).await;
        assert!(cal.uids().is_empty());
        cleanup(&pool, lawyer, target, &[booking]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_target_side_deletion_alerts_the_lawyer_once() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool, 4).await;
        let target = a_target(&pool, lawyer).await;
        let booking = a_booking(&pool, lawyer, 4, 9).await;
        let cal = MemoryTarget::new();
        let d = due(&pool, target).await;

        run_with(&pool, HOST, &d, &cal).await;
        cal.remove(&uid(booking));
        run_with(&pool, HOST, &d, &cal).await;
        run_with(&pool, HOST, &d, &cal).await;

        assert!(cal.uids().is_empty(), "the event must not be put back");
        assert_eq!(
            alerts(&pool, lawyer, NotifType::CalendarEventRemoved).await,
            1
        );
        let still_booked: String =
            sqlx::query_scalar("SELECT status FROM lawyer_time_slots WHERE id = $1")
                .bind(booking)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(still_booked, "booked", "a deletion is not a cancellation");
        cleanup(&pool, lawyer, target, &[booking]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_rejected_credential_pauses_outbound_and_alerts() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool, 5).await;
        let target = a_target(&pool, lawyer).await;
        let booking = a_booking(&pool, lawyer, 5, 9).await;
        let cal = MemoryTarget::new();
        cal.reject_credentials(true);
        let d = due(&pool, target).await;

        run_with(&pool, HOST, &d, &cal).await;

        let (state, reason, error): (String, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT state, paused_reason, last_error FROM calendar_write_targets WHERE id = $1",
        )
        .bind(target)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            (state.as_str(), reason.as_deref(), error.as_deref()),
            ("paused", Some("auth"), Some("auth"))
        );
        assert_eq!(
            alerts(&pool, lawyer, NotifType::CalendarWritePaused).await,
            1
        );

        // Paused: never claimed again, even when due, so a dead password is not retried forever.
        sqlx::query("UPDATE calendar_write_targets SET last_attempt_at = NULL WHERE id = $1")
            .bind(target)
            .execute(&pool)
            .await
            .unwrap();
        assert!(!claim_due(&pool, 1)
            .await
            .unwrap()
            .iter()
            .any(|x| x.id == target));
        cleanup(&pool, lawyer, target, &[booking]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn removing_with_events_deletes_only_ours() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool, 6).await;
        let target = a_target(&pool, lawyer).await;
        let booking = a_booking(&pool, lawyer, 6, 9).await;
        let cal = MemoryTarget::new();
        let firm_event = Utc::now() + Days::days(6);
        cal.put_foreign("lunch@google.com", firm_event, firm_event + Days::hours(1));
        let d = due(&pool, target).await;
        run_with(&pool, HOST, &d, &cal).await;
        assert_eq!(cal.uids().len(), 2);

        sqlx::query("UPDATE calendar_write_targets SET state = 'removing' WHERE id = $1")
            .bind(target)
            .execute(&pool)
            .await
            .unwrap();
        let d = due(&pool, target).await;
        run_with(&pool, HOST, &d, &cal).await;

        assert_eq!(cal.uids(), vec!["lunch@google.com".to_owned()]);
        let left: i64 =
            sqlx::query_scalar("SELECT count(*) FROM calendar_write_targets WHERE id = $1")
                .bind(target)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
        cleanup(&pool, lawyer, target, &[booking]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_conflict_is_flagged_once_per_booking() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool, 7).await;
        let target = a_target(&pool, lawyer).await;
        let booking = a_booking(&pool, lawyer, 7, 9).await;
        let source: i64 = sqlx::query_scalar(
            "INSERT INTO calendar_sources (lawyer_id, label, url_enc) VALUES ($1, 'x', $2) RETURNING id",
        )
        .bind(lawyer)
        .bind(vec![0u8; 40])
        .fetch_one(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO external_blocks (source_id, external_id, start_time, end_time) \
             SELECT $1, 'overlap', start_time + interval '10 minutes', end_time + interval '10 minutes' \
             FROM lawyer_time_slots WHERE id = $2",
        )
        .bind(source)
        .bind(booking)
        .execute(&pool)
        .await
        .unwrap();

        flag_conflicts(&pool, lawyer).await;
        flag_conflicts(&pool, lawyer).await;
        assert_eq!(alerts(&pool, lawyer, NotifType::CalendarConflict).await, 1);

        let status: String =
            sqlx::query_scalar("SELECT status FROM lawyer_time_slots WHERE id = $1")
                .bind(booking)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "booked", "nothing is cancelled or moved");

        sqlx::query("DELETE FROM calendar_sources WHERE id = $1")
            .bind(source)
            .execute(&pool)
            .await
            .unwrap();
        cleanup(&pool, lawyer, target, &[booking]).await;
    }

    #[tokio::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_lawyer_with_no_target_is_never_flagged() {
        let pool = pool().await;
        let lawyer = a_lawyer(&pool, 8).await;
        sqlx::query("DELETE FROM calendar_write_targets WHERE lawyer_id = $1")
            .bind(lawyer)
            .execute(&pool)
            .await
            .unwrap();
        flag_conflicts(&pool, lawyer).await;
        refresh_before_booking(&pool, i64::from(lawyer)).await;
        assert_eq!(alerts(&pool, lawyer, NotifType::CalendarConflict).await, 0);
    }
}
