import type { CalendarSource } from './calendarSourcesApi';

/** `last_error` codes from the server, in words a lawyer can act on. */
export const REASON_TEXT: Record<string, string> = {
  unreachable: "We couldn't reach this calendar. We'll keep trying.",
  http: "The calendar address answered with an error. Check that the link is still valid.",
  invalid: "This isn't a calendar file we can read. Check that you copied the iCal (.ics) link.",
  too_large: "This calendar is too large to read.",
  unsafe_url: "This address isn't allowed. Use the calendar's public https:// link.",
  config: "Something is wrong with this calendar's settings. Remove it and add it again.",
  storage: "We couldn't save this calendar's times. We'll try again.",
};

/** A source that hasn't read successfully for this long gets a warning (FR-16). */
const STALE_AFTER_MS = 30 * 60 * 1000;

function minutesAgo(iso: string, now: number): string {
  const mins = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString();
}

export type Status =
  | { kind: "waiting" }
  | { kind: "ok"; text: string }
  | { kind: "warning"; text: string };

export function sourceStatus(s: CalendarSource, now: number): Status {
  if (s.last_error) {
    const reason = REASON_TEXT[s.last_error] ?? "The last sync failed.";
    const since = s.last_ok_at ? ` Times from the last good sync (${minutesAgo(s.last_ok_at, now)}) still block bookings.` : "";
    return { kind: "warning", text: reason + since };
  }
  if (!s.last_ok_at) return { kind: "waiting" };
  const age = now - new Date(s.last_ok_at).getTime();
  if (age > STALE_AFTER_MS) {
    return { kind: "warning", text: `Last synced ${minutesAgo(s.last_ok_at, now)}. Times may be out of date.` };
  }
  return { kind: "ok", text: `Last synced ${minutesAgo(s.last_ok_at, now)}` };
}

