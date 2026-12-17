// How the Activity bell sorts and labels its notifications: which day heading each one sits
// under, the time shown beside it, its colour, and the small action link under it. This runs
// when the user opens the bell; they would report an update under the wrong day, a wrong or
// missing time, or a link such as "Book now" on something that cannot be booked.

import { differenceInCalendarDays } from 'date-fns';
import {
  NotificationItem,
  NotificationType,
  parseNotificationBody,
} from '../Utils/notificationsApi';

export type NotificationTone = 'success' | 'error' | 'warning' | 'info';

// A Record, not a Set, so adding a notification type without choosing its colour fails to compile.
export const NOTIFICATION_TONE: Record<NotificationType, NotificationTone> = {
  probono_approved: 'success',
  payment_verified: 'success',
  manual_verified: 'success',
  onchain_success: 'success',
  payment_received: 'success',
  refund_settled: 'success',
  refund_confirmed: 'success',
  booking_created: 'success',
  referral_accepted: 'success',
  probono_rejected: 'error',
  manual_rejected: 'error',
  booking_cancelled: 'error',
  referral_declined: 'error',
  booking_reminder: 'warning',
  booking_reminder_soon: 'warning',
  refund_pending: 'warning',
  refund_requested: 'warning',
  refund_marked_paid: 'info',
  refund_seen: 'info',
  room_knock: 'warning',
  room_paid_client: 'warning',
  lost_key_reported: 'warning',
  reschedule_requested: 'info',
  reschedule_accepted: 'info',
  reschedule_declined: 'info',
  booking_rescheduled: 'info',
  lost_key_decided: 'info',
  probono_requested: 'info',
  release_available: 'info',
  calendar_event_removed: 'warning',
  calendar_write_paused: 'warning',
  calendar_conflict: 'warning',
  payment_stray: 'warning',
  payment_unmatched: 'warning',
};

export type DayGroup = 'Upcoming' | 'Today' | 'Yesterday' | 'Earlier';

export interface DayGroupOf<T> {
  group: DayGroup;
  items: T[];
}

const GROUP_ORDER: DayGroup[] = ['Upcoming', 'Today', 'Yesterday', 'Earlier'];

function toDate(at: string | Date | null): Date | null {
  if (at === null) return null;
  const d = at instanceof Date ? at : new Date(at);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "today at 3:00 PM", or "Sat, Nov 14 at 3:00 PM" when the consultation is on another day. */
export function reminderWhen(start: Date, now: Date = new Date()): string {
  const time = start.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = differenceInCalendarDays(start, now) === 0
    ? 'today'
    : start.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return `${day} at ${time}`;
}

function dayGroupOf(at: string | Date | null, now: Date): DayGroup {
  const date = toDate(at);
  if (!date) return 'Earlier';
  // Calendar days, not 24-hour spans: 11:59 PM last night is "Yesterday" at 12:01 AM.
  const days = differenceInCalendarDays(now, date);
  if (days < 0) return 'Upcoming';
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return 'Earlier';
}

/**
 * Splits a newest-first list into day groups, keeping its order and dropping empty groups.
 * Upcoming exists for the lawyer's list, whose dates can be next week's consultation.
 */
export function groupByDay<T>(
  items: T[],
  dateOf: (item: T) => string | Date | null,
  now: Date = new Date(),
): DayGroupOf<T>[] {
  const buckets: Record<DayGroup, T[]> = { Upcoming: [], Today: [], Yesterday: [], Earlier: [] };
  for (const item of items) buckets[dayGroupOf(dateOf(item), now)].push(item);
  return GROUP_ORDER.filter((g) => buckets[g].length > 0).map((g) => ({ group: g, items: buckets[g] }));
}

/** Clock time under Today and Yesterday, where the heading already names the day; a date otherwise. */
export function formatNotificationTime(at: string | Date | null, now: Date = new Date()): string {
  const date = toDate(at);
  if (!date) return '';
  const group = dayGroupOf(date, now);
  if (group === 'Today' || group === 'Yesterday') {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/**
 * The link under a client-bell row. It must match where `AppTopBar.handleNotificationClick`
 * actually sends the tap, or the row promises a place the click does not go.
 */
export function clientNotificationAction(n: NotificationItem): string | null {
  switch (n.notif_type) {
    case 'probono_approved':
      return typeof parseNotificationBody(n.body)?.lawyer_id === 'number' ? 'Book now' : null;
    case 'payment_verified':
    case 'manual_verified':
    case 'onchain_success':
    case 'manual_rejected':
    case 'reschedule_accepted':
    case 'reschedule_declined':
    case 'booking_reminder':
    case 'booking_reminder_soon':
    case 'booking_rescheduled':
    case 'refund_settled':
    case 'refund_marked_paid':
    case 'refund_seen':
    case 'refund_confirmed':
    case 'refund_pending':
    case 'payment_stray':
      return 'View consultation';
    default:
      return null;
  }
}

/** The link under a Host-bell row; only a lost-key report opens somewhere. */
export function hostNotificationAction(n: NotificationItem): string | null {
  return n.notif_type === 'lost_key_reported' && n.reference_id != null ? 'Review report' : null;
}
