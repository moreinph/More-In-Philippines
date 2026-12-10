//! Server-side publishing of the NIP-51 kind-30000 "host group roster" (Follow Set) — a
//! Host-signed, publicly-readable list of this Host's staff and lawyers (`role` of
//! `lawyer`, `paralegal` or `host`; clients are deliberately excluded), as discovery/
//! membership metadata for a future MLS-based host-group chat feature (not built yet — this
//! module only covers the roster layer). Clients were never meant to be members of that chat,
//! and including them would churn the roster on every client signup for no benefit — narrowed
//! 2026-09-25 (was originally every non-deactivated account, any role).
//!
//! Signing and relay model exactly mirror the kind-30777 lawyer badge (`nostr_badge.rs`):
//! signed with `HOST_OPERATOR_NSEC`, published to the shared default relays plus `HOST_BADGE_RELAYS`. No new env vars.
//! Each relay gets it only if the roster fits that relay's size and tag limits and the relay
//! has room under its rate limit (`relay_policy`, `relay_pacer`); a Host with more than about
//! 5,000 members sees "The roster is too large for every relay."
//!
//! Two ways to trigger a republish:
//! - **Automatic**, via `mark_roster_dirty()` — called from the same account-lifecycle
//!   chokepoints that already issue badges (lawyer approval and claim, paralegal invite
//!   redemption) plus account deactivation/reactivation, since those are the only places
//!   staff/lawyer membership actually changes. It only flags the roster; the debounce worker
//!   publishes at most once every `ROSTER_DEBOUNCE_SECS` (default 60) while it is flagged, so
//!   a bulk claim wave costs one publish a minute rather than one per lawyer.
//! - **Manual**, via `publish_host_group_roster()` directly — a Super Admin action
//!   (`POST /host/organization/roster/republish`) that needs to see whether it actually
//!   worked, so failures are returned as `ApiError`, not just logged. Serves as a backfill/
//!   force-refresh, not the primary mechanism now that automatic triggers cover it.
//!
//! Membership is a pure projection of Postgres at publish time (there is no separate
//! roster-membership table to keep in sync). `host_group_roster_state` (migration 068) only
//! remembers the outcome of the last publish (event id, timestamp, member count) so the admin
//! panel can show that without a relay round-trip.
//!
//! See `webrtc/docs/nostr/nostr-nips-and-kinds.md` for the full kind/NIP inventory, including
//! the note on kind 30000 already being (mis)used by the experimental WebRTC-signaling path.

use std::sync::PoisonError;
use std::time::Instant;

use chrono::{DateTime, Utc};
use moreinlaw_kernel::roster::{build_roster, MAX_ROSTER_MEMBERS};
use nostr_sdk::prelude::*;
use sqlx::PgPool;
use tracing::{error, info, warn};

use super::nostr_keys::host_operator_keys;
use super::org_relays::host_relays;
use super::relay_pacer::{classify, pacer, Refusal};
use super::relay_policy::{fits, policy_for, publish_order};
use crate::components::errors::ApiError;
use crate::components::structs::host_group_roster::HostGroupRosterMember;

/// Every non-deactivated staff/lawyer account on this Host — clients excluded (see module
/// doc). `npub` is `NOT NULL` on every row, so no filter beyond role + `deactivated_at` is
/// needed. Shared by the publisher and the count, so the admin panel's number is exactly who
/// the next publish would list.
const ROSTER_MEMBER_FILTER: &str =
    "deactivated_at IS NULL AND role IN ('lawyer', 'paralegal', 'host')";

/// Every current member, in id order, as the publish lists them.
pub async fn fetch_roster_members(pool: &PgPool) -> Result<Vec<HostGroupRosterMember>, ApiError> {
    sqlx::query_as::<_, HostGroupRosterMember>(&format!(
        "SELECT id AS user_id, npub FROM users WHERE {ROSTER_MEMBER_FILTER} ORDER BY id"
    ))
    .fetch_all(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "[HOST_GROUP_ROSTER] failed to fetch roster members");
        ApiError::Db(e)
    })
}

/// How many accounts the roster holds right now, for the Host's Group Roster panel.
pub async fn count_roster_members(pool: &PgPool) -> Result<i64, ApiError> {
    sqlx::query_scalar::<_, i64>(&format!(
        "SELECT COUNT(*) FROM users WHERE {ROSTER_MEMBER_FILTER}"
    ))
    .fetch_one(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "[HOST_GROUP_ROSTER] failed to count roster members");
        ApiError::Db(e)
    })
}

/// How many members a publish actually lists: the kernel keeps only the first
/// `MAX_ROSTER_MEMBERS`, and the Host panel says so when the count is over it.
pub fn listed_member_count(current: i64) -> i64 {
    current.min(MAX_ROSTER_MEMBERS as i64)
}

/// Flags the roster for the debounce worker after a membership change (lawyer approval or claim,
/// paralegal invite redemption, deactivation/reactivation). Publishing inline instead meant one
/// full roster per approval, 10,000 of them for a bulk batch. `COALESCE` keeps the first mark, so
/// the flag records how long the roster has been stale. Never fails the account action.
pub async fn mark_roster_dirty(pool: &PgPool) {
    if let Err(e) = sqlx::query(
        "UPDATE host_group_roster_state SET dirty_since = COALESCE(dirty_since, NOW()) WHERE id = 1",
    )
    .execute(pool)
    .await
    {
        warn!(error = ?e, "[HOST_GROUP_ROSTER] failed to mark roster dirty (non-fatal)");
    }
}

fn roster_publish_due(
    dirty_since: Option<DateTime<Utc>>,
    last_published_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
    debounce: chrono::Duration,
) -> bool {
    dirty_since.is_some() && last_published_at.is_none_or(|t| now - t >= debounce)
}

pub fn start_roster_debounce_worker(pool: PgPool) {
    let debounce_secs = std::env::var("ROSTER_DEBOUNCE_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(DEFAULT_DEBOUNCE_SECS);
    tokio::spawn(async move {
        info!("[HOST_GROUP_ROSTER] debounce worker started (debounce={debounce_secs}s)");
        let debounce = chrono::Duration::seconds(debounce_secs as i64);
        let tick = std::time::Duration::from_secs(debounce_secs.clamp(1, POLL_SECS));
        loop {
            let backoff = debounce_pass(&pool, debounce).await;
            tokio::time::sleep(if backoff {
                debounce.to_std().unwrap_or(tick)
            } else {
                tick
            })
            .await;
        }
    });
}

const DEFAULT_DEBOUNCE_SECS: u64 = 60;
const POLL_SECS: u64 = 10;

/// Whether a relay should get this roster later: it had no room, or asked us to wait, or could
/// not be reached. A refusal on content (too large, not allowed) would refuse again.
fn roster_needs_republish(skipped_for_room: bool, refusals: &[Refusal]) -> bool {
    skipped_for_room || refusals.iter().any(|r| *r != Refusal::Other)
}

/// One check of the dirty flag. Returns true when a publish failed, so the worker waits a full
/// debounce before retrying instead of hitting dead relays every tick.
async fn debounce_pass(pool: &PgPool, debounce: chrono::Duration) -> bool {
    let state = sqlx::query_as::<_, (Option<DateTime<Utc>>, Option<DateTime<Utc>>)>(
        "SELECT dirty_since, last_published_at FROM host_group_roster_state WHERE id = 1",
    )
    .fetch_optional(pool)
    .await;
    let (dirty_since, last_published_at) = match state {
        Ok(Some(row)) => row,
        Ok(None) => return false,
        Err(e) => {
            warn!(error = ?e, "[HOST_GROUP_ROSTER] failed to read roster state");
            return false;
        }
    };
    let Some(marked_at) = dirty_since else {
        return false;
    };
    if !roster_publish_due(dirty_since, last_published_at, Utc::now(), debounce) {
        return false;
    }

    // Clearing the flag before publishing, guarded on the value just read, means a second
    // backend replica can't publish the same change, and a mark made during the publish
    // survives for the next pass.
    let claimed = sqlx::query(
        "UPDATE host_group_roster_state SET dirty_since = NULL WHERE id = 1 AND dirty_since = $1",
    )
    .bind(marked_at)
    .execute(pool)
    .await;
    match claimed {
        Ok(r) if r.rows_affected() == 1 => {}
        Ok(_) => return false,
        Err(e) => {
            warn!(error = ?e, "[HOST_GROUP_ROSTER] failed to claim dirty roster");
            return false;
        }
    }

    match publish_host_group_roster(pool, None).await {
        Ok(_) => false,
        Err(e) => {
            warn!(error = ?e, "[HOST_GROUP_ROSTER] debounced republish failed; will retry");
            if let Err(e) = sqlx::query(
                "UPDATE host_group_roster_state SET dirty_since = LEAST(dirty_since, $1) WHERE id = 1",
            )
            .bind(marked_at)
            .execute(pool)
            .await
            {
                error!(error = ?e, "[HOST_GROUP_ROSTER] failed to restore dirty flag");
            }
            true
        }
    }
}

/// Builds, signs, and publishes the kind-30000 roster event listing every current member as a
/// `p` tag, then records the result in `host_group_roster_state`. Returns the published event
/// id and member count on success.
///
/// Returns `ApiError::Internal` if the Host key or relay list isn't configured, or if signing
/// fails — this is admin-triggered, so unlike badge publishing, the caller (and the admin) do
/// need to know it didn't work.
pub async fn publish_host_group_roster(
    pool: &PgPool,
    actor_user_id: Option<i32>,
) -> Result<(String, i32), ApiError> {
    let keys = host_operator_keys().ok_or_else(|| {
        ApiError::Internal(
            "Host operator key is not configured (HOST_OPERATOR_NSEC unset or invalid)."
                .to_string(),
        )
    })?;

    let relays = publish_order(&host_relays());

    let members = fetch_roster_members(pool).await?;

    let mut pubkeys = Vec::with_capacity(members.len());
    for member in &members {
        match PublicKey::from_bech32(&member.npub) {
            Ok(pk) => pubkeys.push(pk),
            Err(e) => {
                warn!(error = %e, npub = %member.npub, "[HOST_GROUP_ROSTER] skipping invalid npub");
            }
        }
    }

    let event = build_roster(&keys, &pubkeys).map_err(|e| {
        error!(error = %e, "[HOST_GROUP_ROSTER] failed to build/sign roster event");
        ApiError::Internal("Failed to build the roster event.".to_string())
    })?;
    let event_id_hex = event.id.to_hex();

    // A relay refuses an event over its size or tag limit, and some drop the connection for it,
    // so the roster goes only to relays it fits; past ~5,000 members that is none.
    let (bytes, tags) = (event.as_json().len(), event.tags().len());
    let targets: Vec<String> = relays
        .into_iter()
        .filter(|relay| {
            let fit = fits(&policy_for(relay), bytes, tags);
            if !fit {
                info!(relay = %relay, bytes, tags, "[HOST_GROUP_ROSTER] roster too large for this relay, skipped");
            }
            fit
        })
        .collect();
    if targets.is_empty() {
        error!(
            bytes,
            tags, "[HOST_GROUP_ROSTER] roster too large for every relay"
        );
        return Err(ApiError::Internal(
            "The roster is too large for every relay.".to_string(),
        ));
    }

    let client = Client::new(keys.clone());
    for relay in &targets {
        if let Err(e) = client.add_relay(relay).await {
            warn!(relay = %relay, error = %e, "[HOST_GROUP_ROSTER] failed to add relay");
        }
    }
    client.connect().await;
    let mut accepted = 0;
    let mut skipped_for_room = false;
    let mut refusals = Vec::new();
    for relay in &targets {
        let room = pacer()
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .try_take(relay, Instant::now());
        if room.is_err() {
            skipped_for_room = true;
            info!(relay = %relay, "[HOST_GROUP_ROSTER] relay at its limit, skipped until the next publish");
            continue;
        }
        match client.send_event_to([relay.as_str()], event.clone()).await {
            Ok(_) => accepted += 1,
            Err(e) => {
                let message = e.to_string();
                warn!(relay = %relay, error = %message, "[HOST_GROUP_ROSTER] relay refused the roster");
                let refusal = classify(&message);
                pacer()
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .refused(relay, refusal, Instant::now());
                refusals.push(refusal);
            }
        }
    }
    client.disconnect().await.ok();
    if accepted > 0 && roster_needs_republish(skipped_for_room, &refusals) {
        // The debounce worker cleared the flag before calling this, so this mark survives and
        // the relays that missed get the roster after the next debounce.
        mark_roster_dirty(pool).await;
    }

    if accepted == 0 {
        error!("[HOST_GROUP_ROSTER] no relay took the roster");
        return Err(ApiError::Internal(
            "Failed to publish the roster to relays.".to_string(),
        ));
    }

    let member_count = members.len() as i32;
    sqlx::query!(
        "UPDATE host_group_roster_state
         SET last_event_id = $1, last_published_at = NOW(), member_count = $2, updated_by_user_id = $3
         WHERE id = 1",
        event_id_hex,
        member_count,
        actor_user_id,
    )
    .execute(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "[HOST_GROUP_ROSTER] failed to update roster state");
        ApiError::Db(e)
    })?;

    Ok((event_id_hex, member_count))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone, Utc};

    #[test]
    fn roster_debounce_coalesces() {
        let t0 = Utc.with_ymd_and_hms(2026, 12, 4, 9, 0, 0).unwrap();
        let debounce = Duration::seconds(60);

        assert!(roster_publish_due(Some(t0), None, t0, debounce));
        assert!(!roster_publish_due(
            None,
            Some(t0),
            t0 + Duration::hours(1),
            debounce
        ));

        // Approvals marked dirty throughout the minute after a publish all wait for one publish.
        let dirty = Some(t0 + Duration::seconds(1));
        for s in 1..60 {
            assert!(!roster_publish_due(
                dirty,
                Some(t0),
                t0 + Duration::seconds(s),
                debounce
            ));
        }
        assert!(roster_publish_due(
            dirty,
            Some(t0),
            t0 + Duration::seconds(60),
            debounce
        ));
    }

    #[test]
    fn roster_republishes_when_a_relay_had_no_room() {
        use super::super::relay_pacer::Refusal;
        assert!(!roster_needs_republish(false, &[]));
        assert!(!roster_needs_republish(false, &[Refusal::Other]));
        assert!(roster_needs_republish(true, &[]));
        assert!(roster_needs_republish(false, &[Refusal::RateLimited]));
        assert!(roster_needs_republish(false, &[Refusal::Unreachable]));
        assert!(roster_needs_republish(false, &[Refusal::Banned]));
    }

    #[test]
    fn roster_panel_reports_the_kernel_cap() {
        // The cap is the kernel's: 10,000 in 0.5.1, back to 2,000 in 0.6.0.
        let cap = MAX_ROSTER_MEMBERS as i64;
        assert_eq!(listed_member_count(cap - 1), cap - 1);
        assert_eq!(listed_member_count(cap), cap);
        assert_eq!(listed_member_count(cap + 2_345), cap);
    }
}
