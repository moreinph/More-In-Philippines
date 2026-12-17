import api from './apiClient';

/**
 * Wire contract shared with the Rust `NotifType` enum
 * (`src-rust/src/components/services/notifications.rs`) plus the `onchain_success` literal
 * the paywall crate emits — changing one means changing the other. There is no DB CHECK
 * policing this anymore (dropped in migration 057, because a missing value rolled back the
 * whole triggering transaction); the allowlist assertion in
 * `postman/collections/notifications.json` is the drift guard.
 */
export const NOTIFICATION_TYPES = [
  'probono_approved',
  'probono_rejected',
  'payment_verified',
  'manual_verified',
  'manual_rejected',
  'onchain_success',
  'reschedule_requested',
  'reschedule_accepted',
  'reschedule_declined',
  'booking_cancelled',
  'refund_pending',
  'booking_created',
  'refund_settled',
  'refund_marked_paid',
  'refund_seen',
  'refund_confirmed',
  'refund_requested',
  'booking_reminder',
  'booking_reminder_soon',
  'booking_rescheduled',
  'lost_key_reported',
  'lost_key_decided',
  'referral_accepted',
  'referral_declined',
  'payment_received',
  'room_knock',
  'room_paid_client',
  'probono_requested',
  'release_available',
  'calendar_event_removed',
  'calendar_write_paused',
  'calendar_conflict',
  // Sweep F10, written by the paywall's payment watchers.
  'payment_stray',
  'payment_unmatched',
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/**
 * Shared body shape across every notification kind — all fields optional, since which ones
 * are populated depends on the type. `lawyer_npub` is present on all kinds so the frontend
 * can resolve the lawyer's name live (see `useLawyerDisplayName`).
 */
export interface NotificationBodyPayload {
  lawyer_npub?: string;
  /** Present on the reverse direction — a notification sent TO a lawyer about a client
   *  action (reschedule_requested, booking_cancelled, refund_pending, booking_created). */
  client_npub?: string;
  /** probono_approved only — the approving lawyer, for routing the tap to /book/{id}. */
  lawyer_id?: number;
  /** probono_rejected / manual_rejected — the attorney's own note. Absent = none given. */
  reason?: string | null;
  /** onchain_success only. */
  amount_sats?: number;
  /** onchain_success only. */
  txid?: string;
  /** room_knock / room_paid_client: the client's display name. */
  client_name?: string;
  /** room_paid_client: still waiting for the lawyer's earlier call to end. */
  waiting?: boolean;
  /** booking_reminder(_soon) / booking_rescheduled: the booking's (new) start. */
  start_time?: string;
  /** lost_key_reported: the lawyer's name (verified name, else display name, else npub), role and report time. */
  lawyer_name?: string;
  role?: string;
  reported_at?: string;
  /** lost_key_decided: reinstated / declined / moved, and the new key after a move. */
  decision?: 'reinstated' | 'declined' | 'moved';
  new_npub?: string | null;
  /** release_available: the newer release and the one this server runs, each like "v1.4.0". */
  version?: string;
  running?: string;
}

/**
 * Parses a notification body, returning `null` for rows that predate the structured-JSON
 * convention (their bodies are plain prose) so callers can render those raw instead.
 */
export function parseNotificationBody(body: string | null): NotificationBodyPayload | null {
  if (!body) return null;
  try {
    const value = JSON.parse(body);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export interface NotificationItem {
  id: number;
  notif_type: NotificationType;
  title: string;
  body: string | null;
  reference_id: number | null;
  created_at: string;
  read_at: string | null;
}

/** Lists the caller's own notifications, most recent first; `unread` asks the server for unread ones only. */
export async function fetchNotifications(
  limit = 20,
  offset = 0,
  opts: { unread?: boolean } = {},
): Promise<NotificationItem[]> {
  const response = await api.get<NotificationItem[]>('/api/notifications', {
    params: opts.unread ? { limit, offset, unread: true } : { limit, offset },
  });
  return response.data;
}

/** Fetches the caller's unread notification count, for the bell badge. */
export async function fetchUnreadCount(): Promise<number> {
  const response = await api.get<{ count: number }>('/api/notifications/unread_count');
  return response.data.count;
}

/** Marks one of the caller's own notifications as read. Idempotent. */
export async function markNotificationRead(id: number): Promise<void> {
  await api.post(`/api/notifications/${id}/read`);
}

/** Marks every unread notification of the caller's as read, returning how many changed. */
export async function markAllNotificationsRead(): Promise<number> {
  const response = await api.post<{ count: number }>('/api/notifications/read_all');
  return response.data.count;
}
