// Loads the client's consultations and works out each one's status and the lawyer's name for My
// Consultations and the Dashboard. Upcoming and unconfirmed ones update as soon as anything changes;
// past and cancelled ones load 20 at a time behind "Load more", with the totals for the tiles.
//
// This runs when a client opens the Dashboard or My Consultations. It goes wrong as: the message
// "Could not load your consultations. Please refresh to try again.", a lawyer shown by a short key
// instead of a name (no profile found on the relays), a consultation stuck as Upcoming when it
// should be Ready to join (the ready window opens five minutes before the start), a changed time
// or refund request not showing, Load more not appearing, or Completed / Consult hours reading wrong.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { nip19 } from 'nostr-tools';
import api from '../Utils/apiClient';
import { fetchMetadataMany } from '../Utils/NostrUtilsGlobal';
import { shortNpub } from '../Utils/npubDisplay';
import type { Consultation } from './Home';
import { READY_WINDOW_MS } from './consultationCardTime';
import { useBookingRevision } from '../Utils/realtime/useLiveRevision';

/** Real shape of a row from GET /db_api/my_client_bookings — mirrors the backend's
 *  ClientBookingWithLawyerNpub (structs/database.rs), no camelCase rename applied there. */
interface ClientBooking {
  id: number;
  lawyer_id: number;
  lawyer_npub: string | null;
  start_time: string;
  end_time: string;
  status: string;
  reason: string | null;
  attorney_confirmed: boolean;
  /** Migration 151: the hold ran out unpaid. Absent from an older server. */
  lapsed?: boolean;
  pending_reschedule: { id: number; requested_start_time: string; requested_end_time: string } | null;
  pending_refund: {
    id: number;
    status: string;
    amount_sats: number;
    original_rail: string;
    refund_destination: string | null;
    settled_at: string | null;
    // The chain-watch fields are absent from a server older than migration 136.
    marked_paid_at?: string | null;
    refund_txid?: string | null;
    refund_received_sats?: number | null;
    refund_confirmations?: number;
    refund_confirmations_required?: number | null;
    relayed: boolean;
  } | null;
}

export type HistoryKind = 'completed' | 'cancelled';

interface HistoryCursor { before_start: string; before_id: number }
interface HistoryPage { items: ClientBooking[]; next_cursor: HistoryCursor | null }

export interface ConsultationTotals { completed: number; completedMinutes: number; cancelled: number }

const BOOKINGS_URL = '/db_api/my_client_bookings';
/** Local only: moves "Upcoming" to "Ready to join" on time without asking the server. */
const CLOCK_TICK_MS = 30_000;
const HISTORY_PAGE = 20;

/** "Ready to join" means the session has started (or starts within a few minutes)
 *  and hasn't ended — not simply "some day in the future." Everything else before
 *  the window is 'upcoming', everything after end_time is 'completed'. */

function classifyStatus(start: Date, end: Date, now: Date): Consultation['status'] {
  if (now.getTime() >= start.getTime() - READY_WINDOW_MS && now < end) return 'ready';
  if (now < start) return 'upcoming';
  return 'completed';
}

function formatDate(d: Date): string {
  return d.toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function formatTime(d: Date): string {
  return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** Room id is the lawyer's own id, per this app's room-creation convention
 *  (same as Home.tsx's own JoinSessionPreview call, `room={String(previewLawyer.id)}`). */
function toConsultation(b: ClientBooking, now: Date): Consultation {
  const start = new Date(b.start_time);
  const end = new Date(b.end_time);
  return {
    id: String(b.id),
    slotId: b.id,
    lawyerId: String(b.lawyer_id),
    lawyerNpub: b.lawyer_npub,
    // Placeholder until Nostr enrichment resolves — never left as a raw npub if a
    // display name is available, but never fabricated if one isn't.
    lawyerName: b.lawyer_npub ? shortNpub(b.lawyer_npub) : 'Unknown lawyer',
    date: formatDate(start),
    time: formatTime(start),
    startTime: b.start_time,
    duration: Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000)),
    // A booking whose payment is still confirming stays flagged even past its scheduled time —
    // a silently-expired unconfirmed booking should still read as "needs attention,"
    // not roll into "completed" and disappear from view. A cancelled booking is its
    // own terminal state regardless of confirmation or timing.
    status: b.status === 'cancelled'
      ? 'cancelled'
      : b.attorney_confirmed ? classifyStatus(start, end, now) : 'pending_verification',
    // `reason` is the closest thing the booking model has to a subject line, and the
    // backend does return it (ClientBookingWithLawyerNpub), so surface it rather than
    // leaving the card's matter row permanently blank. Still undefined when absent:
    // blank beats fabricated.
    matter: b.reason?.trim() || undefined,
    room: String(b.lawyer_id),
    lapsed: b.lapsed === true,
    pendingReschedule: b.pending_reschedule
      ? {
          id: b.pending_reschedule.id,
          requestedStartTime: b.pending_reschedule.requested_start_time,
          requestedEndTime: b.pending_reschedule.requested_end_time,
        }
      : undefined,
    pendingRefund: b.pending_refund
      ? {
          id: b.pending_refund.id,
          status: b.pending_refund.status,
          amountSats: b.pending_refund.amount_sats,
          originalRail: b.pending_refund.original_rail,
          refundDestination: b.pending_refund.refund_destination ?? null,
          settledAt: b.pending_refund.settled_at ?? null,
          markedPaidAt: b.pending_refund.marked_paid_at ?? null,
          refundTxid: b.pending_refund.refund_txid ?? null,
          receivedSats: b.pending_refund.refund_received_sats ?? null,
          confirmations: b.pending_refund.refund_confirmations ?? 0,
          confirmationsRequired: b.pending_refund.refund_confirmations_required ?? null,
          // A server without the hand-paid flow omits it; those refunds are the old rail.
          relayed: b.pending_refund.relayed === true,
        }
      : undefined,
  };
}

/**
 * The authenticated client's consultations across every lawyer, shared by the Dashboard's
 * upcoming strip and the full Consultations page so both read one source.
 *
 * Only the active list (upcoming, in progress, or still awaiting the lawyer) is refetched, when the
 * server announces a booking change. With `history`, past and cancelled consultations load once,
 * a page at a time, plus
 * the server's totals, since a paged list can no longer be counted here. Lawyer names come from
 * the shared profile cache and each lawyer is looked up once per visit, not on every refresh.
 */
export function useMyConsultations({ history = false }: { history?: boolean } = {}) {
  const [active, setActive] = useState<ClientBooking[]>([]);
  const [past, setPast] = useState<Record<HistoryKind, ClientBooking[]>>({ completed: [], cancelled: [] });
  const [cursors, setCursors] = useState<Record<HistoryKind, HistoryCursor | null>>({ completed: null, cancelled: null });
  const [totals, setTotals] = useState<ConsultationTotals | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState<Record<HistoryKind, boolean>>({ completed: false, cancelled: false });
  const [error, setError] = useState<string | null>(null);

  const alive = useRef(true);
  const askedNpubs = useRef(new Set<string>());
  const npubByHex = useRef(new Map<string, string>());
  const activeIds = useRef<Set<number> | null>(null);

  const resolveLawyerNames = useCallback((npubs: (string | null | undefined)[]) => {
    const hexes: string[] = [];
    for (const npub of npubs) {
      if (!npub || askedNpubs.current.has(npub)) continue;
      askedNpubs.current.add(npub);
      try {
        const { type, data } = nip19.decode(npub);
        if (type !== 'npub') continue;
        npubByHex.current.set(data as string, npub);
        hexes.push(data as string);
      } catch { /* not a valid npub — keep the placeholder */ }
    }
    if (hexes.length === 0) return;
    // Best-effort: a lawyer whose profile never resolves keeps the shortened-npub placeholder.
    Promise.resolve()
      .then(() => fetchMetadataMany(hexes))
      .then((found) => {
        if (!alive.current) return;
        const resolved: Record<string, string> = {};
        for (const [hex, meta] of found) {
          const name = (meta.display_name || meta.name || '').trim();
          const npub = npubByHex.current.get(hex);
          if (name && npub) resolved[npub] = name;
        }
        if (Object.keys(resolved).length) setNames((prev) => ({ ...prev, ...resolved }));
      })
      .catch(() => {});
  }, []);

  const loadHistory = useCallback(async () => {
    if (!history) return;
    try {
      const [summary, completed, cancelled] = await Promise.all([
        api.get<{ completed: number; completed_minutes: number; cancelled: number }>(`${BOOKINGS_URL}/summary`),
        api.get<HistoryPage>(BOOKINGS_URL, { params: { scope: 'completed', limit: HISTORY_PAGE } }),
        api.get<HistoryPage>(BOOKINGS_URL, { params: { scope: 'cancelled', limit: HISTORY_PAGE } }),
      ]);
      if (!alive.current) return;
      setTotals({
        completed: summary.data.completed,
        completedMinutes: summary.data.completed_minutes,
        cancelled: summary.data.cancelled,
      });
      setPast({ completed: completed.data.items, cancelled: cancelled.data.items });
      setCursors({ completed: completed.data.next_cursor, cancelled: cancelled.data.next_cursor });
      resolveLawyerNames([...completed.data.items, ...cancelled.data.items].map((b) => b.lawyer_npub));
    } catch {
      if (alive.current) setError('Could not load your consultations. Please refresh to try again.');
    }
  }, [history, resolveLawyerNames]);

  const fetchActive = useCallback(async () => {
    try {
      const { data } = await api.get<ClientBooking[]>(BOOKINGS_URL, { params: { scope: 'active' } });
      if (!alive.current) return;
      const rows = Array.isArray(data) ? data : [];
      setError(null);
      setActive(rows);
      resolveLawyerNames(rows.map((b) => b.lawyer_npub));

      // A booking that dropped out of the active list has ended or been cancelled, so the history
      // and its totals it moved into are stale.
      const before = activeIds.current;
      const current = new Set(rows.map((b) => b.id));
      activeIds.current = current;
      if (before && [...before].some((id) => !current.has(id))) void loadHistory();
    } catch {
      if (alive.current) setError('Could not load your consultations. Please refresh to try again.');
    }
  }, [loadHistory, resolveLawyerNames]);

  useEffect(() => {
    alive.current = true;
    Promise.all([fetchActive(), loadHistory()]).finally(() => {
      if (alive.current) setLoading(false);
    });
    return () => { alive.current = false; };
  }, [fetchActive, loadHistory]);

  const bookingRevision = useBookingRevision();
  useEffect(() => {
    if (bookingRevision > 0) void fetchActive();
  }, [bookingRevision, fetchActive]);

  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), CLOCK_TICK_MS);
    return () => clearInterval(tick);
  }, []);

  const loadMore = useCallback(async (kind: HistoryKind) => {
    const cursor = cursors[kind];
    if (!cursor || loadingMore[kind]) return;
    setLoadingMore((prev) => ({ ...prev, [kind]: true }));
    try {
      const { data } = await api.get<HistoryPage>(BOOKINGS_URL, {
        params: { scope: kind, limit: HISTORY_PAGE, before_start: cursor.before_start, before_id: cursor.before_id },
      });
      if (!alive.current) return;
      setPast((prev) => ({ ...prev, [kind]: [...prev[kind], ...data.items] }));
      setCursors((prev) => ({ ...prev, [kind]: data.next_cursor }));
      resolveLawyerNames(data.items.map((b) => b.lawyer_npub));
    } catch {
      if (alive.current) setError('Could not load more consultations. Please try again.');
    } finally {
      if (alive.current) setLoadingMore((prev) => ({ ...prev, [kind]: false }));
    }
  }, [cursors, loadingMore, resolveLawyerNames]);

  /** Reloads after the client acts on a booking (cancel, reschedule, refund). */
  const refetch = useCallback(() => {
    void fetchActive();
    void loadHistory();
  }, [fetchActive, loadHistory]);

  const named = useCallback((rows: ClientBooking[]) => {
    return rows.map((b) => {
      const c = toConsultation(b, now);
      const name = b.lawyer_npub ? names[b.lawyer_npub] : undefined;
      return name ? { ...c, lawyerName: name } : c;
    });
  }, [names, now]);

  const consultations = useMemo(() => named(active), [named, active]);
  const completed = useMemo(() => named(past.completed), [named, past.completed]);
  const cancelled = useMemo(() => named(past.cancelled), [named, past.cancelled]);

  /** The lawyer's display name if it has resolved, for rows that aren't consultations (payments). */
  const lawyerNameFor = useCallback((npub: string | null | undefined) => (npub ? names[npub] : undefined), [names]);

  return {
    consultations,
    completed,
    cancelled,
    totals,
    hasMore: { completed: cursors.completed !== null, cancelled: cursors.cancelled !== null },
    loadMore,
    loadingMore,
    loading,
    error,
    refetch,
    resolveLawyerNames,
    lawyerNameFor,
  };
}
