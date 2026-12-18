// The lawyer's bell: pro bono requests, screenings and referrals waiting on them, plus unread
// alerts such as a new paid booking or a refund, which open the booking. It updates the moment one
// arrives or is settled. This runs when the lawyer opens any page with the top bar; they would
// report a badge that never clears, a new booking or refund missing, or a refund that opens nothing.

import { useCallback, useEffect, useState } from "react";
import api from "../Utils/apiClient";
import { fetchNotifications, markNotificationRead, type NotificationItem } from "../Utils/notificationsApi";
import { useActivityRevision, useBookingRevision } from "../Utils/realtime/useLiveRevision";
import { reminderWhen } from "../Client/notificationPresentation";

/**
 * The lawyer's actionable inbox: things waiting on a decision from them.
 *
 * No new backend was needed — every source already existed. Pulling them into one shape stops
 * the bell and the badges disagreeing about what is outstanding.
 *
 * Approvals and screening submissions are both `pro_bono` because they share one review queue
 * (/lawyer/screening), so the badge counts them together.
 *
 * Deliberately narrow: an item appears here ONLY if the lawyer has to accept or decline it,
 * or at minimum be told about it. A confirmed booking or a settled approval is not a
 * notification, it is history — which is also why the `reschedule`/`cancellation`/`refund`
 * items below are sourced only from the caller's *unread* rows in the real notifications
 * table (`/api/notifications`): they stay until the lawyer dismisses them (`dismiss`,
 * `dismissAll`), never as a side effect of opening one. The other sources leave once handled,
 * which they get for free from their own queries.
 */

export type LawyerNotificationKind = "booking" | "pro_bono" | "referral" | "reschedule" | "cancellation" | "refund" | "reminder" | "payment" | "room" | "calendar";

function reminderDetail(startTime: string | undefined): string {
  const start = startTime ? new Date(startTime) : null;
  if (!start || Number.isNaN(start.getTime())) return "A booked consultation is about to begin.";
  const when = reminderWhen(start);
  return `Starts ${when}. Open your room from the dashboard.`;
}

/** Notification-table types surfaced in this bell — see notificationsApi.ts's NOTIFICATION_TYPES
 *  for the full wire contract. The two `reschedule_*` outcome types are excluded because they're
 *  sent to the client, not the lawyer. A paid booking is final, so `booking_created` is the only
 *  thing that tells the lawyer a booking landed; there is no booking queue to decide on. */
const RELEVANT_NOTIF_TYPES = new Set([
  "booking_reminder",
  "booking_reminder_soon",
  "reschedule_requested",
  "booking_cancelled",
  "refund_pending",
  "refund_requested",
  "refund_confirmed",
  "booking_created",
  "referral_accepted",
  "referral_declined",
  "payment_received",
  "room_knock",
  "room_paid_client",
  "calendar_event_removed",
  "calendar_write_paused",
  "calendar_conflict",
  "payment_stray",
  "payment_unmatched",
]);

export interface LawyerNotification {
  id: string;
  kind: LawyerNotificationKind;
  title: string;
  detail: string;
  /** Sort key, and what the UI renders as "when". */
  at: Date | null;
  /** Where acting on it happens. */
  href: string;
  /** Set only for `reschedule`/`cancellation`/`refund` items — the real notifications-table
   *  row id, needed to mark it read (see `dismiss`) when the lawyer dismisses it. */
  sourceNotificationId?: number;
}

interface ApprovalRow {
  id: number;
  status: string;
  created_at: string | null;
}

interface ReferralRow {
  id: number;
  created_at: string | null;
}

interface ScreeningRow {
  id: number;
  status: string;
  created_at: string | null;
}

const asDate = (v: string | null): Date | null => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};

export function useLawyerNotifications() {
  const [items, setItems] = useState<LawyerNotification[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    // Settled, not all-or-nothing: one endpoint failing must not blank the other's items.
    // Each source is asked server-side for only what the bell can show: this runs on every
    // change on every lawyer page, and whole histories were being downloaded to be discarded here.
    // The per-source checks below stay as a second guard.
    const [approvalsResult, screeningResult, referralsResult, notificationsResult] =
      await Promise.allSettled([
        api.get("/db_api/approvals", { params: { pending: true } }),
        api.get<ScreeningRow[]>("/screening/submissions", { params: { role: "lawyer", status: "pending" } }),
        // Only referrals *to* me: one I sent is waiting on somebody else, so by this hook's own
        // rule it is not my notification.
        api.get<ReferralRow[]>("/api/referrals", { params: { role: "received", status: "pending" } }),
        fetchNotifications(50, 0, { unread: true }),
      ]);

    const next: LawyerNotification[] = [];
    if (approvalsResult.status === "fulfilled") {
      const raw = approvalsResult.value.data;
      const rows: ApprovalRow[] = Array.isArray(raw) ? raw : raw?.approvals ?? [];
      for (const a of rows) {
        if (a.status === "approved" || a.status === "rejected") continue;
        next.push({
          id: `approval-${a.id}`,
          kind: "pro_bono",
          title: "Pro bono request",
          detail: "A client has submitted documents for your review.",
          at: asDate(a.created_at),
          href: "/lawyer/screening",
        });
      }
    }

    // Certificate-of-indigency submissions share the eligibility queue with the approvals
    // above, so they count toward the same badge.
    if (screeningResult.status === "fulfilled") {
      const rows = Array.isArray(screeningResult.value.data) ? screeningResult.value.data : [];
      for (const s of rows) {
        if (s.status !== "pending") continue;
        next.push({
          id: `screening-${s.id}`,
          kind: "pro_bono",
          title: "Certificate of indigency",
          detail: "A client has submitted a certificate for your review.",
          at: asDate(s.created_at),
          href: "/lawyer/screening",
        });
      }
    }

    if (referralsResult.status === "fulfilled") {
      const rows = Array.isArray(referralsResult.value.data) ? referralsResult.value.data : [];
      for (const r of rows) {
        next.push({
          id: `referral-${r.id}`,
          kind: "referral",
          title: "Matter referred to you",
          detail: "A colleague wants to hand a matter over — accept or decline in Counsel.",
          at: asDate(r.created_at),
          href: "/admin/counsel",
        });
      }
    }

    if (notificationsResult.status === "fulfilled") {
      const rows: NotificationItem[] = Array.isArray(notificationsResult.value)
        ? notificationsResult.value
        : [];
      for (const n of rows) {
        // Unread only, and only the types this bell decides about — see RELEVANT_NOTIF_TYPES above.
        if (n.read_at || !RELEVANT_NOTIF_TYPES.has(n.notif_type)) continue;
        const parsedBody = (() => {
          try {
            return n.body ? (JSON.parse(n.body) as { amount_sats?: number; client_name?: string; start_time?: string; slot_id?: number; waiting?: boolean }) : {};
          } catch { return {}; }
        })();
        const bookingHref = (slotId: number | null | undefined) =>
          slotId != null ? `/admin/bookings/${slotId}` : "/admin/dashboard";
        // refund_confirmed is referenced by the refund id; the other refund notices by the booking.
        const refundSlot = n.notif_type === "refund_confirmed" ? parsedBody.slot_id : n.reference_id;
        const sats = typeof parsedBody.amount_sats === "number" ? `${parsedBody.amount_sats.toLocaleString("en-US")} sats` : null;
        const [kind, title, detail, href]: [LawyerNotificationKind, string, string, string] =
          // Sweep F10: money the payment watchers couldn't tie to a booking; the Gain log lists it.
          n.notif_type === "payment_stray"
            ? [
                "refund",
                "Payment to refund",
                `A client's payment${sats ? ` of ${sats}` : ""} reached you but couldn't book a time. Refund it once they say where to send it.`,
                "/admin/gain",
              ]
            : n.notif_type === "payment_unmatched"
            ? [
                "payment",
                "Payment matched no booking",
                `${sats ?? "A payment"} reached your on-chain address but matched no booking. Refund whoever asks about it.`,
                "/admin/gain",
              ]
            : n.notif_type === "calendar_event_removed"
            // The booking is untouched; its page is where it can be cancelled if that was meant.
            ? [
                "calendar",
                "Booking removed from your calendar",
                "A MoreInLaw booking was deleted from your connected calendar. The booking is still on. Cancel it in MoreInLaw if you meant to.",
                bookingHref(n.reference_id),
              ]
            : n.notif_type === "calendar_conflict"
            ? [
                "calendar",
                "Booking overlaps a calendar event",
                "A MoreInLaw booking overlaps an event in your connected calendar. Neither was changed.",
                bookingHref(n.reference_id),
              ]
            : n.notif_type === "calendar_write_paused"
            ? [
                "calendar",
                "Calendar sync paused",
                "Your connected calendar refused the saved sign-in, so new bookings are not being added to it. Connect it again to resume.",
                "/admin/dashboard",
              ]
            : n.notif_type === "booking_reminder" || n.notif_type === "booking_reminder_soon"
            ? [
                "reminder",
                n.title,
                reminderDetail(parsedBody.start_time),
                n.reference_id != null ? `/admin/bookings/${n.reference_id}` : "/admin/dashboard",
              ]
            : n.notif_type === "reschedule_requested"
            ? [
                "reschedule",
                "Reschedule requested",
                "A client requested a new time for their booking.",
                n.reference_id != null ? `/admin/bookings/${n.reference_id}` : "/admin/dashboard",
              ]
            : n.notif_type === "booking_cancelled"
              // `/admin` is the login redirect, not the lawyer's home.
              ? ["cancellation", "Booking cancelled", "A client cancelled their booking.", "/admin/dashboard"]
              : n.notif_type === "booking_created"
                ? ["booking", "New booking", "A client booked and paid. No action needed.", bookingHref(n.reference_id)]
                : n.notif_type === "referral_accepted"
                  ? ["referral", "Referral accepted", "A colleague took over the matter you referred. Settle any fee with them in chat.", "/admin/counsel"]
                  : n.notif_type === "referral_declined"
                    ? ["referral", "Referral declined", "A colleague declined the matter you referred. It is still yours.", "/admin/counsel"]
                    : n.notif_type === "room_knock"
                      // The room id is the lawyer's own, so the dashboard's Join room is the way in.
                      ? [
                          "room",
                          "A client is waiting in your room",
                          `${parsedBody.client_name ?? "A client"} is waiting in your room.`,
                          "/admin/dashboard",
                        ]
                    : n.notif_type === "room_paid_client"
                      // The server lets a client who paid in by itself; this is the lawyer's only sign.
                      ? parsedBody.waiting
                        ? [
                            "room",
                            "Your client is waiting to join",
                            `${parsedBody.client_name ?? "Your client"} paid for this consultation and joins when your current call ends.`,
                            "/admin/dashboard",
                          ]
                        : [
                            "room",
                            "Your client is in your room",
                            `${parsedBody.client_name ?? "Your client"} paid for this consultation and is in your room.`,
                            "/admin/dashboard",
                          ]
                    : n.notif_type === "refund_requested"
                      // The booking page holds the refund steps, with where the client asked for it.
                      ? [
                          "refund",
                          "Refund requested",
                          parsedBody.amount_sats != null
                            ? `A client said where to send their refund of ${parsedBody.amount_sats.toLocaleString("en-US")} sats.`
                            : "A client said where to send their refund.",
                          bookingHref(refundSlot),
                        ]
                    : n.notif_type === "refund_confirmed"
                      ? [
                          "refund",
                          "Refund confirmed",
                          parsedBody.amount_sats != null
                            ? `A client received their refund of ${parsedBody.amount_sats.toLocaleString("en-US")} sats. Nothing more to do.`
                            : "A client received their refund. Nothing more to do.",
                          bookingHref(refundSlot),
                        ]
                    : n.notif_type === "payment_received"
                      ? [
                          "payment",
                          "Payment received",
                          parsedBody.amount_sats != null
                            ? `A client paid ${parsedBody.amount_sats.toLocaleString()} sats on-chain.`
                            : "A client's on-chain payment arrived.",
                          "/admin/gain",
                        ]
                      : [
                    "refund",
                    "Refund pending",
                    "A refund is owed for a cancelled booking.",
                    bookingHref(refundSlot),
                  ];
        next.push({
          id: `notification-${n.id}`,
          kind,
          title,
          detail,
          at: asDate(n.created_at),
          href,
          sourceNotificationId: n.id,
        });
      }
    }

    // Newest first; anything undated sorts last rather than to the top.
    next.sort((x, y) => (y.at?.getTime() ?? 0) - (x.at?.getTime() ?? 0));
    setItems(next);
    setLoading(false);
  }, []);

  /** Marks the given items' notifications-table rows read; items sourced elsewhere have nothing
   *  to mark, so they are left alone. The row leaves the list at once and the reload then
   *  settles it: a mark that failed brings the row back instead of hiding it for good. */
  const retire = useCallback(async (targets: LawyerNotification[]) => {
    const dismissable = targets.filter((t) => t.sourceNotificationId != null);
    if (dismissable.length === 0) return;
    const gone = new Set(dismissable.map((t) => t.id));
    setItems((prev) => prev.filter((i) => !gone.has(i.id)));
    const results = await Promise.allSettled(dismissable.map((t) => markNotificationRead(t.sourceNotificationId as number)));
    for (const r of results) {
      if (r.status === "rejected") console.warn("Could not mark notification read", r.reason);
    }
    await load();
  }, [load]);

  const dismiss = useCallback((item: LawyerNotification) => retire([item]), [retire]);

  // Only the rows on screen: one that arrived while the menu was open has not been seen yet.
  const dismissAll = useCallback(() => retire(items), [retire, items]);

  // Bookings count too: a new booking is a bell item but announces as a booking.
  const activityRevision = useActivityRevision();
  const bookingRevision = useBookingRevision();
  useEffect(() => {
    void load();
  }, [load, activityRevision, bookingRevision]);

  return {
    items,
    loading,
    total: items.length,
    bookings: items.filter((i) => i.kind === "booking").length,
    proBono: items.filter((i) => i.kind === "pro_bono").length,
    referrals: items.filter((i) => i.kind === "referral").length,
    refresh: load,
    dismiss,
    dismissAll,
  };
}
