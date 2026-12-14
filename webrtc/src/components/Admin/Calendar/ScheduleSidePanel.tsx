// The card beside the lawyer's week that shows the block they clicked: who or what it is,
// when, how long, and what they can do about it. A booked consultation offers Details, plus
// Reschedule until it starts, and their own unavailable time or note offers Edit and Delete. When
// Details or Reschedule does nothing, or Edit/Delete appear on a client's booking, look here.

import { Box, Button } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import PersonOutlinedIcon from '@mui/icons-material/PersonOutlined';
import CalendarMonthOutlinedIcon from '@mui/icons-material/CalendarMonthOutlined';
import type { CalendarEvent } from './NostrCalendar';
import { KIND_LABEL, durationLabel, fullDayLabel, shortDayLabel, timeRange, type ScheduleKind } from './scheduleWeek';
import { MONO_FONT, SERIF_FONT, kindLook } from './scheduleLook';

function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('');
}

export default function ScheduleSidePanel({
  event,
  kind,
  title,
  monoTitle,
  canModify,
  canDrag,
  onDetails,
  onReschedule,
  onEdit,
  onDelete,
  flat = false,
}: {
  event: CalendarEvent | null;
  kind: ScheduleKind | null;
  title: string;
  monoTitle: boolean;
  canModify: boolean;
  /** Only the week view can drag; the hint is dropped where it would be a lie. */
  canDrag: boolean;
  onDetails: () => void;
  /** Opens the booking with the reschedule picker up; offered on a booked block until it starts. */
  onReschedule: () => void;
  onEdit: () => void;
  onDelete: () => void;
  flat?: boolean;
}) {
  const theme = useTheme();
  // `flat`: inside the app, a section under a heading like the phone app's, not a bordered box.
  const card = flat
    ? ({ pt: 1 } as const)
    : ({ bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: '8px', p: 1.75 } as const);

  if (!event || !kind) {
    return (
      <Box component="section" aria-label="Selected" sx={{ ...card, color: 'text.secondary', fontSize: 14 }}>
        Pick an item on the calendar to see it here.
      </Box>
    );
  }

  const start = new Date(event.start_time);
  const end = new Date(event.end_time);
  const look = kindLook(theme, kind);
  const person = kind === 'booked';
  const minutes = Math.round((end.getTime() - start.getTime()) / 60_000);

  const rows: { k: string; v: string }[] = [
    { k: 'Date', v: fullDayLabel(start) },
    { k: 'Time', v: timeRange(start, end) },
    { k: 'Length', v: durationLabel(minutes) },
  ];
  if (person) rows.push({ k: 'Type', v: 'Consultation' });
  else rows.push({ k: 'Bookings', v: kind === 'note' ? 'Not blocked' : 'Blocked' });

  let note: string | null = null;
  if (kind === 'booked') note = 'Booked through MoreInLaw. Details opens the booking.';
  else if (kind === 'note') note = 'Only you see this. It does not block bookings.';
  else if (event.event_type === 'external') note = 'From your connected calendar. Clients cannot book you during this time. Change it in that calendar.';
  else if (kind === 'unavailable') note = canModify ? 'Clients cannot book you during this time.' : 'Synced from your Nostr calendar.';
  if (note && canModify && canDrag) note += ' Drag it on the week to move it.';

  const actionSx = { height: 44, borderRadius: '6px', textTransform: 'none', fontWeight: 600, fontSize: 15 } as const;

  return (
    <Box component="section" aria-label="Selected" sx={{ ...card, display: 'grid', gap: 1.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
        <Box
          sx={{
            width: 46, height: 46, flex: 'none', borderRadius: '50%', display: 'grid', placeItems: 'center',
            bgcolor: person ? 'primary.main' : 'brand.surface2', color: person ? 'primary.contrastText' : 'text.secondary',
            fontFamily: SERIF_FONT, fontSize: 18, fontWeight: 700,
          }}
        >
          {person ? (monoTitle ? <PersonOutlinedIcon /> : initialsOf(title)) : <CalendarMonthOutlinedIcon fontSize="small" />}
        </Box>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Box sx={{ fontFamily: monoTitle ? MONO_FONT : SERIF_FONT, fontSize: monoTitle ? 15 : 21, fontWeight: 600, lineHeight: 1.15, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {title}
          </Box>
          <Box sx={{ fontFamily: MONO_FONT, fontSize: 12.5, color: 'text.secondary' }}>
            {shortDayLabel(start)} · {timeRange(start, end)}
          </Box>
        </Box>
        <Box component="span" sx={{ flex: 'none', fontFamily: MONO_FONT, fontSize: 11, fontWeight: 500, px: 1, py: '3px', borderRadius: 999, border: '1px solid currentColor', color: look.pill, whiteSpace: 'nowrap' }}>
          {KIND_LABEL[kind]}
        </Box>
      </Box>

      <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: '96px 1fr', gap: '6px 10px', m: 0, pt: 1.25, borderTop: '1px solid', borderColor: 'divider', fontSize: 13.5 }}>
        {rows.map(({ k, v }) => (
          <Box key={k} sx={{ display: 'contents' }}>
            <Box component="dt" sx={flat ? { pt: '2px', fontSize: 13, color: 'text.secondary' } : { pt: '2px', fontFamily: MONO_FONT, fontSize: 11, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'text.secondary' }}>{k}</Box>
            <Box component="dd" sx={{ m: 0, minWidth: 0 }}>{v}</Box>
          </Box>
        ))}
      </Box>

      {event.description && !person && (
        <Box component="p" sx={{ m: 0, fontSize: 14, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{event.description}</Box>
      )}
      {note && <Box component="p" sx={{ m: 0, fontSize: 13.5, color: 'text.secondary' }}>{note}</Box>}

      {kind === 'booked' && (start > new Date() ? (
        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1 }}>
          <Button variant="outlined" onClick={onDetails} sx={actionSx}>Details</Button>
          <Button variant="outlined" onClick={onReschedule} sx={actionSx}>Reschedule</Button>
        </Box>
      ) : (
        <Button variant="outlined" onClick={onDetails} sx={actionSx}>Details</Button>
      ))}
      {canModify && (
        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1 }}>
          <Button variant="outlined" onClick={onEdit} sx={actionSx}>Edit</Button>
          <Button variant="outlined" color="error" onClick={onDelete} sx={actionSx}>Delete</Button>
        </Box>
      )}
    </Box>
  );
}
