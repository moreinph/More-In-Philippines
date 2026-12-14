import { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Typography, IconButton, alpha } from '@mui/material';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import type { CalendarEvent } from './NostrCalendar';
import { useIsEmbedded } from '../../../hooks/useAppNavigate';
import type { PublicHoliday } from '../../Calendar/holidays';

function holidayOn(date: Date, holidays: PublicHoliday[]): PublicHoliday | undefined {
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return holidays.find((h) => h.date === iso);
}

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

type Tone = 'sage' | 'muted' | 'cerulean';

function toneColor(tone: Tone) {
  return tone === 'sage' ? 'success.main' : tone === 'cerulean' ? 'info.main' : 'text.disabled';
}

/**
 * Real per-event tone, per the Lawyer View brief's chip-tone language —
 * adapted to this page's *actual* data model (booked / unavailable / note),
 * not the brief's Home-tab-specific ready/request/completed states, which
 * this raw calendar endpoint has no concept of at all.
 */
function eventTone(e: CalendarEvent): Tone {
  if (e.status === 'booked') return 'sage';
  if (e.event_type === 'note') return 'cerulean';
  return 'muted';
}

function eventLabel(e: CalendarEvent): string {
  // No client name is available from this endpoint (confirmed — only
  // client_id, no npub/name join here, unlike the enriched booking-requests
  // endpoint) — per the data-availability rule, drop the name rather than
  // fabricate or guess it. Fall back to the real reason text, or a bare
  // status word.
  if (e.status === 'booked') return 'Booked';
  // `title` first, like the week view: a synced calendar's rows carry only a title.
  return e.title || e.reason || (e.event_type === 'note' ? 'Note' : 'Unavailable');
}

function isSameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function startOfMonth(d: Date) { return new Date(d.getFullYear(), d.getMonth(), 1); }

/**
 * Purpose-built month grid for the Lawyer Schedule tab, per the Lawyer View
 * brief's §4 spec — a different design than the Client booking flow's
 * MiniCalendar (unclamped nav, rows padded to a multiple of 7 rather than a
 * fixed 6, ≤2 event chips + "+N more" per day, a 3-tone legend). Not a
 * reskin of the shared AppCalendar widget, which stays untouched and is
 * still used by 4+ other consumers with their own specs.
 */
export default function LawyerMonthGrid({
  events,
  holidays,
  selectedDate,
  onSelectDate,
  onEventClick,
  onViewMonthChange,
  onEventReschedule,
  canModifyEvent,
}: {
  events: CalendarEvent[];
  /** Real public-holiday data (useHolidays) — same source the old AppCalendar-based view showed. */
  holidays: PublicHoliday[];
  selectedDate: Date;
  onSelectDate: (date: Date) => void;
  /** Fires for a real event chip click — LawyerCalendar.tsx decides delete-eligibility. */
  onEventClick: (event: CalendarEvent) => void;
  /** Fires whenever the visible month changes — mount and both chevrons — so the
   *  parent's holiday fetch can cover a newly-navigated-to year. Without this,
   *  the only signal the parent had was `onSelectDate`, which never fires from
   *  chevron navigation alone (clicking a chevron does not select a day). */
  onViewMonthChange?: (month: Date) => void;
  /** Fires when a draggable event chip is dropped on a different day — same
   *  time-of-day and duration, just a new date. Absent means dragging is off. */
  onEventReschedule?: (event: CalendarEvent, newDate: Date) => void;
  /** Same editability rule LawyerCalendar.tsx already applies to click-to-edit —
   *  reused here rather than re-deriving it, so drag and click never disagree
   *  about which events the lawyer can actually move. */
  canModifyEvent: (event: CalendarEvent) => boolean;
}) {
  const embedded = useIsEmbedded();
  const [viewMonth, setViewMonth] = useState(() => startOfMonth(selectedDate));
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const draggedEventRef = useRef<CalendarEvent | null>(null);

  useEffect(() => {
    onViewMonthChange?.(viewMonth);
  }, [viewMonth, onViewMonthChange]);

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const e of events) {
      const d = new Date(e.start_time);
      const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      const list = map.get(key) ?? [];
      list.push(e);
      map.set(key, list);
    }
    return map;
  }, [events]);

  const firstWeekday = startOfMonth(viewMonth).getDay();
  const daysInMonth = new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 0).getDate();
  // Pad to a multiple of 7 (variable row count) — not a fixed 6 rows, unlike
  // the Client View MiniCalendar's always-42-cell spec. Different design.
  const totalCells = Math.ceil((firstWeekday + daysInMonth) / 7) * 7;

  const cells = Array.from({ length: totalCells }, (_, i) => {
    const dayNum = i - firstWeekday + 1;
    if (dayNum < 1 || dayNum > daysInMonth) return null;
    return new Date(viewMonth.getFullYear(), viewMonth.getMonth(), dayNum);
  });

  const today = new Date();

  return (
    // height: '100%' + this being a grid item in a `stretch`-aligned row
    // (LawyerCalendar.tsx) lets the calendar grow to match the right column's
    // (day rail + Holidays box) real height, rather than sitting shorter than it —
    // the day-cell grid below is what actually absorbs the extra space.
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 3, boxShadow: 1, p: { xs: 1.5, sm: 2 } }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1.5, flexShrink: 0 }}>
        <IconButton
          onClick={() => setViewMonth((m) => new Date(m.getFullYear(), m.getMonth() - 1, 1))}
          sx={{ width: 38, height: 38, borderRadius: 1.5, ...(!embedded && { border: '1px solid', borderColor: 'divider' }) }}
        >
          <ChevronLeftIcon fontSize="small" />
        </IconButton>
        <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: '1.7rem', letterSpacing: '0.04em' }}>
          {viewMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
        </Typography>
        <IconButton
          onClick={() => setViewMonth((m) => new Date(m.getFullYear(), m.getMonth() + 1, 1))}
          sx={{ width: 38, height: 38, borderRadius: 1.5, ...(!embedded && { border: '1px solid', borderColor: 'divider' }) }}
        >
          <ChevronRightIcon fontSize="small" />
        </IconButton>
      </Box>

      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 0.75, mb: 0.75, flexShrink: 0 }}>
        {WEEKDAY_LABELS.map((wd) => (
          <Typography key={wd} align="center" variant="caption" color="text.disabled" sx={{ textTransform: 'uppercase', letterSpacing: '0.1em', fontSize: '0.7rem' }}>
            {wd}
          </Typography>
        ))}
      </Box>

      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gridAutoRows: '1fr', gap: 0.75, flex: 1 }}>
        {cells.map((date, i) => {
          if (!date) return <Box key={i} sx={{ minHeight: 78 }} />;

          const isWeekend = date.getDay() === 0 || date.getDay() === 6;
          const isToday = isSameDay(date, today);
          const isSelected = isSameDay(date, selectedDate);
          const holiday = holidayOn(date, holidays);
          const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
          const dayEvents = eventsByDay.get(key) ?? [];
          const visibleEvents = dayEvents.slice(0, 2);
          const overflowCount = dayEvents.length - visibleEvents.length;

          const isDragOver = dragOverKey === key;

          return (
            <Box
              key={i}
              onClick={() => onSelectDate(date)}
              onDragOver={(e) => {
                if (!draggedEventRef.current) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (dragOverKey !== key) setDragOverKey(key);
              }}
              onDragLeave={() => setDragOverKey((k) => (k === key ? null : k))}
              onDrop={(e) => {
                e.preventDefault();
                const dragged = draggedEventRef.current;
                draggedEventRef.current = null;
                setDragOverKey(null);
                if (!dragged) return;
                if (isSameDay(new Date(dragged.start_time), date)) return;
                onEventReschedule?.(dragged, date);
              }}
              title={holiday?.localName}
              sx={{
                minHeight: 78,
                // Grid items default to min-width/min-height: auto, so an
                // unbreakable child (white-space: nowrap holiday/event text)
                // can force this cell — and the whole 7-column track it sits
                // in — to grow past its intended 1fr share instead of
                // respecting overflow/ellipsis. minWidth: 0 overrides that,
                // so long holiday names truncate inside the cell instead of
                // distorting the grid.
                minWidth: 0,
                overflow: 'hidden',
                borderRadius: 2,
                p: '6px 8px',
                display: 'flex',
                flexDirection: 'column',
                gap: 0.4,
                cursor: 'pointer',
                // Real, mode-aware color instead of the near-invisible default
                // `action.hover` (~4% black in light mode) — `brand.band` is a
                // warm parchment tint in light mode and only a touch lighter
                // than the card in dark mode, so it adds color without
                // making dark mode any more saturated.
                bgcolor: isSelected
                  ? (t) => alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.08 : 0.14)
                  : isWeekend ? 'transparent' : 'brand.band',
                border: '1px solid',
                borderStyle: isDragOver ? 'dashed' : 'solid',
                borderColor: isDragOver ? 'primary.main' : isSelected ? 'primary.main' : holiday ? 'warning.main' : 'divider',
                opacity: isWeekend ? 0.55 : 1,
              }}
            >
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                {holiday && (
                  <Box sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: 'warning.main', ml: 0.25 }} />
                )}
                <Box
                  sx={{
                    ml: 'auto',
                    width: 22,
                    height: 22,
                    borderRadius: '50%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '0.85rem',
                    fontWeight: isToday ? 600 : 400,
                    bgcolor: isToday ? 'primary.main' : 'transparent',
                    color: isToday ? 'primary.contrastText' : 'text.secondary',
                  }}
                >
                  {date.getDate()}
                </Box>
              </Box>

              {holiday && (
                <Box
                  title={holiday.localName}
                  sx={{
                    fontSize: '0.68rem',
                    fontWeight: 600,
                    bgcolor: (t) => alpha(t.palette.warning.main, t.palette.mode === 'dark' ? 0.22 : 0.16),
                    border: '1px solid',
                    borderColor: 'warning.main',
                    borderRadius: 1,
                    px: 0.75,
                    py: '4px',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    color: 'text.primary',
                  }}
                >
                  {holiday.localName}
                </Box>
              )}

              {visibleEvents.map((e) => {
                const draggableEvent = canModifyEvent(e);
                return (
                <Box
                  key={e.id}
                  draggable={draggableEvent}
                  onDragStart={(ev) => {
                    if (!draggableEvent) return;
                    draggedEventRef.current = e;
                    ev.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragEnd={() => { draggedEventRef.current = null; setDragOverKey(null); }}
                  title={`${eventLabel(e)} · ${new Date(e.start_time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
                  onClick={(ev) => { ev.stopPropagation(); onEventClick(e); }}
                  sx={{
                    fontSize: '0.68rem',
                    bgcolor: 'background.paper',
                    border: '1px solid',
                    borderLeftWidth: 3,
                    borderColor: 'divider',
                    borderLeftColor: toneColor(eventTone(e)),
                    borderRadius: 1,
                    px: 0.75,
                    py: '4px',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    color: 'text.primary',
                    cursor: draggableEvent ? 'grab' : 'pointer',
                  }}
                >
                  {new Date(e.start_time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} {eventLabel(e)}
                </Box>
                );
              })}
              {overflowCount > 0 && (
                <Typography variant="caption" color="text.disabled" sx={{ fontSize: '0.64rem', pl: 0.5 }}>
                  +{overflowCount} more
                </Typography>
              )}
            </Box>
          );
        })}
      </Box>

      <Box sx={{ display: 'flex', gap: 3, flexWrap: 'wrap', alignItems: 'center', mt: 1.5, pt: 1.25, borderTop: '1px solid', borderColor: 'divider', flexShrink: 0 }}>
        {([
          { label: 'Booked', tone: 'sage' as Tone },
          { label: 'Unavailable', tone: 'muted' as Tone },
          { label: 'Note', tone: 'cerulean' as Tone },
        ]).map(({ label, tone }) => (
          <Box key={label} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Box sx={{ width: 12, height: 12, borderRadius: 0.75, bgcolor: toneColor(tone) }} />
            <Typography variant="body2" color="text.secondary">{label}</Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

/**
 * Sticky day-detail panel for the Lawyer Schedule tab, per the brief's §4
 * spec — lists the selected day's real events (same data LawyerMonthGrid
 * uses, same tone/label rules, kept in this one file since the two are only
 * ever used together and would otherwise duplicate that logic). The brief's
 * "PENDING" row treatment is deliberately NOT reproduced here:
 * pending/unconfirmed-request status lives on a different endpoint entirely
 * (/db_api/lawyer_bookings' attorney_confirmed flag, surfaced on the Home
 * tab's Requests rail) — this raw calendar feed has no such field, so
 * faking a pending state here would be fabricating data this page doesn't
 * actually have.
 */
export function LawyerDayDetailRail({
  selectedDate,
  events,
  holidays,
  onEventClick,
}: {
  selectedDate: Date;
  events: CalendarEvent[];
  /** Real public-holiday data (useHolidays) — shown as an all-day entry, same source LawyerMonthGrid uses. */
  holidays: PublicHoliday[];
  onEventClick: (event: CalendarEvent) => void;
}) {
  const dayEvents = events
    .filter((e) => isSameDay(new Date(e.start_time), selectedDate))
    .sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime());
  const holiday = holidayOn(selectedDate, holidays);

  return (
    // Not position:sticky — a sticky rail combined with an unbounded-height events
    // list was what previously let this card grow tall enough to paint over the
    // Holidays card below it on a busy day; the event list is capped instead (below).
    <Box
      sx={{
        bgcolor: 'background.paper',
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: 3,
        boxShadow: 1,
        p: '14px 16px 16px',
      }}
    >
      <Typography sx={{ fontFamily: '"Cormorant Garamond", serif', fontWeight: 500, fontSize: '1.45rem' }}>
        {selectedDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
      </Typography>
      <Typography variant="caption" color="text.disabled" sx={{ display: 'block', mt: 0.5 }}>
        {dayEvents.length} consultation{dayEvents.length === 1 ? '' : 's'}
      </Typography>

      {/* Fixed-size once the day's event list is long enough to need it, rather than
          letting the card grow without bound — this is what was overlapping the
          Holidays card below on busy days. */}
      <Box
        sx={{
          mt: 2,
          display: 'flex',
          flexDirection: 'column',
          gap: 1.25,
          maxHeight: 360,
          overflowY: 'auto',
          pr: 0.5,
          // Themed scrollbar — Firefox via scrollbar-width/-color, Chromium/Safari
          // via the ::-webkit-scrollbar pseudo-elements (no standard property covers
          // both). A thin, low-contrast thumb that only darkens on hover, rather than
          // the browser's default full-saturation scrollbar clashing with the theme.
          scrollbarWidth: 'thin',
          scrollbarColor: (t) => `${alpha(t.palette.text.primary, 0.22)} transparent`,
          '&::-webkit-scrollbar': { width: 6 },
          '&::-webkit-scrollbar-track': { background: 'transparent' },
          '&::-webkit-scrollbar-thumb': {
            backgroundColor: (t) => alpha(t.palette.text.primary, 0.22),
            borderRadius: 3,
          },
          '&::-webkit-scrollbar-thumb:hover': {
            backgroundColor: (t) => alpha(t.palette.text.primary, 0.36),
          },
        }}
      >
        {holiday && (
          <Box
            sx={{
              bgcolor: (t) => alpha(t.palette.warning.main, t.palette.mode === 'dark' ? 0.22 : 0.16),
              borderLeft: '3px solid',
              borderColor: 'warning.main',
              borderRadius: 1,
              p: '10px 12px',
              display: 'flex',
              alignItems: 'center',
              gap: 1.25,
            }}
          >
            <Typography variant="caption" color="text.secondary" sx={{ minWidth: 52 }}>
              All day
            </Typography>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
                {holiday.localName}
              </Typography>
            </Box>
            <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: 'warning.main', flexShrink: 0 }} />
          </Box>
        )}
        {dayEvents.length === 0 ? (
          <Typography variant="body2" color="text.disabled" sx={{ py: 1.75 }}>
            No consultations this day.
          </Typography>
        ) : (
          dayEvents.map((e) => (
            <Box
              key={e.id}
              onClick={() => onEventClick(e)}
              sx={{
                bgcolor: 'brand.band',
                borderLeft: '3px solid',
                borderColor: toneColor(eventTone(e)),
                borderRadius: 1,
                p: '10px 12px',
                display: 'flex',
                alignItems: 'center',
                gap: 1.25,
                cursor: 'pointer',
              }}
            >
              <Typography variant="caption" color="text.secondary" sx={{ minWidth: 52 }}>
                {new Date(e.start_time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
              </Typography>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
                  {eventLabel(e)}
                </Typography>
              </Box>
              <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: toneColor(eventTone(e)), flexShrink: 0 }} />
            </Box>
          ))
        )}
      </Box>
    </Box>
  );
}
