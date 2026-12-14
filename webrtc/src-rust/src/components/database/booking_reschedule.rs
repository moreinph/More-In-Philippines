//! Handles a client's request to move a booking, the lawyer's list of such requests waiting for an
//! answer, and a client cancelling a booking.
//!
//! This runs when a client asks to reschedule or cancel, and when a lawyer opens the home dashboard
//! where reschedule requests wait. It goes wrong as: a reschedule request the lawyer never sees, a
//! request that stays after being answered or after the client cancelled the booking, a booking
//! whose time did not change after the lawyer accepted, "not found" for a booking the client
//! does own, or a cancel refused (or allowed) on the wrong side of the 36-hour cutoff for a
//! confirmed booking.
//!
//! Client-initiated booking reschedule requests and client-initiated cancellation.
//!
//! A reschedule request never changes `lawyer_time_slots.start_time`/`end_time` by itself —
//! only `accept_reschedule` does that, and only after re-checking the conflict predicate
//! inside its own transaction. This mirrors `update_unavailable_slot`'s style (see
//! `database_query.rs`): read the effective row `FOR UPDATE`, validate, then write, all in
//! one transaction, with the ownership predicate folded into the lookup so "not yours" and
//! "doesn't exist" both collapse to 404.

use actix_web::{web, HttpRequest, HttpResponse};
use chrono::Utc;

use crate::components::authentication::global_auth::claims_from_req;
use crate::components::errors::ApiError;
use crate::components::services::notifications::{
    create_notification, CreateNotificationParams, NotifType,
};
use crate::components::services::refunds;
use crate::components::structs::database::{OwedRefund, RescheduleSlotRequest};

use super::slot_guard::{slot_conflicts, ConflictExclusions, ADVISORY_LOCK_CLASS_LAWYER_SLOTS};
use tracing::error;

/// The dedupe index allows one reminder of each kind per booking, so a moved booking must lose
/// its old ones to be reminded again at the new time.
async fn clear_reminders(conn: &mut sqlx::PgConnection, slot_id: i64) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM public.notifications WHERE notif_type IN ('booking_reminder', 'booking_reminder_soon') AND reference_id = $1")
        .bind(slot_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Marks the lawyer's "reschedule requested" alert read once the request it announces is gone.
/// Read, not deleted: the bell lists unread rows only, and `create_notification` re-arms the
/// same row if the client files another request on this booking.
async fn retire_reschedule_alert(
    conn: &mut sqlx::PgConnection,
    lawyer_id: i64,
    slot_id: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE public.notifications SET read_at = now()
         WHERE recipient_user_id = $1 AND notif_type = 'reschedule_requested'
           AND reference_id = $2 AND read_at IS NULL",
    )
    .bind(lawyer_id as i32)
    .bind(slot_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// POST /db_api/booking/{slot_id}/reschedule — a client proposes a new time for their own
/// booking. The booking's actual time is untouched until the lawyer accepts. Fails fast on
/// an obvious overlap, but that check is advisory: `accept_reschedule` re-checks inside its
/// own transaction, since the lawyer's calendar can change between request and decision.
pub async fn request_reschedule(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot_id: web::Path<i64>,
    body: web::Json<RescheduleSlotRequest>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let client_id = i64::from(claims.user_id);
    let id = slot_id.into_inner();

    if body.end_time <= body.start_time {
        return Err(ApiError::BadRequest(
            "end_time must be after start_time".into(),
        ));
    }

    if body.start_time <= Utc::now() {
        return Err(ApiError::BadRequest(
            "start_time must be in the future".into(),
        ));
    }

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin reschedule request tx");
        ApiError::Db(e)
    })?;

    // "Not yours" and "doesn't exist" both collapse to 404, matching update_unavailable_slot.
    let booking = sqlx::query!(
        "SELECT lawyer_id, start_time, end_time FROM public.lawyer_time_slots
         WHERE id = $1 AND client_id = $2 AND status = 'booked' AND start_time > now()
         FOR UPDATE",
        id,
        client_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to load booking for reschedule request");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Booking not found".into()))?;

    if slot_conflicts(
        &mut tx,
        booking.lawyer_id,
        body.start_time,
        body.end_time,
        ConflictExclusions::slot(id),
    )
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to check reschedule conflict");
        ApiError::Db(e)
    })? {
        return Err(ApiError::ConflictWithCode(
            "The requested time overlaps another booking or unavailable block".into(),
            "SLOT_CONFLICT",
        ));
    }

    let inserted = sqlx::query!(
        "INSERT INTO public.booking_reschedule_requests
            (slot_id, requested_by_user_id, requested_start_time, requested_end_time, reason)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id",
        id,
        client_id,
        body.start_time,
        body.end_time,
        body.reason
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to insert reschedule request");
        if is_unique_violation(&e) {
            ApiError::ConflictWithCode(
                "This booking already has a pending reschedule request".into(),
                "RESCHEDULE_ALREADY_PENDING",
            )
        } else {
            ApiError::Db(e)
        }
    })?;

    let body_json = serde_json::json!({ "client_npub": claims.sub }).to_string();
    create_notification(
        &mut *tx,
        CreateNotificationParams {
            recipient_user_id: booking.lawyer_id as i32,
            notif_type: NotifType::RescheduleRequested,
            body: Some(&body_json),
            reference_id: Some(id),
        },
    )
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to write reschedule_requested notification");
        ApiError::Db(e)
    })?;

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "reschedule request commit failed");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "id": inserted.id, "status": "pending" })))
}

/// DELETE /db_api/booking/{slot_id}/reschedule — the client withdraws their own pending
/// request. The booking is never touched.
pub async fn withdraw_reschedule(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot_id: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let client_id = i64::from(claims.user_id);
    let id = slot_id.into_inner();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin withdraw_reschedule tx");
        ApiError::Db(e)
    })?;

    let updated = sqlx::query!(
        "UPDATE public.booking_reschedule_requests r
         SET status = 'withdrawn', decided_at = now(), updated_at = now()
         FROM public.lawyer_time_slots s
         WHERE r.slot_id = s.id AND r.slot_id = $1 AND r.status = 'pending'
           AND s.client_id = $2
         RETURNING r.id, s.lawyer_id",
        id,
        client_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to withdraw reschedule request");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("No pending reschedule request found".into()))?;

    retire_reschedule_alert(&mut tx, updated.lawyer_id, id)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to retire reschedule alert on withdraw");
            ApiError::Db(e)
        })?;

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "withdraw_reschedule commit failed");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "withdrawn" })))
}

/// Lists the reschedule requests waiting on this lawyer, oldest first. A request whose new time has
/// already passed is left out, which is why an old request can disappear unanswered.
///
/// GET /db_api/lawyer_bookings/reschedule_requests — pending requests for the authenticated
/// lawyer's own bookings, current time vs. requested time. Excludes requests whose
/// *requested* new time has already passed — those are stale and no longer actionable. Not
/// gated on the original booking's start time: that's expected to tick past between the
/// client filing the request and the lawyer checking their dashboard, and doing so must not
/// make an otherwise-valid request vanish.
pub async fn list_reschedule_requests(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let lawyer_id = i64::from(claims.user_id);

    let rows = sqlx::query!(
        r#"SELECT r.id, r.slot_id, s.client_id, u.npub AS "client_npub?",
                  s.start_time AS current_start_time, s.end_time AS current_end_time,
                  r.requested_start_time, r.requested_end_time, r.reason,
                  r.status, r.created_at
           FROM public.booking_reschedule_requests r
           JOIN public.lawyer_time_slots s ON s.id = r.slot_id
           LEFT JOIN public.users u ON u.id = s.client_id
           WHERE s.lawyer_id = $1 AND r.status = 'pending' AND s.status = 'booked'
             AND r.requested_start_time > now()
           ORDER BY r.created_at ASC"#,
        lawyer_id
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to list reschedule requests");
        ApiError::Db(e)
    })?;

    let out: Vec<_> = rows
        .into_iter()
        .map(|r| {
            serde_json::json!({
                "id": r.id,
                "slot_id": r.slot_id,
                "client_id": r.client_id,
                "client_npub": r.client_npub,
                "current_start_time": r.current_start_time,
                "current_end_time": r.current_end_time,
                "requested_start_time": r.requested_start_time,
                "requested_end_time": r.requested_end_time,
                "reason": r.reason,
                "status": r.status,
                "created_at": r.created_at,
            })
        })
        .collect();

    Ok(HttpResponse::Ok().json(out))
}

/// POST /db_api/reschedule_request/{id}/accept — the lawyer accepts a pending request.
/// Re-checks the conflict predicate (the calendar may have changed since the request was
/// filed) and, only if clear, moves the booking's actual start/end time.
pub async fn accept_reschedule(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    request_id: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let lawyer_id = i64::from(claims.user_id);
    let id = request_id.into_inner();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin accept_reschedule tx");
        ApiError::Db(e)
    })?;

    let request = sqlx::query!(
        "SELECT r.slot_id, r.requested_start_time, r.requested_end_time, s.client_id, s.lawyer_id
         FROM public.booking_reschedule_requests r
         JOIN public.lawyer_time_slots s ON s.id = r.slot_id
         WHERE r.id = $1 AND s.lawyer_id = $2 AND r.status = 'pending' AND s.status = 'booked'
           AND r.requested_start_time > now()
         FOR UPDATE OF r",
        id,
        lawyer_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to load reschedule request for accept");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Reschedule request not found".into()))?;

    // Serialize slot moves per lawyer for the rest of this transaction. `FOR UPDATE OF r`
    // above locks the request row only, so without this two accepts of *different* requests
    // for the same lawyer both clear `slot_conflicts` before either writes. Identical target
    // times are still caught by the unique index below, but that index is on the exact
    // (lawyer_id, start_time, end_time) tuple — a partial overlap (10:00-11:00 against
    // 10:15-11:15) passes it, and a partial overlap is the whole reason slot_conflicts
    // exists. It therefore has to hold under concurrency too.
    sqlx::query!(
        "SELECT pg_advisory_xact_lock($1, $2)",
        ADVISORY_LOCK_CLASS_LAWYER_SLOTS,
        claims.user_id
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to take lawyer slot lock on reschedule accept");
        ApiError::Db(e)
    })?;

    if slot_conflicts(
        &mut tx,
        lawyer_id,
        request.requested_start_time,
        request.requested_end_time,
        ConflictExclusions::slot(request.slot_id),
    )
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to re-check reschedule conflict on accept");
        ApiError::Db(e)
    })? {
        return Err(ApiError::ConflictWithCode(
            "The requested time no longer fits your calendar".into(),
            "SLOT_CONFLICT",
        ));
    }

    sqlx::query!(
        "UPDATE public.lawyer_time_slots SET start_time = $1, end_time = $2, updated_at = now()
         WHERE id = $3",
        request.requested_start_time,
        request.requested_end_time,
        request.slot_id
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to move booking time on reschedule accept");
        if is_unique_violation(&e) {
            ApiError::ConflictWithCode(
                "The requested time overlaps another booking".into(),
                "SLOT_CONFLICT",
            )
        } else {
            ApiError::Db(e)
        }
    })?;

    clear_reminders(&mut tx, request.slot_id)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to clear reminders on reschedule accept");
            ApiError::Db(e)
        })?;

    sqlx::query!(
        "UPDATE public.booking_reschedule_requests SET status = 'accepted', decided_at = now(), updated_at = now()
         WHERE id = $1",
        id
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to mark reschedule request accepted");
        ApiError::Db(e)
    })?;

    if let Some(client_id) = request.client_id {
        let body_json = serde_json::json!({ "lawyer_npub": claims.sub }).to_string();
        create_notification(
            &mut *tx,
            CreateNotificationParams {
                recipient_user_id: client_id as i32,
                notif_type: NotifType::RescheduleAccepted,
                body: Some(&body_json),
                reference_id: Some(request.slot_id),
            },
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to write reschedule_accepted notification");
            ApiError::Db(e)
        })?;
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "accept_reschedule commit failed");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "accepted" })))
}

/// POST /db_api/reschedule_request/{id}/decline — the lawyer declines; the booking is
/// completely untouched.
pub async fn decline_reschedule(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    request_id: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let lawyer_id = i64::from(claims.user_id);
    let id = request_id.into_inner();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin decline_reschedule tx");
        ApiError::Db(e)
    })?;

    let updated = sqlx::query!(
        "UPDATE public.booking_reschedule_requests r
         SET status = 'declined', decided_at = now(), updated_at = now()
         FROM public.lawyer_time_slots s
         WHERE r.slot_id = s.id AND r.id = $1 AND s.lawyer_id = $2 AND r.status = 'pending'
           AND s.status = 'booked'
         RETURNING r.slot_id, s.client_id",
        id,
        lawyer_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to decline reschedule request");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Reschedule request not found".into()))?;

    if let Some(client_id) = updated.client_id {
        let body_json = serde_json::json!({ "lawyer_npub": claims.sub }).to_string();
        create_notification(
            &mut *tx,
            CreateNotificationParams {
                recipient_user_id: client_id as i32,
                notif_type: NotifType::RescheduleDeclined,
                body: Some(&body_json),
                reference_id: Some(updated.slot_id),
            },
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to write reschedule_declined notification");
            ApiError::Db(e)
        })?;
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "decline_reschedule commit failed");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "declined" })))
}

/// POST /db_api/booking/{slot_id}/cancel — the client cancels their own booking outright, refused
/// with 409 `CANCEL_WINDOW_CLOSED` once a confirmed booking is 36 hours or less from its start.
/// Distinct from `decline_booking`, which is lawyer-scoped and checked against `lawyer_id`;
/// this is checked against `client_id` so a client cannot cancel someone else's booking. If
/// the booking was paid on an automatically-refundable rail, opens a `refund_requests` row
/// in the same transaction.
pub async fn cancel_booking_as_client(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot_id: web::Path<i64>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let client_id = i64::from(claims.user_id);
    let id = slot_id.into_inner();

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin cancel_booking_as_client tx");
        ApiError::Db(e)
    })?;

    // Locked so a reschedule accepted at the same moment cannot move the start past the check.
    let (start_time, attorney_confirmed): (chrono::DateTime<Utc>, bool) = sqlx::query_as(
        "SELECT start_time, attorney_confirmed FROM public.lawyer_time_slots
         WHERE id = $1 AND client_id = $2 AND status = 'booked'
         FOR UPDATE",
    )
    .bind(id)
    .bind(client_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to read booking for client cancel");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Booking not found".into()))?;

    if client_cancel_closed(start_time, attorney_confirmed, Utc::now()) {
        return Err(ApiError::ConflictWithCode(
            "Cancelling closes 36 hours before the consultation.".into(),
            "CANCEL_WINDOW_CLOSED",
        ));
    }

    let updated = sqlx::query!(
        "UPDATE public.lawyer_time_slots SET status = 'cancelled', updated_at = now()
         WHERE id = $1 AND client_id = $2 AND status = 'booked'
         RETURNING lawyer_id",
        id,
        client_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to cancel booking as client");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Booking not found".into()))?;

    // A request left pending on a cancelled booking kept showing Accept/Decline to the lawyer,
    // and Accept would move the cancelled booking's time.
    sqlx::query(
        "UPDATE public.booking_reschedule_requests
            SET status = 'withdrawn', decided_at = now(), updated_at = now()
          WHERE slot_id = $1 AND status = 'pending'",
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to withdraw pending reschedule request on cancel");
        ApiError::Db(e)
    })?;

    retire_reschedule_alert(&mut tx, updated.lawyer_id, id)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to retire reschedule alert on cancel");
            ApiError::Db(e)
        })?;

    let refund_id = refunds::open_refund_for_slot(&mut tx, id, "client")
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to open refund for client cancellation");
            ApiError::Db(e)
        })?;

    let body_json = serde_json::json!({ "client_npub": claims.sub }).to_string();
    create_notification(
        &mut *tx,
        CreateNotificationParams {
            recipient_user_id: updated.lawyer_id as i32,
            notif_type: NotifType::BookingCancelled,
            body: Some(&body_json),
            reference_id: Some(id),
        },
    )
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to write booking_cancelled notification");
        ApiError::Db(e)
    })?;

    if refund_id.is_some() {
        create_notification(
            &mut *tx,
            CreateNotificationParams {
                recipient_user_id: updated.lawyer_id as i32,
                notif_type: NotifType::RefundPending,
                body: Some(&body_json),
                reference_id: Some(id),
            },
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to write refund_pending notification");
            ApiError::Db(e)
        })?;
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "cancel_booking_as_client commit failed");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({
        "status": "cancelled",
        "refund_pending": refund_id.is_some(),
    })))
}

/// GET /db_api/refunds/owed/{client_npub} — the open refunds this lawyer owes one client.
///
/// The lawyer's only pointer to a refund is the `refund_pending` notification, whose
/// `reference_id` is the slot id, not the refund id — and every paywall refund route is
/// keyed on `{refund_id}`. This is the lookup that bridges the two, scoped to the caller so
/// a lawyer can only ever see refunds they themselves owe.
pub async fn list_owed_refunds(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    client_npub: web::Path<String>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let lawyer_id = i64::from(claims.user_id);

    let rows = sqlx::query_as!(
        OwedRefund,
        r#"SELECT rr.id, rr.slot_id, rr.amount_sats, rr.status, rr.original_rail,
                  rr.destination_lnaddr, rr.verification_method, rr.refund_bolt11,
                  rr.refund_destination,
                  (rr.source_onchain_payment_id IS NOT NULL) AS "relayed!",
                  s.start_time AS "start_time?"
           FROM public.refund_requests rr
           JOIN public.users c ON c.id = rr.client_id
           LEFT JOIN public.lawyer_time_slots s ON s.id = rr.slot_id
           WHERE rr.lawyer_id = $1 AND c.npub = $2
             AND rr.status IN ('needs_client_lightning_address', 'pending', 'awaiting_payment',
                               'needs_client_destination', 'awaiting_original_confirmation')
           ORDER BY s.start_time DESC NULLS LAST, rr.id DESC"#,
        lawyer_id,
        client_npub.into_inner()
    )
    .fetch_all(pool.get_ref())
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to list owed refunds");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(rows))
}

/// True if a Postgres error is a unique-constraint violation (SQLSTATE 23505).
fn is_unique_violation(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(db_err) if db_err.code().as_deref() == Some("23505"))
}

#[derive(serde::Deserialize)]
pub struct LawyerRescheduleBody {
    pub start_time: chrono::DateTime<Utc>,
    pub end_time: chrono::DateTime<Utc>,
}

/// POST /db_api/lawyer/booking/{slot_id}/reschedule — the lawyer moves one of their own
/// bookings. Lawyers reschedule rather than cancel; the client is told the new time.
pub async fn lawyer_reschedule(
    req: HttpRequest,
    pool: web::Data<sqlx::PgPool>,
    slot_id: web::Path<i64>,
    body: web::Json<LawyerRescheduleBody>,
) -> Result<HttpResponse, ApiError> {
    let claims = claims_from_req(&req).map_err(|e| ApiError::Unauthorized(e.to_string()))?;
    let lawyer_id = i64::from(claims.user_id);
    let slot_id = slot_id.into_inner();

    if body.end_time <= body.start_time {
        return Err(ApiError::BadRequest(
            "The end time must be after the start time".into(),
        ));
    }
    if body.start_time <= Utc::now() {
        return Err(ApiError::BadRequest(
            "The new time must be in the future".into(),
        ));
    }

    let mut tx = pool.begin().await.map_err(|e| {
        error!(error = ?e, "failed to begin lawyer_reschedule tx");
        ApiError::Db(e)
    })?;

    // Same per-lawyer lock as accept_reschedule: overlapping moves must not both pass the check.
    sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
        .bind(ADVISORY_LOCK_CLASS_LAWYER_SLOTS)
        .bind(claims.user_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to take lawyer slot lock on lawyer reschedule");
            ApiError::Db(e)
        })?;

    let client_id: Option<i64> = sqlx::query_scalar(
        "SELECT client_id FROM public.lawyer_time_slots
         WHERE id = $1 AND lawyer_id = $2 AND status = 'booked' AND start_time > now()
         FOR UPDATE",
    )
    .bind(slot_id)
    .bind(lawyer_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to load booking for lawyer reschedule");
        ApiError::Db(e)
    })?
    .ok_or_else(|| ApiError::NotFound("Booking not found or already started".into()))?;

    if slot_conflicts(
        &mut tx,
        lawyer_id,
        body.start_time,
        body.end_time,
        ConflictExclusions::slot(slot_id),
    )
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to check conflict on lawyer reschedule");
        ApiError::Db(e)
    })? {
        return Err(ApiError::ConflictWithCode(
            "That time overlaps another booking or a blocked time".into(),
            "SLOT_CONFLICT",
        ));
    }

    sqlx::query(
        "UPDATE public.lawyer_time_slots SET start_time = $1, end_time = $2, updated_at = now()
         WHERE id = $3",
    )
    .bind(body.start_time)
    .bind(body.end_time)
    .bind(slot_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to move booking on lawyer reschedule");
        if is_unique_violation(&e) {
            ApiError::ConflictWithCode("That time overlaps another booking".into(), "SLOT_CONFLICT")
        } else {
            ApiError::Db(e)
        }
    })?;

    // A pending client request for this booking is superseded by the lawyer's own move.
    sqlx::query(
        "UPDATE public.booking_reschedule_requests
            SET status = 'declined', decided_at = now(), updated_at = now()
          WHERE slot_id = $1 AND status = 'pending'",
    )
    .bind(slot_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| {
        error!(error = ?e, "failed to supersede pending reschedule request");
        ApiError::Db(e)
    })?;

    clear_reminders(&mut tx, slot_id).await.map_err(|e| {
        error!(error = ?e, "failed to clear reminders on lawyer reschedule");
        ApiError::Db(e)
    })?;

    if let Some(client_id) = client_id {
        // One per booking under the dedupe index: replace an earlier move's notice so the
        // client hears about this one.
        sqlx::query(
            "DELETE FROM public.notifications
              WHERE recipient_user_id = $1 AND notif_type = 'booking_rescheduled' AND reference_id = $2",
        )
        .bind(client_id as i32)
        .bind(slot_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to clear earlier booking_rescheduled notification");
            ApiError::Db(e)
        })?;

        let body_json = serde_json::json!({
            "lawyer_npub": claims.sub,
            "start_time": body.start_time,
        })
        .to_string();
        create_notification(
            &mut *tx,
            CreateNotificationParams {
                recipient_user_id: client_id as i32,
                notif_type: NotifType::BookingRescheduled,
                body: Some(&body_json),
                reference_id: Some(slot_id),
            },
        )
        .await
        .map_err(|e| {
            error!(error = ?e, "failed to write booking_rescheduled notification");
            ApiError::Db(e)
        })?;
    }

    tx.commit().await.map_err(|e| {
        error!(error = ?e, "lawyer_reschedule commit failed");
        ApiError::Db(e)
    })?;

    Ok(HttpResponse::Ok().json(serde_json::json!({ "status": "rescheduled" })))
}

/// Clients may cancel a confirmed booking only until this long before it starts. Hours, not
/// calendar days: a day boundary needs a timezone, and the server's UTC day turns at 8 AM in the
/// Philippines, so a day rule would lock bookings on the wrong day. `consultationCardTime.ts` mirrors it.
const CLIENT_CANCEL_CUTOFF: chrono::Duration = chrono::Duration::hours(36);

/// Whether a client may no longer cancel: the lawyer confirmed and the start is 36 h away or less.
fn client_cancel_closed(
    start: chrono::DateTime<Utc>,
    attorney_confirmed: bool,
    now: chrono::DateTime<Utc>,
) -> bool {
    attorney_confirmed && now >= start - CLIENT_CANCEL_CUTOFF
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, TimeZone};

    fn now() -> chrono::DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 13, 0, 30, 0).unwrap()
    }

    #[test]
    fn open_36h_and_a_second_before() {
        let start = now() + Duration::hours(36) + Duration::seconds(1);
        assert!(!client_cancel_closed(start, true, now()));
    }

    #[test]
    fn closed_at_exactly_36h() {
        assert!(client_cancel_closed(
            now() + Duration::hours(36),
            true,
            now()
        ));
    }

    #[test]
    fn closed_tomorrow_early() {
        assert!(client_cancel_closed(
            now() + Duration::hours(18) + Duration::minutes(20),
            true,
            now()
        ));
    }

    #[test]
    fn open_tomorrow_late_night_39h_away() {
        assert!(!client_cancel_closed(
            now() + Duration::hours(39),
            true,
            now()
        ));
    }

    #[test]
    fn closed_after_start() {
        assert!(client_cancel_closed(
            now() - Duration::minutes(5),
            true,
            now()
        ));
    }

    #[test]
    fn unconfirmed_open_an_hour_before() {
        assert!(!client_cancel_closed(
            now() + Duration::hours(1),
            false,
            now()
        ));
    }
}
