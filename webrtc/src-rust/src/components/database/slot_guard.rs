//! Checks that a consultation time does not overlap another booking, a live hold, a time the
//! lawyer blocked, or a time from a calendar they connected. When it refuses, the client is told the time is no longer available. This runs
//! when a client picks a time, pays for it, or asks to reschedule, and they would report a booking
//! refused for a time that looks free, or two consultations at overlapping times.

use chrono::{DateTime, Utc};
use sqlx::PgConnection;

/// `classid` for this module's `pg_advisory_xact_lock(classid, objid)` calls, with `objid` a
/// `lawyer_id`. Advisory keys share one database-wide namespace, so every feature claims its
/// own classid — 4_100 is `ADVISORY_LOCK_CLASS_AFFIDAVIT_CAP` in `api::affidavit_screening`.
pub(crate) const ADVISORY_LOCK_CLASS_LAWYER_SLOTS: i32 = 4_200;

/// Rows that must not count against the window being checked.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ConflictExclusions {
    /// A booking being moved, so its pre-move row does not conflict with itself.
    pub slot_id: Option<i64>,
    /// A client's own pending holds, so resuming or switching a hold is not blocked by the
    /// client's previous choice.
    pub pending_of_client: Option<i64>,
}

impl ConflictExclusions {
    pub(crate) fn slot(slot_id: i64) -> Self {
        Self {
            slot_id: Some(slot_id),
            ..Self::default()
        }
    }

    pub(crate) fn pending_of(client_id: i64) -> Self {
        Self {
            pending_of_client: Some(client_id),
            ..Self::default()
        }
    }
}

/// Serializes every slot write for one lawyer until the transaction ends. The unique index only
/// catches an identical window, so without this two partially overlapping requests both pass
/// `slot_conflicts` before either writes.
pub(crate) async fn lock_lawyer_slots(
    conn: &mut PgConnection,
    lawyer_id: i32,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
        .bind(ADVISORY_LOCK_CLASS_LAWYER_SLOTS)
        .bind(lawyer_id)
        .execute(&mut *conn)
        .await
        .map(|_| ())
}

/// True if `[start, end)` overlaps any other active booking/hold for this lawyer, or any of
/// the lawyer's own active `unavailable` calendar blocks, or any time read from a connected
/// calendar that is still switched on. The booking page already hides those times, so this only
/// stops a stale page or a hand-made request. Half-open interval: a booking
/// ending exactly when another starts is not a conflict. A hold past its `reserved_until` is
/// dead even before the sweep cancels it, so it does not count. Call after
/// `lock_lawyer_slots` when the answer decides a write.
pub(crate) async fn slot_conflicts(
    conn: &mut PgConnection,
    lawyer_id: i64,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    exclude: ConflictExclusions,
) -> Result<bool, sqlx::Error> {
    let booking_conflict: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM public.lawyer_time_slots
            WHERE lawyer_id = $1 AND status IN ('booked', 'pending')
              AND ($4::bigint IS NULL OR id <> $4)
              AND NOT ($5::bigint IS NOT NULL AND status = 'pending'
                       AND client_id IS NOT DISTINCT FROM $5)
              AND (status = 'booked' OR reserved_until IS NULL OR reserved_until > now())
              AND start_time < $3 AND end_time > $2
        )",
    )
    .bind(lawyer_id)
    .bind(start)
    .bind(end)
    .bind(exclude.slot_id)
    .bind(exclude.pending_of_client)
    .fetch_one(&mut *conn)
    .await?;

    if booking_conflict {
        return Ok(true);
    }

    let own_block: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM public.calendar_events
            WHERE owner_user_id = $1 AND status = 'active' AND event_type = 'unavailable'
              AND start_time < $3 AND end_time > $2
        )",
    )
    .bind(lawyer_id)
    .bind(start)
    .bind(end)
    .fetch_one(&mut *conn)
    .await?;
    if own_block {
        return Ok(true);
    }
    sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM public.external_blocks b
            JOIN public.calendar_sources s ON s.id = b.source_id
            WHERE s.lawyer_id = $1 AND s.enabled
              AND b.start_time < $3 AND b.end_time > $2
        )",
    )
    .bind(lawyer_id)
    .bind(start)
    .bind(end)
    .fetch_one(&mut *conn)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::components::authentication::global_auth::get_or_create_user;
    use chrono::{Duration, TimeZone};
    use nostr::{Keys, ToBech32};
    use sqlx::PgPool;

    #[test]
    fn conflict_exclusions_default_excludes_nothing() {
        assert_eq!(
            ConflictExclusions::default(),
            ConflictExclusions {
                slot_id: None,
                pending_of_client: None
            }
        );
    }

    /// Minutes after a fixed far-future origin, so the rows never meet real bookings.
    fn t(minutes: i64) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2090, 1, 1, 0, 0, 0).unwrap() + Duration::minutes(minutes)
    }

    /// Needs a Postgres with the schema loaded:
    /// `DATABASE_URL=... cargo test --bins slot_guard -- --ignored`
    struct Fixture {
        pool: PgPool,
        lawyer: i64,
        client: i64,
    }

    impl Fixture {
        async fn new() -> Self {
            let url = std::env::var("DATABASE_URL").expect("DATABASE_URL for the ignored DB tests");
            let pool = PgPool::connect(&url).await.unwrap();
            let mut ids = Vec::new();
            for _ in 0..2 {
                let npub = Keys::generate().public_key().to_bech32().unwrap();
                ids.push(i64::from(
                    get_or_create_user(&pool, &npub).await.unwrap().id,
                ));
            }
            Self {
                pool,
                lawyer: ids[0],
                client: ids[1],
            }
        }

        // Called before the asserts so a failing test does not leave rows behind.
        async fn cleanup(self) {
            sqlx::query("DELETE FROM public.lawyer_time_slots WHERE lawyer_id = $1")
                .bind(self.lawyer)
                .execute(&self.pool)
                .await
                .unwrap();
            // created_by_user_id is NOT NULL but its FK is ON DELETE SET NULL, so deleting the
            // user while a block still exists fails.
            sqlx::query("DELETE FROM public.calendar_events WHERE owner_user_id = $1")
                .bind(self.lawyer)
                .execute(&self.pool)
                .await
                .unwrap();
            // Deleting the source takes its synced blocks with it; the profile must go before the user.
            sqlx::query("DELETE FROM public.calendar_sources WHERE lawyer_id = $1")
                .bind(self.lawyer as i32)
                .execute(&self.pool)
                .await
                .unwrap();
            sqlx::query("DELETE FROM public.lawyer_profiles WHERE user_id = $1")
                .bind(self.lawyer as i32)
                .execute(&self.pool)
                .await
                .unwrap();
            sqlx::query("DELETE FROM public.users WHERE id = ANY($1)")
                .bind(vec![self.lawyer, self.client])
                .execute(&self.pool)
                .await
                .unwrap();
        }

        async fn slot(
            &self,
            client: Option<i64>,
            from: i64,
            to: i64,
            status: &str,
            reserved_until: Option<DateTime<Utc>>,
        ) -> i64 {
            sqlx::query_scalar(
                "INSERT INTO public.lawyer_time_slots
                    (lawyer_id, client_id, start_time, end_time, status, reserved_until)
                 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
            )
            .bind(self.lawyer)
            .bind(client)
            .bind(t(from))
            .bind(t(to))
            .bind(status)
            .bind(reserved_until)
            .fetch_one(&self.pool)
            .await
            .unwrap()
        }

        async fn block(&self, from: i64, to: i64, status: &str) {
            sqlx::query(
                "INSERT INTO public.calendar_events
                    (owner_user_id, start_time, end_time, status, event_type, created_by_user_id)
                 VALUES ($1, $2, $3, $4, 'unavailable', $1)",
            )
            .bind(self.lawyer)
            .bind(t(from))
            .bind(t(to))
            .bind(status)
            .execute(&self.pool)
            .await
            .unwrap();
        }

        /// One synced time from a connected calendar, as the sync worker would store it.
        async fn synced(&self, from: i64, to: i64, enabled: bool) {
            sqlx::query(
                "INSERT INTO public.lawyer_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING",
            )
            .bind(self.lawyer as i32)
            .execute(&self.pool)
            .await
            .unwrap();
            let source: i64 = sqlx::query_scalar(
                "INSERT INTO public.calendar_sources (lawyer_id, url_enc, enabled)
                 VALUES ($1, '\\x00'::bytea, $2) RETURNING id",
            )
            .bind(self.lawyer as i32)
            .bind(enabled)
            .fetch_one(&self.pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO public.external_blocks (source_id, external_id, start_time, end_time)
                 VALUES ($1, 'ev-1', $2, $3)",
            )
            .bind(source)
            .bind(t(from))
            .bind(t(to))
            .execute(&self.pool)
            .await
            .unwrap();
        }

        async fn conflicts(&self, from: i64, to: i64, exclude: ConflictExclusions) -> bool {
            let mut conn = self.pool.acquire().await.unwrap();
            slot_conflicts(&mut conn, self.lawyer, t(from), t(to), exclude)
                .await
                .unwrap()
        }
    }

    #[actix_web::test]
    #[ignore]
    async fn partial_overlap_with_booking_conflicts() {
        let f = Fixture::new().await;
        f.slot(Some(f.client), 600, 660, "booked", None).await;
        let got = f.conflicts(630, 690, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(got);
    }

    #[actix_web::test]
    #[ignore]
    async fn adjacent_window_does_not_conflict() {
        let f = Fixture::new().await;
        f.slot(Some(f.client), 600, 660, "booked", None).await;
        let after = f.conflicts(660, 720, ConflictExclusions::default()).await;
        let before = f.conflicts(540, 600, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(!after && !before);
    }

    #[actix_web::test]
    #[ignore]
    async fn unavailable_calendar_event_conflicts() {
        let f = Fixture::new().await;
        f.block(600, 660, "active").await;
        let got = f.conflicts(630, 690, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(got);
    }

    #[actix_web::test]
    #[ignore]
    async fn cancelled_unavailable_event_does_not_conflict() {
        let f = Fixture::new().await;
        f.block(600, 660, "cancelled").await;
        let got = f.conflicts(630, 690, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(!got);
    }

    #[actix_web::test]
    #[ignore]
    async fn own_pending_hold_is_excluded() {
        let f = Fixture::new().await;
        let live = Some(Utc::now() + Duration::minutes(30));
        f.slot(Some(f.client), 600, 660, "pending", live).await;
        let excluded = f
            .conflicts(630, 690, ConflictExclusions::pending_of(f.client))
            .await;
        let not_excluded = f.conflicts(630, 690, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(!excluded);
        assert!(not_excluded);
    }

    #[actix_web::test]
    #[ignore]
    async fn other_clients_pending_hold_conflicts() {
        let f = Fixture::new().await;
        let live = Some(Utc::now() + Duration::minutes(30));
        f.slot(Some(f.client), 600, 660, "pending", live).await;
        let got = f
            .conflicts(630, 690, ConflictExclusions::pending_of(f.lawyer))
            .await;
        f.cleanup().await;
        assert!(got);
    }

    #[actix_web::test]
    #[ignore]
    async fn expired_pending_hold_of_other_client_does_not_conflict() {
        let f = Fixture::new().await;
        let dead = Some(Utc::now() - Duration::minutes(30));
        f.slot(Some(f.client), 600, 660, "pending", dead).await;
        let got = f.conflicts(630, 690, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(!got);
    }

    #[actix_web::test]
    #[ignore]
    async fn exclude_slot_id_ignores_that_row() {
        let f = Fixture::new().await;
        let id = f.slot(Some(f.client), 600, 660, "booked", None).await;
        let excluded = f.conflicts(600, 660, ConflictExclusions::slot(id)).await;
        let not_excluded = f.conflicts(600, 660, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(!excluded);
        assert!(not_excluded);
    }

    #[actix_web::test]
    #[ignore]
    async fn synced_time_conflicts() {
        let f = Fixture::new().await;
        f.synced(600, 660, true).await;
        let got = f.conflicts(630, 680, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(got);
    }

    #[actix_web::test]
    #[ignore]
    async fn synced_time_that_only_touches_does_not_conflict() {
        let f = Fixture::new().await;
        f.synced(600, 660, true).await;
        let after = f.conflicts(660, 710, ConflictExclusions::default()).await;
        let before = f.conflicts(550, 600, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(!after && !before);
    }

    #[actix_web::test]
    #[ignore]
    async fn synced_time_from_a_disabled_calendar_does_not_conflict() {
        let f = Fixture::new().await;
        f.synced(600, 660, false).await;
        let got = f.conflicts(630, 680, ConflictExclusions::default()).await;
        f.cleanup().await;
        assert!(!got);
    }

    #[actix_web::test]
    #[ignore]
    async fn synced_all_day_time_conflicts_with_any_slot_that_day() {
        let f = Fixture::new().await;
        f.synced(0, 24 * 60, true).await;
        let got = f
            .conflicts(13 * 60, 13 * 60 + 50, ConflictExclusions::default())
            .await;
        f.cleanup().await;
        assert!(got);
    }
}
