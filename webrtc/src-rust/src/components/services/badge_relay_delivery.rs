//! What each relay answered when a lawyer's verified badge was published, and when to try a
//! relay that missed it again. A relay that keeps refusing ends as "partial" and the Host sees it
//! counted. This runs in the background after a lawyer is approved or claims an account; the
//! symptom is "my badge shows on some apps but not others".

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use sqlx::PgPool;

use super::relay_pacer::{burst, classify, cool_down, Pacer, Refusal};

#[derive(Debug, Clone, PartialEq)]
pub struct RelayResult {
    pub relay_url: String,
    pub accepted: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayState {
    Delivered,
    Retry {
        attempts: i32,
        backoff_secs: i64,
    },
    /// Waiting on the relay's own limit, not on a failure: no attempt is counted.
    Deferred {
        attempts: i32,
        wait_secs: i64,
    },
    Partial {
        attempts: i32,
    },
}

/// A relay that has not been sent the badge yet: it gets its copy when its allowance has room.
pub const COPY: RelayState = RelayState::Deferred {
    attempts: 0,
    wait_secs: 0,
};

/// The state after a relay answered (`error` None = accepted). A rate limit or a ban is the
/// relay asking us to wait, so it defers without an attempt; counting it would end the relay
/// as "partial" after a single long ban.
pub fn state_after(prev_attempts: i32, error: Option<&str>, max_attempts: i32) -> RelayState {
    let Some(error) = error else {
        return RelayState::Delivered;
    };
    match classify(error) {
        refusal @ (Refusal::RateLimited | Refusal::Banned) => RelayState::Deferred {
            attempts: prev_attempts.max(0),
            wait_secs: cool_down(refusal).map_or(60, |w| w.as_secs() as i64),
        },
        _ => next_state(prev_attempts, false, max_attempts),
    }
}

/// The `(status, attempts, seconds until due)` a state is stored as.
fn row_values(state: RelayState) -> (&'static str, i32, i64) {
    match state {
        RelayState::Delivered => ("delivered", 0, 0),
        RelayState::Retry {
            attempts,
            backoff_secs,
        } => ("pending", attempts, backoff_secs),
        RelayState::Deferred {
            attempts,
            wait_secs,
        } => ("pending", attempts, wait_secs),
        RelayState::Partial { attempts } => ("partial", attempts, 0),
    }
}

/// The first relay in `order` with room for the `need(relay)` events this badge sends there
/// (at most the relay's burst), taking that room and returning how many it holds; `tried` are
/// left out. Err is the shortest wait until any of them has room.
pub fn choose_primary(
    order: &[String],
    tried: &HashSet<String>,
    pacer: &mut Pacer,
    now: Instant,
    need: impl Fn(&str) -> u32,
) -> Result<(String, u32), Duration> {
    let mut shortest: Option<Duration> = None;
    for url in order.iter().filter(|u| !tried.contains(*u)) {
        let n = need(url).clamp(1, burst(url).max(1));
        match pacer.try_take_n(url, n, now) {
            Ok(()) => return Ok((url.clone(), n)),
            Err(wait) => shortest = Some(shortest.map_or(wait, |s| s.min(wait))),
        }
    }
    Err(shortest.unwrap_or(Duration::from_secs(60)))
}

/// One result per configured relay, in configured order. A relay in neither set never got the
/// event (it was not connected).
pub fn relay_results(
    configured: &[String],
    success: &HashSet<String>,
    failed: &HashMap<String, Option<String>>,
) -> Vec<RelayResult> {
    let find = |url: &str| relay_key(url);
    let ok: HashSet<String> = success.iter().map(|u| find(u)).collect();
    let errs: HashMap<String, Option<String>> =
        failed.iter().map(|(u, e)| (find(u), e.clone())).collect();
    configured
        .iter()
        .map(|url| {
            let key = find(url);
            let accepted = ok.contains(&key);
            let error = if accepted {
                None
            } else {
                Some(
                    errs.get(&key)
                        .cloned()
                        .flatten()
                        .unwrap_or_else(|| "not connected".into()),
                )
            };
            RelayResult {
                relay_url: url.clone(),
                accepted,
                error,
            }
        })
        .collect()
}

/// The configured URL is stored as written (readers match it exactly); only the comparison with
/// the pool's parsed URLs ignores the trailing slash and case.
fn relay_key(url: &str) -> String {
    url.trim().trim_end_matches('/').to_ascii_lowercase()
}

const FIRST_RETRY_SECS: i64 = 60;
const MAX_RETRY_SECS: i64 = 3_600;

/// The state after one more try. `prev_attempts` counts misses since the last full publish.
pub fn next_state(prev_attempts: i32, accepted: bool, max_attempts: i32) -> RelayState {
    if accepted {
        return RelayState::Delivered;
    }
    let attempts = prev_attempts.max(0) + 1;
    if attempts >= max_attempts {
        return RelayState::Partial { attempts };
    }
    let backoff_secs = FIRST_RETRY_SECS
        .saturating_mul(1i64 << (attempts - 1).clamp(0, 20))
        .min(MAX_RETRY_SECS);
    RelayState::Retry {
        attempts,
        backoff_secs,
    }
}

/// Writes one relay's new state. A full publish starts every relay from zero attempts.
pub async fn record_relay(
    pool: &PgPool,
    badge_id: i64,
    relay_url: &str,
    state: RelayState,
    error: Option<&str>,
) -> Result<(), sqlx::Error> {
    let (status, attempts, backoff) = row_values(state);
    let error: Option<String> = error.map(|e| e.chars().take(500).collect());
    sqlx::query(
        "INSERT INTO account_badge_relay_deliveries
             (badge_id, relay_url, status, attempts, last_error, next_attempt_at, delivered_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6),
                 CASE WHEN $3 = 'delivered' THEN now() END)
         ON CONFLICT (badge_id, relay_url) DO UPDATE SET
             status = EXCLUDED.status, attempts = EXCLUDED.attempts,
             last_error = EXCLUDED.last_error, next_attempt_at = EXCLUDED.next_attempt_at,
             delivered_at = COALESCE(EXCLUDED.delivered_at, account_badge_relay_deliveries.delivered_at)",
    )
    .bind(badge_id)
    .bind(relay_url)
    .bind(status)
    .bind(attempts)
    .bind(error)
    .bind(backoff as f64)
    .execute(pool)
    .await?;
    Ok(())
}

/// Records a full publish: the relays tried as they answered, and a copy due on every relay not
/// tried yet. A full publish starts every relay from zero attempts.
pub async fn record_full_publish(
    pool: &PgPool,
    badge_id: i64,
    results: &[RelayResult],
    copies: &[String],
    max_attempts: i32,
) -> Result<(), sqlx::Error> {
    for r in results {
        let error = (!r.accepted).then(|| r.error.as_deref().unwrap_or("refused"));
        let state = state_after(0, error, max_attempts);
        record_relay(pool, badge_id, &r.relay_url, state, r.error.as_deref()).await?;
    }
    for relay in copies {
        record_relay(pool, badge_id, relay, COPY, None).await?;
    }
    Ok(())
}

/// Whether any relay copy is due. While one is, the outbox checks back within seconds rather than
/// a full poll, or a relay that allows one event every 15 s would get one every 30.
pub async fn copies_due(pool: &PgPool) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM account_badge_relay_deliveries d
                        JOIN account_badges b ON b.id = d.badge_id
                        WHERE d.status = 'pending' AND d.next_attempt_at <= now()
                          AND b.nostr_delivery_status = 'delivered')",
    )
    .fetch_one(pool)
    .await
}

/// A relay retry that is due, with what is needed to rebuild the badge.
#[derive(Debug, sqlx::FromRow)]
pub struct DueRetry {
    pub badge_id: i64,
    pub relay_url: String,
    pub attempts: i32,
    pub npub: String,
    pub revoked: bool,
    pub retired: bool,
    pub retired_reviewed_hash: Option<String>,
}

/// Claims one relay's due copies and retries of badges already delivered somewhere, at most
/// `limit` (the relay's allowance right now). A badge waiting for its own publish (new, renewed
/// or revoked) is skipped: that publish starts every relay over. There is no in-flight state, so
/// a claim pushes `next_attempt_at` ahead as a lease; a crash mid-send only delays that relay.
pub async fn claim_due_retries_for(
    pool: &PgPool,
    relay_url: &str,
    limit: i64,
) -> Result<Vec<DueRetry>, sqlx::Error> {
    sqlx::query_as(
        "WITH due AS (
             SELECT d.badge_id, d.relay_url FROM account_badge_relay_deliveries d
             JOIN account_badges b ON b.id = d.badge_id
             WHERE d.status = 'pending' AND d.next_attempt_at <= now()
               AND d.relay_url = $2
               AND b.nostr_delivery_status = 'delivered'
             ORDER BY (b.revoked_at IS NOT NULL) DESC, d.next_attempt_at
             LIMIT $1
             FOR UPDATE OF d SKIP LOCKED),
         claimed AS (
             UPDATE account_badge_relay_deliveries d
             SET next_attempt_at = now() + interval '10 minutes'
             FROM due WHERE d.badge_id = due.badge_id AND d.relay_url = due.relay_url
             RETURNING d.badge_id, d.relay_url, d.attempts)
         SELECT c.badge_id, c.relay_url, c.attempts,
                COALESCE(b.retired_npub, b.npub) AS npub,
                b.revoked_at IS NOT NULL AS revoked,
                b.retired_npub IS NOT NULL AS retired,
                b.retired_reviewed_hash
         FROM claimed c JOIN account_badges b ON b.id = c.badge_id",
    )
    .bind(limit)
    .bind(relay_url)
    .fetch_all(pool)
    .await
}

/// Holds the one relay connection a drain of the outbox reuses; dropped when the queue is empty.
pub struct ClientSlot<C> {
    client: Option<C>,
}

impl<C> Default for ClientSlot<C> {
    fn default() -> Self {
        Self { client: None }
    }
}

impl<C> ClientSlot<C> {
    /// The held client, making one with `make` if there is none. `true` when it was just made,
    /// so the caller connects it.
    pub fn ensure(&mut self, make: impl FnOnce() -> C) -> (&C, bool) {
        let fresh = self.client.is_none();
        (self.client.get_or_insert_with(make), fresh)
    }

    pub fn is_empty(&self) -> bool {
        self.client.is_none()
    }

    pub fn get(&self) -> Option<&C> {
        self.client.as_ref()
    }

    pub fn take(&mut self) -> Option<C> {
        self.client.take()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn outbox_records_each_relay_result() {
        let configured = s(&["wss://a.example", "wss://b.example/", "wss://c.example"]);
        // The relay pool reports parsed URLs, which carry a trailing slash.
        let success: HashSet<String> = ["wss://a.example/".to_string()].into();
        let failed: HashMap<String, Option<String>> = [(
            "wss://b.example/".to_string(),
            Some("blocked: too large".to_string()),
        )]
        .into();
        let r = relay_results(&configured, &success, &failed);
        assert_eq!(r.len(), 3);
        assert_eq!(
            r[0],
            RelayResult {
                relay_url: "wss://a.example".into(),
                accepted: true,
                error: None
            }
        );
        assert_eq!(r[1].relay_url, "wss://b.example/");
        assert!(!r[1].accepted);
        assert_eq!(r[1].error.as_deref(), Some("blocked: too large"));
        assert_eq!(
            (r[2].accepted, r[2].error.as_deref()),
            (false, Some("not connected"))
        );
    }

    #[test]
    fn outbox_retries_only_missed_relays() {
        assert_eq!(next_state(0, true, 8), RelayState::Delivered);
        assert_eq!(next_state(5, true, 8), RelayState::Delivered);
        match next_state(0, false, 8) {
            RelayState::Retry {
                attempts,
                backoff_secs,
            } => {
                assert_eq!(attempts, 1);
                assert!(backoff_secs > 0);
            }
            other => panic!("{other:?}"),
        }
        match (next_state(2, false, 8), next_state(6, false, 8)) {
            (
                RelayState::Retry {
                    backoff_secs: early,
                    ..
                },
                RelayState::Retry {
                    backoff_secs: late, ..
                },
            ) => {
                assert!(late > early, "backoff grows")
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn outbox_marks_partial_after_max_attempts() {
        assert_eq!(next_state(7, false, 8), RelayState::Partial { attempts: 8 });
        assert_eq!(
            next_state(9, false, 8),
            RelayState::Partial { attempts: 10 }
        );
    }

    #[test]
    fn deferred_does_not_count_an_attempt() {
        assert_eq!(
            state_after(3, Some("event not published: rate-limited: slow down"), 8),
            RelayState::Deferred {
                attempts: 3,
                wait_secs: 60
            }
        );
        assert_eq!(
            state_after(7, Some("banned: too many rate-limit violations"), 8),
            RelayState::Deferred {
                attempts: 7,
                wait_secs: 3_600
            }
        );
        assert_eq!(state_after(2, None, 8), RelayState::Delivered);
        assert_eq!(
            state_after(7, Some("blocked: not in our web of trust"), 8),
            RelayState::Partial { attempts: 8 }
        );
    }

    #[test]
    fn unreachable_relay_still_counts_an_attempt() {
        // A dead relay must end as "partial", not keep a copy pending for ever.
        assert_eq!(
            state_after(7, Some("relay not connected"), 8),
            RelayState::Partial { attempts: 8 }
        );
    }

    #[test]
    fn copy_rows_start_at_zero_attempts() {
        assert_eq!(row_values(COPY), ("pending", 0, 0));
        assert_eq!(
            row_values(RelayState::Deferred {
                attempts: 3,
                wait_secs: 60
            }),
            ("pending", 3, 60)
        );
        assert_eq!(row_values(RelayState::Delivered), ("delivered", 0, 0));
    }

    #[test]
    fn primary_falls_through_when_snort_is_empty() {
        use super::super::relay_pacer::Refusal;
        let t0 = Instant::now();
        let now = t0 + Duration::from_secs(60);
        let order = s(&["wss://relay.snort.social", "wss://relay.primal.net"]);
        let mut pacer = Pacer::new(t0);
        assert_eq!(
            choose_primary(&order, &HashSet::new(), &mut pacer, now, |_| 1),
            Ok(("wss://relay.snort.social".to_string(), 1))
        );
        pacer.refused("wss://relay.snort.social", Refusal::RateLimited, now);
        assert_eq!(
            choose_primary(&order, &HashSet::new(), &mut pacer, now, |_| 1),
            Ok(("wss://relay.primal.net".to_string(), 1))
        );
        let tried: HashSet<String> = ["wss://relay.primal.net".to_string()].into();
        assert_eq!(
            choose_primary(&order, &tried, &mut pacer, now, |_| 1),
            Err(Duration::from_secs(60))
        );
    }

    #[test]
    fn primary_reserves_room_for_every_event_of_the_badge() {
        let t0 = Instant::now();
        let now = t0 + Duration::from_secs(60);
        let order = s(&["wss://relay.snort.social", "wss://relay.damus.io"]);
        let mut pacer = Pacer::new(t0);
        assert!(pacer.try_take("wss://relay.snort.social", now).is_ok());
        // Snort has 2 left; badge + definition + award need 3, so damus (burst 2) takes the
        // badge and the definition, and the award waits for a renewal.
        assert_eq!(
            choose_primary(&order, &HashSet::new(), &mut pacer, now, |_| 3),
            Ok(("wss://relay.damus.io".to_string(), 2))
        );
        assert_eq!(pacer.available("wss://relay.damus.io", now), 0);
        // Three taken in one instant empty the all-relay allowance too, so snort waits for it.
        assert_eq!(
            choose_primary(
                &order,
                &HashSet::new(),
                &mut pacer,
                now + Duration::from_secs(3),
                |_| 2
            ),
            Ok(("wss://relay.snort.social".to_string(), 2))
        );
    }

    #[test]
    fn no_primary_when_all_cooling_down() {
        use super::super::relay_pacer::Refusal;
        let t0 = Instant::now();
        let now = t0 + Duration::from_secs(60);
        let order = s(&["wss://relay.snort.social", "wss://relay.damus.io"]);
        let mut pacer = Pacer::new(t0);
        pacer.refused("wss://relay.snort.social", Refusal::RateLimited, now);
        pacer.refused("wss://relay.damus.io", Refusal::Banned, now);
        assert_eq!(
            choose_primary(&order, &HashSet::new(), &mut pacer, now, |_| 1),
            Err(Duration::from_secs(60)),
            "the shortest wait"
        );
    }

    /// Needs a Postgres with the schema loaded:
    /// `DATABASE_URL=... cargo test --bins claim_due_retries_for -- --ignored`
    #[actix_web::test]
    #[ignore]
    async fn claim_due_retries_for_claims_only_that_relay_up_to_limit() {
        let pool = PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
            .await
            .unwrap();
        let (a, b) = ("wss://a.pacing-test.example", "wss://b.pacing-test.example");
        let mut ids = Vec::new();
        for i in 0..3 {
            let npub = format!("npub1pacingtest{i}");
            sqlx::query("INSERT INTO users (npub) VALUES ($1) ON CONFLICT DO NOTHING")
                .bind(&npub)
                .execute(&pool)
                .await
                .unwrap();
            // dump.sql's id sequence trails its rows, so the id is picked here.
            let id: i64 = sqlx::query_scalar(
                "INSERT INTO account_badges (id, npub, badge_type, badge_image, nostr_delivery_status)
                 VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM account_badges), $1, 'lawyer', '',
                         'delivered')
                 RETURNING id",
            )
            .bind(&npub)
            .fetch_one(&pool)
            .await
            .unwrap();
            record_relay(&pool, id, a, COPY, None).await.unwrap();
            ids.push(id);
        }
        record_relay(&pool, ids[0], b, COPY, None).await.unwrap();

        let due_before = copies_due(&pool).await.unwrap();
        let first = claim_due_retries_for(&pool, a, 2).await.unwrap();
        let second = claim_due_retries_for(&pool, a, 2).await.unwrap();
        let on_b = claim_due_retries_for(&pool, b, 5).await.unwrap();
        sqlx::query("DELETE FROM account_badge_relay_deliveries WHERE badge_id = ANY($1)")
            .bind(&ids)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM account_badges WHERE id = ANY($1)")
            .bind(&ids)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM users WHERE npub LIKE 'npub1pacingtest%'")
            .execute(&pool)
            .await
            .unwrap();

        assert!(due_before, "the outbox's fast poll sees due copies");
        assert_eq!(first.len(), 2);
        assert!(first.iter().all(|r| r.relay_url == a));
        assert_eq!(
            second.len(),
            1,
            "claimed rows are leased, not claimed again"
        );
        assert_eq!(on_b.len(), 1);
        assert_eq!((on_b[0].badge_id, on_b[0].attempts), (ids[0], 0));
    }

    /// Needs a Postgres with the schema loaded:
    /// `DATABASE_URL=... cargo test --bins claim_due_retries_for -- --ignored`
    #[actix_web::test]
    #[ignore]
    async fn claim_due_retries_for_puts_revoked_first() {
        let pool = PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
            .await
            .unwrap();
        let relay = "wss://revoked-first.pacing-test.example";
        let mut ids = Vec::new();
        for (i, revoked) in [(0, false), (1, true)] {
            let npub = format!("npub1revokedcopy{i}");
            sqlx::query("INSERT INTO users (npub) VALUES ($1) ON CONFLICT DO NOTHING")
                .bind(&npub)
                .execute(&pool)
                .await
                .unwrap();
            let id: i64 = sqlx::query_scalar(
                "INSERT INTO account_badges (id, npub, badge_type, badge_image,
                     nostr_delivery_status, revoked_at)
                 VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM account_badges), $1, 'lawyer', '',
                         'delivered', CASE WHEN $2 THEN now() END)
                 RETURNING id",
            )
            .bind(&npub)
            .bind(revoked)
            .fetch_one(&pool)
            .await
            .unwrap();
            record_relay(&pool, id, relay, COPY, None).await.unwrap();
            ids.push(id);
        }
        // The active copy has waited longer, so due order alone would pick it.
        sqlx::query(
            "UPDATE account_badge_relay_deliveries SET next_attempt_at = now() - interval '1 hour'
             WHERE badge_id = $1",
        )
        .bind(ids[0])
        .execute(&pool)
        .await
        .unwrap();

        let claimed = claim_due_retries_for(&pool, relay, 1).await.unwrap();
        sqlx::query("DELETE FROM account_badge_relay_deliveries WHERE badge_id = ANY($1)")
            .bind(&ids)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM account_badges WHERE id = ANY($1)")
            .bind(&ids)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM users WHERE npub LIKE 'npub1revokedcopy%'")
            .execute(&pool)
            .await
            .unwrap();

        assert_eq!(claimed.len(), 1);
        assert!(claimed[0].revoked, "the revoked copy goes first");
    }

    #[test]
    fn outbox_reuses_one_client_per_drain() {
        let mut made = 0;
        let mut slot = ClientSlot::default();
        for i in 0..5 {
            let (c, fresh) = slot.ensure(|| {
                made += 1;
                made
            });
            assert_eq!(*c, 1);
            assert_eq!(fresh, i == 0);
        }
        assert_eq!(slot.take(), Some(1));
        assert_eq!(slot.take(), None);
        let (c, fresh) = slot.ensure(|| 2);
        assert_eq!((*c, fresh), (2, true), "a new drain connects again");
    }
}
