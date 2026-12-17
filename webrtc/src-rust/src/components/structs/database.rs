use chrono::{DateTime, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use sqlx::types::Json;

/// Information about a chat or conference room.
#[derive(Serialize, Deserialize, sqlx::FromRow)]
pub struct RoomInfo {
    /// Unique identifier for the room.
    pub room_id: i32,
    /// Human-readable name of the room.
    pub room_name: String,
    /// Number of users currently in the room.
    pub user_count: i32,
    /// Whether the room is currently active.
    pub active: bool,
}

/// Generic data record information (e.g., tickets, cases).
#[derive(Serialize, Deserialize)]
pub struct DataInfo {
    /// Unique identifier for the data record.
    pub id: i32,
    /// Associated ticket number, if any.
    pub ticket_number: Option<i32>,
    /// Name or title of the record.
    pub name: Option<String>,
    /// Detailed description of the record.
    pub description: Option<String>,
    /// Path or link to associated documentation.
    pub docs: Option<String>,
    /// Path or link to an associated image.
    pub image: Option<String>,
    /// ID of the lawyer assigned to this record.
    pub lawyer_id: Option<i32>,
    /// Date when the record was created.
    pub created_at: Option<NaiveDate>,
}

/// Detailed time slot information for lawyer availability.
#[derive(Debug, Serialize, Deserialize)]
pub struct LawyerTimeSlot {
    /// Unique identifier for the time slot.
    pub id: i64,
    /// ID of the lawyer.
    pub lawyer_id: i64,
    /// ID of the client, if any.
    pub client_id: Option<i64>,
    /// Start time of the availability/booking.
    pub start_time: DateTime<Utc>,
    /// End time of the availability/booking.
    pub end_time: DateTime<Utc>,
    /// Current status (e.g., "unavailable", "booked").
    pub status: String,
    /// Optional reason for unavailability. Legacy free-text — it doubled as the display label
    /// before `title` existed (migration 025); still written on create and read by the Nostr mirror.
    pub reason: Option<String>,
    /// Whether the booking is confirmed (if status='booked'). No lawyer step sets it any more.
    pub attorney_confirmed: bool,
    /// Event type for calendar_events rows: 'unavailable' or 'note'. None for lawyer_time_slots rows.
    pub event_type: Option<String>,
    /// User-entered title for calendar_events rows. None for lawyer_time_slots rows (bookings have
    /// no such column) and for pre-025 rows the backfill couldn't seed from `reason`.
    pub title: Option<String>,
    /// User-entered free-text description for calendar_events rows. None for lawyer_time_slots rows.
    pub description: Option<String>,
    /// Payment tier ('lightning' / 'onchain' / etc.) recorded at booking time. None for
    /// calendar_events rows (bookings only).
    pub payment_tier: Option<String>,
    /// Lightning payment hash used to verify settlement. None for calendar_events rows.
    pub lightning_payment_hash: Option<String>,
    /// S3 key for a client-submitted payment-proof screenshot (lud16_manual_confirm
    /// fallback for wallets that never expose a preimage, e.g. Wallet of Satoshi). None for
    /// calendar_events rows.
    pub payment_proof_key: Option<String>,
}

/// A booked/unavailable time slot enriched with the client's npub, so the
/// lawyer-facing UI can resolve a display name via the same Nostr
/// kind-0-metadata lookup used everywhere else (clients have no separate
/// name column — npub is the only identity the backend holds for them).
#[derive(Debug, Serialize, Deserialize)]
pub struct LawyerTimeSlotWithClientNpub {
    /// Unique identifier for the time slot.
    pub id: i64,
    /// ID of the lawyer.
    pub lawyer_id: i64,
    /// ID of the client, if any.
    pub client_id: Option<i64>,
    /// The client's Nostr public key, if the slot has a client and that user still exists.
    pub client_npub: Option<String>,
    /// Start time of the availability/booking.
    pub start_time: DateTime<Utc>,
    /// End time of the availability/booking.
    pub end_time: DateTime<Utc>,
    /// Current status (e.g., "unavailable", "booked").
    pub status: String,
    /// Optional reason for unavailability.
    pub reason: Option<String>,
    /// Whether the booking is confirmed (if status='booked'). No lawyer step sets it any more.
    pub attorney_confirmed: bool,
    pub payment_tier: Option<String>,
    pub lightning_payment_hash: Option<String>,
    /// S3 key of a payment-proof screenshot, only on bookings made before screenshots
    /// were dropped. Nothing writes it now.
    pub payment_proof_key: Option<String>,
    /// When this booking was created — lets the lawyer's Home-tab Requests rail
    /// interleave booking requests and reschedule requests in one chronological list.
    /// Nullable only because the underlying column has no NOT NULL constraint (it's
    /// DEFAULT CURRENT_TIMESTAMP-backed in practice); every real row has one.
    pub created_at: Option<DateTime<Utc>>,
    /// The matter this booking belongs to. Set by the `trg_booking_attach_matter` trigger when
    /// a booking with a client becomes `booked`, so it is only `None` for a booking written
    /// before matters existed and not caught by the backfill. Lets the Clients tab attach a
    /// booking awaiting confirmation to its matter by key instead of by guessing from the client.
    pub matter_id: Option<i64>,
}

/// A client's own booking, enriched with the lawyer's npub so the client view can
/// resolve the lawyer's display name from Nostr without a second round trip.
///
/// Distinct from `LawyerTimeSlotWithClientNpub`, which is the mirror image used by
/// the lawyer's dashboard (that one carries the *client's* npub).
#[derive(Debug, Serialize, Deserialize)]
pub struct ClientBookingWithLawyerNpub {
    /// Unique identifier for the time slot.
    pub id: i64,
    /// ID of the lawyer this booking is with.
    pub lawyer_id: i64,
    /// The lawyer's Nostr public key, if that user still exists.
    pub lawyer_npub: Option<String>,
    /// Start time of the booking.
    pub start_time: DateTime<Utc>,
    /// End time of the booking.
    pub end_time: DateTime<Utc>,
    /// Current status (always 'booked' for this query, kept for symmetry).
    pub status: String,
    /// Optional reason/subject captured at booking time.
    pub reason: Option<String>,
    /// Whether the booking is confirmed. Set on booking once the payment is checked; false
    /// only while a static-address payment awaits its block, or pro bono awaits its code.
    pub attorney_confirmed: bool,
    /// A pending reschedule request against this booking, if any. `None` means either no
    /// request exists or it was already decided (accepted/declined/withdrawn).
    pub pending_reschedule: Option<Json<PendingReschedulePreview>>,
    /// An open (non-cancelled) refund record against this booking, if any.
    pub pending_refund: Option<Json<PendingRefundPreview>>,
    /// A hold the sweeper cancelled because it ran out unpaid: never a booking.
    pub lapsed: bool,
}

/// One page of a client's past consultations (`scope=completed` or `scope=cancelled` on
/// `GET /db_api/my_client_bookings`), newest first. `next_cursor` is null on the last page.
#[derive(Debug, Serialize)]
pub struct ClientBookingPage {
    pub items: Vec<ClientBookingWithLawyerNpub>,
    pub next_cursor: Option<ClientBookingCursor>,
}

/// Where the next page starts: the last row's `(start_time, id)`, sent back as
/// `before_start` / `before_id`. The id breaks ties between bookings at the same start time.
#[derive(Debug, Serialize)]
pub struct ClientBookingCursor {
    pub before_start: DateTime<Utc>,
    pub before_id: i64,
}

/// Wrapper for a lawyer's Nostr public key.
#[derive(Debug, Serialize, Deserialize)]
pub struct LawyerNpub {
    /// The npub string.
    pub npub: String,
}

/// A lawyer's availability profile including their npub and slots.
#[derive(Debug, Serialize, Deserialize)]
pub struct LawyerTimeSlotWithNpub {
    /// The lawyer's npub info.
    pub npub: LawyerNpub,
    /// List of time slots for this lawyer.
    pub slots: Vec<LawyerTimeSlot>,
}

/// Data for creating a new unavailability period or personal note.
#[derive(Debug, Serialize, Deserialize)]
pub struct NewUnavailableSlot {
    /// Start of the period.
    pub start_time: DateTime<Utc>,
    /// End of the period.
    pub end_time: DateTime<Utc>,
    /// Reason for being unavailable.
    pub reason: Option<String>,
    /// Status description.
    pub status: String,
    /// Event type: 'unavailable' (blocks booking) or 'note' (personal reminder).
    pub event_type: Option<String>,
    /// User-entered title shown on the calendar chip and in the event-detail modal.
    pub title: Option<String>,
    /// User-entered free-text description shown in the event-detail modal.
    pub description: Option<String>,
}

/// Data for editing an existing unavailability period or personal note.
///
/// Every field is optional so the event-detail modal's Edit can save text alone, times alone,
/// or both. A body with all fields `None` is rejected as a bad request rather than issuing a
/// no-op UPDATE. Times are validated post-COALESCE against the row's effective values, so
/// moving only `start_time` past an untouched `end_time` is still caught.
#[derive(Debug, Serialize, Deserialize)]
pub struct UpdateSlotRequest {
    /// New start time, or `None` to leave it unchanged.
    pub start_time: Option<DateTime<Utc>>,
    /// New end time, or `None` to leave it unchanged.
    pub end_time: Option<DateTime<Utc>>,
    /// New title, or `None` to leave it unchanged.
    pub title: Option<String>,
    /// New description, or `None` to leave it unchanged.
    pub description: Option<String>,
    /// New event type ('unavailable' or 'note'), or `None` to leave it unchanged.
    pub event_type: Option<String>,
}

/// A row of the Admin Calendar's `/db_api/admin/schedule/events` response -- a superset of
/// the fields `LawyerTimeSlot` uses for the lawyer-resource view, extended with the
/// assignment fields from migration 048. The frontend derives edit affordances by comparing
/// `owner_user_id`/`assignee_user_id`/`created_by_user_id` against the logged-in user's id
/// rather than a server-sent flag, matching how `LawyerCalendar.tsx` already treats ownership
/// as implicit.
#[derive(Debug, Serialize, Deserialize)]
pub struct AdminCalendarEvent {
    pub id: i64,
    pub owner_user_id: i64,
    pub assignee_user_id: Option<i64>,
    pub created_by_user_id: i64,
    pub start_time: DateTime<Utc>,
    pub end_time: DateTime<Utc>,
    pub status: String,
    pub event_type: String,
    pub task_status: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub reason: Option<String>,
}

/// Query params for `GET /db_api/admin/schedule/events`. `scope` is ignored for a paralegal
/// caller (always forced to their own rows) and defaults to `"all"` for a Host. `from`/`to`
/// are the dates on screen, checked by `calendar_window`.
#[derive(Debug, Deserialize)]
pub struct AdminCalendarEventsQuery {
    pub scope: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
}

/// Query params for `GET /db_api/admin/all_unavailable_slots`: the dates on screen, checked by
/// `calendar_window`. Text, not `DateTime`, so a malformed date gets the JSON error contract
/// instead of actix's plain-text query rejection.
#[derive(Debug, Deserialize)]
pub struct CalendarWindowQuery {
    pub from: Option<String>,
    pub to: Option<String>,
}

/// Body for `POST /db_api/admin/schedule/events` -- a Host or Paralegal creating their own
/// personal event on the Admin Calendar (not a task assignment -- see `NewTaskAssignmentRequest`
/// for that). Always lands as `event_type = 'note'`: unlike a lawyer's calendar, Host/Paralegal
/// events never block anything else, so the `unavailable` vs `note` distinction that matters for
/// booking doesn't apply here.
#[derive(Debug, Serialize, Deserialize)]
pub struct NewAdminEventRequest {
    pub start_time: DateTime<Utc>,
    pub end_time: DateTime<Utc>,
    pub title: String,
    pub description: Option<String>,
}

/// Body for `POST /db_api/admin/schedule/tasks` -- a Host assigning a task to a paralegal.
#[derive(Debug, Serialize, Deserialize)]
pub struct NewTaskAssignmentRequest {
    /// Must name an active paralegal -- validated by `calendar_task_guard::validate_assignee_is_paralegal`.
    /// `i32` to match `users.id`'s column type; cast to `i64` when binding against
    /// `calendar_events`'s bigint owner/assignee columns.
    pub assignee_user_id: i32,
    pub start_time: DateTime<Utc>,
    pub end_time: DateTime<Utc>,
    pub title: String,
    pub description: Option<String>,
}

/// Body for `PATCH /db_api/admin/schedule/events/{id}/status`. `task_status` deliberately
/// excludes `pending`/`in_progress`/`done` validation here -- the handler checks membership
/// against the same three values the `calendar_events_task_status_check` CHECK enforces.
#[derive(Debug, Serialize, Deserialize)]
pub struct TaskStatusUpdateRequest {
    pub task_status: String,
}

/// Body for `PATCH /db_api/user/lightning_contact` — any authenticated user (not just
/// lawyers) setting their own lud16 address. Distinct from `UpdatePaymentSettingsRequest`,
/// which is lawyer-only and also carries the fee/BTCPay/NWC fields a client has no use for.
/// This exists so refunds have a destination: a cancelled paid booking is refunded to the
/// CLIENT's own lightning address, which nothing wrote to the DB before this.
#[derive(Debug, Serialize, Deserialize)]
pub struct UpdateLightningContactRequest {
    /// Empty string clears it.
    pub lightning_contact: String,
}

/// Data for a lawyer updating their own Lightning payment settings.
#[derive(Debug, Serialize, Deserialize)]
pub struct UpdatePaymentSettingsRequest {
    /// Lightning address / LNURL used as the payout destination (mirrors Nostr lud16).
    pub lightning_contact: Option<String>,
    /// DORMANT: legacy on-chain payout address. On-chain payments now redirect to the
    /// lawyer's own BTCPay store (see the `btcpay_*` fields below), so this is no longer
    /// used for forwarding. Kept for backward compatibility until a cleanup migration.
    pub onchain_address: Option<String>,
    /// Consultation fee in satoshis. When omitted, the existing fee is kept.
    pub consultation_fee_sats: Option<i32>,
    /// Lawyer's own BTCPay Server base URL (e.g. `https://btcpay.example.com`). On-chain
    /// booking invoices are created directly on this instance. Empty string clears it.
    pub btcpay_url: Option<String>,
    /// Store ID on the lawyer's BTCPay instance. Empty string clears it.
    pub btcpay_store_id: Option<String>,
    /// BTCPay Greenfield API key (bearer secret). Write-only: encrypted at rest and never
    /// returned by the API. Omit (or send empty) to leave the stored key unchanged.
    pub btcpay_api_key: Option<String>,
    /// Nostr Wallet Connect (NIP-47) connection string, scoped read-only to
    /// `lookup_invoice`. Lets MoreInLaw auto-confirm Lightning payments to this
    /// lawyer's own wallet even when it doesn't support LUD-21 `verify`. Write-only:
    /// encrypted at rest and never returned by the API. Omit (or send empty) to leave
    /// the stored connection unchanged.
    pub nwc_connection: Option<String>,
    /// Reusable BOLT12 Lightning offer (`lno1...`), advertised alongside the BOLT11 as
    /// an alternate way for clients to pay. Non-secret. Empty string clears it.
    pub bolt12_offer: Option<String>,
}

/// Data for a lawyer updating their selected practice areas.
#[derive(Debug, Serialize, Deserialize)]
pub struct UpdatePracticeAreasRequest {
    /// Practice areas the lawyer selected, must be a subset of the predefined vocabulary
    /// (mirrors `src/constants/practiceAreas.ts` on the frontend).
    pub practice_areas: Vec<String>,
}

/// Data for booking a new time slot with a lawyer.
#[derive(Debug, Serialize, Deserialize)]
pub struct NewBookedSlot {
    /// Start time of the booking.
    pub start_time: DateTime<Utc>,
    /// End time of the booking.
    pub end_time: DateTime<Utc>,
    /// ID of the lawyer being booked.
    pub lawyer_id: i32,
    #[serde(default)]
    pub payment_tier: Option<String>,
    #[serde(default)]
    pub lightning_payment_hash: Option<String>,
    /// Refused when set: screenshots are no longer accepted (see `add_booked_slot`).
    #[serde(default)]
    pub payment_proof_key: Option<String>,
    /// Payment method chosen before reserving ("lightning" | "onchain"), used only to size
    /// the hold TTL in `reserve_slot`. Not persisted as its own column.
    #[serde(default)]
    pub payment_method: Option<String>,
    /// Paid invoice backing this booking. When present, `payment_tier`/`lightning_payment_hash`
    /// are derived server-side from the invoice row instead of trusted from the request.
    /// `None` only for the no-invoice pro-bono path, which always lands `attorney_confirmed = false`.
    #[serde(default)]
    pub invoice_id: Option<i32>,
    /// Paid `btcpay_onchain_payments` row backing this booking, for the on-chain payment
    /// path. Mirrors `invoice_id`'s validation contract (row must exist, belong to this
    /// lawyer and this caller) but points at the separate on-chain table, since on-chain
    /// payments were never linked to `invoices`. `None` for every other path (Lightning,
    /// pro-bono).
    #[serde(default)]
    pub onchain_payment_id: Option<i32>,
    /// The pro bono code a booking with no payment must carry. Checked here, not spent: the
    /// paywall's `use-monthly-probono-code` spends it and confirms the booking afterwards.
    #[serde(default)]
    pub probono_code: Option<String>,
}

/// Information about a request for lawyer approval.
#[derive(Debug, Serialize, Deserialize)]
pub struct RequestApproval {
    /// Unique identifier for the approval request.
    pub id: i64,
    /// ID of the lawyer the request is addressed to and who decides it. (Despite the old
    /// comment, this table was never lawyer-account approval: it is a pro-bono request.)
    pub lawyer_id: i64,
    /// The client who asked. `None` for requests filed before the client was recorded.
    pub client_id: Option<i32>,
    /// The matter opened when the lawyer approved it; `None` until then.
    pub matter_id: Option<i64>,
    /// Path to the first supporting document.
    pub document1: Option<String>,
    /// Path to the second supporting document.
    pub document2: Option<String>,
    /// Current status of the request (e.g., "pending", "approved").
    pub status: String,
    /// Date when the request was created.
    pub created_at: Option<NaiveDate>,
    /// Date when the request status was last updated.
    pub updated_at: Option<NaiveDate>,
}

/// Body for `POST /db_api/booking/{slot_id}/reschedule` — a client proposing a new time
/// for their existing booking. Mirrors `UpdateSlotRequest`'s shape; unlike that struct,
/// both times are required here since a reschedule always names a full new slot rather
/// than patching individual fields.
#[derive(Debug, Serialize, Deserialize)]
pub struct RescheduleSlotRequest {
    pub start_time: DateTime<Utc>,
    pub end_time: DateTime<Utc>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// A lightweight preview of a booking's open reschedule/refund state, embedded in
/// `get_my_client_bookings`'s response so "My Consultations" can show a "Reschedule
/// requested" / "Refund pending" chip without a second round trip.
#[derive(Debug, Serialize, Deserialize)]
pub struct PendingReschedulePreview {
    pub id: i64,
    pub requested_start_time: DateTime<Utc>,
    pub requested_end_time: DateTime<Utc>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PendingRefundPreview {
    pub id: i64,
    pub status: String,
    pub amount_sats: i64,
    pub original_rail: String,
    /// What the client pasted for a hand-paid refund (migration 134). NULL on the LNURL rail
    /// and until the client gives it.
    pub refund_destination: Option<String>,
    /// When the refund was closed: the lawyer said it was sent, or the LNURL rail verified it.
    pub settled_at: Option<DateTime<Utc>>,
    pub destination_given_at: Option<DateTime<Utc>>,
    /// When the lawyer said they had paid; the client's "not seen yet" wording counts from it.
    pub marked_paid_at: Option<DateTime<Utc>>,
    pub refund_txid: Option<String>,
    pub refund_received_sats: Option<i64>,
    pub refund_confirmations: i32,
    pub refund_confirmations_required: Option<i32>,
    /// True when the lawyer pays by hand and says so (on-chain and XBTPay Lightning payments);
    /// false for the old Lightning rail. The client's progress steps apply only when true.
    pub relayed: bool,
}

/// One open refund the lawyer owes a given client, for the refund modal in their chat
/// thread. `destination_lnaddr` is included so that UI can still show the client's raw
/// lightning address when minting an invoice against it fails — the paywall's
/// `POST /refund/{id}/mint` is what mints, but it can only report the failure, not the
/// address it failed on.
#[derive(Debug, Serialize, Deserialize)]
pub struct OwedRefund {
    pub id: i64,
    pub slot_id: i64,
    pub amount_sats: i64,
    pub status: String,
    pub original_rail: String,
    pub destination_lnaddr: Option<String>,
    pub verification_method: Option<String>,
    pub refund_bolt11: Option<String>,
    /// Hand-paid refunds (migration 134): the pasted destination the lawyer pays. NULL on the
    /// LNURL rail and until the client gives it.
    pub refund_destination: Option<String>,
    /// True when the lawyer pays by hand and marks it sent through `/db_api/refund/{id}/mark-paid`;
    /// false when it goes through the paywall's minted invoice.
    pub relayed: bool,
    pub start_time: Option<DateTime<Utc>>,
}

/// Payload for storing pro bono documentation.
#[derive(Debug, Serialize, Deserialize)]
pub struct ProBonoDocs {
    /// ID of the lawyer submitting docs.
    pub lawyer_id: i64,
    /// Key or path to the first document.
    pub document1: Option<String>,
    /// Key or path to the second document.
    pub document2: Option<String>,
}
