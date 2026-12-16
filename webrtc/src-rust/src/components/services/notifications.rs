//! Insert helper for the `notifications` table. Unlike `audit_log::log_event`, this is
//! NOT fire-and-forget -- callers run it inside their own transaction so a failed insert
//! rolls back the approval/booking it's attached to, per the requirement that the
//! notification be created atomically with the event it announces.
//!
//! That contract is also why `notif_type` is an enum rather than a `&str`: the DB CHECK
//! that used to police the column was dropped in
//! `db/migrations/archive/057_notification_types_drop_check.sql`, because a value missing from it
//! failed the INSERT and therefore rolled back the whole approval/booking. `NotifType`
//! moves that guarantee to compile time instead, which is strictly stronger -- a typo is
//! now a build error rather than a runtime 500.

/// The closed set of notification kinds the main backend emits.
///
/// The string values are a wire contract shared with the frontend's `NotificationType`
/// union (`webrtc/src/components/Utils/notificationsApi.ts`) -- changing one means
/// changing the other.
///
/// `onchain_success` is deliberately absent: it is emitted only by the `paywall` crate, which
/// is a separate workspace member with no dependency on this one and so passes the literal
/// directly (see `paywall/src/services/notifications.rs`). `refund_settled` is written from
/// both crates: here when a lawyer says a hand-paid refund was sent, and as a literal in
/// `paywall/src/handlers/refund.rs` when an old Lightning refund is verified. Keep them in the
/// frontend's `NOTIFICATION_TYPES` union by hand — nothing checks that for you.
/// `manual_verified` and `manual_rejected` are no longer written (lawyers stopped verifying
/// bookings) but old rows keep them, so the frontend still renders both.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotifType {
    ProBonoApproved,
    ProBonoRejected,
    /// A booking's payment was checked by the server and the booking is confirmed.
    PaymentVerified,
    /// A client proposed a new time for an existing booking.
    RescheduleRequested,
    /// The lawyer accepted a pending reschedule request; the booking's actual time changed.
    RescheduleAccepted,
    /// The lawyer declined a pending reschedule request; the booking is untouched.
    RescheduleDeclined,
    /// A booking was cancelled (by either party).
    BookingCancelled,
    /// A refund_requests row was opened for a cancelled paid booking.
    RefundPending,
    /// The client asked for an on-chain or XBTPay Lightning refund by pasting where it should
    /// go (or changed that); sent to the lawyer, who pays it from their own wallet.
    RefundRequested,
    /// A refund is closed: a hand-paid one on the lawyer's word, any rail, or an old Lightning
    /// one once verified; sent to the client.
    RefundSettled,
    /// A client successfully booked a slot (any tier — pro-bono, manual-review, or
    /// auto-verified). Distinct from `PaymentVerified`, which tells the CLIENT their
    /// payment cleared; this tells the LAWYER a new booking exists at all.
    BookingCreated,
    /// A booked consultation starts in 31 to 60 minutes; sent to both parties.
    BookingReminder,
    /// A booked consultation starts within 30 minutes; sent to both parties. Marks that
    /// booking's `BookingReminder` read, so the bell shows one live reminder.
    BookingReminderSoon,
    /// The lawyer moved a booking to a new time.
    BookingRescheduled,
    /// A lawyer reported a lost key; sent to the Host and paralegals for review.
    LostKeyReported,
    /// A lost-key report was decided; sent to the lawyer.
    LostKeyDecided,
    /// A colleague accepted a referral; sent to the lawyer who made it.
    ReferralAccepted,
    /// A colleague declined a referral; sent to the lawyer who made it.
    ReferralDeclined,
    /// A client knocked on the lawyer's video room while nobody was in it, so the lawyer
    /// hears of them wherever they are in the app.
    RoomKnock,
    /// A client who paid for this consultation is in the lawyer's room, or waiting for the
    /// earlier call to end; the server lets them in, so this is the lawyer's only sign.
    RoomPaidClient,
    /// A client sent a pro bono request; sent to the lawyer it was sent to, who had no other sign.
    ProBonoRequested,
    /// A newer release is out; sent to each Host of a firm's own server.
    ReleaseAvailable,
    /// The firm deleted a booking's event from the calendar MoreInLaw writes to. The booking
    /// stands; sent to the lawyer, who cancels it here if that was the intent.
    #[cfg(feature = "sync")]
    CalendarEventRemoved,
    /// Writing to the lawyer's connected calendar stopped because it refused the saved
    /// sign-in; sent to the lawyer and to the Host and paralegals.
    #[cfg(feature = "sync")]
    CalendarWritePaused,
    /// A booking overlaps an event in the lawyer's own calendar; sent to the lawyer and to the
    /// Host and paralegals. Nothing is moved.
    #[cfg(feature = "sync")]
    CalendarConflict,
}

impl NotifType {
    /// The `notifications.notif_type` column value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ProBonoApproved => "probono_approved",
            Self::ProBonoRejected => "probono_rejected",
            Self::PaymentVerified => "payment_verified",
            Self::RescheduleRequested => "reschedule_requested",
            Self::RescheduleAccepted => "reschedule_accepted",
            Self::RescheduleDeclined => "reschedule_declined",
            Self::BookingCancelled => "booking_cancelled",
            Self::RefundPending => "refund_pending",
            Self::RefundRequested => "refund_requested",
            Self::RefundSettled => "refund_settled",
            Self::BookingCreated => "booking_created",
            Self::BookingReminder => "booking_reminder",
            Self::BookingReminderSoon => "booking_reminder_soon",
            Self::BookingRescheduled => "booking_rescheduled",
            Self::LostKeyReported => "lost_key_reported",
            Self::LostKeyDecided => "lost_key_decided",
            Self::ReferralAccepted => "referral_accepted",
            Self::ReferralDeclined => "referral_declined",
            Self::RoomKnock => "room_knock",
            Self::RoomPaidClient => "room_paid_client",
            Self::ProBonoRequested => "probono_requested",
            Self::ReleaseAvailable => "release_available",
            #[cfg(feature = "sync")]
            Self::CalendarEventRemoved => "calendar_event_removed",
            #[cfg(feature = "sync")]
            Self::CalendarWritePaused => "calendar_write_paused",
            #[cfg(feature = "sync")]
            Self::CalendarConflict => "calendar_conflict",
        }
    }

    /// The notification's title. Fixed per kind and derived here rather than passed in,
    /// so a call site can't pair the wrong headline with a type. The descriptive sentence
    /// is composed client-side from the body's `lawyer_npub`, which is why these stay
    /// short and name no one.
    pub fn title(self) -> &'static str {
        match self {
            Self::ProBonoApproved => "Pro bono request approved",
            Self::ProBonoRejected => "Pro bono request declined",
            Self::PaymentVerified => "Payment verified",
            Self::RescheduleRequested => "Reschedule requested",
            Self::RescheduleAccepted => "Reschedule accepted",
            Self::RescheduleDeclined => "Reschedule declined",
            Self::BookingCancelled => "Booking cancelled",
            Self::RefundPending => "Refund pending",
            Self::RefundRequested => "Refund requested",
            Self::RefundSettled => "Refund sent",
            Self::BookingCreated => "New booking",
            Self::BookingReminder => "Consultation in 1 hour",
            Self::BookingReminderSoon => "Consultation in 30 minutes",
            Self::BookingRescheduled => "Booking rescheduled",
            Self::LostKeyReported => "Lawyer reported a lost key",
            Self::LostKeyDecided => "Your lost-key report was reviewed",
            Self::ReferralAccepted => "Referral accepted",
            Self::ReferralDeclined => "Referral declined",
            Self::RoomKnock => "A client is waiting in your room",
            Self::RoomPaidClient => "Your client is in your room",
            Self::ProBonoRequested => "New pro bono request",
            Self::ReleaseAvailable => "A new MoreInLaw version is available",
            #[cfg(feature = "sync")]
            Self::CalendarEventRemoved => "Booking removed from your calendar",
            #[cfg(feature = "sync")]
            Self::CalendarWritePaused => "Calendar sync paused",
            #[cfg(feature = "sync")]
            Self::CalendarConflict => "Booking overlaps a calendar event",
        }
    }
}

/// Parameters for one notification row. `title` is not a field -- it comes from
/// `notif_type.title()`.
///
/// `body` is a JSON object string, shared shape across every kind (all fields optional):
/// `{"lawyer_npub", "code", "reason", "amount_sats", "txid"}`. `lawyer_npub` is present on
/// all kinds so the frontend can resolve the lawyer's display name live from Nostr rather
/// than storing a name snapshot that could go stale. Rows predating this convention hold
/// plain prose; the frontend parser falls back to rendering those raw.
pub struct CreateNotificationParams<'a> {
    pub recipient_user_id: i32,
    pub notif_type: NotifType,
    pub body: Option<&'a str>,
    pub reference_id: Option<i64>,
}

/// `ON CONFLICT` guards the `idx_notifications_dedupe` unique index
/// (`db/migrations/archive/062_notifications_dedupe_unique_index.sql`) on
/// `(recipient_user_id, notif_type, reference_id)`. Without it, a duplicate call for the
/// same event (e.g. a double-submitted approve/reject click racing two requests) would
/// raise a unique-violation error here and roll back the whole transaction this runs
/// in -- exactly the atomic-with-the-event contract described above.
///
/// The conflict re-arms the existing row (unread, new time and body) rather than doing
/// nothing: `reference_id` is the booking, so `DO NOTHING` silently dropped every later
/// event of the same kind on it -- a client's second reschedule request never reached the
/// lawyer's bell. A double-submit still leaves one row.
pub async fn create_notification<'e, E>(
    executor: E,
    params: CreateNotificationParams<'_>,
) -> Result<(), sqlx::Error>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query!(
        "INSERT INTO notifications (recipient_user_id, notif_type, title, body, reference_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (recipient_user_id, notif_type, reference_id) DO UPDATE
         SET read_at = NULL, created_at = now(), title = EXCLUDED.title, body = EXCLUDED.body",
        params.recipient_user_id,
        params.notif_type.as_str(),
        params.notif_type.title(),
        params.body,
        params.reference_id
    )
    .execute(executor)
    .await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::NotifType;

    // Wire contract: the MoreInLaw app's bell and the website's notification list switch on it.
    #[test]
    fn a_pro_bono_request_is_probono_requested() {
        assert_eq!(NotifType::ProBonoRequested.as_str(), "probono_requested");
    }

    // Every type fits the column (varchar(30)) and is the string the frontend switches on.
    #[cfg(feature = "sync")]
    #[test]
    fn calendar_alerts_have_their_wire_names() {
        for (t, name) in [
            (NotifType::CalendarEventRemoved, "calendar_event_removed"),
            (NotifType::CalendarWritePaused, "calendar_write_paused"),
            (NotifType::CalendarConflict, "calendar_conflict"),
        ] {
            assert_eq!(t.as_str(), name);
            assert!(name.len() <= 30);
        }
    }

    #[test]
    fn a_paid_client_notice_is_room_paid_client() {
        assert_eq!(NotifType::RoomPaidClient.as_str(), "room_paid_client");
    }

    #[test]
    fn a_release_notice_is_release_available() {
        assert_eq!(NotifType::ReleaseAvailable.as_str(), "release_available");
    }
}
