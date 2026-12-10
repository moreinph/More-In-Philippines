//! Background worker that publishes the kind-30777 lawyer badge to Nostr relays, with
//! retry/backoff: poll, claim a batch with `FOR UPDATE SKIP LOCKED`, exponential backoff, abandon
//! after `max_attempts`, on `account_badges.nostr_delivery_status` (migration 069).
//!
//! `attempt_account_badge` (`badge_issuance.rs`) never blocks on Nostr: it inserts the platform
//! badge row with `nostr_delivery_status = 'pending'` and returns immediately. This worker is
//! now the *only* caller of `nostr_badge::try_publish_badge` — `approve_lawyer` and
//! `badge_request::approve` no longer publish inline, so a misconfigured Host key/relay set or a
//! transient relay failure at approval time no longer permanently loses the publish.
//! Revocation (`lawyer_revocation`) sets `revoked_at` and re-queues the row; the worker then
//! publishes `status: revoked` for it.
//!
//! A badge stays `delivered` once any relay takes it (login renewal and the watermark re-send
//! requeue only `delivered` rows); what each relay answered lives in
//! `account_badge_relay_deliveries`. A new badge goes to one relay first (relay.snort.social while
//! it has room); every other relay gets a copy on later sweeps, never faster than its own limit
//! (`relay_policy`, `relay_pacer`), because noteguard relays IP-ban a server that keeps hitting it.
//! Revocations take each relay's room first, so a revoked lawyer leaves relays before new ones arrive.
//! One relay connection is kept for a whole drain and closed when the queue empties.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::PoisonError;
use std::time::Instant;

use rand::Rng;
use sqlx::PgPool;
use tracing::{error, info, warn};

use nostr_sdk::Client;

use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::badge_relay_delivery::{
    claim_due_retries_for, copies_due, record_full_publish, record_relay, state_after, ClientSlot,
    DueRetry, RelayState,
};
use crate::components::services::nostr_badge::{
    connect_badge_relays, new_badge_client, record_publish_success, try_publish_badge,
    try_publish_badge_to_relay, BadgeError,
};
use crate::components::services::org_relays::host_relays;
use crate::components::services::relay_pacer::{classify, pacer};
use crate::components::services::relay_policy::publish_order;

const POLL_MS: u64 = 30_000;
const COPY_POLL_MS: u64 = 5_000;
const BATCH: i64 = 10;
const MAX_ATTEMPTS: i32 = 8;
/// Upper bound on the exponential backoff, so a long relay/config outage doesn't push a retry
/// out days later than an operator would expect.
const MAX_BACKOFF_SECS: i64 = 3_600;
/// Small pause between publishes within one batch, to avoid firing a burst of near-simultaneous
/// relay connections.
const INTER_REQUEST_PAUSE_MS: u64 = 200;

#[derive(sqlx::FromRow)]
struct BadgeRow {
    id: i64,
    npub: String,
    nostr_delivery_attempts: i32,
    revoked: bool,
    /// Set when the row was retired by a key re-link: `npub` is then the old key.
    retired: bool,
    retired_reviewed_hash: Option<String>,
}

/// Starts the Nostr badge outbox worker. Runs unconditionally: it
/// resolves whether it's configured (`HOST_OPERATOR_NSEC`) per attempt via
/// `try_publish_badge`, and self-throttles to `pending` (no wasted attempts) when it isn't.
pub fn start_nostr_badge_outbox_worker(pool: PgPool) {
    let poll_ms = std::env::var("NOSTR_BADGE_OUTBOX_POLL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(POLL_MS);
    let batch = std::env::var("NOSTR_BADGE_OUTBOX_BATCH")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(BATCH);
    let max_attempts = std::env::var("NOSTR_BADGE_OUTBOX_MAX_ATTEMPTS")
        .ok()
        .and_then(|v| v.parse::<i32>().ok())
        .unwrap_or(MAX_ATTEMPTS);

    tokio::spawn(async move {
        worker_loop(pool, poll_ms, batch, max_attempts).await;
    });
}

async fn worker_loop(pool: PgPool, poll_ms: u64, batch: i64, max_attempts: i32) {
    info!(
        "[nostr_badge_outbox] worker started (poll={}ms, batch={}, max_attempts={})",
        poll_ms, batch, max_attempts
    );

    // A prior process crashing mid-delivery would otherwise strand rows in `in_flight` forever.
    match reset_stranded_in_flight(&pool).await {
        Ok(0) => {}
        Ok(n) => warn!(
            "[nostr_badge_outbox] reset {n} stranded in_flight badge(s) to pending on startup"
        ),
        Err(e) => error!("[nostr_badge_outbox] failed to reset stranded in_flight rows: {e}"),
    }

    let mut slot = ClientSlot::default();
    loop {
        match sweep(&pool, &mut slot, batch, max_attempts, poll_ms).await {
            Ok(0) => {
                if copies_due(&pool).await.unwrap_or(false) {
                    tokio::time::sleep(std::time::Duration::from_millis(COPY_POLL_MS.min(poll_ms)))
                        .await;
                    continue;
                }
                release(&mut slot).await;
                tokio::time::sleep(std::time::Duration::from_millis(poll_ms)).await
            }
            Ok(_) => {}
            Err(e) => {
                error!("[nostr_badge_outbox] sweep failed: {e}");
                release(&mut slot).await;
                tokio::time::sleep(std::time::Duration::from_millis(poll_ms * 2)).await;
            }
        }
    }
}

/// The queue is empty: close the relay connections until there is work again.
async fn release(slot: &mut ClientSlot<Client>) {
    if let Some(client) = slot.take() {
        client.disconnect().await.ok();
    }
}

/// The drain's client, connecting it on first use.
async fn drain_client(slot: &mut ClientSlot<Client>) -> Result<&Client, BadgeError> {
    if slot.is_empty() {
        let client = new_badge_client()?;
        connect_badge_relays(&client).await;
        slot.ensure(|| client);
    }
    slot.get().ok_or(BadgeError::Unconfigured)
}

async fn reset_stranded_in_flight(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let result = sqlx::query!(
        "UPDATE account_badges SET nostr_delivery_status = 'pending'
         WHERE nostr_delivery_status = 'in_flight'"
    )
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}

enum Work {
    Publish(BadgeRow),
    Copy(DueRetry),
}

/// A revoked lawyer must leave every relay before anyone new arrives: during a claim wave, new
/// badges' first sends fall through to every relay once snort is full and would take all their
/// room, so revocations go first and new badges before the remaining copies.
fn sweep_order(rows: Vec<BadgeRow>, retries: Vec<DueRetry>) -> Vec<Work> {
    let (revoked_rows, rows): (Vec<_>, Vec<_>) = rows.into_iter().partition(|r| r.revoked);
    let (revoked_copies, copies): (Vec<_>, Vec<_>) = retries.into_iter().partition(|c| c.revoked);
    revoked_rows
        .into_iter()
        .map(Work::Publish)
        .chain(revoked_copies.into_iter().map(Work::Copy))
        .chain(rows.into_iter().map(Work::Publish))
        .chain(copies.into_iter().map(Work::Copy))
        .collect()
}

async fn claim_badges(pool: &PgPool, batch: i64) -> Result<Vec<BadgeRow>, sqlx::Error> {
    sqlx::query_as(
        "UPDATE account_badges SET
            nostr_delivery_status = 'in_flight',
            nostr_last_attempt_at = NOW(),
            nostr_delivery_attempts = nostr_delivery_attempts + 1
         WHERE id IN (
             SELECT b.id FROM account_badges b
             WHERE b.badge_type = 'lawyer'
               AND b.nostr_delivery_status IN ('pending', 'failed')
               AND b.nostr_next_attempt_at <= NOW()
               AND (b.revoked_at IS NULL
                    -- a revoked row is published only while it is the npub's newest lawyer row
                    OR NOT EXISTS (
                        SELECT 1 FROM account_badges n
                        WHERE COALESCE(n.retired_npub, n.npub) = COALESCE(b.retired_npub, b.npub)
                          AND n.badge_type = 'lawyer'
                          AND (n.revoked_at IS NULL OR n.id > b.id)))
             ORDER BY (b.revoked_at IS NOT NULL) DESC, b.nostr_next_attempt_at
             LIMIT $1
             FOR UPDATE OF b SKIP LOCKED
         )
         RETURNING id, COALESCE(retired_npub, npub) AS npub, nostr_delivery_attempts,
                   (revoked_at IS NOT NULL) AS revoked, (retired_npub IS NOT NULL) AS retired,
                   retired_reviewed_hash",
    )
    .bind(batch)
    .fetch_all(pool)
    .await
}

/// Claims up to `batch` due rows, publishes each one, and writes the outcome back. Returns the
/// number of rows claimed this cycle so the caller can poll immediately instead of sleeping when
/// there's more work queued.
async fn sweep(
    pool: &PgPool,
    slot: &mut ClientSlot<Client>,
    batch: i64,
    max_attempts: i32,
    poll_ms: u64,
) -> Result<usize, sqlx::Error> {
    // Nothing to sign with or publish to: leave every pending badge untouched (no claim, no
    // writes, no per-row warning) until the Host is configured. Without this the sweep claimed
    // the batch, found it unconfigured, put it back as immediately due, and -- having "done"
    // a batch -- looped again without sleeping: a warning every ~200ms and constant writes.
    if !badge_publishing_configured() {
        if !UNCONFIGURED_LOGGED.swap(true, Ordering::Relaxed) {
            info!("[nostr_badge_outbox] badge publishing not configured -- pending badges wait until HOST_OPERATOR_NSEC is set");
        }
        return Ok(0);
    }

    let rows = claim_badges(pool, batch).await?;

    // Delivered in `sweep_order`. A relay that missed an earlier badge is never retried inline, where a dead relay would add its timeout to every badge.
    let retries = claim_ready_retries(pool, batch).await?;
    if rows.is_empty() && retries.is_empty() {
        return Ok(0);
    }
    let count = rows.len() + retries.len();

    let client = match drain_client(slot).await {
        Ok(c) => c,
        Err(_) => {
            for row in rows {
                if let Err(e) = revert_to_pending_unconfigured(pool, row.id, poll_ms).await {
                    error!(error = ?e, badge_id = row.id, "[nostr_badge_outbox] failed to revert unconfigured row to pending");
                }
            }
            return Ok(count);
        }
    };

    for work in sweep_order(rows, retries) {
        match work {
            Work::Publish(row) => deliver_one(pool, client, row, max_attempts, poll_ms).await,
            Work::Copy(retry) => retry_relay(pool, client, retry, max_attempts).await,
        }
        tokio::time::sleep(std::time::Duration::from_millis(INTER_REQUEST_PAUSE_MS)).await;
    }

    Ok(count)
}

/// Copies and retries due on each relay, at most as many as the relay has room for right now; a
/// relay with no room is not touched, so its rows simply wait in the table.
async fn claim_ready_retries(pool: &PgPool, batch: i64) -> Result<Vec<DueRetry>, sqlx::Error> {
    let mut claimed = Vec::new();
    // Each relay's room also counts the overall cap, which all relays share, so what one relay
    // claims comes off the next one's.
    let mut overall = pacer()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .available_overall(Instant::now()) as i64;
    for relay in publish_order(&host_relays()) {
        if overall <= 0 {
            break;
        }
        let room = pacer()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .available(&relay, Instant::now()) as i64;
        if room > 0 {
            let due = claim_due_retries_for(pool, &relay, room.min(batch).min(overall)).await?;
            overall -= due.len() as i64;
            claimed.extend(due);
        }
    }
    Ok(claimed)
}

async fn retry_relay(pool: &PgPool, client: &Client, retry: DueRetry, max_attempts: i32) {
    // New badges in the same sweep may have used the room counted at claim time.
    let room = pacer()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .try_take(&retry.relay_url, Instant::now());
    if let Err(wait) = room {
        let state = RelayState::Deferred {
            attempts: retry.attempts,
            wait_secs: wait.as_secs().max(1) as i64,
        };
        if let Err(e) = record_relay(pool, retry.badge_id, &retry.relay_url, state, None).await {
            error!(error = ?e, badge_id = retry.badge_id, relay = %retry.relay_url, "[nostr_badge_outbox] failed to defer relay copy");
        }
        return;
    }
    let status = if retry.revoked { "revoked" } else { "active" };
    let reviewed_override = retry.retired.then(|| retry.retired_reviewed_hash.clone());
    let outcome = try_publish_badge_to_relay(
        pool,
        client,
        &retry.npub,
        status,
        reviewed_override,
        &retry.relay_url,
    )
    .await;
    let error = match &outcome {
        Ok(()) => None,
        Err(BadgeError::Retryable(m) | BadgeError::Permanent(m)) => Some(m.as_str()),
        // The key vanished mid-drain; leave the lease to run out rather than burn an attempt.
        Err(BadgeError::Unconfigured | BadgeError::Paced(_)) => return,
    };
    if let Some(message) = error {
        pacer()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .refused(&retry.relay_url, classify(message), Instant::now());
    }
    let state = state_after(retry.attempts, error, max_attempts);
    if let Err(e) = record_relay(pool, retry.badge_id, &retry.relay_url, state, error).await {
        error!(error = ?e, badge_id = retry.badge_id, relay = %retry.relay_url, "[nostr_badge_outbox] failed to record relay retry");
    }
}

async fn deliver_one(
    pool: &PgPool,
    client: &Client,
    row: BadgeRow,
    max_attempts: i32,
    poll_ms: u64,
) {
    let status = if row.revoked { "revoked" } else { "active" };
    let reviewed_override = row.retired.then(|| row.retired_reviewed_hash.clone());
    match try_publish_badge(pool, client, &row.npub, status, reviewed_override).await {
        Ok(published) => {
            let event_id = published.event_id.clone();
            if let Err(e) = record_publish_success(pool, row.id, &published).await {
                error!(error = ?e, badge_id = row.id, "[nostr_badge_outbox] failed to record delivered badge");
                return;
            }
            if let Err(e) = record_full_publish(
                pool,
                row.id,
                &published.relays,
                &published.copies,
                max_attempts,
            )
            .await
            {
                error!(error = ?e, badge_id = row.id, "[nostr_badge_outbox] failed to record per-relay results");
            }
            log_event(
                pool,
                LogEventParams {
                    category: "badge",
                    event_type: if row.revoked {
                        "badge.nostr_revoked_delivered"
                    } else {
                        "badge.nostr_delivered"
                    },
                    severity: "info",
                    actor_user_id: None,
                    actor_npub: Some(&row.npub),
                    actor_role: Some("lawyer"),
                    message: if row.revoked {
                        "Lawyer badge revocation published to Nostr"
                    } else {
                        "Lawyer badge published to Nostr"
                    },
                    details: Some(serde_json::json!({
                        "badge_id": row.id,
                        "event_id": event_id,
                    })),
                },
            )
            .await;
        }
        Err(BadgeError::Unconfigured) => {
            // Not a delivery failure — the Host key/relays simply aren't configured yet.
            // Revert the claim back to `pending` without touching attempts/backoff.
            if let Err(e) = revert_to_pending_unconfigured(pool, row.id, poll_ms).await {
                error!(error = ?e, badge_id = row.id, "[nostr_badge_outbox] failed to revert unconfigured row to pending");
            }
        }
        Err(BadgeError::Paced(wait)) => {
            // Every relay is at its limit: not a failure, so no attempt and no error.
            let wait_ms = wait.as_millis().max(1_000) as u64;
            if let Err(e) = revert_to_pending_unconfigured(pool, row.id, wait_ms).await {
                error!(error = ?e, badge_id = row.id, "[nostr_badge_outbox] failed to put a paced badge back");
            }
        }
        Err(err) => {
            let (message, permanent) = match err {
                BadgeError::Permanent(m) => (m, true),
                BadgeError::Retryable(m) => (m, false),
                BadgeError::Unconfigured | BadgeError::Paced(_) => unreachable!("handled above"),
            };
            let attempts = row.nostr_delivery_attempts;
            let abandon = permanent || attempts >= max_attempts;

            if abandon {
                if let Err(e) = mark_abandoned(pool, row.id, &message).await {
                    error!(error = ?e, badge_id = row.id, "[nostr_badge_outbox] failed to record abandoned delivery");
                    return;
                }
                warn!(
                    badge_id = row.id,
                    npub = row.npub,
                    attempts,
                    permanent,
                    "[nostr_badge_outbox] giving up on publishing this badge"
                );
                log_event(
                    pool,
                    LogEventParams {
                        category: "badge",
                        event_type: "badge.nostr_delivery_abandoned",
                        severity: "warning",
                        actor_user_id: None,
                        actor_npub: Some(&row.npub),
                        actor_role: Some("lawyer"),
                        message: "Gave up publishing a lawyer badge to Nostr",
                        details: Some(serde_json::json!({
                            "badge_id": row.id,
                            "attempts": attempts,
                            "reason": message,
                        })),
                    },
                )
                .await;
            } else {
                let backoff = backoff_secs(attempts);
                if let Err(e) = mark_failed(pool, row.id, &message, backoff).await {
                    error!(error = ?e, badge_id = row.id, "[nostr_badge_outbox] failed to record failed delivery attempt");
                }
                warn!(
                    badge_id = row.id,
                    npub = row.npub,
                    attempts,
                    backoff,
                    "[nostr_badge_outbox] delivery failed, will retry"
                );
            }
        }
    }
}

/// Exponential backoff capped at `MAX_BACKOFF_SECS`, with up to 20% jitter so many badges
/// failing at once don't all retry in lockstep.
fn backoff_secs(attempts: i32) -> i64 {
    let base = 2i64
        .saturating_pow(attempts.max(0) as u32)
        .min(MAX_BACKOFF_SECS);
    let jitter = rand::thread_rng().gen_range(0..=(base / 5).max(1));
    (base + jitter).min(MAX_BACKOFF_SECS)
}

async fn mark_failed(
    pool: &PgPool,
    badge_id: i64,
    error_message: &str,
    backoff_secs: i64,
) -> Result<(), sqlx::Error> {
    let truncated: String = error_message.chars().take(500).collect();
    sqlx::query!(
        "UPDATE account_badges SET
            nostr_delivery_status = 'failed',
            nostr_next_attempt_at = NOW() + ($1 || ' seconds')::interval,
            nostr_last_error = $2
         WHERE id = $3",
        backoff_secs.to_string(),
        truncated,
        badge_id
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Reverts a claimed row's `nostr_delivery_status` back to `pending` when the Host key/relays
/// aren't usable (e.g. set but not a valid key -- the fully-unset case never claims rows, see
/// `sweep`). Deliberately distinct from `mark_failed`: no `nostr_last_error` write, and it hands
/// back the attempt `sweep` charged when it claimed the row, so a badge that only ever waited on
/// configuration isn't abandoned early once it's fixed.
///
/// Not due again until the next poll: put back as immediately due, the next sweep re-claimed it
/// at once, and the worker never slept -- a hot loop for as long as the Host stayed unconfigured.
async fn revert_to_pending_unconfigured(
    pool: &PgPool,
    badge_id: i64,
    poll_ms: u64,
) -> Result<(), sqlx::Error> {
    let wait_secs = poll_ms.div_ceil(1000).max(1);
    sqlx::query!(
        "UPDATE account_badges SET
            nostr_delivery_status = 'pending',
            nostr_delivery_attempts = GREATEST(nostr_delivery_attempts - 1, 0),
            nostr_next_attempt_at = NOW() + ($1 || ' seconds')::interval
         WHERE id = $2",
        wait_secs.to_string(),
        badge_id
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Logged once per process when publishing is unconfigured, instead of once per badge per sweep.
static UNCONFIGURED_LOGGED: AtomicBool = AtomicBool::new(false);

/// Whether there's a Host key to sign badges with; relays always exist (the kernel's defaults).
/// Reads the env only -- `nostr_keys::host_operator_keys()` warns on every call when the key is
/// unset, which is right for a real publish attempt but would make this check itself spam the log.
fn badge_publishing_configured() -> bool {
    badge_publishing_configured_from(std::env::var("HOST_OPERATOR_NSEC").ok().as_deref())
}

fn badge_publishing_configured_from(nsec: Option<&str>) -> bool {
    nsec.is_some_and(|v| !v.trim().is_empty())
}

async fn mark_abandoned(
    pool: &PgPool,
    badge_id: i64,
    error_message: &str,
) -> Result<(), sqlx::Error> {
    let truncated: String = error_message.chars().take(500).collect();
    sqlx::query!(
        "UPDATE account_badges SET nostr_delivery_status = 'abandoned', nostr_last_error = $1
         WHERE id = $2",
        truncated,
        badge_id
    )
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {

    #[test]
    fn badge_publishing_needs_only_a_key() {
        use super::badge_publishing_configured_from as configured;
        assert!(configured(Some("nsec1abc")));
        assert!(!configured(Some("   ")));
        assert!(!configured(None));
    }

    use super::*;

    #[test]
    fn backoff_grows_and_is_capped() {
        assert!(backoff_secs(0) <= 2);
        assert!(backoff_secs(3) >= 8 && backoff_secs(3) <= 10);
        assert!(backoff_secs(20) <= MAX_BACKOFF_SECS);
    }

    fn row(id: i64, revoked: bool) -> BadgeRow {
        BadgeRow {
            id,
            npub: format!("npub{id}"),
            nostr_delivery_attempts: 1,
            revoked,
            retired: false,
            retired_reviewed_hash: None,
        }
    }

    fn copy(badge_id: i64, revoked: bool) -> DueRetry {
        DueRetry {
            badge_id,
            relay_url: "wss://relay.damus.io".into(),
            attempts: 0,
            npub: format!("npub{badge_id}"),
            revoked,
            retired: false,
            retired_reviewed_hash: None,
        }
    }

    fn ids(work: &[Work]) -> Vec<(char, i64)> {
        work.iter()
            .map(|w| match w {
                Work::Publish(r) => ('P', r.id),
                Work::Copy(c) => ('C', c.badge_id),
            })
            .collect()
    }

    #[test]
    fn revocations_go_first_in_a_sweep() {
        let work = sweep_order(
            vec![row(1, false), row(2, true)],
            vec![copy(3, false), copy(4, true)],
        );
        assert_eq!(ids(&work), [('P', 2), ('C', 4), ('P', 1), ('C', 3)]);
    }

    #[test]
    fn sweep_order_keeps_due_order_within_a_group() {
        let work = sweep_order(
            vec![row(1, false), row(2, false)],
            vec![copy(3, false), copy(4, false)],
        );
        assert_eq!(ids(&work), [('P', 1), ('P', 2), ('C', 3), ('C', 4)]);
    }

    /// Needs a Postgres with the schema loaded:
    /// `DATABASE_URL=... cargo test --bins claim_badges_puts -- --ignored`
    #[actix_web::test]
    #[ignore]
    async fn claim_badges_puts_revocations_first() {
        let pool = PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
            .await
            .unwrap();
        // Everything else due would be claimed too; park it so only these two compete.
        sqlx::query(
            "UPDATE account_badges SET nostr_next_attempt_at = now() + interval '1 day'
             WHERE nostr_delivery_status IN ('pending', 'failed')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let mut ids = Vec::new();
        for (i, revoked) in [(0, false), (1, true)] {
            let npub = format!("npub1revokefirst{i}");
            sqlx::query("INSERT INTO users (npub) VALUES ($1) ON CONFLICT DO NOTHING")
                .bind(&npub)
                .execute(&pool)
                .await
                .unwrap();
            // dump.sql's id sequence trails its rows, so the id is picked here.
            let id: i64 = sqlx::query_scalar(
                "INSERT INTO account_badges (id, npub, badge_type, badge_image,
                     nostr_delivery_status, nostr_next_attempt_at, revoked_at)
                 VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM account_badges), $1, 'lawyer', '',
                         'pending', now() - make_interval(mins => 10 - $2),
                         CASE WHEN $3 THEN now() END)
                 RETURNING id",
            )
            .bind(&npub)
            .bind(i)
            .bind(revoked)
            .fetch_one(&pool)
            .await
            .unwrap();
            ids.push(id);
        }

        let claimed = claim_badges(&pool, 1).await.unwrap();
        sqlx::query("DELETE FROM account_badges WHERE id = ANY($1)")
            .bind(&ids)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM users WHERE npub LIKE 'npub1revokefirst%'")
            .execute(&pool)
            .await
            .unwrap();

        assert_eq!(claimed.len(), 1);
        assert_eq!(
            claimed[0].id, ids[1],
            "the newer but revoked badge is claimed first"
        );
    }
}
