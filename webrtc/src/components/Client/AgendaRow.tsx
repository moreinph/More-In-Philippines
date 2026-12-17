// One row of My Consultations: the day, lawyer, time and status, with Reschedule and Cancel while
// the booking can change, and the refund panel under a cancelled booking the lawyer refunds by hand.
//
// This runs when the client opens My Consultations. A date reading "—", "Today" on another day, a
// wrong Join time, Reschedule and Cancel on a finished booking, or a refund showing "refund
// pending" after it was sent means the start time or status was read wrongly.

import { useId, useState } from 'react';
import { Avatar, Box, Typography, Button, Collapse, IconButton } from '@mui/material';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import AccessTimeOutlinedIcon from '@mui/icons-material/AccessTimeOutlined';
import CalendarMonthOutlinedIcon from '@mui/icons-material/CalendarMonthOutlined';
import HighlightOffOutlinedIcon from '@mui/icons-material/HighlightOffOutlined';
import { STATUS_META, type Consultation } from './Home';
import CancelNote from './CancelNote';
import { cancelClosed, formatCardDay, formatJoinOpensAt, formatTimeRange } from './consultationCardTime';
import { getInitials } from '../Utils/LawyerPrimitives';
import RescheduleDialog from './Calendar/RescheduleDialog';
import { currentBookingWindow } from './Calendar/bookingAvailability';
import CancelBookingDialog from './Calendar/CancelBookingDialog';
import RefundPanel from './RefundPanel';
import { isRefundAcknowledged, refundChipLabel, refundStep } from './refundProgress';
import { cancelledLabel } from './cancelledLabel';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function dateParts(iso: string | undefined): { month: string; day: string; weekday: string } {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return { month: '', day: '—', weekday: '' };
  return { month: MONTHS[d.getMonth()], day: String(d.getDate()).padStart(2, '0'), weekday: WEEKDAYS[d.getDay()] };
}

/** The status chip's label and tone. Starts from the same `STATUS_META` the Dashboard's
 *  `ConsultationCard` uses, so the two surfaces never disagree on what a status is called,
 *  then layers on the two things a status alone doesn't capture: an open reschedule request
 *  (its own label — "Reschedule requested" reads as the actual blocker, not just "Upcoming")
 *  and a refund in flight (appended, since it can trail any terminal status). */
function chipFor(c: Consultation): { label: string; color: typeof STATUS_META[Consultation['status']]['color'] } {
  if ((c.status === 'ready' || c.status === 'upcoming') && c.pendingReschedule) {
    return { label: 'Reschedule requested', color: 'warning' };
  }
  const base = STATUS_META[c.status];
  const refundLabel = c.pendingRefund ? refundChipLabel(c.pendingRefund.status) : null;
  if (refundLabel) return { label: `${base.label} · ${refundLabel.toLowerCase()}`, color: base.color };
  if (c.status === 'cancelled') return { label: cancelledLabel(c), color: base.color };
  return base;
}

const ACTION_SX = {
  textTransform: 'none',
  fontWeight: 600,
  fontSize: '0.85rem',
  minHeight: 40,
  px: 1.75,
  '@media (pointer: coarse)': { minHeight: 44 },
} as const;

export default function AgendaRow({
  consultation,
  onChanged,
}: {
  consultation: Consultation;
  onChanged?: () => void;
}) {
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [refundOpen, setRefundOpen] = useState(true);
  const [refundDone, setRefundDone] = useState(false);
  const refundId = useId();
  const refund = consultation.pendingRefund;
  // Mirrors RefundPanel's own null cases, so the chevron never folds an empty panel.
  const hasRefundPanel = !refundDone && Boolean(refund?.relayed && refundStep(refund) && !isRefundAcknowledged(refund.id));
  const { month, day, weekday } = dateParts(consultation.startTime);
  const chip = chipFor(consultation);
  const canManage = consultation.status === 'ready' || consultation.status === 'upcoming';
  const cancelIsClosed = cancelClosed(consultation.startTime);

  const parsedStart = consultation.startTime ? new Date(consultation.startTime) : null;
  const start = parsedStart && !Number.isNaN(parsedStart.getTime()) ? parsedStart : null;
  // Only today is marked: tomorrow and later read fine from the weekday, and one dark block
  // keeps the booking the client may need to act on soon easy to find.
  const isToday = start !== null && formatCardDay(start, new Date()).relative === 'Today';
  const showJoinTime = consultation.status === 'upcoming' && start !== null;
  const timeText = start ? formatTimeRange(start, consultation.duration) : `${consultation.time} · ${consultation.duration}m`;

  return (
    <Box sx={{ bgcolor: 'brand.card', border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
    <Box
      sx={{
        px: 2.5,
        py: 1.5,
        display: 'flex',
        alignItems: 'center',
        gap: 2.5,
        flexWrap: 'wrap',
      }}
    >
      <Box
        sx={{
          width: 56,
          flexShrink: 0,
          textAlign: 'center',
          fontVariantNumeric: 'lining-nums',
          py: 0.75,
          borderRadius: '12px',
          ...(isToday && { bgcolor: 'primary.main', color: 'primary.contrastText' }),
        }}
      >
        <Typography variant="overline" sx={{ display: 'block', lineHeight: 1.2, ...(isToday && { color: 'inherit', opacity: 0.8 }) }}>{month}</Typography>
        <Typography variant="h5" sx={{ fontWeight: 600, lineHeight: 1, ...(isToday && { color: 'inherit' }) }}>{day}</Typography>
        <Typography variant="caption" color="text.secondary" sx={isToday ? { color: 'inherit', opacity: 0.8 } : undefined}>
          {isToday ? 'Today' : weekday}
        </Typography>
      </Box>

      <Avatar sx={{ width: 38, height: 38, fontSize: '0.8rem', fontWeight: 700, bgcolor: 'brand.band', color: 'primary.main', flexShrink: 0 }}>
        {getInitials(consultation.lawyerName)}
      </Avatar>

      <Box sx={{ flex: 1, minWidth: 160 }}>
        <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{consultation.lawyerName}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ fontVariantNumeric: 'tabular-nums' }}>
          <Box component="span" sx={{ color: 'text.primary', fontWeight: 500 }}>{timeText}</Box>{' · '}Virtual Room
        </Typography>
        {consultation.matter && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', overflowWrap: 'anywhere' }}>
            § {consultation.matter}
          </Typography>
        )}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, flexWrap: 'wrap', mt: 0.75 }}>
          <Box
            sx={{
              display: 'inline-flex',
              alignItems: 'center',
              minHeight: 24,
              px: 1.25,
              borderRadius: 999,
              fontSize: '0.72rem',
              fontWeight: 600,
              ...(chip.color === 'default'
                ? { bgcolor: 'action.hover', color: 'text.secondary' }
                : { bgcolor: `${chip.color}.light`, color: `${chip.color}.dark` }),
            }}
          >
            {chip.label}
          </Box>
          {showJoinTime && start && (
            <Box
              sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.75,
                minHeight: 24,
                px: 1.25,
                border: '1px dashed',
                borderColor: 'divider',
                borderRadius: 999,
                fontSize: '0.72rem',
                fontWeight: 600,
                color: 'text.secondary',
                whiteSpace: 'nowrap',
              }}
            >
              <AccessTimeOutlinedIcon sx={{ fontSize: 13 }} />
              {formatJoinOpensAt(start)}
            </Box>
          )}
        </Box>
      </Box>

      {canManage && (
        <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0, gap: 0.5 }}>
          <Box sx={{ display: 'flex' }}>
            <Button
              variant="text"
              startIcon={consultation.pendingReschedule ? <AccessTimeOutlinedIcon /> : <CalendarMonthOutlinedIcon />}
              sx={{ ...ACTION_SX, borderRadius: '8px 0 0 8px', '&.Mui-disabled': { color: 'text.secondary' } }}
              disabled={!!consultation.pendingReschedule}
              onClick={() => setRescheduleOpen(true)}
            >
              {consultation.pendingReschedule ? 'Reschedule pending' : 'Reschedule'}
            </Button>
            <Button
              variant="text"
              color="error"
              startIcon={<HighlightOffOutlinedIcon />}
              sx={{ ...ACTION_SX, borderRadius: '0 8px 8px 0', borderLeft: '1px solid', borderColor: 'divider' }}
              disabled={cancelIsClosed}
              onClick={() => setCancelOpen(true)}
            >
              Cancel
            </Button>
          </Box>
          <CancelNote startTime={consultation.startTime} sx={{ textAlign: 'right' }} />
        </Box>
      )}

      {hasRefundPanel && (
        <IconButton
          onClick={() => setRefundOpen((o) => !o)}
          aria-expanded={refundOpen}
          aria-controls={refundId}
          aria-label={`${refundOpen ? 'Collapse' : 'Expand'} refund for ${consultation.lawyerName}`}
          sx={{ flexShrink: 0, width: 40, height: 40, border: '1px solid', borderColor: 'divider', borderRadius: '8px' }}
        >
          {refundOpen ? <ExpandLessIcon /> : <ExpandMoreIcon />}
        </IconButton>
      )}
    </Box>

      {hasRefundPanel && refund && (
        <Collapse in={refundOpen} id={refundId}>
          <Box sx={{ px: 2.5, py: 2.5, borderTop: '1px solid', borderColor: 'divider' }}>
            <RefundPanel
              refund={refund}
              lawyerName={consultation.lawyerName}
              lawyerNpub={consultation.lawyerNpub ?? null}
              onChanged={onChanged}
              onAcknowledged={() => setRefundDone(true)}
            />
          </Box>
        </Collapse>
      )}

      {rescheduleOpen && (
        <RescheduleDialog
          open={rescheduleOpen}
          onClose={() => setRescheduleOpen(false)}
          slotId={consultation.slotId}
          lawyerId={Number(consultation.lawyerId)}
          current={currentBookingWindow(consultation.startTime, consultation.duration, consultation.lawyerName)}
          onSubmitted={() => onChanged?.()}
        />
      )}
      {cancelOpen && (
        <CancelBookingDialog
          open={cancelOpen}
          onClose={() => setCancelOpen(false)}
          slotId={consultation.slotId}
          onCancelled={() => onChanged?.()}
        />
      )}
    </Box>
  );
}
