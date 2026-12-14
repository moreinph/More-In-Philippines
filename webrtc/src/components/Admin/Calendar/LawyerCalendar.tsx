// The lawyer's Schedule: their week or month of bookings, blocked time and Nostr calendar notes,
// with the client's name on each booking. It updates by itself when a client books, reschedules or
// cancels. This runs when the lawyer opens Schedule; they would report "Could not load your
// calendar", a booking missing or at its old time, or a client shown as a short key.

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Box, Button, IconButton, Typography, useMediaQuery } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import AddIcon from '@mui/icons-material/Add';
import EventAvailableIcon from '@mui/icons-material/EventAvailable';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import api from "../../Utils/apiClient";
import { extractApiError } from "../../Utils/apiClient";
import { showAlert } from "../../Utils/AlertContext";
import { getNamespacedAccountInfo } from "../../Utils/AuthContext";
import styles from './LawyerCalendar.module.css';
import ConnectedCalendarsDialog from './ConnectedCalendarsDialog';
import { type CalendarEvent, fetchNostrCalendarEvents, publishCalendarEvent } from './NostrCalendar';
import EventDetailModal from '../../Calendar/EventDetailModal';
import { detectUserCountry } from '../../Calendar/timezone';
import { useHolidays } from '../../Calendar/useHolidays';
import LawyerMonthGrid, { LawyerDayDetailRail } from './LawyerMonthGrid';
import { convertToHex, fetchMetadata } from '../../Utils/NostrUtilsGlobal';
import { bookedEventTitle, bookedEventMeta, shortNpub, type BookedContext } from './bookedEventDetails';
import ScheduleTimeGrid from './ScheduleTimeGrid';
import { MONO_FONT, SERIF_FONT, kindLook } from './scheduleLook';
import ScheduleSidePanel from './ScheduleSidePanel';
import { DateStrip, MiniMonth } from './ScheduleNav';
import {
  addDays,
  dayDiff,
  dayKey,
  daySummary,
  dayTitle,
  daysCovered,
  defaultSelection,
  eventKey,
  eventsForDay,
  formatHours,
  fullDayLabel,
  holidayOn,
  isAllDay,
  kindOf,
  monthTitle,
  relativeDays,
  shortDayLabel,
  startOfDay,
  startOfWeek,
  weekTiles,
  weekTitle,
  withoutMirrors,
  type ScheduleKind,
} from './scheduleWeek';
import { useEmbedSheet } from '../../Routes/EmbedSheet';
import { useIsEmbedded } from '../../../hooks/useAppNavigate';
import { embedFilterSx, embedSectionSx, embedSubSx } from '../../Routes/embedPatterns';
import { usePageTitle } from '../../Chat/unreadTitle';
import { useBookingRevision } from '../../Utils/realtime/useLiveRevision';

type ScheduleView = 'day' | 'week' | 'month';
const VIEW_LABEL: Record<ScheduleView, string> = { day: 'Day', week: 'Week', month: 'Month' };
const NOSTR_RELAYS = ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol'];

/**
 * A row from `GET /db_api/lawyer_unavailable_slots` — the lawyer's own merged calendar events
 * and booked slots (Rust `LawyerTimeSlot`). Exported because AdminMain reads the same endpoint;
 * four other files model this same payload with their own partial copies, which is worth
 * collapsing one day but is a refactor, not a type annotation.
 */
export interface BookingResponse {
  id: number;
  client_id: number | null;
  start_time: string;
  end_time: string;
  status: 'booked' | 'unavailable';
  reason: string | null;
  event_type?: 'unavailable' | 'note' | 'external' | null;
  title?: string | null;
  description?: string | null;
}

/**
 * The slice of `GET /db_api/lawyer_bookings` this view needs. That endpoint carries the client
 * identity a booked slot has on the calendar endpoint — see `bookedEventDetails.ts`.
 */
interface BookedSlotRow {
  id: number;
  client_npub: string | null;
  attorney_confirmed: boolean;
}

/** What the detail modal is currently showing. Null when closed. */
interface SelectedEvent {
  eventId: number;
  title: string;
  description: string | null;
  start: Date;
  end: Date;
  /** True only for API-sourced 'unavailable'/'note' rows — the lawyer's own editable events. */
  canModify: boolean;
  status: string;
  eventType: 'unavailable' | 'note' | 'external';
}

const PUBLISHED_BOOKING_IDS_KEY = 'autodrafter.publishedBookingIds';

function getPublishedBookingIds(): Set<number> {
  try {
    const raw = localStorage.getItem(PUBLISHED_BOOKING_IDS_KEY);
    return new Set(raw ? (JSON.parse(raw) as number[]) : []);
  } catch {
    return new Set();
  }
}

function markBookingPublished(id: number): void {
  try {
    const ids = getPublishedBookingIds();
    ids.add(id);
    localStorage.setItem(PUBLISHED_BOOKING_IDS_KEY, JSON.stringify([...ids]));
  } catch {
    // localStorage unavailable — non-fatal, just means we may republish next visit.
  }
}

/** Admin calendar: unavailable slots from API + Nostr, add/delete slots via FullCalendar select. */
const LawyerCalendar: React.FC = () => {
  usePageTitle("Schedule");
  // Kept apart so the page can draw as soon as our server answers: the relays are slow, and
  // every write below only ever touches the lawyer's own API rows.
  const [apiEvents, setApiEvents] = useState<CalendarEvent[]>([]);
  const [nostrEvents, setNostrEvents] = useState<CalendarEvent[]>([]);
  const events = useMemo(() => [...apiEvents, ...nostrEvents], [apiEvents, nostrEvents]);
  const [nostrSyncing, setNostrSyncing] = useState(false);
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  const [loading, setLoading] = useState(true);
  /** Day the month grid has highlighted — drives the detail rail and prefills Create Event. */
  const [viewSelectedDate, setViewSelectedDate] = useState<Date>(() => new Date());
  const [showAddModal, setShowAddModal] = useState(false);
  const [selectedStartDate, setSelectedStartDate] = useState<Date | null>(null);
  const [selectedEndDate, setSelectedEndDate] = useState<Date | null>(null);
  const [isWholeDay, setIsWholeDay] = useState(false);
  const [eventType, setEventType] = useState<'unavailable' | 'note'>('unavailable');
  const [eventTitle, setEventTitle] = useState('');
  const [eventDescription, setEventDescription] = useState('');
  /** Non-null when the Create modal is being reused to edit an existing event. */
  const [editingEventId, setEditingEventId] = useState<number | null>(null);
  const { holidays, onVisibleRangeChange } = useHolidays(detectUserCountry() ?? 'PH');

  // useHolidays only fetches the mount year up front; this keeps years the lawyer
  // navigates to populated too. The month grid reports its own visible month via
  // onViewMonthChange (mount + both chevrons) — navigating months alone, without
  // clicking a day, previously left new years' holidays unfetched.
  const handleViewMonthChange = useCallback(
    (month: Date) => onVisibleRangeChange(month, month),
    [onVisibleRangeChange]
  );

  const upcomingHolidays = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return holidays
      .filter((h) => new Date(h.date) >= today)
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
      .slice(0, 5);
  }, [holidays]);

  // Start time inputs
  const [startHour, setStartHour] = useState('09');
  const [startMinute, setStartMinute] = useState('00');
  const theme = useTheme();
  /** One shape for all four AM/PM buttons, resolved from the palette so the picker follows
   *  the active theme — it was Bootstrap blue on white regardless of mode. */
  const periodBtn = (on: boolean) => ({
    padding: '8px 16px',
    fontSize: '14px',
    border: `1px solid ${on ? theme.palette.primary.main : theme.palette.divider}`,
    borderRadius: '4px',
    backgroundColor: on ? theme.palette.primary.main : theme.palette.background.paper,
    color: on ? theme.palette.primary.contrastText : theme.palette.text.primary,
    cursor: 'pointer',
    fontWeight: on ? 'bold' : 'normal',
  });
  const fieldBorder = `1px solid ${theme.palette.divider}`;

  const [startPeriod, setStartPeriod] = useState<'AM' | 'PM'>('AM');

  // End time inputs
  const [endHour, setEndHour] = useState('10');
  const [endMinute, setEndMinute] = useState('00');
  const [endPeriod, setEndPeriod] = useState<'AM' | 'PM'>('AM');

  // Event detail modal (what a click now opens, instead of jumping straight to delete)
  const [selectedEvent, setSelectedEvent] = useState<SelectedEvent | null>(null);
  /** Slot id -> the booking row's client identity. Empty until the bookings fetch lands. */
  const [bookedSlots, setBookedSlots] = useState<Record<number, BookedSlotRow>>({});
  /** npub -> Nostr display name, resolved lazily. Keyed by npub so one profile serves every slot. */
  const [clientNames, setClientNames] = useState<Record<string, string>>({});

  // Delete confirmation modal
  const [calendarsOpen, setCalendarsOpen] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteTargetId, setDeleteTargetId] = useState<number | null>(null);

  /** Loads the lawyer's own rows and bookings from our server, then (separately) their Nostr
   *  calendar. The page draws as soon as the server answers; the Nostr notes join when the
   *  relays reply, which can take seconds. Our server's rows reload when it announces a booking
   *  change (`showSpinner` false, so no skeleton flash), which is how an accepted reschedule shows
   *  up here without a manual reload. Nostr notes still poll every 30s: relays cannot tell us. */
  useEffect(() => {
    let cancelled = false;
    // Derive the key from localStorage-backed accountInfo (survives page refresh)
    const pubkeyHex = getNamespacedAccountInfo('lawyer')?.pubkey as string | undefined;

    const loadApi = async (showSpinner: boolean) => {
      try {
        if (showSpinner) setLoading(true);
        if (!pubkeyHex) {
          throw new Error('No lawyer identity found. Please log in again.');
        }

        const [bookings, bookingRows] = await Promise.all([
          api.get<BookingResponse[]>('/db_api/lawyer_unavailable_slots').then(r => r.data),
          // The calendar payload has no client on a booked slot; this does, keyed by the same
          // slot id. Non-fatal: a booked slot still opens, just without the client's name.
          api
            .get<BookedSlotRow[]>('/db_api/lawyer_bookings')
            .then(r => r.data)
            .catch(() => [] as BookedSlotRow[]),
        ]);
        if (cancelled) return;

        // `event_type` is nullable on the API response but non-nullable on CalendarEvent;
        // normalise null to undefined rather than widening the shared type, since "absent"
        // and "explicitly null" mean the same thing to every consumer here.
        setApiEvents(bookings.map(booking => ({
          id: booking.id,
          client_id: booking.client_id,
          start_time: booking.start_time,
          end_time: booking.end_time,
          status: booking.status,
          reason: booking.reason,
          event_type: booking.event_type ?? undefined,
          title: booking.title,
          description: booking.description,
          source: 'api' as const,
        })));

        // Index the booking rows by slot id, then resolve each distinct client's Nostr profile
        // once. Same name-resolution chain AdminMain uses, so a client reads identically in
        // both places. Failures are swallowed: the npub is a usable fallback.
        const byId: Record<number, BookedSlotRow> = {};
        for (const row of bookingRows) byId[row.id] = row;
        setBookedSlots(byId);

        const npubs = new Set(
          bookingRows.map(r => r.client_npub).filter((n): n is string => Boolean(n)),
        );
        for (const npub of npubs) {
          const hex = convertToHex(npub);
          if (!hex) continue;
          fetchMetadata(hex as string)
            .then(meta => {
              const name = meta?.display_name || meta?.name;
              if (name) setClientNames(prev => (prev[npub] ? prev : { ...prev, [npub]: name }));
            })
            .catch(() => {});
        }

        // Reconcile: publish an anonymized "Busy" block for any client booking this
        // lawyer session hasn't announced to Nostr yet (no separate confirmation step
        // exists in the single-invoice payment flow, so the lawyer's own calendar view
        // is what triggers the publish). Fire-and-forget, never blocks the UI.
        const publishedIds = getPublishedBookingIds();
        for (const booking of bookings) {
          if (booking.status === 'booked' && !publishedIds.has(booking.id)) {
            void publishCalendarEvent({
              id: booking.id,
              startTime: new Date(booking.start_time),
              endTime: new Date(booking.end_time),
            }).then(() => markBookingPublished(booking.id));
          }
        }
      } catch (error) {
        console.error('Error fetching calendar events:', error);
        if (showSpinner && !cancelled) {
          showAlert('Could not load your calendar. Please refresh to try again.', 'warning');
          setApiEvents([]);
        }
      } finally {
        if (showSpinner && !cancelled) setLoading(false);
      }
    };

    const loadNostr = async (showSyncing: boolean) => {
      if (!pubkeyHex) return;
      if (showSyncing) setNostrSyncing(true);
      try {
        // Pass the hex pubkey directly, no encode/decode needed
        const nostr = await fetchNostrCalendarEvents({ relays: NOSTR_RELAYS, userPublicKey: pubkeyHex });
        if (!cancelled) setNostrEvents(nostr.map(e => ({ ...e, source: 'nostr' as const })));
      } catch (error) {
        console.warn('[LawyerCalendar] Nostr calendar fetch failed:', error);
      } finally {
        if (showSyncing && !cancelled) setNostrSyncing(false);
      }
    };

    reloadRef.current = () => loadApi(false);
    void loadApi(true);
    void loadNostr(true);
    const interval = setInterval(() => {
      void loadNostr(false);
    }, 30000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  const bookingRevision = useBookingRevision();
  useEffect(() => {
    if (bookingRevision > 0) void reloadRef.current();
  }, [bookingRevision]);

  // Convert 12-hour format to 24-hour format
  const convertTo24Hour = (hour: string, period: 'AM' | 'PM'): number => {
    let hourNum = parseInt(hour);
    if (hourNum === 12) {
      hourNum = period === 'AM' ? 0 : 12;
    } else if (period === 'PM') {
      hourNum += 12;
    }
    return hourNum;
  };

  // Local time, like every other field in this form: the client booking page builds its slots
  // in local time, so a block typed as 9:00 AM must be 9:00 AM local to block that slot.
  const populateTimeFields = (date: Date, setHour: (h: string) => void, setMinute: (m: string) => void, setPeriod: (p: 'AM' | 'PM') => void) => {
    const h = date.getHours();
    const period: 'AM' | 'PM' = h >= 12 ? 'PM' : 'AM';
    const hour12 = h % 12 === 0 ? 12 : h % 12;
    setHour(String(hour12).padStart(2, '0'));
    setMinute(String(date.getMinutes()).padStart(2, '0'));
    setPeriod(period);
  };

  /**
   * Open the Create modal prefilled for a given day, at local midnight. The form's dates and
   * times are all local; only the API boundary converts, via toISOString().
   */
  const openCreateModalFor = (day: Date) => {
    const dayStart = new Date(day.getFullYear(), day.getMonth(), day.getDate());

    setEditingEventId(null);
    setEventTitle('');
    setEventDescription('');
    setSelectedStartDate(dayStart);
    setSelectedEndDate(dayStart);
    setIsWholeDay(false);
    setEventType('unavailable');
    setStartHour('09');
    setStartMinute('00');
    setStartPeriod('AM');
    setEndHour('10');
    setEndMinute('00');
    setEndPeriod('AM');
    setShowAddModal(true);
  };

  // Handle add (or, when editingEventId is set, edit) of an unavailable slot / personal note
  const handleAddUnavailable = async () => {
    if (!selectedStartDate || !selectedEndDate) return;

    let startTime: Date;
    let endTime: Date;

    if (isWholeDay) {
      // Whole day: local 00:00:00 to 23:59:59
      startTime = new Date(selectedStartDate);
      startTime.setHours(0, 0, 0, 0);

      endTime = new Date(selectedEndDate);
      endTime.setHours(23, 59, 59, 999);
    } else {
      // Specific time range (can span multiple days)
      const startHour24 = convertTo24Hour(startHour, startPeriod);
      const endHour24 = convertTo24Hour(endHour, endPeriod);

      startTime = new Date(selectedStartDate);
      startTime.setHours(startHour24, parseInt(startMinute), 0, 0);

      endTime = new Date(selectedEndDate);
      endTime.setHours(endHour24, parseInt(endMinute), 0, 0);
    }

    // Client-side validation: ensure end time is after start time
    if (endTime <= startTime) {
      showAlert('End time must be after start time', 'danger');
      return;
    }

    // `reason` remains the legacy boilerplate label the Nostr mirror and pre-025 rows rely on;
    // the lawyer's own text now lives in title/description.
    const reason = eventType === 'note'
      ? (isWholeDay ? 'Personal note - all day' : 'Personal note')
      : (isWholeDay ? 'All day unavailable' : 'Personal time off');

    const trimmedTitle = eventTitle.trim();
    const trimmedDescription = eventDescription.trim();

    try {
      if (editingEventId !== null) {
        // Edit path: PATCH the existing row rather than creating a second one.
        await api.patch(`/db_api/unavailable_slot/${editingEventId}`, {
          start_time: startTime.toISOString(),
          end_time: endTime.toISOString(),
          title: trimmedTitle,
          description: trimmedDescription,
          event_type: eventType,
        });

        setApiEvents(prev => prev.map(e =>
          e.id === editingEventId
            ? {
                ...e,
                start_time: startTime.toISOString(),
                end_time: endTime.toISOString(),
                title: trimmedTitle,
                description: trimmedDescription,
                event_type: eventType,
              }
            : e
        ));
        setShowAddModal(false);
        resetModalState();
        showAlert('Event updated successfully', 'success');
        return;
      }

      // UTC end-to-end: send proper UTC ISO strings, no naive-local stripping.
      const { data } = await api.post<{ id: number }>('/db_api/add_unavailable_slot', {
        start_time: startTime.toISOString(),
        end_time: endTime.toISOString(),
        reason,
        status: 'unavailable',
        event_type: eventType,
        title: trimmedTitle,
        description: trimmedDescription,
      });

      const newEvent: CalendarEvent = {
        id: data.id,
        client_id: null,
        start_time: startTime.toISOString(),
        end_time: endTime.toISOString(),
        status: 'unavailable',
        reason,
        event_type: eventType,
        title: trimmedTitle,
        description: trimmedDescription,
        source: 'api',
      };

      setApiEvents(prev => [...prev, newEvent]);
      setShowAddModal(false);

      // Mirror to Nostr only for 'unavailable' type (not for personal notes)
      if (eventType === 'unavailable') {
        void publishCalendarEvent({ id: data.id, startTime, endTime });
      }
      resetModalState();
    } catch (err) {
      showAlert(extractApiError(err), 'danger');
      console.error('[LawyerCalendar] Failed to save event:', err);
    }
  };

  // Reset modal state
  const resetModalState = () => {
    setSelectedStartDate(null);
    setSelectedEndDate(null);
    setIsWholeDay(false);
    setEventType('unavailable');
    setEventTitle('');
    setEventDescription('');
    setEditingEventId(null);
    setStartHour('09');
    setStartMinute('00');
    setStartPeriod('AM');
    setEndHour('10');
    setEndMinute('00');
    setEndPeriod('AM');
  };

  /** Whether the lawyer can edit/delete/drag this event — their own API-sourced
   *  unavailable slots and notes, never a client's booking or a Nostr mirror.
   *  Shared by the detail modal's Edit/Delete gate and the grid's drag gate,
   *  so the two can never disagree about which events are actually movable. */
  const isEditableEvent = useCallback(
    // A time synced from the lawyer's connected calendar is owned by that calendar: moving or
    // deleting it here would be undone on the next sync, and its negative id names no row the
    // unavailable-slot endpoints could change.
    (event: CalendarEvent) =>
      event.status === 'unavailable' &&
      (event.source ?? 'api') === 'api' &&
      event.event_type !== 'external' &&
      event.id > 0,
    []
  );

  /**
   * Opens the event-detail modal for ANY clicked event.
   *
   * Previously this jumped straight to the delete confirmation for editable events and did
   * nothing at all for the rest. Now every event opens a detail view; Edit/Delete are offered
   * only for the lawyer's own API-sourced rows (booked slots and Nostr mirrors are read-only).
   */
  /** The client identity behind a booked slot, as `bookedEventDetails` wants it. */
  const bookedContext = useCallback(
    (slotId: number): BookedContext => {
      const row = bookedSlots[slotId];
      const npub = row?.client_npub ?? null;
      return {
        clientNpub: npub,
        clientName: npub ? (clientNames[npub] ?? null) : null,
        attorneyConfirmed: row ? row.attorney_confirmed : null,
      };
    },
    [bookedSlots, clientNames],
  );

  const toSelectedEvent = (event: CalendarEvent): SelectedEvent => {
    const eventType_ = event.event_type || 'unavailable';
    const isBooked = event.status === 'booked';

    return {
      eventId: event.id,
      // A booked slot carries none of these columns, so the chain below bottomed out at the
      // bare word "Event" — see `bookedEventDetails.ts`. Name it by the client instead.
      // `title` only exists on API rows created after migration 025; `reason` is the
      // legacy label Nostr-sourced events still carry. Same fallback order as before.
      title: isBooked
        ? bookedEventTitle(bookedContext(event.id))
        : event.title || event.reason || (eventType_ === 'note' ? 'Note' : 'Event'),
      description: event.description || event.reason || null,
      // Real ISO timestamps straight from the data layer — no fake-local Date to
      // unwind here, unlike the AppCalendar path this replaced.
      start: new Date(event.start_time),
      end: new Date(event.end_time),
      canModify: isEditableEvent(event),
      status: event.status,
      eventType: eventType_,
    };
  };

  const handleEventClick = (event: CalendarEvent) => setSelectedEvent(toSelectedEvent(event));

  /**
   * Drag-to-reschedule from the month grid: drops keep the same time-of-day and
   * duration, only the date moves. Optimistic — the grid updates immediately and
   * rolls back if the PATCH fails, same pattern as the rest of this file's writes.
   */
  const handleEventReschedule = async (event: CalendarEvent, newDate: Date) => {
    if (!isEditableEvent(event)) return;

    const oldStart = new Date(event.start_time);
    const oldEnd = new Date(event.end_time);
    const durationMs = oldEnd.getTime() - oldStart.getTime();
    const newStart = new Date(
      newDate.getFullYear(), newDate.getMonth(), newDate.getDate(),
      oldStart.getHours(), oldStart.getMinutes(), oldStart.getSeconds(), oldStart.getMilliseconds()
    );
    const newEnd = new Date(newStart.getTime() + durationMs);

    const previousEvents = apiEvents;
    setApiEvents(prev => prev.map(e => (
      e.id === event.id
        ? { ...e, start_time: newStart.toISOString(), end_time: newEnd.toISOString() }
        : e
    )));

    try {
      await api.patch(`/db_api/unavailable_slot/${event.id}`, {
        start_time: newStart.toISOString(),
        end_time: newEnd.toISOString(),
        title: event.title ?? '',
        description: event.description ?? '',
        event_type: event.event_type ?? 'unavailable',
      });
      showAlert('Event rescheduled', 'success');
    } catch (err) {
      setApiEvents(previousEvents);
      showAlert(extractApiError(err), 'danger');
      console.error('[LawyerCalendar] Failed to reschedule event:', err);
    }
  };

  /** Edit from the detail modal or the side panel: reuse the Create modal, prefilled, in edit mode. */
  const openEditFor = (target: SelectedEvent) => {
    const { start, end } = target;

    setEditingEventId(target.eventId);
    setEventTitle(target.title);
    setEventDescription(target.description ?? '');
    // A synced 'external' row is never editable (isEditableEvent), so it never reaches here.
    setEventType(target.eventType === 'external' ? 'unavailable' : target.eventType);
    setSelectedStartDate(start);
    setSelectedEndDate(end);
    setIsWholeDay(false);
    populateTimeFields(start, setStartHour, setStartMinute, setStartPeriod);
    populateTimeFields(end, setEndHour, setEndMinute, setEndPeriod);

    setSelectedEvent(null);
    setShowAddModal(true);
  };

  const handleEditSelected = () => {
    if (selectedEvent) openEditFor(selectedEvent);
  };

  /** Delete from the detail modal or the side panel: hand off to the existing confirmation step. */
  const openDeleteFor = (eventId: number) => {
    setDeleteTargetId(eventId);
    setSelectedEvent(null);
    setShowDeleteModal(true);
  };

  const handleDeleteSelected = () => {
    if (selectedEvent) openDeleteFor(selectedEvent.eventId);
  };

  // Confirm delete handler
  const handleConfirmDelete = async () => {
    if (deleteTargetId === null) return;

    try {
      await api.post(`/db_api/unavailable_slot/${deleteTargetId}/cancel`);
      setApiEvents(prev => prev.filter(e => e.id !== deleteTargetId));
      setShowDeleteModal(false);
      setDeleteTargetId(null);
      showAlert('Unavailable slot cancelled successfully', 'success');
    } catch (err) {
      showAlert(extractApiError(err), 'danger');
      console.error('[LawyerCalendar] Failed to cancel slot:', err);
    }
  };

  const isPhone = useMediaQuery(theme.breakpoints.down('md'), { noSsr: true });
  const embedded = useIsEmbedded();
  const [view, setView] = useState<ScheduleView>(() => (isPhone ? 'day' : 'week'));
  /** What the lawyer clicked; when it is not on screen the panel falls back to a sensible default. */
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const [miniMonth, setMiniMonth] = useState(() => new Date(viewSelectedDate.getFullYear(), viewSelectedDate.getMonth(), 1));
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(tick);
  }, []);
  const sheet = useEmbedSheet();

  const goTo = (day: Date) => {
    setViewSelectedDate(day);
    setMiniMonth(new Date(day.getFullYear(), day.getMonth(), 1));
  };
  const step = (direction: 1 | -1) => goTo(addDays(viewSelectedDate, direction * (view === 'week' ? 7 : 1)));

  const scheduleEvents = useMemo(() => [...apiEvents, ...withoutMirrors(apiEvents, nostrEvents)], [apiEvents, nostrEvents]);

  const kindFor = useCallback((e: CalendarEvent): ScheduleKind => kindOf(e), []);
  const clientOf = (e: CalendarEvent) => {
    const npub = bookedSlots[e.id]?.client_npub ?? null;
    return { npub, name: npub ? clientNames[npub] ?? null : null };
  };
  const titleFor = (e: CalendarEvent): string => {
    if (e.status === 'booked') {
      const { npub, name } = clientOf(e);
      return name ?? (npub ? shortNpub(npub) : 'Client consultation');
    }
    return e.title || e.reason || (e.event_type === 'note' ? 'Note' : 'Unavailable');
  };
  const monoTitle = (e: CalendarEvent) => {
    if (e.status !== 'booked') return false;
    const { npub, name } = clientOf(e);
    return !name && Boolean(npub);
  };

  const weekStart = startOfWeek(viewSelectedDate);
  const viewDays = view === 'week'
    ? Array.from({ length: 7 }, (_, i) => addDays(weekStart, i))
    : [startOfDay(viewSelectedDate)];
  const rangeFrom = viewDays[0];
  const rangeTo = addDays(viewDays[viewDays.length - 1], 1);
  const shownInView = (e: CalendarEvent) =>
    isAllDay(e)
      ? daysCovered(e).some((d) => d >= rangeFrom && d < rangeTo)
      : new Date(e.start_time) >= rangeFrom && new Date(e.start_time) < rangeTo;
  const selectedKey = pickedKey && scheduleEvents.some((e) => eventKey(e) === pickedKey && shownInView(e))
    ? pickedKey
    : defaultSelection(scheduleEvents, rangeFrom, rangeTo, now);
  const selected = selectedKey ? scheduleEvents.find((e) => eventKey(e) === selectedKey) ?? null : null;

  const tiles = weekTiles(scheduleEvents, kindFor, weekStart, addDays(weekStart, 7));
  const weekSummary = daySummary(
    scheduleEvents.filter((e) => new Date(e.start_time) >= weekStart && new Date(e.start_time) < addDays(weekStart, 7)),
    kindFor,
    null,
  );
  const { allDay: dayAllDay, timed: dayTimed } = eventsForDay(scheduleEvents, viewSelectedDate);
  const selectedDaySummary = daySummary(
    [...dayAllDay, ...dayTimed],
    kindFor,
    holidayOn(viewSelectedDate, holidays)?.localName ?? null,
  );

  /** One dot per day, the most pressing kind winning: a booking beats the rest. */
  const dayDots = useMemo(() => {
    const rank: ScheduleKind[] = ['booked', 'unavailable', 'note'];
    const best = new Map<string, ScheduleKind>();
    for (const e of scheduleEvents) {
      const kind = kindFor(e);
      for (const d of isAllDay(e) ? daysCovered(e) : [new Date(e.start_time)]) {
        const key = dayKey(d);
        const current = best.get(key);
        if (!current || rank.indexOf(kind) < rank.indexOf(current)) best.set(key, kind);
      }
    }
    return best;
  }, [scheduleEvents, kindFor]);
  const dotFor = (day: Date): string | null => {
    const kind = dayDots.get(dayKey(day));
    if (kind) return kindLook(theme, kind).dot;
    return holidayOn(day, holidays) ? theme.palette.text.disabled : null;
  };

  const phoneDay = isPhone && view !== 'month';
  const card = { bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: '8px' } as const;
  const eyebrowSx = { fontFamily: MONO_FONT, fontSize: 11, fontWeight: 500, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'text.secondary' } as const;
  const actionSx = { height: 44, borderRadius: '6px', textTransform: 'none', fontWeight: 600, fontSize: 15, boxShadow: 'none' } as const;
  const tileItems = [
    { label: 'Booked', n: String(tiles.booked), sub: tiles.booked === 1 ? 'consultation' : 'consultations', ink: 'text.primary' },
    { label: 'Blocked', n: formatHours(tiles.blockedHours), sub: 'hours unavailable', ink: 'text.primary' },
  ];
  const localDate = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
  };

  const weekDayLayout = (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) 320px' }, gap: 2, alignItems: 'start', mb: 1.5 }}>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: { xs: 1.75, md: 2 }, minWidth: 0 }}>
        {isPhone && (
          <DateStrip start={weekStart} selected={viewSelectedDate} today={now} dotFor={dotFor} onPick={goTo} />
        )}

        {/* Inside the app the phone app's pattern: one grey line, not three boxes. */}
        {embedded ? (
          <Box data-testid="count-line" sx={[embedSubSx, { mt: -0.5 }]}>
            {`${tiles.booked} booked · ${formatHours(tiles.blockedHours)} h blocked`}
          </Box>
        ) : (
        <Box role="group" aria-label="This week" sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1 }}>
          {tileItems.map((t) => (
            <Box key={t.label} sx={{ ...card, p: 1.5, display: 'grid', gap: '2px', minWidth: 0 }}>
              <Box component="span" sx={{ ...eyebrowSx, fontSize: 10 }}>{t.label}</Box>
              <Box component="span" sx={{ fontFamily: SERIF_FONT, fontSize: 30, fontWeight: 600, lineHeight: 1, fontVariantNumeric: 'tabular-nums', color: t.ink }}>{t.n}</Box>
              <Box component="span" sx={{ fontSize: 12.5, color: 'text.secondary' }}>{t.sub}</Box>
            </Box>
          ))}
        </Box>
        )}

        <Box component="section" aria-label={view === 'week' ? 'Week' : 'Day'} sx={embedded ? { minWidth: 0 } : { ...card, minWidth: 0, p: { xs: 1.5, md: 2 } }}>
          {isPhone ? (
            <Box component={embedded ? 'h2' : 'div'} sx={embedded ? [embedSectionSx, { mt: 0, mb: 1 }] : { ...eyebrowSx, mx: 0.25, mb: 1.25 }}>{view === 'week' ? weekSummary : selectedDaySummary}</Box>
          ) : (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5 }}>
              <IconButton aria-label={view === 'week' ? 'Previous week' : 'Previous day'} onClick={() => step(-1)} sx={{ width: 44, height: 44, border: '1px solid', borderColor: 'divider' }}>
                <ChevronLeftIcon />
              </IconButton>
              <IconButton aria-label={view === 'week' ? 'Next week' : 'Next day'} onClick={() => step(1)} sx={{ width: 44, height: 44, border: '1px solid', borderColor: 'divider' }}>
                <ChevronRightIcon />
              </IconButton>
              <Box component="h2" sx={{ flex: 1, m: 0, ml: 0.75, fontFamily: SERIF_FONT, fontWeight: 600, fontSize: 26, lineHeight: 1.1 }}>
                {view === 'week' ? weekTitle(weekStart) : `${fullDayLabel(viewSelectedDate)}, ${viewSelectedDate.getFullYear()}`}
              </Box>
              <Box component="span" sx={{ fontSize: 13, color: 'text.secondary' }}>
                {view === 'week' ? weekSummary : selectedDaySummary}
              </Box>
            </Box>
          )}
          <ScheduleTimeGrid
            days={viewDays}
            events={scheduleEvents}
            holidays={holidays}
            kindFor={kindFor}
            titleFor={titleFor}
            monoTitle={monoTitle}
            selectedKey={selectedKey}
            onSelect={(e) => setPickedKey(eventKey(e))}
            canDrag={isEditableEvent}
            onMove={isPhone ? undefined : handleEventReschedule}
            showDayHeader={view === 'week'}
            hourPx={isPhone ? 56 : 48}
            now={now}
            minColumnWidth={isPhone && view === 'week' ? 120 : 0}
          />
        </Box>
      </Box>

      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        {!isPhone && (
          <MiniMonth
            month={miniMonth}
            onMonthChange={setMiniMonth}
            rangeStart={rangeFrom}
            rangeEnd={addDays(rangeTo, -1)}
            today={now}
            dotFor={dotFor}
            onPick={goTo}
          />
        )}
        <ScheduleSidePanel
          event={selected}
          kind={selected ? kindFor(selected) : null}
          title={selected ? titleFor(selected) : ''}
          monoTitle={selected ? monoTitle(selected) : false}
          canModify={selected ? isEditableEvent(selected) : false}
          canDrag={!isPhone}
          flat={embedded}
          onDetails={() => { if (selected) sheet.open(`/admin/bookings/${selected.id}`); }}
          onReschedule={() => { if (selected) sheet.open(`/admin/bookings/${selected.id}`, { openReschedule: true }); }}
          onEdit={() => { if (selected) openEditFor(toSelectedEvent(selected)); }}
          onDelete={() => { if (selected) openDeleteFor(selected.id); }}
        />
        {!isPhone && (
          <Box component="section" aria-label="Upcoming holidays" sx={{ ...card, p: 1.75 }}>
            <Box component="h2" sx={{ m: 0, mb: 0.5, fontFamily: SERIF_FONT, fontWeight: 600, fontSize: 22, lineHeight: 1.1 }}>
              Upcoming holidays
            </Box>
            {upcomingHolidays.length > 0 ? (
              upcomingHolidays.map((holiday, i) => {
                const day = localDate(holiday.date);
                return (
                  <Box key={`${holiday.date}-${holiday.localName}`} sx={{ display: 'grid', gap: '1px', py: 1.125, borderTop: i ? '1px solid' : 0, borderColor: 'divider' }}>
                    <Box sx={{ ...eyebrowSx, display: 'flex', justifyContent: 'space-between', gap: 1, letterSpacing: '0.06em' }}>
                      <span>{shortDayLabel(day)}</span>
                      <span>{relativeDays(dayDiff(day, now))}</span>
                    </Box>
                    <Box sx={{ fontSize: 14 }}>{holiday.localName}</Box>
                  </Box>
                );
              })
            ) : (
              <Box sx={{ fontSize: 14, color: 'text.secondary' }}>No upcoming holidays in the next period</Box>
            )}
          </Box>
        )}
      </Box>
    </Box>
  );

  return (
    // Outer chrome (wrapper/container/header/button/card) is themed via MUI `sx`
    // rather than the shared LawyerCalendar.module.css classes — that CSS module is
    // still hardcoded-hex and shared with AdminCalendar.tsx (widening or re-theming
    // those classes directly would also change that unrelated page). The module's
    // modal/form classes are untouched and still used below for the Create/Edit modal.
    //
    // Natural page flow, not a forced-height/internal-scroll container: an earlier
    // pass pinned this to exactly one viewport so a page-level legend (since removed
    // as a redundant duplicate of LawyerMonthGrid's own legend) wouldn't scroll off
    // screen. With that legend gone there's nothing left that needs the whole month
    // grid + day rail to share one scrollbar — that was also dragging the Holidays
    // card along with it on any scroll. Only LawyerDayDetailRail's own event list
    // (capped at maxHeight:360) scrolls on its own now; everything else just grows
    // to its natural content height, and the page scrolls normally if it's tall.
    <Box sx={{ bgcolor: 'background.default', minHeight: '100vh' }}>
      <Box sx={{ maxWidth: '90rem', mx: 'auto', px: { xs: 2, sm: 3 }, py: { xs: 2, sm: 2.5 } }}>
        <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', mb: 2, flexWrap: 'wrap', gap: 1.5 }}>
          <Box sx={{ display: 'grid', gap: 0.25, minWidth: 0 }}>
            <Box sx={embedded ? [embedSubSx, { mt: 0 }] : eyebrowSx}>{phoneDay ? `Schedule · ${monthTitle(viewSelectedDate)}` : 'My calendar'}</Box>
            <Typography component="h1" sx={{ m: 0, fontFamily: SERIF_FONT, fontWeight: 600, fontSize: { xs: 30, md: 36 }, lineHeight: 1.1, color: 'text.primary' }}>
              {phoneDay ? dayTitle(viewSelectedDate) : 'Schedule'}
            </Typography>
            {nostrSyncing && (
              <Box
                role="status"
                component="span"
                sx={{ justifySelf: 'start', mt: 0.5, fontFamily: MONO_FONT, fontSize: 11, fontWeight: 500, px: 1.125, py: '3px', borderRadius: 999, border: '1px solid currentColor', color: 'info.main' }}
              >
                Syncing notes from Nostr…
              </Box>
            )}
          </Box>
          <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, flex: isPhone ? '1 1 100%' : '0 1 auto' }}>
            <Box
              role="group"
              aria-label="View"
              sx={embedded
                ? { display: 'flex', gap: 1, flex: '1 1 100%' }
                : { display: 'grid', gridAutoFlow: 'column', gridAutoColumns: '1fr', p: '3px', ...card, flex: isPhone ? '1 1 0' : '0 0 auto' }}
            >
              {(['day', 'week', 'month'] as const).map((v) => embedded ? (
                <Button key={v} aria-pressed={view === v} onClick={() => setView(v)} sx={[embedFilterSx(view === v), { flex: 1 }]}>
                  {VIEW_LABEL[v]}
                </Button>
              ) : (
                <Box
                  key={v}
                  component="button"
                  type="button"
                  aria-pressed={view === v}
                  onClick={() => setView(v)}
                  sx={{
                    height: 38, px: 2, border: 0, borderRadius: '6px', font: 'inherit', fontSize: 14, cursor: 'pointer',
                    bgcolor: view === v ? 'brand.surface2' : 'transparent',
                    color: view === v ? 'text.primary' : 'text.secondary',
                    fontWeight: view === v ? 600 : 400,
                  }}
                >
                  {VIEW_LABEL[v]}
                </Box>
              ))}
            </Box>
            <Button variant="outlined" onClick={() => goTo(new Date())} sx={actionSx}>
              Today
            </Button>
            <Button variant="outlined" startIcon={<EventAvailableIcon />} onClick={() => setCalendarsOpen(true)} sx={actionSx}>
              Add calendar
            </Button>
            <Button variant="contained" startIcon={<AddIcon />} onClick={() => openCreateModalFor(viewSelectedDate)} sx={actionSx}>
              New event
            </Button>
          </Box>
        </Box>

        {loading ? (
          <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 3, boxShadow: 1, p: 3, mb: 3 }}>
            Loading calendar...
          </Box>
        ) : view === 'month' ? (
          // Two-column body — month grid + 320px day rail — per the Lawyer View brief's
          // §4 Schedule tab spec. Purpose-built (LawyerMonthGrid), deliberately not the
          // shared AppCalendar widget, which other consumers keep with their own specs.
          // No scroll container here — LawyerDayDetailRail's own event list is the
          // only thing that scrolls internally. alignItems:'stretch' (grid's default,
          // set explicitly since it was previously overridden to 'start') lets
          // LawyerMonthGrid grow to match the right column's (rail + Holidays box)
          // real height instead of sitting shorter than it — its own day-cell grid
          // absorbs the extra space via flex:1 + gridAutoRows:'1fr'.
          <Box
            sx={{
              display: 'grid',
              gridTemplateColumns: { xs: '1fr', md: 'minmax(0, 1fr) 320px' },
              gap: 2,
              alignItems: 'stretch',
              mb: 1.5,
            }}
          >
            <LawyerMonthGrid
              events={events}
              holidays={holidays}
              selectedDate={viewSelectedDate}
              onSelectDate={goTo}
              onEventClick={handleEventClick}
              onViewMonthChange={handleViewMonthChange}
              onEventReschedule={handleEventReschedule}
              canModifyEvent={isEditableEvent}
            />
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <LawyerDayDetailRail
                selectedDate={viewSelectedDate}
                events={events}
                holidays={holidays}
                onEventClick={handleEventClick}
              />

              {/* Real upcoming holidays — kept next to the calendar they actually block. */}
              <Box sx={{ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 3, boxShadow: 1, p: '18px' }}>
                <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: '1.2rem', mb: 1.5 }}>
                  Upcoming Holidays
                </Typography>
                {upcomingHolidays.length > 0 ? (
                  upcomingHolidays.map((holiday) => (
                    <Typography key={`${holiday.date}-${holiday.localName}`} variant="body2" color="text.primary" sx={{ mb: 1 }}>
                      {new Date(holiday.date).toLocaleDateString()} — {holiday.localName}
                    </Typography>
                  ))
                ) : (
                  <Typography variant="body2" color="text.secondary">
                    No upcoming holidays in the next period
                  </Typography>
                )}
              </Box>
            </Box>
          </Box>
        ) : (
          weekDayLayout
        )}

        {/* Event Detail Modal — what clicking any event now opens */}
        {selectedEvent && (
          <EventDetailModal
            open
            title={selectedEvent.title}
            description={selectedEvent.description}
            start={selectedEvent.start}
            end={selectedEvent.end}
            meta={selectedEvent.status === 'booked' ? bookedEventMeta(bookedContext(selectedEvent.eventId)) : [
              {
                label: 'Type',
                value:
                  selectedEvent.eventType === 'note'
                    ? 'Personal Note'
                    : selectedEvent.eventType === 'external'
                      ? 'From your connected calendar'
                      : 'Unavailable',
              },
              {
                // The backend's `status` field is booking-machinery, not a user-facing label —
                // both 'unavailable' and 'note' event_types report status: "unavailable" there,
                // which previously rendered as a contradictory second "Status: Unavailable" row
                // on personal notes (which don't block booking at all). Derive booking impact
                // from event_type instead of echoing that raw field.
                label: 'Blocks booking',
                value: selectedEvent.eventType === 'note' ? 'No — visible to you only' : 'Yes',
              },
            ]}
            onEdit={selectedEvent.canModify ? handleEditSelected : undefined}
            onDelete={selectedEvent.canModify ? handleDeleteSelected : undefined}
            onClose={() => setSelectedEvent(null)}
          />
        )}

        {/* Add Availability Modal */}
        {showAddModal && (
          <div className={styles.modalOverlay} onClick={() => {
            setShowAddModal(false);
            resetModalState();
          }}>
            <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
              <h3 className={styles.modalTitle}>{editingEventId !== null ? 'Edit Event' : 'Create Event'}</h3>

              <div className={styles.formGroup}>
                <label className={styles.label}>Title</label>
                <input
                  type="text"
                  className={styles.input}
                  value={eventTitle}
                  maxLength={120}
                  placeholder={eventType === 'note' ? 'Personal Note' : 'Unavailable'}
                  onChange={(e) => setEventTitle(e.target.value)}
                />
              </div>

              <div className={styles.formGroup}>
                <label className={styles.label}>Description</label>
                <textarea
                  className={styles.input}
                  value={eventDescription}
                  rows={3}
                  maxLength={2000}
                  placeholder="Optional details shown when you open this event"
                  onChange={(e) => setEventDescription(e.target.value)}
                />
              </div>

              <div className={styles.formGroup}>
                <label className={styles.label}>Event Type</label>
                <select
                  className={styles.input}
                  value={eventType}
                  onChange={(e) => setEventType(e.target.value as 'unavailable' | 'note')}
                >
                  <option value="unavailable">Mark Unavailable</option>
                  <option value="note">Personal Note</option>
                </select>
              </div>

              <div className={styles.formGroup}>
                <label className={styles.label}>Start Date</label>
                <input
                  type="date"
                  className={styles.input}
                  value={selectedStartDate ? `${String(selectedStartDate.getFullYear()).padStart(4, '0')}-${String(selectedStartDate.getMonth() + 1).padStart(2, '0')}-${String(selectedStartDate.getDate()).padStart(2, '0')}` : ''}
                  onChange={(e) => {
                    if (e.target.value) {
                      const [year, month, day] = e.target.value.split('-').map(Number);
                      const newDate = new Date(year, month - 1, day);
                      setSelectedStartDate(newDate);
                      // If end date isn't set yet, default it to the start date
                      if (!selectedEndDate) {
                        setSelectedEndDate(newDate);
                      }
                    }
                  }}
                />
              </div>

              <div className={styles.formGroup}>
                <label className={styles.label}>End Date</label>
                <input
                  type="date"
                  className={styles.input}
                  value={selectedEndDate ? `${String(selectedEndDate.getFullYear()).padStart(4, '0')}-${String(selectedEndDate.getMonth() + 1).padStart(2, '0')}-${String(selectedEndDate.getDate()).padStart(2, '0')}` : ''}
                  onChange={(e) => {
                    if (e.target.value) {
                      const [year, month, day] = e.target.value.split('-').map(Number);
                      const newDate = new Date(year, month - 1, day);
                      setSelectedEndDate(newDate);
                    }
                  }}
                />
              </div>

              {/* Whole Day Checkbox */}
              <div className={styles.formGroup}>
                <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={isWholeDay}
                    onChange={(e) => setIsWholeDay(e.target.checked)}
                    style={{ cursor: 'pointer', width: '16px', height: '16px' }}
                  />
                  <span>Mark entire day as unavailable</span>
                </label>
              </div>

              {/* Time Inputs - Only show if not whole day */}
              {!isWholeDay && (
                <>
                  {/* Start Time */}
                  <div className={styles.formGroup}>
                    <label className={styles.label}>Start Time</label>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <input
                        type="number"
                        min="1"
                        max="12"
                        value={startHour}
                        onChange={(e) => {
                          const val = e.target.value;
                          setStartHour(val === "" ? "" : val);
                        }}
                        onBlur={() => {
                          if (startHour !== "") {
                            setStartHour(startHour.padStart(2, '0'));
                          }
                        }}
                        style={{
                          width: '60px',
                          padding: '8px',
                          fontSize: '14px',
                          border: fieldBorder,
                          borderRadius: '4px',
                          textAlign: 'center'
                        }}
                        placeholder="HH"
                      />
                      <span style={{ fontSize: '18px', fontWeight: 'bold' }}>:</span>
                      <input
                        type="number"
                        min="0"
                        max="59"
                        value={startMinute}
                        onChange={(e) => {
                          const val = e.target.value;
                          setStartMinute(val === "" ? "" : val);
                        }}
                        onBlur={() => {
                          if (startMinute !== "") {
                            setStartMinute(startMinute.padStart(2, '0'));
                          }
                        }}
                        style={{
                          width: '60px',
                          padding: '8px',
                          fontSize: '14px',
                          border: fieldBorder,
                          borderRadius: '4px',
                          textAlign: 'center'
                        }}
                        placeholder="MM"
                      />
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          onClick={() => setStartPeriod('AM')}
                          style={periodBtn(startPeriod === 'AM')}
                        >
                          AM
                        </button>
                        <button
                          onClick={() => setStartPeriod('PM')}
                          style={periodBtn(startPeriod === 'PM')}
                        >
                          PM
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* End Time */}
                  <div className={styles.formGroup}>
                    <label className={styles.label}>End Time</label>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <input
                        type="number"
                        min="1"
                        max="12"
                        value={endHour}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEndHour(val === "" ? "" : val);
                        }}
                        onBlur={() => {
                          if (endHour !== "") {
                            setEndHour(endHour.padStart(2, '0'));
                          }
                        }}
                        style={{
                          width: '60px',
                          padding: '8px',
                          fontSize: '14px',
                          border: fieldBorder,
                          borderRadius: '4px',
                          textAlign: 'center'
                        }}
                        placeholder="HH"
                      />
                      <span style={{ fontSize: '18px', fontWeight: 'bold' }}>:</span>
                      <input
                        type="number"
                        min="0"
                        max="59"
                        value={endMinute}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEndMinute(val === "" ? "" : val);
                        }}
                        onBlur={() => {
                          if (endMinute !== "") {
                            setEndMinute(endMinute.padStart(2, '0'));
                          }
                        }}
                        style={{
                          width: '60px',
                          padding: '8px',
                          fontSize: '14px',
                          border: fieldBorder,
                          borderRadius: '4px',
                          textAlign: 'center'
                        }}
                        placeholder="MM"
                      />
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          onClick={() => setEndPeriod('AM')}
                          style={periodBtn(endPeriod === 'AM')}
                        >
                          AM
                        </button>
                        <button
                          onClick={() => setEndPeriod('PM')}
                          style={periodBtn(endPeriod === 'PM')}
                        >
                          PM
                        </button>
                      </div>
                    </div>
                  </div>
                </>
              )}

              <div className={styles.modalActions}>
                <button
                  className={styles.cancelButton}
                  onClick={() => {
                    setShowAddModal(false);
                    resetModalState();
                  }}
                >
                  Cancel
                </button>
                <button
                  className={styles.submitButton}
                  onClick={handleAddUnavailable}
                  disabled={!selectedStartDate || !selectedEndDate}
                >
                  {editingEventId !== null ? 'Save Changes' : 'Create Event'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Delete Confirmation Modal */}
        {showDeleteModal && (
          <div className={styles.modalOverlay} onClick={() => setShowDeleteModal(false)}>
            <div className={styles.modal} onClick={(e) => e.stopPropagation()}>
              <h3 className={styles.modalTitle}>Cancel Unavailable Slot</h3>
              <p style={{ marginBottom: '20px' }}>
                Are you sure you want to cancel this unavailable slot? This action will mark it as cancelled and it will no longer appear on your calendar.
              </p>
              <div className={styles.modalActions}>
                <button
                  className={styles.cancelButton}
                  onClick={() => {
                    setShowDeleteModal(false);
                    setDeleteTargetId(null);
                  }}
                >
                  Keep
                </button>
                <button
                  className={styles.submitButton}
                  onClick={handleConfirmDelete}
                  style={{ backgroundColor: theme.palette.error.main }}
                >
                  Cancel Slot
                </button>
              </div>
            </div>
          </div>
        )}

        {sheet.element}

        <ConnectedCalendarsDialog
          open={calendarsOpen}
          onClose={() => {
            setCalendarsOpen(false);
            void reloadRef.current();
          }}
          onChange={() => void reloadRef.current()}
        />
      </Box>
    </Box>
  );
};

export default LawyerCalendar;
