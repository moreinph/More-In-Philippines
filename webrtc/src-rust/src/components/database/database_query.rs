//! Booking and lawyer lookups behind the client Dashboard, My Consultations, and the lawyer's
//! home and Clients tabs: who the lawyers are, which rooms are live, a client's own bookings, a
//! lawyer's bookings, and confirming or declining a waiting booking.
//!
//! This runs when a client opens the Dashboard or My Consultations, and when a lawyer opens the home
//! dashboard or answers a booking. It goes wrong as: "Could not load lawyers", an empty consultation
//! list for a client who booked, a request that stays waiting after Confirm or Decline, a lawyer
//! shown as offline in their own room, or an unavailable-slot list that is missing a booked time.

use actix_web::{web, HttpRequest, HttpResponse};
use sqlx::types::Json;

use crate::components::api::lawyer_onboarding::contains_pattern;
use crate::components::authentication::calendar_task_guard::{
    authorize_calendar_event_edit, validate_assignee_is_paralegal, CalendarEventOwnership,
};
use crate::components::authentication::global_auth::{check_auth_bearer, claims_from_req};
use crate::components::authentication::lawyer_auth::is_approved_lawyer;
use crate::components::database::slot_guard::{
    lock_lawyer_slots, slot_conflicts, ConflictExclusions,
};
use crate::components::errors::ApiError;
use crate::components::services::audit_log::{log_event, LogEventParams};
use crate::components::services::external_calendar::{external_slots, Audience};
use crate::components::services::notifications::{
    create_notification, CreateNotificationParams, NotifType,
};
use crate::components::services::probono_code;
use crate::components::structs::auth::{
    Claims, LawyerDirectoryPage, LawyerInfo, LawyerWithSpecialization,
};
use crate::components::structs::database::{
    AdminCalendarEvent, AdminCalendarEventsQuery, CalendarWindowQuery, ClientBookingCursor,
    ClientBookingPage, ClientBookingWithLawyerNpub, LawyerNpub, LawyerTimeSlot,
    LawyerTimeSlotWithClientNpub, LawyerTimeSlotWithNpub, NewAdminEventRequest, NewBookedSlot,
    NewTaskAssignmentRequest, NewUnavailableSlot, PendingRefundPreview, PendingReschedulePreview,
    ProBonoDocs, RoomInfo, TaskStatusUpdateRequest, UpdateSlotRequest,
};
// use crate::components::authentication::global_auth::check_auth;

use chrono::{DateTime, Utc};
use tracing::{debug, error, info, warn};

// pub async fn get_data(
//     pool: web::Data<sqlx::PgPool>
// ) -> impl Responder {
//     let result = sqlx::query_as!(
//         DataInfo,
//         "Select id, ticket_number, name, docs, image, lawyer_id, created_at::date as created_at from tickets"
//     ).
//     fetch_all(pool.get_ref())
//     .await;

//     match result {
//         Ok(tickets) => HttpResponse::Ok().json(tickets),
//         Err(e) => {
//             eprintln!("Database query failed: {:?}", e);
//             HttpResponse::InternalServerError().body("Database error")
//         }
//     }
// }

/// Creates a dedicated room for a specific user.
///
/// Typically called during lawyer registration. The room name defaults to the user's name.
pub async fn create_room_for_user(
    pool: &sqlx::PgPool,
    user_id: i32,
    user_name: &str,
) -> Result<(), sqlx::Error> {
    // let room_name = format!("{}'s Room", user_name);
    sqlx::query!(
        "
        INSERT INTO rooms (room_id, room_name, user_count, active)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (room_id) DO NOTHING
        ",
        user_id,
        user_name,
        0,
        false
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// Seconds a lawyer's last heartbeat keeps them "online": two missed 60s pings.
pub const LAWYER_ONLINE_WINDOW_SECS: f64 = 150.0;

/// Lists every room and whether its lawyer is online, so the Dashboard can offer to join.
///
/// Fetches a list of all existing rooms.
///
/// Returns a JSON array of `RoomInfo` objects. Requires a valid Bearer token.
pub async fn get_rooms(
    _req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    // `active` means the lawyer's app pinged recently, not that anyone is in the room: only a
    // fresh login used to set it and a closed tab never cleared it.
    let result = sqlx::query_as::<_, RoomInfo>(
        "SELECT room_id, room_name, user_count,
                COALESCE(host_last_seen_at > now() - make_interval(secs => $1), false) AS active
         FROM rooms",
    )
    .bind(LAWYER_ONLINE_WINDOW_SECS)
    .fetch_all(pool.get_ref())
    .await;

    let rooms = result.map_err(|e| {
        error!(error = ?e, "database query failed while fetching rooms");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(rooms))
}

/// Increments the user count for a specific room.
///
/// Returns an error if the room is already full (limit: 5 users) or not found.
pub async fn join_room(
    pool: web::Data<sqlx::PgPool>,
    room_id: web::Path<i32>,
) -> Result<HttpResponse, ApiError> {
    info!(room_id = *room_id, "[presence] join_room API hit");

    let room = sqlx::query!("SELECT room_id FROM rooms WHERE room_id = $1", *room_id)
        .fetch_optional(pool.get_ref())
        .await;

    match room {
        Ok(Some(_)) => Ok(HttpResponse::Ok().body(
            "Join request acknowledged. Live occupancy is tracked via websocket session presence.",
        )),
        Ok(None) => {
            warn!(
                room_id = *room_id,
                "[presence] join_room requested for unknown room"
            );
            Err(ApiError::NotFound("Room not found".into()))
        }
        Err(e) => {
            error!(room_id = *room_id, error = %e, "[presence] join_room failed while checking room");
            Err(ApiError::Db(e))
        }
    }
}

/// Decrements the user count for a specific room.
///
/// Clamps the count to a minimum of 0. Typically called when a user leaves a session.
pub async fn leave_room(
    pool: web::Data<sqlx::PgPool>,
    room_id: web::Path<i32>,
) -> Result<HttpResponse, ApiError> {
    info!(room_id = *room_id, "[presence] leave_room API hit");

    let room = sqlx::query!("SELECT room_id FROM rooms WHERE room_id = $1", *room_id)
        .fetch_optional(pool.get_ref())
        .await;

    match room {
        Ok(Some(_)) => Ok(HttpResponse::Ok().body(
            "Leave request acknowledged. Live occupancy is tracked via websocket session presence.",
        )),
        Ok(None) => {
            warn!(
                room_id = *room_id,
                "[presence] leave_room requested for unknown room"
            );
            Err(ApiError::NotFound("Room not found".into()))
        }
        Err(e) => {
            error!(room_id = *room_id, error = %e, "[presence] leave_room failed while checking room");
            Err(ApiError::Db(e))
        }
    }
}

use moreinlaw_kernel::api::bookings::may_book_role;
use moreinlaw_kernel::api::lawyers::{
    parse_lawyer_page as kernel_parse_lawyer_page, parse_specialization_filter, LawyersFilterQuery,
    LAWYER_PAGE_OFFSET_MAX,
};

#[derive(Debug)]
struct LawyerPageParams {
    limit: i64,
    offset: i64,
    /// An ILIKE pattern, wildcards in the input escaped.
    search: Option<String>,
    exclude: Option<String>,
}

/// `None` unless a paging option is present: the client Dashboard, the landing showcase and the
/// screening picker never send one and keep getting the whole array they expect.
fn parse_lawyer_page(query: &LawyersFilterQuery) -> Option<LawyerPageParams> {
    let page = kernel_parse_lawyer_page(query)?;
    Some(LawyerPageParams {
        limit: page.limit,
        offset: page.offset,
        search: page.query.map(|q| contains_pattern(&q)),
        exclude: page.exclude,
    })
}

const SELECT_LAWYERS: &str = r#"SELECT u.id, u.npub,
                      COALESCE(array_agg(pa.name) FILTER (WHERE pa.name IS NOT NULL), '{}') AS specialization,
                      COALESCE(bool_or(ab.id IS NOT NULL), false) AS has_badge,
                      lp.verified_name, lp.nostr_display_name, lp.geohash,
                      (EXTRACT(YEAR FROM now())::int - lp.practicing_since)::int AS years_of_practice
               FROM users u
               JOIN lawyer_approval_requests lar
                 ON lar.user_id = u.id AND lar.approval_status = 'approved'
               LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id
               LEFT JOIN lawyer_practice_areas lpa ON lpa.lawyer_id = u.id
               LEFT JOIN practice_areas pa ON pa.id = lpa.practice_area_id
               LEFT JOIN account_badges ab
                       ON ab.npub = u.npub AND ab.badge_type = 'lawyer' AND ab.revoked_at IS NULL
               WHERE u.role = 'lawyer'"#;
const GROUP_LAWYERS: &str =
    " GROUP BY u.id, u.npub, lp.verified_name, lp.nostr_display_name, lp.geohash, lp.practicing_since";
/// A page's filters, shared with its count so the pager always agrees with the rows:
/// `$1` practice areas (empty = any), `$2` the search pattern, `$3` the npub to leave out.
const LAWYER_PAGE_FILTERS: &str = "
                 AND (cardinality($1::text[]) = 0 OR EXISTS (
                   SELECT 1 FROM lawyer_practice_areas pa2
                   JOIN practice_areas p2 ON p2.id = pa2.practice_area_id
                   WHERE pa2.lawyer_id = u.id AND p2.name = ANY($1)
                 ))
                 AND ($2::text IS NULL OR lp.verified_name ILIKE $2
                      OR lp.nostr_display_name ILIKE $2 OR u.npub ILIKE $2)
                 AND ($3::text IS NULL OR u.npub <> $3)";

/// Lists the lawyers clients can book, optionally only those in the chosen practice areas. An
/// empty list means none matched; an error here shows as "Could not load lawyers" on the Dashboard.
/// Each lawyer also carries `verified_name` (legal name), `nostr_display_name`, `geohash` and
/// `years_of_practice` for the lawyer cards, with no sign-in needed. The last three are
/// null until the lawyer saves them on their profile; the lawyer is listed anyway. There is no city
/// name here: it lives in the lawyer's Nostr profile (`label.municipality`), which the app reads.
///
/// With `limit`, `offset`, `q` or `exclude` it answers one page instead (`{ items, total, areas }`):
/// the lawyer's Counsel tab loads nine colleagues at a time this way. A page that never arrives
/// shows there as "Could not load colleagues."
pub async fn get_lawyers(
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<LawyersFilterQuery>,
) -> Result<HttpResponse, ApiError> {
    let areas = parse_specialization_filter(query.specialization.as_deref());

    if let Some(page) = parse_lawyer_page(&query) {
        return lawyer_page(pool.get_ref(), &areas, &page).await;
    }

    let result = if areas.is_empty() {
        sqlx::query_as::<_, LawyerWithSpecialization>(&format!("{SELECT_LAWYERS}{GROUP_LAWYERS}"))
            .fetch_all(pool.get_ref())
            .await
    } else {
        sqlx::query_as::<_, LawyerWithSpecialization>(&format!(
            "{SELECT_LAWYERS}
                 AND EXISTS (
                   SELECT 1 FROM lawyer_practice_areas pa2
                   JOIN practice_areas p2 ON p2.id = pa2.practice_area_id
                   WHERE pa2.lawyer_id = u.id AND p2.name = ANY($1)
                 ){GROUP_LAWYERS}"
        ))
        .bind(&areas)
        .fetch_all(pool.get_ref())
        .await
    };

    let lawyers = result.map_err(|e| {
        error!(error = ?e, "database query failed while fetching lawyers");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(lawyers))
}

/// One page of the directory plus what the pager and the area filter need. Lawyers who listed a
/// practice area, then those with a saved name, come first: most of the directory is unfinished
/// profiles, and leading with them made the Counsel tab's first page a wall of blank cards.
async fn lawyer_page(
    pool: &sqlx::PgPool,
    areas: &[String],
    page: &LawyerPageParams,
) -> Result<HttpResponse, ApiError> {
    let items = sqlx::query_as::<_, LawyerWithSpecialization>(&format!(
        "{SELECT_LAWYERS}{LAWYER_PAGE_FILTERS}{GROUP_LAWYERS}
         ORDER BY (COUNT(pa.name) > 0) DESC,
                  (COALESCE(NULLIF(TRIM(lp.verified_name), ''),
                            NULLIF(TRIM(lp.nostr_display_name), '')) IS NOT NULL) DESC,
                  u.id
         LIMIT $4 OFFSET $5"
    ))
    .bind(areas)
    .bind(&page.search)
    .bind(&page.exclude)
    .bind(page.limit)
    .bind(page.offset)
    .fetch_all(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching a lawyer page");
        ApiError::Db(e)
    })?;

    let (total,) = sqlx::query_as::<_, (i64,)>(&format!(
        "SELECT COUNT(*)
         FROM users u
         JOIN lawyer_approval_requests lar
           ON lar.user_id = u.id AND lar.approval_status = 'approved'
         LEFT JOIN lawyer_profiles lp ON lp.user_id = u.id
         WHERE u.role = 'lawyer'{LAWYER_PAGE_FILTERS}"
    ))
    .bind(areas)
    .bind(&page.search)
    .bind(&page.exclude)
    .fetch_one(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while counting lawyers");
        ApiError::Db(e)
    })?;

    let areas_in_use = sqlx::query_as::<_, (String,)>(
        "SELECT DISTINCT pa.name
         FROM lawyer_practice_areas lpa
         JOIN practice_areas pa ON pa.id = lpa.practice_area_id
         JOIN users u ON u.id = lpa.lawyer_id AND u.role = 'lawyer'
         JOIN lawyer_approval_requests lar
           ON lar.user_id = u.id AND lar.approval_status = 'approved'
         WHERE ($1::text IS NULL OR u.npub <> $1)
         ORDER BY pa.name",
    )
    .bind(&page.exclude)
    .fetch_all(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while listing practised areas");
        ApiError::Db(e)
    })?
    .into_iter()
    .map(|(name,)| name)
    .collect();

    Ok(HttpResponse::Ok().json(LawyerDirectoryPage {
        items,
        total,
        areas: areas_in_use,
    }))
}

// Every hold starts short, whatever the method: the paywall stretches it to the payment's own
// expiry once a payment exists. A flat 24 h for on-chain kept a slot from everyone for a day
// after a start that failed or a tab that closed (F6).
fn hold_duration(_payment_method: Option<&str>) -> chrono::Duration {
    chrono::Duration::minutes(30)
}

// Reserves a time slot for a short-lived 'pending' hold for the authenticated end-user
// before payment, makes the partial unique index atomic
// a second end-user going for the same slot gets a 409 CONFLICT and never reaches payment.
// A window that overlaps a booking or an unavailable block is refused with `SLOT_CONFLICT`.
pub async fn reserve_slot(
    req: HttpRequest,
    slot: web::Json<NewBookedSlot>,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let claims = check_auth_bearer(&req)?;
    let client_id = f64::from(claims.user_id) as i64;

    if slot.start_time <= chrono::Utc::now() {
        return Err(ApiError::BadRequest(
            "Cannot reserve a time slot in the past".into(),
        ));
    }

    //Verify first if lawyer exist and is actually a lawyer
    let lawyer_exists = sqlx::query!(
        "SELECT id FROM public.users WHERE id = $1 AND role = 'lawyer'",
        slot.lawyer_id as i64
    )
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to verify lawyer");
        ApiError::Db(e)
    })?;

    if lawyer_exists.is_none() {
        return Err(ApiError::NotFound(
            "Lawyer not found or user is not a lawyer".into(),
        ));
    }

    // Reads the lawyer's own calendar again before the time is taken (FR-39). Before the
    // transaction: it waits on the network, and no lock may be held meanwhile.
    #[cfg(feature = "sync")]
    crate::components::services::calendar_writeback::refresh_before_booking(
        pool.get_ref(),
        slot.lawyer_id as i64,
    )
    .await;

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin reserve tx");
        ApiError::Db(e)
    })?;

    lock_lawyer_slots(&mut tx, slot.lawyer_id)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to take lawyer slot lock on reserve");
            ApiError::Db(e)
        })?;

    // Release any stale (expired) pending hold on this exact slot so it can be re-claimed.
    sqlx::query!(
        "UPDATE public.lawyer_time_slots
         SET status = 'cancelled', updated_at = now()
         WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
           AND status = 'pending' AND reserved_until < now()",
        slot.lawyer_id as i64,
        slot.start_time,
        slot.end_time
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to release stale holds");
        ApiError::Db(e)
    })?;

    // The unique index below only stops an identical window. A partial overlap with a booking
    // or an unavailable block is refused here, under the per-lawyer lock. A client's own booking
    // of this exact window skips the check so it still gets the idempotent "already_booked".
    let own_booking_here: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM public.lawyer_time_slots
         WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
           AND client_id = $4 AND status = 'booked')",
    )
    .bind(slot.lawyer_id as i64)
    .bind(slot.start_time)
    .bind(slot.end_time)
    .bind(client_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to read own booking on reserve");
        ApiError::Db(e)
    })?;

    if !own_booking_here
        && slot_conflicts(
            &mut tx,
            slot.lawyer_id as i64,
            slot.start_time,
            slot.end_time,
            ConflictExclusions::pending_of(client_id),
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to check slot conflict on reserve");
            ApiError::Db(e)
        })?
    {
        return Err(ApiError::ConflictWithCode(
            "This time is no longer available. Please choose another time.".into(),
            "SLOT_CONFLICT",
        ));
    }

    // ON CONFLICT against the partial unique index makes this a no-op if someone already
    // holds/booked it.
    let reserved_until = chrono::Utc::now() + hold_duration(slot.payment_method.as_deref());

    let inserted = sqlx::query!(
        "INSERT INTO public.lawyer_time_slots
            (lawyer_id, client_id, start_time, end_time, status, reserved_until, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'pending', $5, now(), now())
         ON CONFLICT (lawyer_id, start_time, end_time) WHERE status IN ('booked', 'pending')
         DO NOTHING
         RETURNING id",
        slot.lawyer_id as i64, client_id, slot.start_time, slot.end_time, reserved_until
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| { error!(error = ?e, "failed to reserve slot"); ApiError::Db(e) })?;

    if let Some(row) = inserted {
        tx.commit().await.map_err(|e| {
            error!(error = ?e, "reserve commit failed");
            ApiError::Db(e)
        })?;
        return Ok(
            HttpResponse::Ok().json(serde_json::json!({ "status": "reserved", "id": row.id }))
        );
    }

    // No row inserted → an active claim already exists. If it's THIS client's own hold
    // (double-click / resume), treat as success (idempotent); otherwise it's taken.
    let existing = sqlx::query!(
        "SELECT id, client_id, status FROM public.lawyer_time_slots
         WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
           AND status IN ('booked', 'pending')
         LIMIT 1",
        slot.lawyer_id as i64,
        slot.start_time,
        slot.end_time
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to read existing claim");
        ApiError::Db(e)
    })?;

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "reserve commit failed");
        ApiError::Db(e)
    })?;

    match existing {
        // Client's own live hold → resume the same reservation (idempotent).
        Some(r) if r.status == "pending" && r.client_id == Some(client_id) => {
            Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "reserved", "id": r.id })))
        }

        // Client's own confirmed booking → they already paid for this slot; don't let them pay again.
        Some(r) if r.status == "booked" && r.client_id == Some(client_id) => {
            Ok(HttpResponse::Ok()
                .json(serde_json::json!({ "status": "already_booked", "id": r.id })))
        }

        // Held/booked by someone else.
        _ => Err(ApiError::Conflict(
            "This slot is no longer available. Please choose another time.".into(),
        )),
    }
}

// Releases the authenticated end-user's own 'pending' hold on a slot (called when they
// abandon/cancel payment) so it frees immediately instead of waiting for expiry.
pub async fn release_slot(
    req: HttpRequest,
    slot: web::Json<NewBookedSlot>,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let claims = check_auth_bearer(&req)?;
    let client_id = f64::from(claims.user_id) as i64;

    // A hold whose static-address payment has already been seen stays held: the client has
    // paid, so backing out of the modal (or a stray release) must not hand their slot to
    // someone else. The booking completes when they return; the hold lasts until the slot.
    // A bridge payment is protected from 'funded' on: the client's BTC is held and the lawyer
    // can still be paid from it, so the slot must not go to someone else meanwhile.
    // A released hold's unpaid static-address request is cancelled in the same statement, so
    // its unique amount is free for the lawyer's next booking at once instead of staying
    // reserved until it expires. A payment sent after this is not matched to the booking.
    sqlx::query(
        "WITH released AS (
            UPDATE public.lawyer_time_slots
            SET status = 'cancelled', updated_at = now()
            WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
                AND client_id=$4 AND status='pending'
                AND NOT EXISTS (
                    SELECT 1 FROM public.btcpay_onchain_payments p
                     WHERE p.slot_id = lawyer_time_slots.id
                       AND (p.watch_status IN ('seen', 'confirmed')
                            OR p.bridge_status IN ('funded', 'paid')))
            RETURNING id
        )
        UPDATE public.btcpay_onchain_payments p
           SET watch_status = 'cancelled'
          FROM released r
         WHERE p.slot_id = r.id AND p.watch_status = 'awaiting'",
    )
    .bind(slot.lawyer_id as i64)
    .bind(slot.start_time)
    .bind(slot.end_time)
    .bind(client_id)
    .execute(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to release slot");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "released" })))
}

// pub async fn get_all_lawyer_slots(
//     req: HttpRequest,
//     pool: web::Data<sqlx::PgPool>,
// ) -> impl Responder {
//     let _claims = match check_auth(&req) {
//         Ok(c) => c,
//         Err(resp) => return resp,
//     };

//     println!("lawyer claims: {:?}", _claims);

//     let lawyer_id = _claims.user_id;
//     println!("Fetching available slots for lawyer ID: {}", lawyer_id);

//     // Verify the lawyer exists
//     let lawyer_check = sqlx::query!(
//         "SELECT id FROM users WHERE id = $1 AND role = 'lawyer'",
//         lawyer_id
//     )
//     .fetch_optional(pool.get_ref())
//     .await;

//     match lawyer_check {
//         Ok(Some(_)) => {}, // Lawyer exists and is a lawyer
//         Ok(None) => {
//             return HttpResponse::NotFound().body("Lawyer not found or user is not a lawyer");
//         }
//         Err(e) => {
//             eprintln!("Failed to verify lawyer: {:?}", e);
//             return HttpResponse::InternalServerError().body("Database error");
//         }
//     }

//     // Fetch available slots for the lawyer
//     let result = sqlx::query_as!(
//         CalendarSlot,
//         "SELECT id, lawyer_id, client_id, start_time, status
//          FROM calendar_slots
//          WHERE lawyer_id = $1
//          ORDER BY start_time ASC",
//         lawyer_id
//     )
//     .fetch_all(pool.get_ref())
//     .await;

//     match result {
//         Ok(slots) => HttpResponse::Ok().json(slots),
//         Err(e) => {
//             eprintln!("Database query failed: {:?}", e);
//             HttpResponse::InternalServerError().body("Database error")
//         }
//     }
// }

/// Lists one lawyer's unavailable and booked times, so a client booking sees what is taken.
///
/// Fetches unavailable and booked time slots for a specific lawyer.
///
/// Public endpoint that includes the lawyer's npub and a list of `LawyerTimeSlot` objects.
pub async fn get_lawyer_unavailable_slots(
    pool: web::Data<sqlx::PgPool>,
    lawyer_id: web::Path<i32>,
) -> Result<HttpResponse, ApiError> {
    info!(
        lawyer_id = *lawyer_id,
        "fetching unavailable slots for lawyer"
    );

    // Verify the lawyer exists
    let lawyer_check = sqlx::query!(
        "SELECT id FROM users WHERE id = $1 AND role = 'lawyer'",
        *lawyer_id
    )
    .fetch_optional(pool.get_ref())
    .await;

    match lawyer_check {
        Ok(Some(_)) => {} // Lawyer exists and is a lawyer
        Ok(None) => {
            return Err(ApiError::NotFound(
                "Lawyer not found or user is not a lawyer".into(),
            ));
        }
        Err(e) => {
            error!(error = ?e, "failed to verify lawyer");
            return Err(ApiError::Db(e));
        }
    }

    // Convert i32 to i64 for the query
    let lawyer_id_i64 = *lawyer_id as i64;

    // Fetch unavailable slots from calendar_events (only 'unavailable' type, not 'note')
    let unavailable = sqlx::query!(
        "SELECT id, owner_user_id, start_time, end_time, reason, event_type, title, description FROM public.calendar_events WHERE owner_user_id = $1 AND status = 'active' AND event_type = 'unavailable'",
        lawyer_id_i64
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching unavailable slots");
        ApiError::Db(e)
    })?;

    // Fetch booked slots (plus any still-live reservation holds) from lawyer_time_slots.
    // That table has no title/description columns (they belong to calendar_events only),
    // so the booking branch emits NULLs for them.
    let booked = sqlx::query_as!(
        LawyerTimeSlot,
        "SELECT id, lawyer_id, client_id, start_time, end_time, status, reason, attorney_confirmed, NULL::varchar AS payment_tier, NULL::text AS lightning_payment_hash, NULL::text AS payment_proof_key, NULL::varchar AS event_type, NULL::text AS title, NULL::text AS description FROM public.lawyer_time_slots WHERE lawyer_id = $1 AND (status = 'booked' OR (status = 'pending' AND reserved_until > now())) ORDER BY start_time ASC",
        lawyer_id_i64
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching booked slots");
        ApiError::Db(e)
    })?;

    // Merge results
    let mut slots: Vec<LawyerTimeSlot> = unavailable
        .into_iter()
        .map(|row| LawyerTimeSlot {
            id: row.id,
            lawyer_id: row.owner_user_id,
            client_id: None,
            start_time: row.start_time,
            end_time: row.end_time,
            status: "unavailable".to_string(),
            reason: row.reason,
            attorney_confirmed: false,
            event_type: Some(row.event_type),
            title: row.title,
            description: row.description,
            payment_tier: None,
            lightning_payment_hash: None,
            payment_proof_key: None,
        })
        .collect();
    slots.extend(booked);
    // Time already taken in the lawyer's own connected calendar. A failure here must not be
    // swallowed: serving the page without these blocks would let a client book a taken time.
    slots.extend(
        external_slots(pool.get_ref(), lawyer_id_i64, Audience::Public, None)
            .await
            .map_err(|e| {
                error!(error = ?e, "database query failed while fetching external blocks");
                ApiError::Db(e)
            })?,
    );
    slots.sort_by(|a, b| a.start_time.cmp(&b.start_time));

    let npub = sqlx::query_as!(
        LawyerNpub,
        r#"SELECT npub from users where id = $1 LIMIT 1"#,
        *lawyer_id
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching lawyer npub");
        ApiError::Db(e)
    })?;

    let slots_with_npub = LawyerTimeSlotWithNpub { npub, slots };
    Ok(HttpResponse::Ok().json(slots_with_npub))
}

/// Lists the signed-in lawyer's own unavailable and booked times, for the home dashboard's
/// "Today" and "Upcoming" tiles and the lawyer's calendar. If those show no consultations that
/// exist, this list came back without them.
///
/// `?from=<RFC 3339 time>` returns only entries ending at or after that time, which is all the
/// dashboard needs; without it the whole history is returned, as the calendar still expects.
/// A `from` that isn't a valid time is refused with 400. Requires Bearer authentication.
pub async fn get_my_unavailable_slots(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;

    let from = match query.get("from") {
        Some(raw) => Some(
            chrono::DateTime::parse_from_rfc3339(raw)
                .map_err(|_| ApiError::BadRequest("from must be an RFC 3339 date and time".into()))?
                .with_timezone(&chrono::Utc),
        ),
        None => None,
    };

    let lawyer_id = claims.user_id;

    info!(
        lawyer_id,
        "fetching unavailable slots for authenticated lawyer"
    );

    // Verify the lawyer exists
    let lawyer_check = sqlx::query!(
        "SELECT id FROM users WHERE id = $1 AND role = 'lawyer'",
        lawyer_id
    )
    .fetch_optional(pool.get_ref())
    .await;

    match lawyer_check {
        Ok(Some(_)) => {} // Lawyer exists and is a lawyer
        Ok(None) => {
            return Err(ApiError::NotFound("User is not a lawyer".into()));
        }
        Err(e) => {
            error!(error = ?e, "failed to verify lawyer");
            return Err(ApiError::Db(e));
        }
    }

    // Convert i32 to i64 for the query
    let lawyer_id_i64 = lawyer_id as i64;

    // Fetch unavailable slots from calendar_events (both 'unavailable' and 'note' types)
    let unavailable = sqlx::query!(
        "SELECT id, owner_user_id, start_time, end_time, reason, event_type, title, description FROM public.calendar_events WHERE owner_user_id = $1 AND status = 'active' AND ($2::timestamptz IS NULL OR end_time >= $2)",
        lawyer_id_i64,
        from
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching my unavailable slots");
        ApiError::Db(e)
    })?;

    // Fetch booked slots from lawyer_time_slots (no title/description columns there — see above).
    let booked = sqlx::query_as!(
        LawyerTimeSlot,
        "SELECT id, lawyer_id, client_id, start_time, end_time, status, reason, attorney_confirmed, sp.payment_tier, sp.lightning_payment_hash, sp.payment_proof_key, NULL::varchar AS event_type, NULL::text AS title, NULL::text AS description FROM public.lawyer_time_slots s LEFT JOIN public.slot_payments sp ON sp.slot_id = s.id WHERE lawyer_id = $1 AND status = 'booked' AND ($2::timestamptz IS NULL OR end_time >= $2) ORDER BY start_time ASC",
        lawyer_id_i64,
        from
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching my booked slots");
        ApiError::Db(e)
    })?;

    // Merge results
    let mut slots: Vec<LawyerTimeSlot> = unavailable
        .into_iter()
        .map(|row| LawyerTimeSlot {
            id: row.id,
            lawyer_id: row.owner_user_id,
            client_id: None,
            start_time: row.start_time,
            end_time: row.end_time,
            status: "unavailable".to_string(),
            reason: row.reason,
            attorney_confirmed: false,
            event_type: Some(row.event_type),
            title: row.title,
            description: row.description,
            payment_tier: None,
            lightning_payment_hash: None,
            payment_proof_key: None,
        })
        .collect();
    slots.extend(booked);
    slots.extend(
        external_slots(pool.get_ref(), lawyer_id_i64, Audience::Owner, from)
            .await
            .map_err(|e| {
                error!(error = ?e, "database query failed while fetching my external blocks");
                ApiError::Db(e)
            })?,
    );
    slots.sort_by(|a, b| a.start_time.cmp(&b.start_time));

    Ok(HttpResponse::Ok().json(slots))
}

/// Adds a new unavailability period for the authenticated lawyer.
///
/// Takes a JSON body with `start_time`, `end_time`, and `reason`. Requires Bearer authentication and lawyer role.
pub async fn add_unavailable_slot(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot: web::Json<NewUnavailableSlot>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;

    let owner_user_id = i64::from(claims.user_id);

    // Validate and default event_type
    let event_type = slot.event_type.as_deref().unwrap_or("unavailable");
    if !matches!(event_type, "unavailable" | "note") {
        return Err(ApiError::BadRequest(
            "Invalid event_type. Must be 'unavailable' or 'note'.".into(),
        ));
    }

    // Insert the unavailable slot into calendar_events, returning its id so the frontend
    // can derive a stable Nostr `d` tag (NIP-33 replaceable event) for this slot.
    // created_by_user_id (migration 048, NOT NULL) is the lawyer themself here -- this row
    // is always self-created, never assigned by someone else.
    let result = sqlx::query!(
        "INSERT INTO public.calendar_events (owner_user_id, created_by_user_id, start_time, end_time, reason, event_type, title, description)
         VALUES ($1, $1, $2, $3, $4, $5, $6, $7)
         RETURNING id",
        owner_user_id,
        slot.start_time,
        slot.end_time,
        slot.reason,
        event_type,
        slot.title,
        slot.description
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to add unavailable slot");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "id": result.id })))
}

/// Saves a consultation the client paid for or covered with a pro bono code, and tells the lawyer.
/// This runs when the user picks a time and pays, uses a pro bono code, or books a colleague from
/// Counsel. They would report "Pay for the consultation or use a pro bono code to book", "That time
/// has already started", or a booking that never appears in their consultations.
pub async fn add_booked_slot(
    req: HttpRequest,
    slot: web::Json<NewBookedSlot>,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let client_id = i64::from(claims.user_id);

    // Lawyers book colleagues from the Counsel tab. Approval is read from the database, since a
    // lawyer token is minted before approval and says nothing about it.
    let approved_lawyer = if claims.role == "lawyer" {
        is_approved_lawyer(pool.get_ref(), claims.user_id)
            .await
            .map_err(|e| {
                error!(error = ?e, "failed to check lawyer approval for booking");
                ApiError::Db(e)
            })?
    } else {
        false
    };
    if !may_book_role(&claims.role, approved_lawyer) {
        return Err(ApiError::Forbidden(
            "Only clients and approved lawyers can book a consultation.".into(),
        ));
    }

    // Verify the lawyer exists and is actually a lawyer. `npub` is selected alongside the
    // existence check purely so the notification body below can name them: the CLIENT is
    // the caller here, so claims.sub is the client's npub, not the lawyer's. This probe
    // already runs unconditionally, so carrying npub out of it costs no extra round-trip.
    let lawyer_check = sqlx::query!(
        "SELECT id, npub FROM public.users WHERE id = $1 AND role = 'lawyer'",
        slot.lawyer_id as i64
    )
    .fetch_optional(pool.get_ref())
    .await;

    let lawyer_npub = match lawyer_check {
        Ok(Some(row)) => row.npub,
        Ok(None) => {
            return Err(ApiError::NotFound(
                "Lawyer not found or user is not a lawyer".into(),
            ));
        }
        Err(e) => {
            error!(error = ?e, "failed to verify lawyer");
            return Err(ApiError::Db(e));
        }
    };

    // Screenshot proof was dropped: lawyers no longer review payments, so a booking needs one
    // the server checked itself. An older client may still send a key; refuse it plainly.
    if slot.payment_proof_key.is_some() {
        return Err(ApiError::BadRequest(
            "Payment screenshots are no longer accepted. Pay the invoice so it can be checked automatically.".into(),
        ));
    }

    // Authoritative confirmation: derive payment_tier/lightning_payment_hash from a paid,
    // owned invoice row — never from the request body. No invoice_id (the pro-bono path)
    // means no tier is trusted at all, so it always lands attorney_confirmed = false.
    let mut payment = BookingPayment::None;
    let (payment_tier, lightning_payment_hash): (Option<String>, Option<String>) =
        match slot.invoice_id {
            Some(invoice_id) => {
                let invoice = sqlx::query!(
                    "SELECT lawyer_id, client_id, paid, payment_tier, lawyer_payment_hash
                     FROM invoices WHERE id = $1",
                    invoice_id
                )
                .fetch_optional(pool.get_ref())
                .await
                .map_err(|e| {
                    error!(error = ?e, "failed to look up invoice");
                    ApiError::Db(e)
                })?
                .ok_or_else(|| ApiError::NotFound("Invoice not found".into()))?;

                if invoice.lawyer_id != slot.lawyer_id {
                    return Err(ApiError::Forbidden(
                        "Invoice does not belong to this lawyer".into(),
                    ));
                }
                if invoice.client_id != Some(client_id) {
                    return Err(ApiError::Forbidden(
                        "Invoice does not belong to this caller".into(),
                    ));
                }
                // invoices.paid is only ever set by the paywall's own checks (LUD-21 verify, NWC,
                // zap receipt, BTCPay, or a preimage that hashes to the invoice), so it is proof.
                if !invoice.paid.unwrap_or(false) {
                    return Err(ApiError::ConflictWithCode(
                        "Your payment hasn't arrived yet. Finish paying, then try again.".into(),
                        "PAYMENT_NOT_RECEIVED",
                    ));
                }
                payment = BookingPayment::PaidInvoice;

                (invoice.payment_tier, invoice.lawyer_payment_hash)
            }
            None => (None, None),
        };

    // Same validation contract as invoice_id above, against the separate on-chain table
    // (on-chain payments were never linked to `invoices`). Never trust amounts from the
    // body -- the row itself is the source of truth, this just proves ownership.
    //
    // A static-address payment (watch_status set, migration 125) must also have been seen by
    // the paywall's watcher: ownership alone would let a client book with a request they
    // never paid. It books as 'onchain_static', confirmed only once the payment is; the
    // watcher confirms a booking made while the payment was merely seen when it confirms.
    // An XBTPay row (watch_status NULL) must be paid by XBTPay's own count, which for on-chain
    // is at its confirmation (sweep X2/X3); linking it is how a cancelled booking finds its refund.
    let mut onchain_tier: Option<String> = None;
    if let Some(onchain_payment_id) = slot.onchain_payment_id {
        let (payment_lawyer_id, payment_client_id, watch_status, paid, resolution, payment_slot) =
            sqlx::query_as::<
                _,
                (
                    i32,
                    Option<i64>,
                    Option<String>,
                    Option<bool>,
                    Option<String>,
                    Option<i64>,
                ),
            >(
                "SELECT lawyer_id, client_id, watch_status, paid, resolution, slot_id
             FROM btcpay_onchain_payments WHERE id = $1",
            )
            .bind(onchain_payment_id)
            .fetch_optional(pool.get_ref())
            .await
            .map_err(|e| {
                error!(error = ?e, "failed to look up onchain payment");
                ApiError::Db(e)
            })?
            .ok_or_else(|| ApiError::NotFound("On-chain payment not found".into()))?;

        if payment_lawyer_id != slot.lawyer_id {
            return Err(ApiError::Forbidden(
                "On-chain payment does not belong to this lawyer".into(),
            ));
        }
        if payment_client_id != Some(client_id) {
            return Err(ApiError::Forbidden(
                "On-chain payment does not belong to this caller".into(),
            ));
        }
        if let Some(watch_status) = watch_status.as_deref() {
            payment = match watch_status {
                "seen" => BookingPayment::StaticOnchainSeen,
                "confirmed" => BookingPayment::StaticOnchainConfirmed,
                _ => {
                    return Err(ApiError::BadRequest(
                        "On-chain payment has not been received yet".into(),
                    ))
                }
            };
            onchain_tier = Some("onchain_static".to_string());
        } else if unwatched_payment_books(paid.unwrap_or(false)) {
            let held_slot: Option<i64> = sqlx::query_scalar(
                "SELECT id FROM lawyer_time_slots
                  WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
                    AND client_id = $4 AND status = 'pending'",
            )
            .bind(slot.lawyer_id)
            .bind(slot.start_time)
            .bind(slot.end_time)
            .bind(client_id)
            .fetch_optional(pool.get_ref())
            .await
            .map_err(|e| {
                error!(error = ?e, "failed to look up the hold for an XBTPay payment");
                ApiError::Db(e)
            })?;
            if let Some(refusal) =
                xbtpay_booking_refusal(resolution.as_deref(), payment_slot, held_slot)
            {
                return Err(ApiError::ConflictWithCode(
                    refusal.message().into(),
                    refusal.code(),
                ));
            }
            payment = BookingPayment::XbtpayPaid;
        } else {
            // Seen but not confirmed: the slot stays held for the payment and the client's
            // screen tries again on its next check (sweep X2/X3).
            return Err(ApiError::BadRequest(
                "On-chain payment has not been received yet".into(),
            ));
        }
    }
    let payment_tier = payment_tier.or(onchain_tier);
    let auto_confirmed = confirms_on_booking(payment);

    let paid = payment != BookingPayment::None;
    if let Some(problem) =
        booking_time_problem(slot.start_time, slot.end_time, paid, chrono::Utc::now())
    {
        return Err(ApiError::BadRequest(problem.message().into()));
    }
    if !paid {
        let code = slot.probono_code.as_deref().ok_or_else(|| {
            ApiError::BadRequest("Pay for the consultation or use a pro bono code to book.".into())
        })?;
        if !probono_code_fits(pool.get_ref(), code, slot.lawyer_id, claims.user_id).await? {
            return Err(ApiError::BadRequest(
                "That pro bono code can't be used for this booking.".into(),
            ));
        }
    }

    // Reads the lawyer's own calendar again before the time is taken (FR-39). Before the
    // transaction: it waits on the network, and no lock may be held meanwhile.
    #[cfg(feature = "sync")]
    crate::components::services::calendar_writeback::refresh_before_booking(
        pool.get_ref(),
        slot.lawyer_id as i64,
    )
    .await;

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin booking tx");
        ApiError::Db(e)
    })?;

    // Preferred path: promote this client's own pending hold to a confirmed booking.
    // (Matches even an expired-but-not-yet-swept hold — the slot is still theirs.)
    let promoted = sqlx::query!(
        "UPDATE public.lawyer_time_slots
         SET status = 'booked', reserved_until = NULL, updated_at = now(),
             attorney_confirmed = $5
         WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
           AND client_id = $4 AND status = 'pending'
         RETURNING id",
        slot.lawyer_id as i64,
        slot.start_time,
        slot.end_time,
        client_id,
        auto_confirmed
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to promote hold");
        if is_unique_violation(&e) {
            ApiError::Conflict("This invoice has already been used for a booking".into())
        } else {
            ApiError::Db(e)
        }
    })?;

    if let Some(row) = &promoted {
        // Same transaction as the promotion: a reused invoice (23505 on ux_slot_payments_invoice_id)
        // rolls the whole booking back, exactly as the unique index on the slot row used to.
        record_slot_payment(
            &mut tx,
            row.id,
            payment_tier.as_deref(),
            lightning_payment_hash.as_deref(),
            slot.payment_proof_key.as_deref(),
            slot.invoice_id,
            slot.onchain_payment_id,
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to record slot payment on promoted hold");
            if is_unique_violation(&e) {
                ApiError::Conflict("This invoice has already been used for a booking".into())
            } else {
                ApiError::Db(e)
            }
        })?;
        if auto_confirmed {
            let body = serde_json::json!({ "lawyer_npub": lawyer_npub }).to_string();
            create_notification(
                &mut *tx,
                CreateNotificationParams {
                    recipient_user_id: client_id as i32,
                    notif_type: NotifType::PaymentVerified,
                    body: Some(&body),
                    reference_id: Some(row.id),
                },
            )
            .await
            .map_err(|e| {
                error!(error = ?e, "failed to write payment_verified notification");
                ApiError::Db(e)
            })?;
        }
        let lawyer_body = serde_json::json!({ "client_npub": claims.sub }).to_string();
        create_notification(
            &mut *tx,
            CreateNotificationParams {
                recipient_user_id: slot.lawyer_id,
                notif_type: NotifType::BookingCreated,
                body: Some(&lawyer_body),
                reference_id: Some(row.id),
            },
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to write booking_created notification");
            ApiError::Db(e)
        })?;
        tx.commit().await.map_err(|e| {
            error!(error = ?e, "booking commit failed");
            ApiError::Db(e)
        })?;
        return Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok", "id": row.id })));
    }

    // Idempotent: this client already has it booked (e.g. a duplicate confirm) → success.
    let already = sqlx::query!(
        "SELECT id FROM public.lawyer_time_slots
         WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
           AND client_id = $4 AND status = 'booked' LIMIT 1",
        slot.lawyer_id as i64,
        slot.start_time,
        slot.end_time,
        client_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to check existing booking");
        ApiError::Db(e)
    })?;

    if already.is_some() {
        tx.commit().await.map_err(|e| {
            error!(error = ?e, "booking commit failed");
            ApiError::Db(e)
        })?;
        return Ok(HttpResponse::Ok()
            .json(serde_json::json!({ "status": "ok", "id": already.as_ref().map(|r| r.id) })));
    }

    // Fallback (no hold — e.g. pro-bono path that skipped reserve, or hold swept away).
    sqlx::query!(
        "UPDATE public.lawyer_time_slots
         SET status = 'cancelled', updated_at = now()
         WHERE lawyer_id = $1 AND start_time = $2 AND end_time = $3
           AND status = 'pending' AND reserved_until < now()",
        slot.lawyer_id as i64,
        slot.start_time,
        slot.end_time
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to clear expired holds");
        ApiError::Db(e)
    })?;

    // Only the fresh-insert path is guarded. Promoting the client's own hold (above) is not
    // re-checked: they have paid for a window that passed this check when it was reserved.
    lock_lawyer_slots(&mut tx, slot.lawyer_id)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to take lawyer slot lock on booking");
            ApiError::Db(e)
        })?;
    if slot_conflicts(
        &mut tx,
        slot.lawyer_id as i64,
        slot.start_time,
        slot.end_time,
        ConflictExclusions::pending_of(client_id),
    )
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to check slot conflict on booking");
        ApiError::Db(e)
    })? {
        return Err(ApiError::ConflictWithCode(
            "This time is no longer available. Please choose another time.".into(),
            "SLOT_CONFLICT",
        ));
    }

    let inserted = sqlx::query!(
        "INSERT INTO public.lawyer_time_slots
            (lawyer_id, client_id, start_time, end_time, status, attorney_confirmed, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'booked', $5, now(), now())
         ON CONFLICT (lawyer_id, start_time, end_time) WHERE status IN ('booked', 'pending')
         DO NOTHING
         RETURNING id",
        slot.lawyer_id as i64, client_id, slot.start_time, slot.end_time,
        auto_confirmed
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to add booked slot");
        if is_unique_violation(&e) { ApiError::Conflict("This invoice has already been used for a booking".into()) }
        else { ApiError::Db(e) }
    })?;

    if let Some(row) = &inserted {
        record_slot_payment(
            &mut tx,
            row.id,
            payment_tier.as_deref(),
            lightning_payment_hash.as_deref(),
            slot.payment_proof_key.as_deref(),
            slot.invoice_id,
            slot.onchain_payment_id,
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to record slot payment on new booking");
            if is_unique_violation(&e) {
                ApiError::Conflict("This invoice has already been used for a booking".into())
            } else {
                ApiError::Db(e)
            }
        })?;
        if auto_confirmed {
            let body = serde_json::json!({ "lawyer_npub": lawyer_npub }).to_string();
            create_notification(
                &mut *tx,
                CreateNotificationParams {
                    recipient_user_id: client_id as i32,
                    notif_type: NotifType::PaymentVerified,
                    body: Some(&body),
                    reference_id: Some(row.id),
                },
            )
            .await
            .map_err(|e| {
                error!(error = ?e, "failed to write payment_verified notification");
                ApiError::Db(e)
            })?;
        }
        let lawyer_body = serde_json::json!({ "client_npub": claims.sub }).to_string();
        create_notification(
            &mut *tx,
            CreateNotificationParams {
                recipient_user_id: slot.lawyer_id,
                notif_type: NotifType::BookingCreated,
                body: Some(&lawyer_body),
                reference_id: Some(row.id),
            },
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to write booking_created notification");
            ApiError::Db(e)
        })?;
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "booking commit failed");
        ApiError::Db(e)
    })?;

    // The id lets the pro bono step tie its code redemption to this booking.
    if let Some(row) = inserted {
        Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok", "id": row.id })))
    } else {
        Err(ApiError::Conflict(
            "This slot is no longer available.".into(),
        ))
    }
}

/// What paid for a booking, as far as the server has checked it.
#[derive(Clone, Copy, Debug, PartialEq)]
enum BookingPayment {
    None,
    PaidInvoice,
    XbtpayPaid,
    StaticOnchainSeen,
    StaticOnchainConfirmed,
}

/// Lawyers no longer verify bookings, so a booking the server saw paid is confirmed at once.
/// A static-address payment only seen waits for the paywall's watcher to confirm it, and pro
/// bono waits for its code to be redeemed; neither involves the lawyer.
fn confirms_on_booking(payment: BookingPayment) -> bool {
    matches!(
        payment,
        BookingPayment::PaidInvoice
            | BookingPayment::XbtpayPaid
            | BookingPayment::StaticOnchainConfirmed
    )
}

/// The room's booked hour (`session_booked_duration` in `video_conference.rs`). Web and phone
/// both hand out 50-minute slots; the paid Newman fixtures book whole hours.
const MAX_BOOKING_MINUTES: i64 = 60;

#[derive(Clone, Copy, Debug, PartialEq)]
enum BookingTimeProblem {
    EndsBeforeStart,
    TooLong,
    AlreadyStarted,
}

impl BookingTimeProblem {
    fn message(self) -> &'static str {
        match self {
            BookingTimeProblem::EndsBeforeStart => "A booking must end after it starts.",
            BookingTimeProblem::TooLong => "A booking can last at most an hour.",
            BookingTimeProblem::AlreadyStarted => {
                "That time has already started. Pick a later time."
            }
        }
    }
}

/// A paid booking may already have started: `calendar.tsx` and `PaymentReturnView` finish a
/// payment after a reload, and a BTCPay hold lasts 24 hours, so refusing it would keep the money
/// and drop the booking.
fn booking_time_problem(
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    paid: bool,
    now: DateTime<Utc>,
) -> Option<BookingTimeProblem> {
    if end <= start {
        Some(BookingTimeProblem::EndsBeforeStart)
    } else if end - start > chrono::Duration::minutes(MAX_BOOKING_MINUTES) {
        Some(BookingTimeProblem::TooLong)
    } else if !paid && start <= now {
        Some(BookingTimeProblem::AlreadyStarted)
    } else {
        None
    }
}

/// Whether `code` is one this client could spend on this lawyer this month: the same rules as the
/// paywall's `validate-monthly-probono-code`, bar the badge, which the spend step still checks
/// (and cancels the booking on). Looked up by hash, never id: ids are sequential and guessable.
async fn probono_code_fits(
    pool: &sqlx::PgPool,
    code: &str,
    lawyer_id: i32,
    client_id: i32,
) -> Result<bool, ApiError> {
    let normalised = probono_code::normalise(code);
    if !probono_code::is_redeemable_format(&normalised) {
        return Ok(false);
    }
    sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM public.pro_bono_codes
              WHERE code_hash = $1
                AND lawyer_id = $2
                AND NOT COALESCE(is_used, false)
                AND (reserved_client_id IS NULL OR reserved_client_id = $3)
                AND valid_month = EXTRACT(MONTH FROM now() AT TIME ZONE 'UTC')::int
                AND valid_year  = EXTRACT(YEAR  FROM now() AT TIME ZONE 'UTC')::int)",
    )
    .bind(probono_code::hash_normalised(&normalised))
    .bind(lawyer_id)
    .bind(client_id)
    .fetch_one(pool)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to check pro bono code for booking");
        ApiError::Db(e)
    })
}

/// Whether an XBTPay payment (no watcher of ours) may book: only once XBTPay counts it paid,
/// which for on-chain is at its confirmation. Seen in the mempool is not enough: a replaced or
/// double-spent payment would keep a free, confirmed booking (sweep X2/X3).
fn unwatched_payment_books(paid: bool) -> bool {
    paid
}

/// Why an XBTPay payment may not book the client's current hold. The paywall's watcher concludes
/// every XBTPay payment, booking it or turning it into a refund, and a concluded payment must
/// never book again: a late payment reopened the booking page, which held the same time afresh
/// and booked it, so the client had the booking and the refund (sweep F18). A payment also books
/// only the hold it was made for.
#[derive(Debug, PartialEq, Eq)]
enum XbtpayRefusal {
    /// The watcher booked it first, while the client's page was still open: not a failure.
    AlreadyBooked,
    NotForThisBooking,
}

impl XbtpayRefusal {
    fn code(&self) -> &'static str {
        match self {
            XbtpayRefusal::AlreadyBooked => "PAYMENT_ALREADY_BOOKED",
            XbtpayRefusal::NotForThisBooking => "PAYMENT_NOT_FOR_THIS_BOOKING",
        }
    }

    fn message(&self) -> &'static str {
        match self {
            XbtpayRefusal::AlreadyBooked => "This payment has already booked your consultation.",
            XbtpayRefusal::NotForThisBooking => "This payment arrived after your time was released, so it can't book. It is being refunded to you: see My Consultations.",
        }
    }
}

fn xbtpay_booking_refusal(
    resolution: Option<&str>,
    payment_slot: Option<i64>,
    held_slot: Option<i64>,
) -> Option<XbtpayRefusal> {
    match resolution {
        Some("booked") => return Some(XbtpayRefusal::AlreadyBooked),
        Some(_) => return Some(XbtpayRefusal::NotForThisBooking),
        None => {}
    }
    match payment_slot {
        Some(own) if held_slot != Some(own) => Some(XbtpayRefusal::NotForThisBooking),
        _ => None,
    }
}

/// Records how a booking was paid, in `slot_payments`. A booking with none of the five (a pro bono
/// booking) gets no row. Called inside the booking's own transaction, so the unique indexes on
/// `invoice_id` / `onchain_payment_id` -- the replay guard that stops one payment funding two
/// bookings -- abort the whole booking rather than leaving a booked slot with no payment on file.
async fn record_slot_payment(
    conn: &mut sqlx::PgConnection,
    slot_id: i64,
    payment_tier: Option<&str>,
    lightning_payment_hash: Option<&str>,
    payment_proof_key: Option<&str>,
    invoice_id: Option<i32>,
    onchain_payment_id: Option<i32>,
) -> Result<(), sqlx::Error> {
    if payment_tier.is_none()
        && lightning_payment_hash.is_none()
        && payment_proof_key.is_none()
        && invoice_id.is_none()
        && onchain_payment_id.is_none()
    {
        return Ok(());
    }
    sqlx::query!(
        "INSERT INTO slot_payments
                (slot_id, payment_tier, lightning_payment_hash, payment_proof_key, invoice_id,
                 onchain_payment_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (slot_id) DO UPDATE
            SET payment_tier           = EXCLUDED.payment_tier,
                lightning_payment_hash = EXCLUDED.lightning_payment_hash,
                payment_proof_key      = EXCLUDED.payment_proof_key,
                invoice_id             = EXCLUDED.invoice_id,
                onchain_payment_id     = EXCLUDED.onchain_payment_id",
        slot_id,
        payment_tier,
        lightning_payment_hash,
        payment_proof_key,
        invoice_id,
        onchain_payment_id
    )
    .execute(conn)
    .await?;
    Ok(())
}

/// True if a Postgres error is a unique-constraint violation (SQLSTATE 23505) — used to
/// turn the `ux_slot_payments_invoice_id` replay guard into a clean 409 instead of a 500.
fn is_unique_violation(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(db_err) if db_err.code().as_deref() == Some("23505"))
}

/// Fetches all bookings made by the authenticated client with a specific lawyer.
///
/// Returns a list of `LawyerTimeSlot` objects with status 'booked'. Requires Bearer authentication.
pub async fn get_user_bookings_from_a_lawyer(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    lawyer_id: web::Path<i32>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let client_id = claims.user_id;

    info!(
        lawyer_id = *lawyer_id,
        client_id, "fetching booked slots for lawyer and client"
    );

    let result = sqlx::query_as!(
        LawyerTimeSlot,
        r#"SELECT id, lawyer_id, client_id, start_time, end_time, status, reason, attorney_confirmed, sp.payment_tier, sp.lightning_payment_hash, sp.payment_proof_key, NULL::varchar AS event_type, NULL::text AS title, NULL::text AS description
         FROM lawyer_time_slots s
         LEFT JOIN public.slot_payments sp ON sp.slot_id = s.id
         WHERE lawyer_id = $1 AND client_id = $2 AND status = 'booked'
         ORDER BY start_time ASC"#,
        *lawyer_id as i64,
        client_id as i64
    )
    .fetch_all(pool.get_ref())
    .await;

    let slots = result.map_err(|e| {
        error!(error = ?e, "database query failed while fetching user bookings");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(slots))
}

const CLIENT_HISTORY_PAGE_DEFAULT: i64 = 20;
const CLIENT_HISTORY_PAGE_MAX: i64 = 50;

/// Lists the signed-in client's own bookings for My Consultations and the client Home card, with
/// the lawyer, status, and any pending reschedule or refund. An empty list means the client has no
/// bookings; a failure shows as "Could not load your consultations."
///
/// `scope` picks which bookings, because the page refreshes upcoming ones every 30 seconds but
/// shows history a page at a time:
/// - none: every booking, oldest first (the original contract, kept for older clients);
/// - `active`: booked and either not over yet or still unconfirmed, oldest first. An unconfirmed
///   booking stays here after its time so the client still sees it was never honoured;
/// - `completed` / `cancelled`: newest first, `limit` per page (default 20, at most 50), continued
///   with `before_start` + `before_id` from the previous page's `next_cursor`.
///
/// `client_id` is bound from the caller's claims, never from the request, so a client can only
/// ever read their own bookings. An unknown scope or a broken cursor is refused with 400.
pub async fn get_my_client_bookings(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> Result<HttpResponse, ApiError> {
    let client_id = f64::from(claims.user_id) as i64;

    match query.get("scope").map(String::as_str) {
        None => list_client_bookings(pool.get_ref(), client_id, false).await,
        Some("active") => list_client_bookings(pool.get_ref(), client_id, true).await,
        Some(kind @ ("completed" | "cancelled")) => {
            page_client_history(pool.get_ref(), client_id, kind, &query).await
        }
        Some(_) => Err(ApiError::BadRequest(
            "scope must be active, completed or cancelled".into(),
        )),
    }
}

async fn list_client_bookings(
    pool: &sqlx::PgPool,
    client_id: i64,
    active_only: bool,
) -> Result<HttpResponse, ApiError> {
    let bookings = sqlx::query_as!(
        ClientBookingWithLawyerNpub,
        r#"SELECT s.id, s.lawyer_id, u.npub AS lawyer_npub, s.start_time, s.end_time,
                  s.status, s.reason, s.attorney_confirmed,
                  s.lapsed_at IS NOT NULL AS "lapsed!",
                  (SELECT jsonb_build_object(
                       'id', r.id,
                       'requested_start_time', r.requested_start_time,
                       'requested_end_time', r.requested_end_time
                   ) FROM public.booking_reschedule_requests r
                    WHERE r.slot_id = s.id AND r.status = 'pending'
                    LIMIT 1) AS "pending_reschedule: Json<PendingReschedulePreview>",
                  (SELECT jsonb_build_object(
                       'id', rf.id,
                       'status', rf.status,
                       'amount_sats', rf.amount_sats,
                       'original_rail', rf.original_rail,
                       'refund_destination', rf.refund_destination,
                       'settled_at', rf.settled_at,
                       'destination_given_at', rf.destination_given_at,
                       'marked_paid_at', rf.marked_paid_at,
                       'refund_txid', rf.refund_txid,
                       'refund_received_sats', rf.refund_received_sats,
                       'refund_confirmations', rf.refund_confirmations,
                       'refund_confirmations_required', rf.refund_confirmations_required,
                       'relayed', rf.source_onchain_payment_id IS NOT NULL
                   ) FROM public.refund_requests rf
                    WHERE rf.slot_id = s.id AND rf.status <> 'cancelled'
                    LIMIT 1) AS "pending_refund: Json<PendingRefundPreview>"
           FROM public.lawyer_time_slots s
           LEFT JOIN public.users u ON u.id = s.lawyer_id
           WHERE s.client_id = $1 AND s.status IN ('booked', 'cancelled')
             AND ($2 = false OR (s.status = 'booked'
                                 AND (s.attorney_confirmed = false OR s.end_time > now())))
           ORDER BY s.start_time ASC"#,
        client_id,
        active_only
    )
    .fetch_all(pool)
    .await
    .map_err(|e| {
        error!(client_id, error = ?e, "failed fetching client bookings");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(bookings))
}

async fn page_client_history(
    pool: &sqlx::PgPool,
    client_id: i64,
    kind: &str,
    query: &std::collections::HashMap<String, String>,
) -> Result<HttpResponse, ApiError> {
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(CLIENT_HISTORY_PAGE_DEFAULT)
        .clamp(1, CLIENT_HISTORY_PAGE_MAX);

    let (before_start, before_id) = match (query.get("before_start"), query.get("before_id")) {
        (None, None) => (None, None),
        (Some(start), Some(id)) => {
            let start = chrono::DateTime::parse_from_rfc3339(start)
                .map_err(|_| {
                    ApiError::BadRequest("before_start must be an RFC 3339 date and time".into())
                })?
                .with_timezone(&chrono::Utc);
            let id = id
                .parse::<i64>()
                .map_err(|_| ApiError::BadRequest("before_id must be a booking id".into()))?;
            (Some(start), Some(id))
        }
        _ => {
            return Err(ApiError::BadRequest(
                "before_start and before_id must be sent together".into(),
            ))
        }
    };

    // One row past the page tells whether another page exists without a second COUNT query.
    let mut items = sqlx::query_as!(
        ClientBookingWithLawyerNpub,
        r#"SELECT s.id, s.lawyer_id, u.npub AS lawyer_npub, s.start_time, s.end_time,
                  s.status, s.reason, s.attorney_confirmed,
                  s.lapsed_at IS NOT NULL AS "lapsed!",
                  (SELECT jsonb_build_object(
                       'id', r.id,
                       'requested_start_time', r.requested_start_time,
                       'requested_end_time', r.requested_end_time
                   ) FROM public.booking_reschedule_requests r
                    WHERE r.slot_id = s.id AND r.status = 'pending'
                    LIMIT 1) AS "pending_reschedule: Json<PendingReschedulePreview>",
                  (SELECT jsonb_build_object(
                       'id', rf.id,
                       'status', rf.status,
                       'amount_sats', rf.amount_sats,
                       'original_rail', rf.original_rail,
                       'refund_destination', rf.refund_destination,
                       'settled_at', rf.settled_at,
                       'destination_given_at', rf.destination_given_at,
                       'marked_paid_at', rf.marked_paid_at,
                       'refund_txid', rf.refund_txid,
                       'refund_received_sats', rf.refund_received_sats,
                       'refund_confirmations', rf.refund_confirmations,
                       'refund_confirmations_required', rf.refund_confirmations_required,
                       'relayed', rf.source_onchain_payment_id IS NOT NULL
                   ) FROM public.refund_requests rf
                    WHERE rf.slot_id = s.id AND rf.status <> 'cancelled'
                    LIMIT 1) AS "pending_refund: Json<PendingRefundPreview>"
           FROM public.lawyer_time_slots s
           LEFT JOIN public.users u ON u.id = s.lawyer_id
           WHERE s.client_id = $1
             AND (CASE WHEN $2::text = 'cancelled' THEN s.status = 'cancelled'
                       ELSE s.status = 'booked' AND s.attorney_confirmed AND s.end_time <= now()
                  END)
             AND ($3::timestamptz IS NULL OR (s.start_time, s.id) < ($3, $4::bigint))
           ORDER BY s.start_time DESC, s.id DESC
           LIMIT $5"#,
        client_id,
        kind,
        before_start,
        before_id,
        limit + 1
    )
    .fetch_all(pool)
    .await
    .map_err(|e| {
        error!(client_id, kind, error = ?e, "failed paging client booking history");
        ApiError::Db(e)
    })?;

    let next_cursor = if items.len() as i64 > limit {
        items.truncate(limit as usize);
        items.last().map(|last| ClientBookingCursor {
            before_start: last.start_time,
            before_id: last.id,
        })
    } else {
        None
    };

    Ok(HttpResponse::Ok().json(ClientBookingPage { items, next_cursor }))
}

/// Totals for the client's My Consultations tiles: completed consultations, their minutes, and
/// cancelled bookings. The history is paged, so the page can no longer count it itself; if the
/// Completed or Consult hours tiles read wrong, these numbers are where they come from.
pub async fn get_my_client_bookings_summary(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let client_id = f64::from(claims.user_id) as i64;

    let totals = sqlx::query!(
        r#"SELECT
             COUNT(*) FILTER (WHERE status = 'booked' AND attorney_confirmed AND end_time <= now())
               AS "completed!",
             COALESCE(SUM(GREATEST(0, ROUND(EXTRACT(EPOCH FROM (end_time - start_time)) / 60)))
                        FILTER (WHERE status = 'booked' AND attorney_confirmed AND end_time <= now()),
                      0)::bigint
               AS "completed_minutes!",
             COUNT(*) FILTER (WHERE status = 'cancelled') AS "cancelled!"
           FROM public.lawyer_time_slots
           WHERE client_id = $1"#,
        client_id
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(client_id, error = ?e, "failed summarising client bookings");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "completed": totals.completed,
        "completed_minutes": totals.completed_minutes,
        "cancelled": totals.cancelled,
    })))
}

/// Updates an unavailable slot (reschedule and/or edit its title, description, event type).
///
/// Requires Bearer authentication and lawyer role. Every field on `UpdateSlotRequest` is optional:
/// a drag/resize sends times only, the event-detail modal's Edit may send text only, or both.
///
/// Times are validated against the row's *effective* values (request field if present, current
/// column otherwise), not just against each other — otherwise moving only `start_time` past an
/// untouched `end_time` would slip past the check and hit the table's
/// `calendar_events_valid_time_range` constraint as an opaque 500. The read and the write run in
/// one transaction with `FOR UPDATE` so a concurrent edit can't invalidate the range between them.
///
/// "Not yours" and "doesn't exist" both collapse to 404 — the ownership predicate is deliberately
/// part of the lookup so this endpoint can't be used to probe for other lawyers' slot IDs.
pub async fn update_unavailable_slot(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot_id: web::Path<i64>,
    body: web::Json<UpdateSlotRequest>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let owner_user_id = i64::from(claims.user_id);

    // Reject a body that would issue a no-op UPDATE rather than silently reporting success.
    if body.start_time.is_none()
        && body.end_time.is_none()
        && body.title.is_none()
        && body.description.is_none()
        && body.event_type.is_none()
    {
        return Err(ApiError::BadRequest(
            "No fields to update. Provide at least one of start_time, end_time, title, description, event_type.".into(),
        ));
    }

    // Validate event_type up front, matching add_unavailable_slot's contract.
    if let Some(event_type) = body.event_type.as_deref() {
        if !matches!(event_type, "unavailable" | "note") {
            return Err(ApiError::BadRequest(
                "Invalid event_type. Must be 'unavailable' or 'note'.".into(),
            ));
        }
    }

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin transaction for slot update");
        ApiError::Db(e)
    })?;

    let current = sqlx::query!(
        "SELECT start_time, end_time FROM public.calendar_events
         WHERE id = $1 AND owner_user_id = $2 AND status = 'active'
         FOR UPDATE",
        *slot_id,
        owner_user_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to load unavailable slot for update");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Unavailable slot not found".into()))?;

    let effective_start = body.start_time.unwrap_or(current.start_time);
    let effective_end = body.end_time.unwrap_or(current.end_time);
    if effective_end <= effective_start {
        return Err(ApiError::BadRequest(
            "end_time must be after start_time".into(),
        ));
    }

    // COALESCE leaves any column whose request field was omitted untouched.
    sqlx::query!(
        "UPDATE public.calendar_events
         SET start_time = $1,
             end_time = $2,
             title = COALESCE($3, title),
             description = COALESCE($4, description),
             event_type = COALESCE($5, event_type),
             updated_at = now()
         WHERE id = $6 AND owner_user_id = $7 AND status = 'active'",
        effective_start,
        effective_end,
        body.title,
        body.description,
        body.event_type,
        *slot_id,
        owner_user_id
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to update unavailable slot");
        ApiError::Db(e)
    })?;

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "failed to commit unavailable slot update");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })))
}

/// Cancels (soft-deletes) an unavailable slot.
///
/// Sets the slot's status to 'cancelled' instead of hard-deleting it, preserving audit history.
/// Requires Bearer authentication and lawyer role.
pub async fn cancel_unavailable_slot(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot_id: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let owner_user_id = i64::from(claims.user_id);

    let result = sqlx::query!(
        "UPDATE public.calendar_events
         SET status = 'cancelled', updated_at = now()
         WHERE id = $1 AND owner_user_id = $2 AND status = 'active'
         RETURNING id",
        *slot_id,
        owner_user_id
    )
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to cancel unavailable slot");
        ApiError::Db(e)
    })?;

    match result {
        Some(_) => Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok" }))),
        None => Err(ApiError::NotFound("Unavailable slot not found".into())),
    }
}

/// Lists the signed-in lawyer's booked consultations, including those still waiting on them. This is
/// the list behind the requests on the home dashboard, the notification bell and the Clients tab.
/// If the requests or the bell show nothing while a client is waiting, this list came back empty.
///
/// `?pending=true` returns only bookings the lawyer has not confirmed yet, which is all the
/// dashboard and the bell show; without it every booking is returned, as the calendar needs.
/// `?matter_id=N` returns one client's bookings for the Clients tab's client file (the sessions
/// and the requests to verify); a client's file that stays empty or shows "Could not load this
/// client's sessions." means this came back empty or failed. Returns `LawyerTimeSlot` rows with
/// status 'booked', ordered by start_time. Requires Bearer authentication.
pub async fn get_my_bookings(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<std::collections::HashMap<String, String>>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let lawyer_id = i64::from(claims.user_id);
    // Read from the raw map rather than a typed bool: this app has no QueryConfig error
    // handler, so `?pending=abc` on a typed query would get Actix's plain-text 400.
    let pending_only = query.get("pending").is_some_and(|v| v == "true");
    // The Clients tab's file panel asks for one matter at a time instead of the whole history.
    // Still scoped by `lawyer_id` below, so another lawyer's matter id answers an empty list.
    let matter_id = match query.get("matter_id") {
        None => None,
        Some(v) => Some(
            v.trim()
                .parse::<i64>()
                .map_err(|_| ApiError::BadRequest("Invalid matter_id".into()))?,
        ),
    };

    // Union of both sides of the 2026-08-07 rebase: the client-npub LEFT JOIN (needed by
    // the Clients tab and AdminMain's client-name resolution) plus the payment columns
    // (rendered by BookingRequests' payment-proof panel). Dropping either breaks a live
    // feature, since both consume this same list endpoint.
    let result = sqlx::query_as!(
        LawyerTimeSlotWithClientNpub,
        r#"SELECT s.id, s.lawyer_id, s.client_id, u.npub AS "client_npub?", s.start_time, s.end_time, s.status, s.reason, s.attorney_confirmed, sp.payment_tier, sp.lightning_payment_hash, sp.payment_proof_key, s.created_at, s.matter_id
         FROM public.lawyer_time_slots s
         LEFT JOIN public.slot_payments sp ON sp.slot_id = s.id
         LEFT JOIN public.users u ON u.id = s.client_id
         WHERE s.lawyer_id = $1 AND s.status = 'booked'
           AND ($2 = false OR s.attorney_confirmed = false)
           AND ($3::bigint IS NULL OR s.matter_id = $3)
         ORDER BY s.start_time ASC"#,
        lawyer_id,
        pending_only,
        matter_id
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(lawyer_id = %lawyer_id, error = %e, "get_my_bookings failed");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(result))
}

/// Fetches a single booking owned by the authenticated lawyer, for the "view submission" detail page.
pub async fn get_booking_by_id(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot_id: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let lawyer_id = i64::from(claims.user_id);
    let id = slot_id.into_inner();

    // The client's key and matter ride along so the detail page can name the client and link to
    // their file, as the list endpoint above does.
    let slot = sqlx::query_as!(
        LawyerTimeSlotWithClientNpub,
        r#"SELECT s.id, s.lawyer_id, s.client_id, u.npub AS "client_npub?", s.start_time, s.end_time, s.status, s.reason, s.attorney_confirmed, sp.payment_tier, sp.lightning_payment_hash, sp.payment_proof_key, s.created_at, s.matter_id
         FROM public.lawyer_time_slots s
         LEFT JOIN public.slot_payments sp ON sp.slot_id = s.id
         LEFT JOIN public.users u ON u.id = s.client_id
         WHERE s.id = $1 AND s.lawyer_id = $2"#,
        id,
        lawyer_id
    )
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(lawyer_id = %lawyer_id, slot_id = %id, error = %e, "get_booking_by_id failed");
        ApiError::Db(e)
    })?;

    match slot {
        Some(s) => Ok(HttpResponse::Ok().json(s)),
        None => Err(ApiError::NotFound("Booking not found".into())),
    }
}

/// Stores pro bono documentation for lawyer approval.
///
/// Inserts a new row in the `probono_requests` table with a 'pending' status. Requires Bearer
/// authentication. `lawyer_id` legitimately names a *different* user than the caller: this is
/// filed by a client applying to a specific lawyer's pro-bono program (see the `lawyerId`
/// route param in `Client/Calendar/calendar.tsx`, the calendar page being viewed), so it
/// can't simply be swapped for the caller's own `claims.user_id`. What must be validated
/// instead is that `lawyer_id` actually names an approved lawyer — otherwise any
/// authenticated caller (any role) could write a request against an arbitrary or
/// nonexistent user id.
///
/// The requesting client is the caller, taken from the JWT and never from the body. This used to
/// go unrecorded, which is why a lawyer could see a pro-bono request but not who had asked, and
/// why the newer pro-bono form had to live in `screening_submissions.form_data` instead.
pub async fn store_probono_docs(
    claims: Claims,
    pool: web::Data<sqlx::PgPool>,
    docs: web::Json<ProBonoDocs>,
) -> Result<HttpResponse, ApiError> {
    debug!(lawyer_id = docs.lawyer_id, document1 = ?docs.document1, document2 = ?docs.document2, "storing pro bono docs");

    let is_valid_lawyer = sqlx::query_scalar!(
        r#"SELECT EXISTS(
            SELECT 1 FROM users u JOIN lawyer_approval_requests lar ON lar.user_id = u.id
             WHERE u.id::bigint = $1 AND u.role = 'lawyer' AND lar.approval_status = 'approved'
        ) as "exists!""#,
        docs.lawyer_id
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, lawyer_id = docs.lawyer_id, "DB error validating pro bono target lawyer");
        ApiError::Db(e)
    })?;

    if !is_valid_lawyer {
        return Err(ApiError::BadRequest(
            "lawyer_id must refer to an approved lawyer".into(),
        ));
    }

    sqlx::query!(
        "INSERT INTO probono_requests (client_id, lawyer_id, document1, document2, status)
         VALUES ($1, $2, $3, $4, $5)",
        claims.user_id,
        docs.lawyer_id as i64,
        docs.document1,
        docs.document2,
        "pending"
    )
    .execute(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to store documents");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "message": "Documents stored successfully" })))
}

/// GET /db_api/lawyers/resources — public endpoint returning approved lawyers for resource-timeline view.
/// Returns id + npub only (no sensitive data, minimal PII).
pub async fn get_approved_lawyers_resources(
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    // `deactivated_at IS NULL`: this is the public-facing resource list, so a deactivated
    // lawyer must not appear as if they were still available.
    let lawyers = sqlx::query_as!(
        LawyerInfo,
        "SELECT u.id, u.npub FROM users u
         JOIN lawyer_approval_requests lar ON lar.user_id = u.id
         WHERE u.role = 'lawyer' AND lar.approval_status = 'approved' AND u.deactivated_at IS NULL"
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching approved lawyers resources");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(lawyers))
}

/// Longest range one Admin calendar request may cover. A month on screen plus the days the
/// month grid draws around it is at most 52.
const MAX_CALENDAR_WINDOW_DAYS: i64 = 62;

/// The dates an Admin calendar request asks for, as a half-open `[from, to)` range. Both ends are
/// required and the range is capped, so no request can download the whole history again.
fn calendar_window(
    from: Option<&String>,
    to: Option<&String>,
) -> Result<(DateTime<Utc>, DateTime<Utc>), ApiError> {
    let parse = |raw: Option<&String>, name: &str| {
        let raw = raw.ok_or_else(|| ApiError::BadRequest("from and to are required".into()))?;
        DateTime::parse_from_rfc3339(raw)
            .map(|d| d.with_timezone(&Utc))
            .map_err(|_| ApiError::BadRequest(format!("{name} must be an RFC 3339 timestamp")))
    };
    let (from, to) = (parse(from, "from")?, parse(to, "to")?);
    if to <= from {
        return Err(ApiError::BadRequest("to must be after from".into()));
    }
    if to - from > chrono::Duration::days(MAX_CALENDAR_WINDOW_DAYS) {
        return Err(ApiError::BadRequest(format!(
            "A calendar request can cover at most {MAX_CALENDAR_WINDOW_DAYS} days"
        )));
    }
    Ok((from, to))
}

/// GET /db_api/admin/all_unavailable_slots?from=&to= — every lawyer's booked and blocked time
/// overlapping the dates on screen, for the Host's Admin calendar "Lawyer" tab. When this goes
/// wrong the Host sees an empty lawyer calendar or a booking missing from it.
pub async fn get_all_unavailable_slots(
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<CalendarWindowQuery>,
) -> Result<HttpResponse, ApiError> {
    let (from, to) = calendar_window(query.from.as_ref(), query.to.as_ref())?;

    // Fetch unavailable slots from calendar_events (only 'unavailable' type, not 'note')
    let calendar_rows = sqlx::query!(
        "SELECT id, owner_user_id, start_time, end_time, reason, event_type, title, description FROM public.calendar_events WHERE status = 'active' AND event_type = 'unavailable' AND end_time > $1 AND start_time < $2",
        from,
        to
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching all unavailable slots");
        ApiError::Db(e)
    })?;

    // Fetch booked slots from lawyer_time_slots (no title/description columns there — see
    // get_lawyer_unavailable_slots).
    let booked_slots = sqlx::query_as!(
        LawyerTimeSlot,
        "SELECT id, lawyer_id, client_id, start_time, end_time, status, reason, attorney_confirmed, sp.payment_tier, sp.lightning_payment_hash, sp.payment_proof_key, NULL::varchar as event_type, NULL::text AS title, NULL::text AS description FROM public.lawyer_time_slots s LEFT JOIN public.slot_payments sp ON sp.slot_id = s.id WHERE status = 'booked' AND end_time > $1 AND start_time < $2 ORDER BY start_time ASC",
        from,
        to
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching all booked slots");
        ApiError::Db(e)
    })?;

    // Merge and sort results
    let mut all_slots: Vec<LawyerTimeSlot> = calendar_rows
        .into_iter()
        .map(|row| LawyerTimeSlot {
            id: row.id,
            lawyer_id: row.owner_user_id,
            client_id: None,
            start_time: row.start_time,
            end_time: row.end_time,
            status: "unavailable".to_string(),
            reason: row.reason,
            attorney_confirmed: false,
            event_type: Some(row.event_type),
            title: row.title,
            description: row.description,
            payment_tier: None,
            lightning_payment_hash: None,
            payment_proof_key: None,
        })
        .collect();
    all_slots.extend(booked_slots);
    all_slots.sort_by(|a, b| a.start_time.cmp(&b.start_time));

    Ok(HttpResponse::Ok().json(all_slots))
}

/// GET /db_api/admin/schedule/paralegal_resources — active paralegals for the Host's
/// resource-timeline "Paralegals" view. Mirrors `get_approved_lawyers_resources`'s shape
/// exactly so the frontend can reuse the same `{id, npub}[]` resource-row mapping.
pub async fn get_paralegal_resources(
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let paralegals = sqlx::query_as!(
        LawyerInfo,
        "SELECT id, npub FROM public.users
         WHERE role = 'paralegal' AND deactivated_at IS NULL"
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching paralegal resources");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(paralegals))
}

/// POST /db_api/admin/schedule/events — a Host or Paralegal creates their own personal event
/// (not a task assignment -- see `assign_task`). Always `event_type = 'note'`, `owner_user_id
/// = created_by_user_id = claims.user_id` -- there is no assignee, this is the caller's own row.
pub async fn create_admin_calendar_event(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    body: web::Json<NewAdminEventRequest>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;

    if body.end_time <= body.start_time {
        return Err(ApiError::BadRequest(
            "end_time must be after start_time".into(),
        ));
    }

    let owner_id = i64::from(claims.user_id);
    let result = sqlx::query!(
        "INSERT INTO public.calendar_events
            (owner_user_id, created_by_user_id, start_time, end_time, event_type, title, description)
         VALUES ($1, $1, $2, $3, 'note', $4, $5)
         RETURNING id",
        owner_id,
        body.start_time,
        body.end_time,
        body.title,
        body.description
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to create admin calendar event");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "id": result.id })))
}

/// GET /db_api/admin/schedule/external?from=&to= — the caller's own connected-calendar blocks
/// overlapping the dates on screen, for the "My Calendar" view. Always the caller's own: a Host
/// does not see a paralegal's outside calendar. Read-only, and never part of a booking check.
pub async fn get_my_external_blocks(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<CalendarWindowQuery>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let (from, to) = calendar_window(query.from.as_ref(), query.to.as_ref())?;
    let mut blocks = external_slots(
        pool.get_ref(),
        i64::from(claims.user_id),
        Audience::Owner,
        Some(from),
    )
    .await
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching external calendar blocks");
        ApiError::Db(e)
    })?;
    blocks.retain(|b| b.start_time < to);
    Ok(HttpResponse::Ok().json(blocks))
}

/// GET /db_api/admin/schedule/events?scope=own|all&from=&to= — the Admin Calendar's read
/// endpoint, limited to events overlapping the dates on screen (see `calendar_window`), and
/// role-branched:
///   - paralegal: always their own rows (self-created personal events + tasks assigned to
///     them), regardless of the `scope` query param -- a paralegal has no legitimate reason
///     to see another paralegal's calendar through this route.
///   - super_admin: `scope=all` (default) returns every paralegal's rows, for the Host's
///     "Paralegals" resource-timeline toggle; `scope=own` returns the Host's own personal
///     events, for when the Host views their own Day/Week/Month calendar.
pub async fn get_admin_calendar_events(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    query: web::Query<AdminCalendarEventsQuery>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let caller_id = i64::from(claims.user_id);
    let scope_all = query.scope.as_deref() == Some("all");
    let (from, to) = calendar_window(query.from.as_ref(), query.to.as_ref())?;

    let events = if claims.role == "paralegal" || !scope_all {
        sqlx::query_as!(
            AdminCalendarEvent,
            r#"SELECT id, owner_user_id, assignee_user_id, created_by_user_id, start_time,
                      end_time, status, event_type, task_status, title, description, reason
               FROM public.calendar_events
               WHERE owner_user_id = $1 AND status = 'active'
                 AND end_time > $2 AND start_time < $3
               ORDER BY start_time ASC"#,
            caller_id,
            from,
            to
        )
        .fetch_all(pool.get_ref())
        .await
    } else {
        sqlx::query_as!(
            AdminCalendarEvent,
            r#"SELECT id, owner_user_id, assignee_user_id, created_by_user_id, start_time,
                      end_time, status, event_type, task_status, title, description, reason
               FROM public.calendar_events
               WHERE status = 'active'
                 AND owner_user_id IN (SELECT id FROM public.users WHERE role = 'paralegal')
                 AND end_time > $1 AND start_time < $2
               ORDER BY start_time ASC"#,
            from,
            to
        )
        .fetch_all(pool.get_ref())
        .await
    }
    .map_err(|e| {
        error!(error = ?e, "database query failed while fetching admin calendar events");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(events))
}

/// POST /db_api/admin/schedule/tasks — a Host assigns a task to a paralegal.
///
/// `owner_user_id` is set to the assignee (not the Host) so the row lands on the paralegal's
/// own calendar via the same `WHERE owner_user_id = claims.user_id` shape every other
/// own-calendar query already uses.
pub async fn assign_task(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    body: web::Json<NewTaskAssignmentRequest>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    if !crate::components::structs::roles::is_host_role(&claims.role) {
        return Err(ApiError::Forbidden("Only the Host can assign tasks".into()));
    }

    if body.end_time <= body.start_time {
        return Err(ApiError::BadRequest(
            "end_time must be after start_time".into(),
        ));
    }

    validate_assignee_is_paralegal(pool.get_ref(), body.assignee_user_id).await?;

    let assignee_id = i64::from(body.assignee_user_id);
    let host_id = i64::from(claims.user_id);
    let result = sqlx::query!(
        "INSERT INTO public.calendar_events
            (owner_user_id, assignee_user_id, created_by_user_id, start_time, end_time,
             event_type, task_status, title, description)
         VALUES ($1, $1, $2, $3, $4, 'task', 'pending', $5, $6)
         RETURNING id",
        assignee_id,
        host_id,
        body.start_time,
        body.end_time,
        body.title,
        body.description
    )
    .fetch_one(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to assign task");
        ApiError::Db(e)
    })?;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "other",
            event_type: "calendar_task.assigned",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: None,
            actor_role: Some(claims.role.as_str()),
            message: "Host assigned a task to a paralegal",
            details: Some(serde_json::json!({
                "task_id": result.id,
                "assignee_user_id": body.assignee_user_id,
            })),
        },
    )
    .await;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "id": result.id })))
}

/// PATCH /db_api/admin/schedule/events/{id} — edits title/time/description on an Admin
/// Calendar row. Deliberately excludes `task_status` (see `update_task_status`) so the
/// who-can-do-what boundary stays explicit at the route level rather than buried in
/// conditional field logic. Authorization: a paralegal may edit only their own non-task
/// rows; a Host may edit only a task they created (see `authorize_calendar_event_edit`).
pub async fn update_admin_calendar_event(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    event_id: web::Path<i64>,
    body: web::Json<UpdateSlotRequest>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;

    if body.start_time.is_none()
        && body.end_time.is_none()
        && body.title.is_none()
        && body.description.is_none()
    {
        return Err(ApiError::BadRequest(
            "No fields to update. Provide at least one of start_time, end_time, title, description.".into(),
        ));
    }

    let existing = authorize_calendar_event_edit(pool.get_ref(), &claims, *event_id).await?;

    let effective_start = body.start_time.unwrap_or(existing.start_time);
    let effective_end = body.end_time.unwrap_or(existing.end_time);
    if effective_end <= effective_start {
        return Err(ApiError::BadRequest(
            "end_time must be after start_time".into(),
        ));
    }

    sqlx::query!(
        "UPDATE public.calendar_events
         SET start_time = $1,
             end_time = $2,
             title = COALESCE($3, title),
             description = COALESCE($4, description),
             updated_at = now()
         WHERE id = $5",
        effective_start,
        effective_end,
        body.title,
        body.description,
        *event_id
    )
    .execute(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to update admin calendar event");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })))
}

/// DELETE /db_api/admin/schedule/events/{id} — soft-deletes (cancels) an Admin Calendar row.
/// Same authorization rule and soft-delete-not-hard-delete pattern as `update_admin_calendar_event`
/// / `cancel_unavailable_slot`, preserving history for audit.
pub async fn delete_admin_calendar_event(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    event_id: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;

    let existing = authorize_calendar_event_edit(pool.get_ref(), &claims, *event_id).await?;

    sqlx::query!(
        "UPDATE public.calendar_events SET status = 'cancelled', updated_at = now() WHERE id = $1",
        *event_id
    )
    .execute(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to cancel admin calendar event");
        ApiError::Db(e)
    })?;

    log_event(
        pool.get_ref(),
        LogEventParams {
            category: "other",
            event_type: "calendar_task.deleted",
            severity: "info",
            actor_user_id: Some(claims.user_id),
            actor_npub: None,
            actor_role: Some(claims.role.as_str()),
            message: "Admin calendar event cancelled",
            details: Some(serde_json::json!({
                "event_id": *event_id,
                "event_type": existing.event_type,
            })),
        },
    )
    .await;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })))
}

/// PATCH /db_api/admin/schedule/events/{id}/status — moves a task through
/// pending/in_progress/done. Allowed for the assignee (moving their own task) or the Host
/// who created it (override/close). Not applicable to non-task rows.
pub async fn update_task_status(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    event_id: web::Path<i64>,
    body: web::Json<TaskStatusUpdateRequest>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;

    if !matches!(
        body.task_status.as_str(),
        "pending" | "in_progress" | "done"
    ) {
        return Err(ApiError::BadRequest(
            "Invalid task_status. Must be 'pending', 'in_progress', or 'done'.".into(),
        ));
    }

    let row = sqlx::query_as!(
        CalendarEventOwnership,
        r#"SELECT owner_user_id, assignee_user_id, created_by_user_id, event_type,
                  start_time, end_time
           FROM public.calendar_events
           WHERE id = $1 AND status = 'active'"#,
        *event_id
    )
    .fetch_optional(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to load task for status update");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Calendar event not found".into()))?;

    if row.event_type != "task" {
        return Err(ApiError::BadRequest(
            "task_status only applies to task events".into(),
        ));
    }

    let caller_id = i64::from(claims.user_id);
    let is_assignee = row.assignee_user_id == Some(caller_id);
    let is_creator_host = crate::components::structs::roles::is_host_role(&claims.role)
        && row.created_by_user_id == caller_id;
    if !is_assignee && !is_creator_host {
        return Err(ApiError::NotFound("Calendar event not found".into()));
    }

    sqlx::query!(
        "UPDATE public.calendar_events SET task_status = $1, updated_at = now() WHERE id = $2",
        body.task_status,
        *event_id
    )
    .execute(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to update task status");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "ok" })))
}

#[cfg(test)]
mod calendar_window_tests {
    use super::*;

    fn window(
        from: Option<&str>,
        to: Option<&str>,
    ) -> Result<(DateTime<Utc>, DateTime<Utc>), ApiError> {
        calendar_window(
            from.map(String::from).as_ref(),
            to.map(String::from).as_ref(),
        )
    }

    #[test]
    fn both_ends_are_required() {
        assert!(matches!(
            window(None, Some("2026-04-01T00:00:00Z")),
            Err(ApiError::BadRequest(_))
        ));
        assert!(matches!(
            window(Some("2026-04-01T00:00:00Z"), None),
            Err(ApiError::BadRequest(_))
        ));
        assert!(matches!(window(None, None), Err(ApiError::BadRequest(_))));
    }

    #[test]
    fn a_malformed_date_is_a_bad_request() {
        assert!(matches!(
            window(Some("last tuesday"), Some("2026-04-01T00:00:00Z")),
            Err(ApiError::BadRequest(_))
        ));
    }

    #[test]
    fn the_end_must_come_after_the_start() {
        let at = Some("2026-04-01T00:00:00Z");
        assert!(matches!(window(at, at), Err(ApiError::BadRequest(_))));
        assert!(matches!(
            window(Some("2026-04-02T00:00:00Z"), at),
            Err(ApiError::BadRequest(_))
        ));
    }

    // A month on screen plus the grid's spill-over days is at most 52; 62 leaves room without
    // letting one request ask for the whole history again.
    #[test]
    fn at_most_62_days_in_one_request() {
        let (from, to) =
            window(Some("2026-03-01T00:00:00Z"), Some("2026-05-02T00:00:00Z")).unwrap();
        assert_eq!((to - from).num_days(), 62);
        assert!(matches!(
            window(Some("2026-03-01T00:00:00Z"), Some("2026-05-02T00:00:01Z")),
            Err(ApiError::BadRequest(_))
        ));
    }

    #[test]
    fn offsets_are_read_as_the_same_instant_in_utc() {
        let (from, _) = window(
            Some("2026-04-01T08:00:00+08:00"),
            Some("2026-04-02T00:00:00Z"),
        )
        .unwrap();
        assert_eq!(from.to_rfc3339(), "2026-04-01T00:00:00+00:00");
    }
}

#[cfg(test)]
mod lawyer_page_tests {
    use super::*;

    fn query(pairs: &[(&str, &str)]) -> LawyersFilterQuery {
        let get = |k: &str| {
            pairs
                .iter()
                .find(|(key, _)| *key == k)
                .map(|(_, v)| v.to_string())
        };
        LawyersFilterQuery {
            specialization: get("specialization"),
            limit: get("limit"),
            offset: get("offset"),
            q: get("q"),
            exclude: get("exclude"),
        }
    }

    fn page(pairs: &[(&str, &str)]) -> LawyerPageParams {
        parse_lawyer_page(&query(pairs)).expect("paging options were given")
    }

    #[test]
    fn no_paging_options_keeps_the_plain_list() {
        assert!(parse_lawyer_page(&query(&[])).is_none());
        // The client Dashboard filters by area without paging and must still get the array.
        assert!(parse_lawyer_page(&query(&[("specialization", "Litigation")])).is_none());
    }

    #[test]
    fn limit_defaults_to_one_page_of_nine_and_is_clamped() {
        assert_eq!(page(&[("offset", "0")]).limit, 9);
        assert_eq!(page(&[("limit", "abc")]).limit, 9);
        assert_eq!(page(&[("limit", "0")]).limit, 1);
        assert_eq!(page(&[("limit", "500")]).limit, 50);
    }

    #[test]
    fn offset_is_never_negative_or_unbounded() {
        assert_eq!(page(&[("limit", "9"), ("offset", "-5")]).offset, 0);
        assert_eq!(page(&[("limit", "9"), ("offset", "18")]).offset, 18);
        assert_eq!(
            page(&[("limit", "9"), ("offset", "99999999999")]).offset,
            LAWYER_PAGE_OFFSET_MAX
        );
    }

    #[test]
    fn search_is_trimmed_and_matched_literally() {
        assert_eq!(
            page(&[("q", "  Santos ")]).search.as_deref(),
            Some("%Santos%")
        );
        assert_eq!(
            page(&[("q", "50%_off")]).search.as_deref(),
            Some("%50\\%\\_off%")
        );
        assert!(page(&[("limit", "9"), ("q", "   ")]).search.is_none());
    }

    #[test]
    fn an_empty_exclude_leaves_nobody_out() {
        assert!(page(&[("limit", "9"), ("exclude", " ")]).exclude.is_none());
        assert_eq!(
            page(&[("exclude", "npub1me")]).exclude.as_deref(),
            Some("npub1me")
        );
    }
}

#[cfg(test)]
mod confirms_on_booking_tests {
    use super::{confirms_on_booking, BookingPayment};

    #[test]
    fn a_paid_invoice_confirms_without_the_lawyer() {
        assert!(confirms_on_booking(BookingPayment::PaidInvoice));
    }

    #[test]
    fn an_xbtpay_payment_confirms_once_paid() {
        assert!(confirms_on_booking(BookingPayment::XbtpayPaid));
    }

    #[test]
    fn a_static_address_payment_confirms_only_once_confirmed() {
        assert!(confirms_on_booking(BookingPayment::StaticOnchainConfirmed));
        assert!(!confirms_on_booking(BookingPayment::StaticOnchainSeen));
    }

    // Pro bono: confirmed later, when the code is redeemed.
    #[test]
    fn no_payment_does_not_confirm() {
        assert!(!confirms_on_booking(BookingPayment::None));
    }
}

#[cfg(test)]
mod booking_time_tests {
    use super::{booking_time_problem, BookingTimeProblem};
    use chrono::{DateTime, Duration, Utc};

    fn now() -> DateTime<Utc> {
        DateTime::from_timestamp(1_800_000_000, 0).unwrap()
    }

    fn check(start_min: i64, len_min: i64, paid: bool) -> Option<BookingTimeProblem> {
        let start = now() + Duration::minutes(start_min);
        booking_time_problem(start, start + Duration::minutes(len_min), paid, now())
    }

    #[test]
    fn an_unpaid_booking_that_has_started_is_refused() {
        assert_eq!(
            check(-1, 50, false),
            Some(BookingTimeProblem::AlreadyStarted)
        );
    }

    #[test]
    fn an_unpaid_booking_starting_this_instant_is_refused() {
        assert_eq!(
            check(0, 50, false),
            Some(BookingTimeProblem::AlreadyStarted)
        );
    }

    #[test]
    fn an_unpaid_future_slot_is_accepted() {
        assert_eq!(check(24 * 60, 50, false), None);
    }

    // A payment can land after the start (settled on reload); refusing it would strand the money.
    #[test]
    fn a_paid_booking_whose_start_has_passed_is_still_recorded() {
        assert_eq!(check(-30, 50, true), None);
    }

    #[test]
    fn an_hour_long_booking_is_accepted() {
        assert_eq!(check(60, 60, false), None);
    }

    #[test]
    fn a_booking_over_an_hour_is_refused_even_when_paid() {
        assert_eq!(check(60, 61, true), Some(BookingTimeProblem::TooLong));
    }

    #[test]
    fn a_booking_that_ends_when_or_before_it_starts_is_refused() {
        assert_eq!(
            check(60, 0, false),
            Some(BookingTimeProblem::EndsBeforeStart)
        );
        assert_eq!(
            check(60, -10, true),
            Some(BookingTimeProblem::EndsBeforeStart)
        );
    }
}

#[cfg(test)]
mod unwatched_payment_tests {
    use super::unwatched_payment_books;

    // Sweep X2/X3: seen at 0 confirmations is not enough. A payment still in the mempool can be
    // replaced (RBF) or double-spent, and booked a free, lawyer-confirmed consultation.
    #[test]
    fn xbtpay_payment_only_seen_does_not_book() {
        assert!(!unwatched_payment_books(false));
    }

    // XBTPay says paid at its confirmation; a Lightning payment is paid at once, txid or not.
    #[test]
    fn xbtpay_paid_payment_books() {
        assert!(unwatched_payment_books(true));
    }
}

#[cfg(test)]
mod hold_duration_tests {
    use super::hold_duration;

    // A start that fails, or a closed tab, must not keep the slot from everyone for a day (F6).
    #[test]
    fn an_onchain_hold_starts_as_short_as_a_lightning_one() {
        assert_eq!(
            hold_duration(Some("onchain")),
            chrono::Duration::minutes(30)
        );
        assert_eq!(
            hold_duration(Some("lightning")),
            chrono::Duration::minutes(30)
        );
        assert_eq!(hold_duration(None), chrono::Duration::minutes(30));
    }
}

#[cfg(test)]
mod xbtpay_booking_refusal_tests {
    use super::{xbtpay_booking_refusal, XbtpayRefusal};

    #[test]
    fn books_the_hold_the_payment_was_made_for() {
        assert_eq!(xbtpay_booking_refusal(None, Some(527), Some(527)), None);
    }

    // Sweep F18: a late payment the watcher turned into a refund reopened the booking page and
    // booked a fresh hold at the same time, so the client got the booking and the refund.
    #[test]
    fn refuses_a_payment_the_watcher_already_settled() {
        assert_eq!(
            xbtpay_booking_refusal(Some("stray"), Some(527), Some(527)),
            Some(XbtpayRefusal::NotForThisBooking)
        );
        assert_eq!(
            xbtpay_booking_refusal(Some("dead"), None, None),
            Some(XbtpayRefusal::NotForThisBooking)
        );
    }

    // The watcher can book a paid payment before the open tab does; the tab must not show an
    // error for the consultation it just got.
    #[test]
    fn tells_the_tab_when_the_watcher_booked_it_first() {
        assert_eq!(
            xbtpay_booking_refusal(Some("booked"), Some(527), None),
            Some(XbtpayRefusal::AlreadyBooked)
        );
    }

    #[test]
    fn refuses_a_hold_other_than_the_payments_own() {
        assert_eq!(
            xbtpay_booking_refusal(None, Some(527), Some(528)),
            Some(XbtpayRefusal::NotForThisBooking)
        );
        assert_eq!(
            xbtpay_booking_refusal(None, Some(527), None),
            Some(XbtpayRefusal::NotForThisBooking)
        );
    }

    // Rows from before XBTPay payments stored their slot can only be matched by time.
    #[test]
    fn lets_a_payment_with_no_slot_on_file_book_by_time() {
        assert_eq!(xbtpay_booking_refusal(None, None, Some(528)), None);
    }
}
