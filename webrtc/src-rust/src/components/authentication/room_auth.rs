//! Decides who may enter a lawyer's consultation room and who may open the session running in
//! it. This runs when the user joins a consultation: a booked client knocks at "Waiting to join",
//! and its notes, chat and files open only after the lawyer admits them into that session. While a
//! client who paid is booked, only they and the lawyer get in. Bugs show as "stuck waiting after
//! Admit", "I could see another client's notes" or "it says this consultation is private".
//!
//! Authorization for video-room access: `GET /api/rooms/{room_id}/access` (consumed by
//! `yjs-server.cjs`, which terminates the document socket but has no Postgres of its own)
//! and the `/ws/{room_id}` presence upgrade.
//!
//! Mirrors `chat_auth`: one policy fn, several enforcement points, because a socket that
//! upgrades at the App root cannot be wrapped by scope middleware. Gating only the REST
//! surface would be theater — the Yjs document socket is where the privileged content
//! actually flows.
//!
//! `rooms.room_id` IS the owning lawyer's `users.id` — see `rooms_room_id_fkey` in
//! `dump.sql` and `create_room_for_user`. That equality is the entire host rule and needs
//! no lookup, which also means room ids are sequential integers and therefore trivially
//! enumerable: this policy is the only thing standing between a guessed integer and a
//! lawyer's session documents.

use chrono::{DateTime, Duration, Utc};
use sqlx::PgPool;
use tracing::error;

use crate::components::errors::ApiError;
use crate::components::structs::auth::Claims;

/// How early a booked client may enter, in minutes before `start_time`.
pub const JOIN_GRACE_BEFORE_START_MINUTES: i32 = 15;
/// How long a booked client may stay (and reconnect), in minutes after `end_time`.
///
/// Zero: a booking closes at its end, and a booked session's clock ends the call then too
/// ([`booking_deadline`]), so there is no running call left for a late reconnect to rejoin.
/// It was 60 while the call could outlast the booking; the client app hides Join at
/// `end_time`. Past the end the client knocks like a walk-in and the host decides.
pub const JOIN_GRACE_AFTER_END_MINUTES: i32 = 0;

/// How long a host's manual admission stays valid, in hours.
///
/// Long enough to cover any single sitting plus reconnects; short enough that it is not a
/// standing grant. Re-admitting refreshes it.
pub const ADMISSION_TTL_HOURS: i32 = 12;

/// Outcome of the room policy.
///
/// `Denied` is a *decision*, not an error — a DB failure must surface as `Err` and never
/// collapse into a deny, the same contract `chat_access_allowed` holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomAccess {
    /// Caller owns the room (`claims.user_id == room_id`).
    Host,
    /// Caller holds a booking in-window, or an unexpired host admission.
    Participant,
    Denied,
}

impl RoomAccess {
    pub fn allowed(self) -> bool {
        !matches!(self, RoomAccess::Denied)
    }

    /// Stable wire value parsed by `yjs-server.cjs`. `None` when denied.
    ///
    /// `&'static str` rather than `String` on purpose: these are a cross-process contract,
    /// and constants can't drift the way formatted strings can.
    pub fn role(self) -> Option<&'static str> {
        match self {
            RoomAccess::Host => Some("host"),
            RoomAccess::Participant => Some("participant"),
            RoomAccess::Denied => None,
        }
    }
}

/// Single source of truth for "may this caller be in this room right now?".
///
/// One round trip. The `users` row is needed regardless — deactivation is checked live
/// rather than from the token, because `Claims` deliberately carries no `deactivated_at`
/// and a token outlives a deactivation by up to its full lifetime. The booking and
/// admission checks ride along on that same query as correlated subqueries, and the
/// `NOT $2` guard means the host path never touches either one.
///
/// A missing `users` row and a deactivated one both yield `Denied`: this answers "may you
/// enter", and a deleted or suspended account may not.
pub async fn room_access(
    pool: &PgPool,
    claims: &Claims,
    room_id: i32,
) -> Result<RoomAccess, ApiError> {
    let caller_id = claims.user_id;
    let is_host = caller_id == room_id;

    let row = sqlx::query!(
        r#"SELECT
             u.deactivated_at IS NULL AS "active!",
             (NOT $2 AND EXISTS (
                 SELECT 1
                 FROM public.lawyer_time_slots s
                 WHERE s.lawyer_id = $3
                   -- `client_id` is nullable and NULL in practice: add_booked_slot binds
                   -- it as Option<i64>, so lawyer-created clientless 'booked' rows are
                   -- legal. `NULL = $4` is already NULL (never true), so this is
                   -- belt-and-braces against a future rewrite reaching for
                   -- IS NOT DISTINCT FROM and silently matching every clientless slot.
                   AND s.client_id IS NOT NULL
                   AND s.client_id = $4
                   AND s.status = 'booked'
                   -- A booking the lawyer has not confirmed is still a request: its client
                   -- knocks like a walk-in instead of entering on the calendar's word.
                   AND s.attorney_confirmed
                   AND now() >= s.start_time - make_interval(mins => $5)
                   AND now() <= s.end_time   + make_interval(mins => $6)
             )) AS "booked!",
             (NOT $2 AND EXISTS (
                 SELECT 1
                 FROM public.room_admissions a
                 WHERE a.room_id = $7
                   AND a.user_id = $1
                   AND a.expires_at > now()
                   AND a.session_epoch = (SELECT r.session_epoch FROM public.rooms r
                                           WHERE r.room_id = $7)
             )) AS "admitted!"
           FROM public.users u
           WHERE u.id = $1"#,
        caller_id,
        is_host,
        i64::from(room_id),   // lawyer_time_slots.lawyer_id is bigint
        i64::from(caller_id), // lawyer_time_slots.client_id is bigint
        JOIN_GRACE_BEFORE_START_MINUTES,
        JOIN_GRACE_AFTER_END_MINUTES,
        room_id,
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id = caller_id, room_id, "[room-auth] access lookup failed");
        ApiError::Db(e)
    })?;

    let Some(row) = row else {
        return Ok(RoomAccess::Denied);
    };
    if !row.active {
        return Ok(RoomAccess::Denied);
    }
    if claims.role == "guest"
        && !crate::components::api::guest_links::guest_may_use_room(pool, claims, room_id).await?
    {
        return Ok(RoomAccess::Denied);
    }

    if !is_host && paid_lock(pool, room_id, caller_id).await? {
        return Ok(RoomAccess::Denied);
    }

    Ok(if is_host {
        RoomAccess::Host
    } else if row.booked || row.admitted {
        RoomAccess::Participant
    } else {
        RoomAccess::Denied
    })
}

/// May this caller open the session running in this room right now: its documents, chat, files
/// and video link?
///
/// Narrower than [`room_access`] on purpose. A lawyer's room is reused by every client, and a
/// booking's window opens 15 minutes before its start, so "booked in-window" would hand the next
/// client the previous client's live session (audit H-04). Only the lawyer, or someone the lawyer
/// admitted while the room was on its current `session_epoch`, gets in. Every client knocks and
/// is admitted, so this costs a legitimate client nothing but the wait for Admit.
pub async fn session_member_access(
    pool: &PgPool,
    claims: &Claims,
    room_id: i32,
) -> Result<RoomAccess, ApiError> {
    let caller_id = claims.user_id;
    let is_host = caller_id == room_id;

    let row = sqlx::query!(
        r#"SELECT
             u.deactivated_at IS NULL AS "active!",
             (NOT $2 AND EXISTS (
                 SELECT 1
                 FROM public.room_admissions a
                 JOIN public.rooms r ON r.room_id = a.room_id
                 WHERE a.room_id = $3
                   AND a.user_id = $1
                   AND a.expires_at > now()
                   AND a.session_epoch = r.session_epoch
             )) AS "admitted!"
           FROM public.users u
           WHERE u.id = $1"#,
        caller_id,
        is_host,
        room_id,
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id = caller_id, room_id, "[room-auth] session access lookup failed");
        ApiError::Db(e)
    })?;

    let Some(row) = row else {
        return Ok(RoomAccess::Denied);
    };
    if !row.active {
        return Ok(RoomAccess::Denied);
    }
    if claims.role == "guest"
        && !crate::components::api::guest_links::guest_may_use_room(pool, claims, room_id).await?
    {
        return Ok(RoomAccess::Denied);
    }

    if !is_host && paid_lock(pool, room_id, caller_id).await? {
        return Ok(RoomAccess::Denied);
    }

    Ok(if is_host {
        RoomAccess::Host
    } else if row.admitted {
        RoomAccess::Participant
    } else {
        RoomAccess::Denied
    })
}

/// The paid booking whose join window holds now in a lawyer's room.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PaidBookingNow {
    pub slot_id: i64,
    pub client_id: i32,
    /// When the booking's join window opened. Whoever the lawyer admitted before this belongs
    /// to the earlier call, which keeps running until it ends.
    pub opens_at: DateTime<Utc>,
}

/// The paid booking open in this room right now, if any. While one is, the room holds only
/// its client and the lawyer: nobody else may knock, be admitted or use a guest link.
///
/// The one definition of "paid": every paid route (XBTPay, static address, Lightning offer,
/// bridge) records its payment as `onchain_payment_id`; `invoice_id` is the older invoice
/// path. Pro bono writes no `slot_payments` row at all, and a static payment only seen stays
/// unconfirmed until the watcher confirms it, so neither locks the room. Same window as
/// [`room_access`]'s booking arm and the same earlier-end-first order as [`booking_deadline`].
pub async fn current_paid_booking(
    pool: &PgPool,
    lawyer_id: i32,
) -> Result<Option<PaidBookingNow>, ApiError> {
    let row: Option<(i64, i64, DateTime<Utc>)> = sqlx::query_as(
        "SELECT s.id, s.client_id, s.start_time - make_interval(mins => $2)
           FROM public.lawyer_time_slots s
           JOIN public.slot_payments sp ON sp.slot_id = s.id
          WHERE s.lawyer_id = $1
            AND s.client_id IS NOT NULL
            AND s.status = 'booked'
            AND s.attorney_confirmed
            AND (sp.onchain_payment_id IS NOT NULL OR sp.invoice_id IS NOT NULL)
            AND now() >= s.start_time - make_interval(mins => $2)
            AND now() <= s.end_time   + make_interval(mins => $3)
          ORDER BY s.end_time
          LIMIT 1",
    )
    .bind(i64::from(lawyer_id))
    .bind(JOIN_GRACE_BEFORE_START_MINUTES)
    .bind(JOIN_GRACE_AFTER_END_MINUTES)
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, lawyer_id, "[room-auth] paid booking lookup failed");
        ApiError::Db(e)
    })?;
    Ok(row.and_then(|(slot_id, client_id, opens_at)| {
        Some(PaidBookingNow {
            slot_id,
            client_id: i32::try_from(client_id).ok()?,
            opens_at,
        })
    }))
}

/// Whether a paid booking keeps this account out of the room right now: one is open for
/// another client, and this account was not already in the earlier call before its window
/// opened.
pub async fn paid_lock(pool: &PgPool, room_id: i32, user_id: i32) -> Result<bool, ApiError> {
    let Some(paid) = current_paid_booking(pool, room_id).await? else {
        return Ok(false);
    };
    if paid.client_id == user_id {
        return Ok(false);
    }
    let in_earlier_call: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM public.room_admissions a
                         JOIN public.rooms r ON r.room_id = a.room_id
                         WHERE a.room_id = $1 AND a.user_id = $2 AND a.expires_at > now()
                           AND a.session_epoch = r.session_epoch
                           AND a.admitted_at < $3)",
    )
    .bind(room_id)
    .bind(user_id)
    .bind(paid.opens_at)
    .fetch_one(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, room_id, "[room-auth] paid lock lookup failed");
        ApiError::Db(e)
    })?;
    Ok(!in_earlier_call)
}

/// Whether anyone other than this account is still admitted to the room's current session.
/// A paid client let in on top of that would inherit the earlier client's notes and chat, so
/// the session is ended first.
pub async fn other_account_admissions(
    pool: &PgPool,
    room_id: i32,
    user_id: i32,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM public.room_admissions a
                         JOIN public.rooms r ON r.room_id = a.room_id
                         WHERE a.room_id = $1 AND a.user_id <> $2 AND a.expires_at > now()
                           AND a.session_epoch = r.session_epoch)",
    )
    .bind(room_id)
    .bind(user_id)
    .fetch_one(pool)
    .await
}

/// The session the room is on now; `None` when there is no such room.
pub async fn current_session_epoch(pool: &PgPool, room_id: i32) -> Result<Option<i32>, ApiError> {
    sqlx::query_scalar!(
        "SELECT session_epoch FROM public.rooms WHERE room_id = $1",
        room_id
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, room_id, "[room-auth] session epoch lookup failed");
        ApiError::Db(e)
    })
}

/// When the booking open in this room right now ends, for the call's clock.
///
/// `client_id` narrows it to that client's own bookings (a participant); `None` takes any
/// client's (the host). Same filters as [`room_access`]'s booking arm, so the clock and the
/// door agree on which bookings count.
pub async fn booking_ends_at(
    pool: &PgPool,
    lawyer_id: i32,
    client_id: Option<i32>,
) -> Result<Option<DateTime<Utc>>, ApiError> {
    let slots: Vec<(i64, DateTime<Utc>, DateTime<Utc>)> = sqlx::query_as(
        "SELECT client_id, start_time, end_time
           FROM public.lawyer_time_slots
          WHERE lawyer_id = $1
            AND client_id IS NOT NULL
            AND status = 'booked'
            AND attorney_confirmed
            AND end_time > now()
            AND start_time < now() + interval '1 day'
          ORDER BY start_time",
    )
    .bind(i64::from(lawyer_id))
    .fetch_all(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, lawyer_id, "[room-auth] booking deadline lookup failed");
        ApiError::Db(e)
    })?;
    Ok(booking_deadline(
        &slots,
        client_id.map(i64::from),
        Utc::now(),
    ))
}

/// The end of the booking whose join window holds `now`, carried on through the same client's
/// back-to-back bookings (a later one whose window opens before the current end).
///
/// Of two clients' windows open at once, the earlier end wins: a session never outlives the
/// booking it started under, so the next client's early arrival cannot stretch it.
fn booking_deadline(
    slots: &[(i64, DateTime<Utc>, DateTime<Utc>)],
    client_id: Option<i64>,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    let opens =
        |start: DateTime<Utc>| start - Duration::minutes(JOIN_GRACE_BEFORE_START_MINUTES.into());
    let (client, mut end) = slots
        .iter()
        .filter(|(c, start, end)| {
            client_id.map_or(true, |id| id == *c) && opens(*start) <= now && now < *end
        })
        .map(|(c, _, end)| (*c, *end))
        .min_by_key(|(_, end)| *end)?;
    while let Some(next) = slots
        .iter()
        .filter(|(c, start, e)| *c == client && opens(*start) <= end && *e > end)
        .map(|(_, _, e)| *e)
        .max()
    {
        end = next;
    }
    Some(end)
}

/// Whether an account exists and has not been deactivated.
///
/// The presence socket gates its *upgrade* on this rather than on [`room_access`], because it
/// carries the knock/admit lobby: an unbooked client *must* be able to connect and knock, or
/// the host's Admit button could only ever confirm what the calendar already allowed and
/// walk-in consultations would stop working entirely. Entering the call is still gated: the
/// socket consults [`room_access`] to decide whether its `join` is accepted without a live
/// admit, and the Yjs document socket consults it too.
pub async fn account_is_active(pool: &PgPool, user_id: i32) -> Result<bool, ApiError> {
    let row = sqlx::query!(
        r#"SELECT deactivated_at IS NULL AS "active!" FROM public.users WHERE id = $1"#,
        user_id
    )
    .fetch_optional(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, "[room-auth] account lookup failed");
        ApiError::Db(e)
    })?;

    Ok(row.map(|r| r.active).unwrap_or(false))
}

/// Records a host's manual admission, so it survives a reconnect and is visible to the
/// out-of-process Yjs server. Upserts: re-admitting the same person refreshes the window.
///
/// Called from the presence socket's admit path. Failure is logged and swallowed by the
/// caller — a lost admission row degrades to "the client must knock again", which is
/// recoverable, whereas propagating the error would break the admit signal itself.
pub async fn record_admission(
    pool: &PgPool,
    room_id: i32,
    user_id: i32,
) -> Result<(), sqlx::Error> {
    sqlx::query!(
        "INSERT INTO public.room_admissions (room_id, user_id, admitted_at, expires_at, session_epoch)
         VALUES ($1, $2, now(), now() + make_interval(hours => $3),
                 (SELECT session_epoch FROM public.rooms WHERE room_id = $1))
         ON CONFLICT (room_id, user_id) DO UPDATE
           SET admitted_at   = now(),
               expires_at    = now() + make_interval(hours => $3),
               session_epoch = EXCLUDED.session_epoch",
        room_id,
        user_id,
        ADMISSION_TTL_HOURS,
    )
    .execute(pool)
    .await
    .map(|_| ())
}

/// Whether the lawyer already admitted this account to the room in the current session. A
/// reconnect (a refresh) with one is let straight back in instead of knocking again; a client
/// booked but never admitted still knocks.
pub async fn has_live_admission(
    pool: &PgPool,
    room_id: i32,
    user_id: i32,
) -> Result<bool, ApiError> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM public.room_admissions a
                         WHERE a.room_id = $1 AND a.user_id = $2 AND a.expires_at > now()
                           AND a.session_epoch = (SELECT r.session_epoch FROM public.rooms r
                                                   WHERE r.room_id = $1))",
    )
    .bind(room_id)
    .bind(user_id)
    .fetch_one(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, user_id, room_id, "[room-auth] admission lookup failed");
        ApiError::Db(e)
    })
}

/// Ending a meeting forgets who was admitted to it. Admissions otherwise last
/// `ADMISSION_TTL_HOURS`, and the next meeting in the same room must ask the lawyer afresh.
pub async fn clear_room_admissions(pool: &PgPool, room_id: i32) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM public.room_admissions WHERE room_id = $1")
        .bind(room_id)
        .execute(pool)
        .await
        .map(|_| ())
}

/// Need a Postgres with the schema loaded:
/// `DATABASE_URL=... cargo test --bins room_auth::db_tests -- --ignored`
#[cfg(test)]
mod db_tests {
    use nostr::{Keys, ToBech32};
    use sqlx::{Connection, PgPool};

    use super::*;
    use crate::components::authentication::global_auth::get_or_create_user;

    /// A lawyer, a client and one booking between them, now, plus a second client with no
    /// booking; dropping it deletes them all.
    struct Booking {
        pool: PgPool,
        lawyer_npub: String,
        client_npub: String,
        other_npub: String,
        lawyer_id: i32,
        client_id: i32,
        other_id: i32,
    }

    impl Booking {
        async fn now(confirmed: bool) -> Self {
            Self::between(
                confirmed,
                "now() - interval '5 minutes'",
                "now() + interval '45 minutes'",
            )
            .await
        }

        async fn between(confirmed: bool, start: &str, end: &str) -> Self {
            let url = std::env::var("DATABASE_URL").expect("DATABASE_URL for the ignored DB tests");
            let pool = PgPool::connect(&url).await.unwrap();
            let npub = || Keys::generate().public_key().to_bech32().unwrap();
            let (lawyer_npub, client_npub, other_npub) = (npub(), npub(), npub());
            let lawyer_id = get_or_create_user(&pool, &lawyer_npub).await.unwrap().id;
            let client_id = get_or_create_user(&pool, &client_npub).await.unwrap().id;
            let other_id = get_or_create_user(&pool, &other_npub).await.unwrap().id;
            sqlx::query(&format!(
                "INSERT INTO lawyer_time_slots \
                   (lawyer_id, client_id, start_time, end_time, status, attorney_confirmed) \
                 VALUES ($1, $2, {start}, {end}, 'booked', $3)"
            ))
            .bind(i64::from(lawyer_id))
            .bind(i64::from(client_id))
            .bind(confirmed)
            .execute(&pool)
            .await
            .unwrap();
            Self {
                pool,
                lawyer_npub,
                client_npub,
                other_npub,
                lawyer_id,
                client_id,
                other_id,
            }
        }

        /// What a paid route leaves behind: a payment row tied to the booking. The id is
        /// negative so it can never collide with a real payment under the unique index.
        async fn paid(&self) {
            sqlx::query(
                "INSERT INTO slot_payments (slot_id, onchain_payment_id)
                 SELECT id, -id FROM lawyer_time_slots WHERE lawyer_id = $1",
            )
            .bind(i64::from(self.lawyer_id))
            .execute(&self.pool)
            .await
            .unwrap();
        }

        fn other_claims(&self) -> Claims {
            Self::claims(&self.other_npub, self.other_id, "client")
        }

        async fn other_access(&self) -> RoomAccess {
            room_access(&self.pool, &self.other_claims(), self.lawyer_id)
                .await
                .unwrap()
        }

        async fn other_session_access(&self) -> RoomAccess {
            session_member_access(&self.pool, &self.other_claims(), self.lawyer_id)
                .await
                .unwrap()
        }

        async fn admit_other(&self) {
            record_admission(&self.pool, self.lawyer_id, self.other_id)
                .await
                .unwrap();
        }

        /// Moves the second client's admission back to before the booking's window opened.
        async fn admit_other_before_the_window(&self) {
            self.admit_other().await;
            sqlx::query(
                "UPDATE room_admissions SET admitted_at = now() - interval '30 minutes'
                 WHERE room_id = $1 AND user_id = $2",
            )
            .bind(self.lawyer_id)
            .bind(self.other_id)
            .execute(&self.pool)
            .await
            .unwrap();
        }

        fn claims(npub: &str, user_id: i32, role: &str) -> Claims {
            Claims {
                sub: npub.to_string(),
                user_id,
                role: role.into(),
                token_type: "access".into(),
                jti: None,
                approval_status: "approved".into(),
                exp: usize::MAX,
            }
        }

        fn client_claims(&self) -> Claims {
            Self::claims(&self.client_npub, self.client_id, "client")
        }

        async fn client_access(&self) -> RoomAccess {
            room_access(&self.pool, &self.client_claims(), self.lawyer_id)
                .await
                .unwrap()
        }

        async fn client_session_access(&self) -> RoomAccess {
            session_member_access(&self.pool, &self.client_claims(), self.lawyer_id)
                .await
                .unwrap()
        }

        async fn lawyer_session_access(&self) -> RoomAccess {
            let claims = Self::claims(&self.lawyer_npub, self.lawyer_id, "lawyer");
            session_member_access(&self.pool, &claims, self.lawyer_id)
                .await
                .unwrap()
        }

        /// The lawyer's room; deleting the lawyer cascades it away.
        async fn open_room(&self) {
            sqlx::query(
                "INSERT INTO rooms (room_id, room_name, user_count, active)
                 VALUES ($1, 'test room', 0, false)
                 ON CONFLICT (room_id) DO NOTHING",
            )
            .bind(self.lawyer_id)
            .execute(&self.pool)
            .await
            .unwrap();
        }

        async fn admit_client(&self) {
            record_admission(&self.pool, self.lawyer_id, self.client_id)
                .await
                .unwrap();
        }

        /// What ending a session does to the room's documents namespace.
        async fn end_session(&self) {
            sqlx::query("UPDATE rooms SET session_epoch = session_epoch + 1 WHERE room_id = $1")
                .bind(self.lawyer_id)
                .execute(&self.pool)
                .await
                .unwrap();
        }
    }

    /// Ending the session must close the admitted client's way back into it even when the
    /// admission row itself survives, because the delete at session end is fire-and-forget.
    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn an_admission_does_not_survive_the_session_it_was_given_in() {
        let booking = Booking::now(false).await;
        booking.open_room().await;
        booking.admit_client().await;
        assert_eq!(
            booking.client_session_access().await,
            RoomAccess::Participant
        );

        booking.end_session().await;
        assert!(
            !has_live_admission(&booking.pool, booking.lawyer_id, booking.client_id)
                .await
                .unwrap()
        );
        assert_eq!(booking.client_session_access().await, RoomAccess::Denied);
        assert_eq!(booking.client_access().await, RoomAccess::Denied);
    }

    /// The 14:45 case: the next client's booking is open while the previous client's session
    /// still runs. Their booking lets them knock, never into that session's documents.
    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_booking_alone_does_not_open_the_session_documents() {
        let booking = Booking::now(true).await;
        booking.open_room().await;
        assert_eq!(booking.client_access().await, RoomAccess::Participant);
        assert_eq!(booking.client_session_access().await, RoomAccess::Denied);
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_client_admitted_this_session_opens_its_documents() {
        let booking = Booking::now(true).await;
        booking.open_room().await;
        booking.admit_client().await;
        assert_eq!(
            booking.client_session_access().await,
            RoomAccess::Participant
        );
        assert_eq!(booking.lawyer_session_access().await, RoomAccess::Host);
    }

    /// A client the lawyer admitted reconnects (a refresh) without knocking again, but only
    /// until that meeting ends: the next meeting must ask the lawyer afresh.
    #[actix_web::test]
    #[ignore]
    async fn an_admission_lets_a_reconnect_skip_the_knock_until_the_meeting_ends() {
        const ROOM: i32 = 2413;
        let url = std::env::var("DATABASE_URL").expect("DATABASE_URL for the ignored DB tests");
        let pool = PgPool::connect(&url).await.unwrap();
        let npub = Keys::generate().public_key().to_bech32().unwrap();
        let id = get_or_create_user(&pool, &npub).await.unwrap().id;

        assert!(!has_live_admission(&pool, ROOM, id).await.unwrap());
        record_admission(&pool, ROOM, id).await.unwrap();
        assert!(has_live_admission(&pool, ROOM, id).await.unwrap());
        clear_room_admissions(&pool, ROOM).await.unwrap();
        assert!(!has_live_admission(&pool, ROOM, id).await.unwrap());

        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(id)
            .execute(&pool)
            .await
            .unwrap();
    }

    impl Drop for Booking {
        // Own runtime and connection: the pool belongs to the test's runtime, which is
        // shutting down. lawyer_time_slots has no foreign keys, so its row goes explicitly.
        fn drop(&mut self) {
            let npubs = vec![
                self.lawyer_npub.clone(),
                self.client_npub.clone(),
                self.other_npub.clone(),
            ];
            let lawyer_id = i64::from(self.lawyer_id);
            let _ = std::thread::spawn(move || {
                tokio::runtime::Runtime::new().unwrap().block_on(async {
                    let url = std::env::var("DATABASE_URL").unwrap();
                    let mut conn = sqlx::PgConnection::connect(&url).await.unwrap();
                    sqlx::query("DELETE FROM lawyer_time_slots WHERE lawyer_id = $1")
                        .bind(lawyer_id)
                        .execute(&mut conn)
                        .await
                        .unwrap();
                    sqlx::query("DELETE FROM users WHERE npub = ANY($1)")
                        .bind(npubs)
                        .execute(&mut conn)
                        .await
                        .unwrap();
                });
            })
            .join();
        }
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_paid_booking_in_its_window_is_the_current_paid_booking() {
        let booking = Booking::now(true).await;
        booking.paid().await;
        let paid = current_paid_booking(&booking.pool, booking.lawyer_id)
            .await
            .unwrap()
            .expect("a current paid booking");
        assert_eq!(paid.client_id, booking.client_id);
    }

    /// Pro bono writes no payment row, so it keeps today's knock and Admit.
    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_pro_bono_booking_is_not_a_paid_booking() {
        let booking = Booking::now(true).await;
        assert!(current_paid_booking(&booking.pool, booking.lawyer_id)
            .await
            .unwrap()
            .is_none());
    }

    /// A static payment only seen is saved unconfirmed until the watcher confirms it.
    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn an_unconfirmed_paid_booking_does_not_lock_the_room() {
        let booking = Booking::now(false).await;
        booking.paid().await;
        assert!(current_paid_booking(&booking.pool, booking.lawyer_id)
            .await
            .unwrap()
            .is_none());
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_paid_booking_that_has_ended_does_not_lock_the_room() {
        let booking = Booking::between(
            true,
            "now() - interval '51 minutes'",
            "now() - interval '1 minute'",
        )
        .await;
        booking.paid().await;
        assert!(current_paid_booking(&booking.pool, booking.lawyer_id)
            .await
            .unwrap()
            .is_none());
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn another_client_is_refused_during_a_paid_booking_even_if_admitted() {
        let booking = Booking::now(true).await;
        booking.open_room().await;
        booking.paid().await;
        booking.admit_other().await;
        assert_eq!(booking.other_access().await, RoomAccess::Denied);
        assert_eq!(booking.other_session_access().await, RoomAccess::Denied);
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn an_admitted_walk_in_still_gets_in_during_a_pro_bono_booking() {
        let booking = Booking::now(true).await;
        booking.open_room().await;
        booking.admit_other().await;
        assert_eq!(booking.other_access().await, RoomAccess::Participant);
        assert_eq!(
            booking.other_session_access().await,
            RoomAccess::Participant
        );
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn the_paying_client_gets_in_during_their_paid_booking() {
        let booking = Booking::now(true).await;
        booking.open_room().await;
        booking.paid().await;
        assert_eq!(booking.client_access().await, RoomAccess::Participant);
        booking.admit_client().await;
        assert_eq!(
            booking.client_session_access().await,
            RoomAccess::Participant
        );
    }

    /// The earlier call runs on into the paid booking's early window; its members stay
    /// until it ends.
    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_member_admitted_before_the_paid_window_opened_keeps_access() {
        let booking = Booking::now(true).await;
        booking.open_room().await;
        booking.paid().await;
        booking.admit_other_before_the_window().await;
        assert_eq!(booking.other_access().await, RoomAccess::Participant);
        assert_eq!(
            booking.other_session_access().await,
            RoomAccess::Participant
        );
        assert!(
            other_account_admissions(&booking.pool, booking.lawyer_id, booking.client_id)
                .await
                .unwrap()
        );
        assert!(
            !other_account_admissions(&booking.pool, booking.lawyer_id, booking.other_id)
                .await
                .unwrap()
        );
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn the_lawyer_is_unaffected_by_a_paid_booking() {
        let booking = Booking::now(true).await;
        booking.open_room().await;
        booking.paid().await;
        let claims = Booking::claims(&booking.lawyer_npub, booking.lawyer_id, "lawyer");
        assert_eq!(
            room_access(&booking.pool, &claims, booking.lawyer_id)
                .await
                .unwrap(),
            RoomAccess::Host
        );
        assert_eq!(booking.lawyer_session_access().await, RoomAccess::Host);
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn an_unconfirmed_booking_does_not_let_its_client_in() {
        let booking = Booking::now(false).await;
        assert_eq!(booking.client_access().await, RoomAccess::Denied);
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_confirmed_booking_lets_its_client_in() {
        let booking = Booking::now(true).await;
        assert_eq!(booking.client_access().await, RoomAccess::Participant);
    }

    #[actix_web::test]
    #[ignore = "needs DATABASE_URL"]
    async fn a_booking_that_has_ended_no_longer_lets_its_client_in() {
        let booking = Booking::between(
            true,
            "now() - interval '51 minutes'",
            "now() - interval '1 minute'",
        )
        .await;
        assert_eq!(booking.client_access().await, RoomAccess::Denied);
    }
}

#[cfg(test)]
mod deadline_tests {
    use super::*;

    fn at(minutes: i64) -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000, 0).unwrap() + Duration::minutes(minutes)
    }

    #[test]
    fn a_booking_in_progress_ends_at_its_end() {
        assert_eq!(
            booking_deadline(&[(1, at(0), at(50))], None, at(10)),
            Some(at(50))
        );
    }

    #[test]
    fn an_early_join_still_gets_the_whole_booking() {
        assert_eq!(
            booking_deadline(&[(1, at(0), at(50))], Some(1), at(-15)),
            Some(at(50))
        );
    }

    #[test]
    fn no_deadline_outside_the_window() {
        let slots = [(1, at(0), at(50))];
        assert_eq!(booking_deadline(&slots, None, at(-16)), None);
        assert_eq!(booking_deadline(&slots, None, at(50)), None);
    }

    #[test]
    fn the_same_clients_back_to_back_booking_carries_the_call_on() {
        let slots = [
            (1, at(0), at(50)),
            (1, at(60), at(110)),
            (1, at(120), at(170)),
        ];
        assert_eq!(booking_deadline(&slots, Some(1), at(10)), Some(at(170)));
    }

    #[test]
    fn the_next_clients_early_window_does_not_stretch_the_session() {
        let slots = [(1, at(0), at(50)), (2, at(60), at(110))];
        assert_eq!(booking_deadline(&slots, None, at(47)), Some(at(50)));
    }

    #[test]
    fn a_participant_counts_only_their_own_bookings() {
        assert_eq!(
            booking_deadline(&[(1, at(0), at(50))], Some(2), at(10)),
            None
        );
    }
}
